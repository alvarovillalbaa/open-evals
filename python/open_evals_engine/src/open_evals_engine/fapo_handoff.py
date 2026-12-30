"""Assemble release evidence from a pinned FAPO optimizer's final test."""

from __future__ import annotations

import math
import os
import re
import stat
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path, PurePath
from typing import Any

from .artifacts import RECORD_BYTES, ArtifactError, _fingerprint, parse_artifact
from .calibration.paired import CalibrationCohortExclusions
from .fapo_archive import (
    _ARTIFACTS,
    _MANIFEST,
    _compare_release_plan,
    _exact,
    _pin,
    _sha,
    prepare_fapo_release,
    replay_fapo_release,
)

REQUEST_SCHEMA = "open-evals-fapo-handoff-request-v1"
HANDOFF_SCHEMA = "open-evals-fapo-handoff-v1"
OPTIMIZER_REQUEST_SCHEMA = "open-evals-fapo-handoff-request-v2"
OPTIMIZER_HANDOFF_SCHEMA = "open-evals-fapo-handoff-v2"
RELEASE_PLAN_SCHEMA = "open-evals-fapo-optimizer-release-plan-v1"
RELEASE_KIND = "fapo-optimizer"
_LEDGER_BYTES = 4 * RECORD_BYTES
_BASELINE = "c000"
_INVALID_TEST = "invalid_fapo_final_test"


def _open_directory(
    path: str | Path, stack: ExitStack, parent: int | None = None
) -> int:
    descriptor = os.open(
        path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent
    )
    stack.callback(os.close, descriptor)
    return descriptor


def _read_file(parent: int, name: str, limit: int) -> bytes:
    descriptor = os.open(
        name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent
    )
    with os.fdopen(descriptor, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ArtifactError("invalid_fapo_workspace_file")
        raw = handle.read(limit + 1)
    if len(raw) > limit:
        raise ArtifactError("artifact_too_large")
    return raw


def _read_bundle(parent: int, name: str) -> dict[str, str]:
    remaining = RECORD_BYTES
    files = {}
    with ExitStack() as stack:
        directory = _open_directory(name, stack, parent)
        for filename in sorted(_ARTIFACTS | {_MANIFEST}):
            raw = _read_file(directory, filename, remaining)
            remaining -= len(raw)
            files[filename] = raw.decode("utf-8")
    return files


def _final_test(raw: bytes) -> tuple[str, PurePath, dict]:
    sections = raw.rstrip().rsplit(b"\n", 2)
    if len(sections) != 3:
        raise ArtifactError(_INVALID_TEST)
    prefix, start_line, final_line = sections
    start, final = (
        parse_artifact(line, _LEDGER_BYTES) for line in (start_line, final_line)
    )
    if (
        not isinstance(start, dict)
        or not isinstance(final, dict)
        or start.get("type") != "test_started"
        or final.get("type") != "final"
    ):
        raise ArtifactError(_INVALID_TEST)
    winner = final.get("best_candidate_id")
    config = final.get("best_config_path")
    if (
        not isinstance(winner, str)
        or not re.fullmatch(r"c[0-9]{3,12}[a-z]{0,8}", winner)
        or winner == _BASELINE
        or start.get("best_candidate_id") != winner
        or not isinstance(config, str)
        or PurePath(config).name != "best-config.json"
    ):
        raise ArtifactError(_INVALID_TEST)
    history = (
        parse_artifact(line, _LEDGER_BYTES) for line in BytesIO(prefix) if line.strip()
    )
    baseline = next(history, None)
    if (
        not isinstance(baseline, dict)
        or baseline.get("type") != "baseline"
        or baseline.get("candidate_id") != _BASELINE
    ):
        raise ArtifactError(_INVALID_TEST)
    accepted = False
    for record in history:
        if (
            not isinstance(record, dict)
            or record.get("type") in ("baseline", "test_started")
            or record.get("test") is not None
        ):
            raise ArtifactError(_INVALID_TEST)
        if record.get("type") == "iteration" and record.get("candidate_id") == winner:
            accepted = record.get("accepted") is True
    if not accepted:
        raise ArtifactError(_INVALID_TEST)
    return (
        winner,
        PurePath(config).parent / "evals",
        _exact(final.get("test"), {"baseline", "best"}, _INVALID_TEST),
    )


def _test_arm(
    value: Any, parent: PurePath, candidate_id: str
) -> tuple[str, int, float]:
    arm = _exact(value, {"output_dirs", "cases", "failed", "score"}, _INVALID_TEST)
    paths, cases, failed, score = (
        arm[key] for key in ("output_dirs", "cases", "failed", "score")
    )
    if (
        not isinstance(paths, list)
        or len(paths) != 1
        or not isinstance(paths[0], str)
        or type(cases) is not int
        or cases <= 0
        or type(failed) is not int
        or failed != 0
        or type(score) not in (int, float)
        or not 0 <= score <= 100
    ):
        raise ArtifactError(_INVALID_TEST)
    path = PurePath(paths[0])
    if path.parent != parent or not re.fullmatch(
        rf"{candidate_id}-test(?:-a(?:[2-9]|[1-9][0-9]+))?", path.name
    ):
        raise ArtifactError(_INVALID_TEST)
    return path.name, cases, score


def prepare_fapo_optimizer_release(value: Any) -> dict:
    """Seal the optimizer ledger together with the test comparison plan."""
    error = "invalid_fapo_optimizer_release_plan"
    draft = _exact(value, {"schema", "ledger_sha256", "comparison_plan"}, error)
    if draft["schema"] != RELEASE_PLAN_SCHEMA:
        raise ArtifactError(error)
    plan = {
        "schema": RELEASE_PLAN_SCHEMA,
        "ledger_sha256": _pin(draft["ledger_sha256"], prefixed=False),
        "comparison_plan": prepare_fapo_release(draft["comparison_plan"])["plan"],
    }
    return {"plan": plan, "plan_fingerprint": _fingerprint(plan)}


def _ledger_test(raw: bytes, ledger_pin: str) -> tuple[str, dict]:
    if len(raw) > _LEDGER_BYTES:
        raise ArtifactError("artifact_too_large")
    if _sha(raw) != ledger_pin:
        raise ArtifactError("fapo_ledger_pin_mismatch")
    winner, parent, test = _final_test(raw)
    return winner, {
        "baseline": _test_arm(test["baseline"], parent, _BASELINE),
        "candidate": _test_arm(test["best"], parent, winner),
    }


def _check_summary(arms: dict, summary: dict) -> None:
    for arm, (_, cases, score) in arms.items():
        if cases != summary["paired_rows"] or not math.isclose(
            score, summary[f"{arm}_score"], rel_tol=0, abs_tol=1e-9
        ):
            raise ArtifactError("fapo_final_test_summary_mismatch")


def _require_plan_pin(sealed: dict, plan: Any, expected: Any) -> None:
    if sealed["plan"] != plan or sealed["plan_fingerprint"] != expected:
        raise ArtifactError("fapo_release_plan_pin_mismatch")


def prepare_fapo_handoff(value: Any, workspace: Path) -> dict:
    """Read only the ledger and terminal test bundles for the release plan."""
    optimizer = (
        isinstance(value, dict) and value.get("schema") == OPTIMIZER_REQUEST_SCHEMA
    )
    fields = {"schema", "plan", "expected_plan_fingerprint"}
    request = _exact(
        value,
        fields if optimizer else fields | {"expected_ledger_sha256"},
        "invalid_fapo_handoff_request",
    )
    if request["schema"] not in (REQUEST_SCHEMA, OPTIMIZER_REQUEST_SCHEMA):
        raise ArtifactError("invalid_fapo_handoff_request")
    seal = prepare_fapo_optimizer_release if optimizer else prepare_fapo_release
    sealed = seal(request["plan"])
    _require_plan_pin(sealed, request["plan"], request["expected_plan_fingerprint"])
    if optimizer:
        ledger_pin = sealed["plan"]["ledger_sha256"]
        comparison_plan = sealed["plan"]["comparison_plan"]
    else:
        ledger_pin = _pin(request["expected_ledger_sha256"], prefixed=False)
        comparison_plan = sealed["plan"]
    try:
        with ExitStack() as stack:
            root = _open_directory(workspace, stack)
            raw = _read_file(root, "ledger.jsonl", _LEDGER_BYTES)
            winner, arms = _ledger_test(raw, ledger_pin)
            ledger = raw.decode("utf-8") if optimizer else None
            evals = _open_directory("evals", stack, root)
            sources = {
                arm: _read_bundle(evals, name) for arm, (name, _, _) in arms.items()
            }
    except (OSError, UnicodeDecodeError) as exc:
        raise ArtifactError("invalid_fapo_workspace_file") from exc

    report, _ = _compare_release_plan(comparison_plan, sources)
    _check_summary(arms, report["summary"])
    comparison = {
        "plan": sealed["plan"],
        "expected_plan_fingerprint": sealed["plan_fingerprint"],
        "record": report,
        "expected_record_fingerprint": report["fingerprint"],
        "sources": sources,
    }
    if optimizer:
        comparison["ledger"] = ledger
    result = {
        "schema": OPTIMIZER_HANDOFF_SCHEMA if optimizer else HANDOFF_SCHEMA,
        "selection": {"ledger_sha256": ledger_pin, "best_candidate_id": winner},
        "comparison": comparison,
        "decision": report["decision"],
    }
    return {**result, "fingerprint": _fingerprint(result)}


def replay_fapo_optimizer_release(
    value: Any, target: str, expected: str
) -> tuple[dict, CalibrationCohortExclusions]:
    """Replay the approved ledger and both test bundles on any worker."""
    error = "invalid_fapo_optimizer_release_evidence"
    archive_fields = {"record", "expected_record_fingerprint", "sources"}
    source = _exact(
        value, archive_fields | {"plan", "expected_plan_fingerprint", "ledger"}, error
    )
    sealed = prepare_fapo_optimizer_release(source["plan"])
    if source["expected_plan_fingerprint"] != expected:
        raise ArtifactError("fapo_release_plan_pin_mismatch")
    _require_plan_pin(sealed, source["plan"], expected)
    ledger = source["ledger"]
    if not isinstance(ledger, str) or len(ledger) > _LEDGER_BYTES:
        raise ArtifactError(error)
    try:
        raw = ledger.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ArtifactError(error) from exc
    ledger_pin = sealed["plan"]["ledger_sha256"]
    winner, arms = _ledger_test(raw, ledger_pin)
    comparison_plan = sealed["plan"]["comparison_plan"]
    comparison_pin = _fingerprint(comparison_plan)
    replayed, cohort = replay_fapo_release(
        {
            **{key: source[key] for key in archive_fields},
            "plan": comparison_plan,
            "expected_plan_fingerprint": comparison_pin,
        },
        target,
        comparison_pin,
    )
    _check_summary(arms, source["record"]["summary"])
    evidence = {
        "plan_fingerprint": expected,
        "comparison_fingerprint": replayed["source_fingerprint"],
        "selection": {"ledger_sha256": ledger_pin, "best_candidate_id": winner},
    }
    return {
        "source_fingerprint": _fingerprint(evidence),
        "decision": replayed["decision"],
        "selection": evidence["selection"],
    }, cohort
