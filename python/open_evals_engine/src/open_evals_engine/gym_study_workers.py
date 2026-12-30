"""Use the journaled gym coordinator with authenticated engine and graph workers."""

from __future__ import annotations

import os
import re
from contextlib import closing
from hashlib import sha256
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from typing import Any
from urllib.parse import urlsplit

from .artifacts import PLAN_BYTES, ArtifactError, parse_artifact
from .gym_episode import GYM_RECORD_BYTES, encode_episode, inspect_gym_episode
from .gym_judgment import _SYSTEM_ARTIFACT_BYTES, prepare_gym_judge_case
from .gym_release import GYM_EVIDENCE_DEPTH, GYM_RELEASE_BYTES
from .gym_study import (
    STUDY_DEPTH,
    _STUDY_SCHEMAS,
    _episode_order,
    _read_retained_judgments,
    _retained_study,
)
from .gym_study_execution import GymStudyTransport

_SYSTEM_REQUEST_BYTES = 512 * 1024
_VISIBLE_ASCII = re.compile(r"[!-~]+")


class _Worker:
    def __init__(self, kind: str):
        prefix = "OPEN_EVALS_" + kind.upper()
        raw = os.environ.get(prefix + "_ORIGIN", "")
        token = os.environ.get(prefix + "_TOKEN", "")
        try:
            origin = urlsplit(raw)
            port = origin.port
        except ValueError as exc:
            raise ArtifactError(f"invalid_{kind}_study_worker_origin") from exc
        loopback = origin.scheme == "http" and origin.hostname in (
            "localhost",
            "127.0.0.1",
            "::1",
        )
        if (
            not _VISIBLE_ASCII.fullmatch(raw)
            or "?" in raw
            or "#" in raw
            or not (origin.scheme == "https" or loopback)
            or not origin.hostname
            or origin.username is not None
            or origin.password is not None
            or origin.path not in ("", "/")
            or port == 0
        ):
            raise ArtifactError(f"invalid_{kind}_study_worker_origin")
        if (
            not _VISIBLE_ASCII.fullmatch(token)
            or len(token) < 32
            or kind == "system"
            and len(token) > 512
        ):
            raise ArtifactError(f"invalid_{kind}_study_worker_token")
        self.kind = kind
        self.host = origin.hostname
        self.port = port
        self.connection = HTTPConnection if loopback else HTTPSConnection
        self.authorization = "Bearer " + token

    def call(
        self,
        path: str,
        *,
        value: dict | None = None,
        request_limit: int = GYM_RELEASE_BYTES,
        response_limit: int = GYM_RELEASE_BYTES,
    ) -> dict:
        headers = {"Authorization": self.authorization, "Accept": "application/json"}
        body = None
        if value is not None:
            body = encode_episode(value, max_depth=GYM_EVIDENCE_DEPTH, sort_keys=False)
            if len(body) > request_limit:
                raise ArtifactError("gym_study_worker_request_too_large")
            headers["Content-Type"] = "application/json"
        try:
            with closing(
                self.connection(self.host, self.port, timeout=125)
            ) as connection:
                connection.request(
                    "GET" if body is None else "POST", path, body=body, headers=headers
                )
                with closing(connection.getresponse()) as response:
                    if response.status != 200:
                        raise ArtifactError(
                            f"gym_study_{self.kind}_worker_http_{response.status}"
                        )
                    if response.headers.get_content_type() != "application/json":
                        raise ArtifactError("invalid_gym_study_worker_content_type")
                    raw = response.read(response_limit + 1)
                    length = response.getheader("Content-Length")
                    if length is not None and (
                        not length.isdecimal()
                        or (length.lstrip("0") or "0") != str(len(raw))
                    ):
                        raise ArtifactError("invalid_gym_study_worker_response_length")
        except (OSError, HTTPException) as exc:
            raise ArtifactError(f"gym_study_{self.kind}_worker_unavailable") from exc
        result = parse_artifact(raw, response_limit)
        if not isinstance(result, dict):
            raise ArtifactError("invalid_gym_study_worker_response")
        return result


def _equal(left: Any, right: Any) -> bool:
    return encode_episode(left, max_depth=GYM_EVIDENCE_DEPTH) == encode_episode(
        right, max_depth=GYM_EVIDENCE_DEPTH
    )


def _validate_schedule(value: dict, schedule: dict) -> None:
    plan, pin, episodes, retained = _retained_study(value)
    ordered = list(_episode_order(episodes))
    pending = [
        {"arm": arm, "plan": job}
        for arm, job in ordered
        if job["episode_id"] not in retained
    ]
    policy = plan["judgment_policy"]
    if (
        schedule.get("plan_fingerprint") != pin
        or schedule.get("binding_fingerprint") != policy["binding_fingerprint"]
        or not _equal(schedule.get("pending"), pending)
    ):
        raise ArtifactError("gym_study_worker_schedule_mismatch")
    judges = []
    if not pending and all(
        record["decision"] != "infrastructure_error" for record in retained.values()
    ):
        judged = _read_retained_judgments(value["retained_judgments"], plan)
        for arm, job in ordered:
            row = job["row_id"]
            if (arm, row) not in judged:
                record = retained[job["episode_id"]]
                projection = prepare_gym_judge_case(
                    {
                        "record": record,
                        "expected_fingerprint": record["fingerprint"],
                        "view": policy["view"],
                    }
                )
                judges.append({"arm": arm, "row_id": row, "projection": projection})
    if not _equal(schedule.get("judge_cases"), judges):
        raise ArtifactError("gym_study_worker_judge_cases_mismatch")


def worker_gym_study_transport() -> GymStudyTransport:
    """Use operator-configured origins. Archive content never selects a destination."""
    engine, system = _Worker("engine"), _Worker("system")

    def schedule(value: dict) -> dict:
        result = engine.call("/v1/gym/studies/preflight", value=value)
        _validate_schedule(value, result)
        return result

    def collect(value: dict) -> dict:
        record = engine.call("/v1/gym/studies/collect", value=value)
        body = {key: item for key, item in record.items() if key != "fingerprint"}
        if (
            record.get("schema") != _STUDY_SCHEMAS[value["plan"]["schema"]][0]
            or record.get("plan_fingerprint") != value["expected_plan_fingerprint"]
            or record.get("decision") not in ("pass", "fail", "inconclusive")
            or not _equal(record.get("plan"), value["plan"])
            or record.get("fingerprint")
            != sha256(encode_episode(body, max_depth=STUDY_DEPTH)).hexdigest()
        ):
            raise ArtifactError("gym_study_worker_record_mismatch")
        return record

    def run_episode(value: dict) -> dict:
        record = engine.call(
            "/v1/gym/agent-episodes",
            value=value,
            request_limit=PLAN_BYTES,
            response_limit=GYM_RECORD_BYTES,
        )
        if not _equal(record.get("plan"), value):
            raise ArtifactError("gym_study_worker_episode_mismatch")
        inspect_gym_episode(
            {"record": record, "expected_fingerprint": record.get("fingerprint")}
        )
        return record

    def run_judgment(value: dict) -> dict:
        artifact = system.call(
            "/v1/system-runs",
            value=value,
            request_limit=_SYSTEM_REQUEST_BYTES,
            response_limit=_SYSTEM_ARTIFACT_BYTES,
        )
        if not _equal(artifact.get("request"), value):
            raise ArtifactError("gym_study_worker_judgment_mismatch")
        return artifact

    return GymStudyTransport(
        schedule=schedule,
        collect=collect,
        run_episode=run_episode,
        list_judges=lambda: system.call(
            "/v1/system-plans/gym-judges", response_limit=32 * 1024
        ),
        run_judgment=run_judgment,
    )
