"""Predeclare and run a paired gym cohort with replayable episode evidence."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
from time import monotonic
from typing import Any

from .artifacts import PLAN_BYTES, ArtifactError
from .calibration.paired import CalibrationCohortExclusions
from .gym_episode import (
    AGENT_PLAN_SCHEMA,
    GymEpisodeRunner,
    _copy_json,
    _hash,
    _object,
    _read_plan,
    _SHA256,
    encode_episode,
    read_gym_agent_pin,
)
from .gym_judgment import (
    gym_judge_case_id,
    prepare_gym_judge_case,
    replay_gym_judge_case,
    verify_gym_judge_artifact,
)
from .gym_release import (
    GYM_EVIDENCE_DEPTH,
    GYM_RELEASE_BYTES,
    compare_gym_release,
    read_gym_comparison_request,
    read_gym_calibration_pins,
    read_gym_judgment_policy,
    read_gym_judgments,
    read_gym_reward_policy,
    read_gym_staged_calibration_pins,
    replay_gym_calibration,
)
from .gym_release import CALIBRATED_PLAN_SCHEMA as CALIBRATED_RELEASE_PLAN_SCHEMA
from .gym_release import JUDGED_PLAN_SCHEMA as JUDGED_RELEASE_PLAN_SCHEMA
from .gym_release import PLAN_SCHEMA as RELEASE_PLAN_SCHEMA
from .gym_release import REWARD_PLAN_SCHEMA as REWARD_RELEASE_PLAN_SCHEMA
from .gym_release import STAGED_PLAN_SCHEMA as STAGED_RELEASE_PLAN_SCHEMA
from .system_verifier import SYSTEM_REPLAY_TIMEOUT

PLAN_SCHEMA = "open-evals-gym-study-plan-v1"
RECORD_SCHEMA = "open-evals-gym-study-record-v1"
REWARD_PLAN_SCHEMA = "open-evals-gym-study-plan-v2"
REWARD_RECORD_SCHEMA = "open-evals-gym-study-record-v2"
JUDGED_PLAN_SCHEMA = "open-evals-gym-study-plan-v3"
JUDGED_RECORD_SCHEMA = "open-evals-gym-study-record-v3"
CALIBRATED_PLAN_SCHEMA = "open-evals-gym-study-plan-v4"
CALIBRATED_RECORD_SCHEMA = "open-evals-gym-study-record-v4"
STAGED_PLAN_SCHEMA = "open-evals-gym-study-plan-v5"
STAGED_RECORD_SCHEMA = "open-evals-gym-study-record-v5"
_STUDY_SCHEMAS = {
    PLAN_SCHEMA: (RECORD_SCHEMA, RELEASE_PLAN_SCHEMA),
    REWARD_PLAN_SCHEMA: (REWARD_RECORD_SCHEMA, REWARD_RELEASE_PLAN_SCHEMA),
    JUDGED_PLAN_SCHEMA: (JUDGED_RECORD_SCHEMA, JUDGED_RELEASE_PLAN_SCHEMA),
    CALIBRATED_PLAN_SCHEMA: (CALIBRATED_RECORD_SCHEMA, CALIBRATED_RELEASE_PLAN_SCHEMA),
    STAGED_PLAN_SCHEMA: (STAGED_RECORD_SCHEMA, STAGED_RELEASE_PLAN_SCHEMA),
}
_CALIBRATED_SCHEMAS = (CALIBRATED_PLAN_SCHEMA, STAGED_PLAN_SCHEMA)
_JUDGED_SCHEMAS = (JUDGED_PLAN_SCHEMA, *_CALIBRATED_SCHEMAS)
_CALIBRATION_FIELDS = {"calibration", "binding_witness"}
STUDY_DEPTH = 40
_ARMS = ("baseline", "candidate")
_RULES = {
    "baseline_agent",
    "candidate_agent",
    "absolute_threshold",
    "maximum_regression",
}
_CASE_FIELDS = {"row_id", "fixture", "task", "seed", "max_steps", "gate"}


def _episode_plan(case: dict, agent: dict, pin: str, arm: str) -> dict:
    return _read_plan(
        {
            "schema": AGENT_PLAN_SCHEMA,
            "episode_id": f"study/{_hash([pin, case['row_id'], arm])}",
            "agent": agent,
            **case,
        }
    )


def _study_plan(value: Any) -> tuple[dict, str, dict[str, list[dict]]]:
    schema = value.get("schema") if isinstance(value, dict) else None
    judged = schema in _JUDGED_SCHEMAS
    calibrated = schema in _CALIBRATED_SCHEMAS
    reward_policy = schema == REWARD_PLAN_SCHEMA or (
        judged and "reward_policy" in value
    )
    fields = {"schema", "cases", *_RULES}
    if reward_policy:
        fields.add("reward_policy")
    if judged:
        fields.add("judgment_policy")
    if calibrated:
        fields.update(("calibration", "calibration_witness_fingerprint"))
    controlled = isinstance(value, dict) and "fixture_controls" in value
    if controlled:
        fields.add("fixture_controls")
    plan = _object(_copy_json(value, PLAN_BYTES - 256), fields)
    if not isinstance(schema, str) or schema not in _STUDY_SCHEMAS:
        raise ArtifactError("unsupported_gym_study_plan")
    if reward_policy:
        read_gym_reward_policy(plan["reward_policy"])
    view = read_gym_judgment_policy(plan["judgment_policy"])["view"] if judged else None
    if calibrated:
        if schema == STAGED_PLAN_SCHEMA:
            read_gym_staged_calibration_pins(plan["calibration"])
        else:
            read_gym_calibration_pins(plan["calibration"])
        witness_pin = plan["calibration_witness_fingerprint"]
        if not isinstance(witness_pin, str) or not _SHA256.fullmatch(witness_pin):
            raise ArtifactError("invalid_gym_study_calibration_witness_pin")
    agents = {arm: read_gym_agent_pin(plan[f"{arm}_agent"]) for arm in _ARMS}
    if any(
        agents["baseline"][key] == agents["candidate"][key]
        for key in ("id", "fingerprint")
    ):
        raise ArtifactError("gym_study_requires_distinct_agent_bindings")
    for key in ("absolute_threshold", "maximum_regression"):
        if type(plan[key]) not in (int, float) or not 0 <= plan[key] <= 100:
            raise ArtifactError("invalid_gym_release_threshold")
    cases = plan["cases"]
    if not isinstance(cases, list) or not 1 <= len(cases) <= 32:
        raise ArtifactError("invalid_gym_study_cohort")
    pin = _hash(plan)
    episodes: dict[str, list[dict]] = {arm: [] for arm in _ARMS}
    rows = set()
    for raw in cases:
        fields = (
            _CASE_FIELDS | {"stop_policy"}
            if isinstance(raw, dict) and "stop_policy" in raw
            else _CASE_FIELDS
        )
        case = _object(raw, fields)
        for arm in _ARMS:
            episodes[arm].append(_episode_plan(case, agents[arm], pin, arm))
        if view is not None and view["end"] > case["max_steps"]:
            raise ArtifactError("gym_study_evidence_view_exceeds_episode_limit")
        rows.add(case["row_id"])
    if len(rows) != len(cases) or sum(case["max_steps"] for case in cases) > 128:
        raise ArtifactError("invalid_gym_study_cohort")
    if controlled:
        pins = _object(plan["fixture_controls"], rows)
        for expected in pins.values():
            _object(expected, {"fingerprint", "reset_fingerprint"})
            if any(
                not isinstance(value, str) or not _SHA256.fullmatch(value)
                for value in expected.values()
            ):
                raise ArtifactError("invalid_gym_study_fixture_control_pin")
        for arm in _ARMS:
            for episode in episodes[arm]:
                episode["fixture_reset_fingerprint"] = pins[episode["row_id"]][
                    "reset_fingerprint"
                ]
    return plan, pin, episodes


def gym_study_plan_fingerprint(value: Any) -> dict[str, str]:
    _, pin, _ = _study_plan(value)
    return {"plan_fingerprint": pin}


def _pinned_study(plan: Any, expected: Any) -> tuple[dict, str, dict[str, list[dict]]]:
    result = _study_plan(plan)
    if result[1] != expected:
        raise ArtifactError("gym_study_plan_pin_mismatch")
    return result


def _episode_order(episodes: dict[str, list[dict]]):
    for index in range(len(episodes["baseline"])):
        for arm in _ARMS if index % 2 == 0 else _ARMS[::-1]:
            yield arm, episodes[arm][index]


def _study_fixture_controls(
    plan: dict, episodes: dict[str, list[dict]], runner: GymEpisodeRunner
) -> dict | None:
    if "fixture_controls" not in plan:
        return None
    controls = {}
    for episode in episodes["baseline"]:
        row = episode["row_id"]
        expected = plan["fixture_controls"][row]
        control = runner.qualify_fixture(episode)
        if control["decision"] != "pass":
            raise ArtifactError("gym_study_fixture_control_failed")
        if any(control[key] != pin for key, pin in expected.items()):
            raise ArtifactError("gym_study_fixture_control_pin_mismatch")
        controls[row] = control
    return controls


def _study_calibration(
    plan: dict,
    evidence: dict,
    episode_pins: frozenset[str],
    system_verifier: Path | None,
    deadline: float,
) -> dict:
    if system_verifier is None:
        raise ArtifactError("gym_study_system_verifier_required")
    policy = plan["judgment_policy"]
    witness = evidence["binding_witness"]
    pin = plan["calibration_witness_fingerprint"]
    verify_gym_judge_artifact(
        witness,
        artifact_pin=pin,
        binding_pin=policy["binding_fingerprint"],
        system_verifier=system_verifier,
        timeout=deadline - monotonic(),
    )
    excluded = CalibrationCohortExclusions(
        case_ids=frozenset(case["row_id"] for case in plan["cases"])
        | frozenset(gym_judge_case_id(item, policy["view"]) for item in episode_pins),
        source_fingerprints=episode_pins,
    )
    supplied = evidence["calibration"]
    results = replay_gym_calibration(plan, witness, supplied, excluded)
    witness_case = witness["request"]["caseId"]
    if not any(
        row["source_sha256"] == pin and row["id"] == witness_case
        for source in supplied.values()
        for row in source["fit"]["plan"]["calibration_rows"] + source["holdout_rows"]
    ):
        raise ArtifactError("gym_study_calibration_witness_not_in_qualification")
    if any(item["decision"] != "pass" for item in results.values()):
        raise ArtifactError("gym_study_calibration_not_qualified")
    return {"witness_fingerprint": pin, "calibration": results}


def _collect(
    plan: dict,
    pin: str,
    episodes: dict,
    sources: Any,
    runner: GymEpisodeRunner,
    *,
    judgment_evidence: dict | None = None,
    calibration: dict | None = None,
    system_verifier: Path | None = None,
    judgment_deadline: float | None = None,
    fixture_controls: dict | None = None,
) -> dict:
    sources = _object(sources, set(_ARMS))
    record_schema, release_schema = _STUDY_SCHEMAS[plan["schema"]]
    judged = plan["schema"] in _JUDGED_SCHEMAS
    judgments = _study_judgments(judgment_evidence or {}, plan)
    admission = None
    if fixture_controls is None:
        fixture_controls = _study_fixture_controls(plan, episodes, runner)
    unavailable = []
    for arm in _ARMS:
        candidates = sources[arm]
        if not isinstance(candidates, list) or len(candidates) != len(episodes[arm]):
            raise ArtifactError("gym_study_episode_coverage_mismatch")
        for expected, item in zip(episodes[arm], candidates, strict=True):
            if not isinstance(item, dict) or encode_episode(
                item.get("plan")
            ) != encode_episode(expected):
                raise ArtifactError("gym_study_episode_plan_mismatch")
            if item.get("decision") == "infrastructure_error":
                unavailable.append({"row_id": expected["row_id"], "arm": arm})
    if calibration is not None:
        if judgment_deadline is None:
            judgment_deadline = monotonic() + SYSTEM_REPLAY_TIMEOUT
        admission = _study_calibration(
            plan,
            calibration,
            frozenset(
                item["fingerprint"]
                for arm in _ARMS
                for item in sources[arm]
                if isinstance(item.get("fingerprint"), str)
            ),
            system_verifier,
            judgment_deadline,
        )
    if unavailable:
        if judgments is not None:
            raise ArtifactError("gym_study_unavailable_episodes_exclude_judgments")
        for arm in _ARMS:
            for item in sources[arm]:
                runner.verify(item)
        comparison = None
    else:
        release_plan = {
            "schema": release_schema,
            **{
                key: plan[key]
                for key in (*_RULES, "reward_policy", "judgment_policy", "calibration")
                if key in plan
            },
            "cases": [
                {
                    "row_id": case["row_id"],
                    **{
                        f"{arm}_fingerprint": sources[arm][index].get("fingerprint")
                        for arm in _ARMS
                    },
                }
                for index, case in enumerate(plan["cases"])
            ],
        }
        request = {"plan": release_plan, "sources": sources}
        if calibration is not None:
            request["calibration"] = calibration["calibration"]
        if judged:
            cases = release_plan["cases"]
            artifacts = read_gym_judgments(
                judgments, {case["row_id"] for case in cases}
            )
            for case in cases:
                for arm in _ARMS:
                    artifact = artifacts[arm][case["row_id"]]
                    if not isinstance(artifact, dict):
                        raise ArtifactError("invalid_gym_study_judgment")
                    case[f"{arm}_judgment_fingerprint"] = artifact.get("fingerprint")
            request["judgments"] = artifacts
        comparison = compare_gym_release(
            request,
            runner,
            system_verifier=system_verifier,
            judgment_deadline=judgment_deadline,
        )
    body = {
        "schema": record_schema,
        "plan": plan,
        "plan_fingerprint": pin,
        "sources": sources,
        "unavailable_episodes": unavailable,
        "comparison": comparison,
        "decision": comparison["decision"] if comparison else "inconclusive",
        **({"admission": admission} if admission is not None else {}),
        **(
            {"fixture_controls": fixture_controls}
            if fixture_controls is not None
            else {}
        ),
    }
    raw = encode_episode(body, max_depth=STUDY_DEPTH)
    if len(raw) + 256 > GYM_RELEASE_BYTES:
        raise ArtifactError("artifact_too_large")
    record = {**body, "fingerprint": sha256(raw).hexdigest()}
    if judged:
        replay = {
            "record": record,
            "expected_plan_fingerprint": pin,
            **(judgment_evidence or {}),
            **(calibration or {}),
        }
        if (
            len(encode_episode(replay, max_depth=GYM_EVIDENCE_DEPTH, sort_keys=False))
            > GYM_RELEASE_BYTES
        ):
            raise ArtifactError("gym_study_replay_evidence_too_large")
    return record


def run_gym_study(value: Any, runner: GymEpisodeRunner) -> dict:
    request = _object(
        _copy_json(value, PLAN_BYTES), {"plan", "expected_plan_fingerprint"}
    )
    plan, pin, episodes = _pinned_study(
        request["plan"], request["expected_plan_fingerprint"]
    )
    if plan["schema"] in _JUDGED_SCHEMAS:
        raise ArtifactError("gym_study_judgments_require_schedule_and_collect")
    for _, episode in _episode_order(episodes):
        runner._fixture(episode)
        runner._agent(episode)
    fixture_controls = _study_fixture_controls(plan, episodes, runner)
    sources: dict[str, list[dict]] = {arm: [] for arm in _ARMS}
    for arm, episode in _episode_order(episodes):
        sources[arm].append(runner.run_agent(episode))
    return _collect(
        plan, pin, episodes, sources, runner, fixture_controls=fixture_controls
    )


def _retained_study(
    request: dict,
) -> tuple[dict, str, dict[str, list[dict]], dict[str, dict]]:
    plan, pin, episodes = _pinned_study(
        request["plan"], request["expected_plan_fingerprint"]
    )
    expected = {item["episode_id"]: item for _, item in _episode_order(episodes)}
    entries = request["retained"]
    if not isinstance(entries, list) or len(entries) > len(expected):
        raise ArtifactError("invalid_gym_study_retained_episodes")
    retained = {}
    for entry in entries:
        receipt = _object(entry, {"record", "expected_fingerprint"})
        record = receipt["record"]
        actual = record.get("plan") if isinstance(record, dict) else None
        identity = actual.get("episode_id") if isinstance(actual, dict) else None
        if (
            not isinstance(identity, str)
            or identity not in expected
            or identity in retained
        ):
            raise ArtifactError("unknown_or_duplicate_gym_study_episode")
        if encode_episode(actual) != encode_episode(expected[identity]):
            raise ArtifactError("gym_study_episode_plan_mismatch")
        if (
            not isinstance(receipt["expected_fingerprint"], str)
            or record.get("fingerprint") != receipt["expected_fingerprint"]
        ):
            raise ArtifactError("gym_study_episode_pin_mismatch")
        retained[identity] = record
    return plan, pin, episodes, retained


def _read_retained_judgments(value: Any, plan: dict) -> dict[tuple[str, str], dict]:
    rows = {case["row_id"] for case in plan["cases"]}
    if not isinstance(value, list) or len(value) > len(rows) * len(_ARMS):
        raise ArtifactError("invalid_gym_study_retained_judgments")
    retained = {}
    for item in value:
        receipt = _object(item, {"arm", "row_id", "artifact", "expected_fingerprint"})
        arm, row = receipt["arm"], receipt["row_id"]
        if (
            arm not in _ARMS
            or not isinstance(row, str)
            or row not in rows
            or (arm, row) in retained
        ):
            raise ArtifactError("unknown_or_duplicate_gym_study_judgment")
        artifact, pin = receipt["artifact"], receipt["expected_fingerprint"]
        if (
            not isinstance(pin, str)
            or not _SHA256.fullmatch(pin)
            or not isinstance(artifact, dict)
            or artifact.get("fingerprint") != pin
        ):
            raise ArtifactError("gym_study_judgment_pin_mismatch")
        retained[arm, row] = receipt
    return retained


def _study_judgments(request: dict, plan: dict) -> Any:
    if "retained_judgments" not in request:
        return request.get("judgments")
    retained = _read_retained_judgments(request["retained_judgments"], plan)
    if not retained:
        return None
    judgments = {arm: {} for arm in _ARMS}
    for (arm, row), receipt in retained.items():
        judgments[arm][row] = receipt["artifact"]
    return judgments


def _study_judgment_fields(schema: Any, request: dict) -> set[str]:
    if schema not in _JUDGED_SCHEMAS:
        return set()
    return {"retained_judgments"} if "retained_judgments" in request else {"judgments"}


def schedule_gym_study(
    value: Any,
    runner: GymEpisodeRunner,
    *,
    system_verifier: Path | None = None,
    preflight_agents: bool = False,
) -> dict:
    """Replay retained evidence and return pending episodes or scoped judge cases."""
    deadline = monotonic() + SYSTEM_REPLAY_TIMEOUT
    request = read_gym_comparison_request(value)
    fields = {"plan", "expected_plan_fingerprint", "retained"}
    proposed = request.get("plan")
    schema = proposed.get("schema") if isinstance(proposed, dict) else None
    calibrated = schema in _CALIBRATED_SCHEMAS
    resume_judgments = schema in _JUDGED_SCHEMAS and "retained_judgments" in request
    if resume_judgments:
        fields.add("retained_judgments")
    if calibrated:
        fields.update(_CALIBRATION_FIELDS)
    _object(request, fields)
    plan, pin, episodes, retained = _retained_study(request)
    retained_judgments = (
        _read_retained_judgments(request["retained_judgments"], plan)
        if resume_judgments
        else {}
    )
    fixture_controls = _study_fixture_controls(plan, episodes, runner)
    admission = None
    if calibrated:
        admission = _study_calibration(
            plan,
            request,
            frozenset(item["fingerprint"] for item in retained.values()),
            system_verifier,
            deadline,
        )
    completed = []
    pending = []
    for arm, episode in _episode_order(episodes):
        identity = episode["episode_id"]
        if identity in retained:
            verified = runner.verify(retained[identity])
            completed.append(
                {
                    "arm": arm,
                    "episode_id": identity,
                    "fingerprint": verified["fingerprint"],
                    "decision": verified["decision"],
                }
            )
        else:
            runner._fixture(episode)
            if preflight_agents:
                runner._agent(episode)
            pending.append({"arm": arm, "plan": episode})
    result = {"plan_fingerprint": pin, "completed": completed, "pending": pending}
    if fixture_controls is not None:
        result["fixture_controls"] = fixture_controls
    if plan["schema"] in _JUDGED_SCHEMAS:
        policy = plan["judgment_policy"]
        judge_cases = []
        completed_judgments = []
        ready = not pending and all(
            item["decision"] != "infrastructure_error" for item in completed
        )
        if retained_judgments and not ready:
            raise ArtifactError("gym_study_judgments_require_completed_episodes")
        if ready:
            for arm, episode in _episode_order(episodes):
                record = retained[episode["episode_id"]]
                projected = prepare_gym_judge_case(
                    {
                        "record": record,
                        "expected_fingerprint": record["fingerprint"],
                        "view": policy["view"],
                    }
                )
                row = episode["row_id"]
                prior = retained_judgments.get((arm, row))
                if prior is None:
                    judge_cases.append(
                        {"arm": arm, "row_id": row, "projection": projected}
                    )
                    continue
                if system_verifier is None:
                    raise ArtifactError("gym_study_system_verifier_required")
                receipt = replay_gym_judge_case(
                    projected,
                    prior["artifact"],
                    artifact_pin=prior["expected_fingerprint"],
                    binding_pin=policy["binding_fingerprint"],
                    system_verifier=system_verifier,
                    timeout=deadline - monotonic(),
                )
                completed_judgments.append(
                    {
                        "arm": arm,
                        "row_id": row,
                        "fingerprint": receipt["artifact_fingerprint"],
                        "decision": receipt["decision"],
                    }
                )
        result["binding_fingerprint"] = policy["binding_fingerprint"]
        result["judge_cases"] = judge_cases
        if resume_judgments:
            result["completed_judgments"] = completed_judgments
    if admission is not None:
        result["admission"] = admission
    return result


def collect_gym_study(
    value: Any, runner: GymEpisodeRunner, *, system_verifier: Path | None = None
) -> dict:
    """Assemble a complete cohort from archived episode and judgment jobs."""
    request = read_gym_comparison_request(value)
    fields = {"plan", "expected_plan_fingerprint", "retained"}
    proposed = request.get("plan")
    schema = proposed.get("schema") if isinstance(proposed, dict) else None
    judgment_fields = _study_judgment_fields(schema, request)
    if schema in _CALIBRATED_SCHEMAS:
        fields.update(_CALIBRATION_FIELDS)
    _object(request, fields | judgment_fields)
    plan, pin, episodes, retained = _retained_study(request)
    if len(retained) != 2 * len(plan["cases"]):
        raise ArtifactError("gym_study_episode_coverage_mismatch")
    sources = {
        arm: [retained[item["episode_id"]] for item in episodes[arm]] for arm in _ARMS
    }
    return _collect(
        plan,
        pin,
        episodes,
        sources,
        runner,
        judgment_evidence={key: request[key] for key in judgment_fields},
        calibration={key: request[key] for key in _CALIBRATION_FIELDS}
        if schema in _CALIBRATED_SCHEMAS
        else None,
        system_verifier=system_verifier,
    )


def verify_gym_study(
    value: Any,
    runner: GymEpisodeRunner,
    *,
    system_verifier: Path | None = None,
    judgment_deadline: float | None = None,
) -> dict:
    request = read_gym_comparison_request(value)
    retained = request.get("record")
    if not isinstance(retained, dict) or retained.get("schema") not in (
        RECORD_SCHEMA,
        REWARD_RECORD_SCHEMA,
        JUDGED_RECORD_SCHEMA,
        CALIBRATED_RECORD_SCHEMA,
        STAGED_RECORD_SCHEMA,
    ):
        raise ArtifactError("unsupported_gym_study_record")
    plan, pin, episodes = _pinned_study(
        retained.get("plan"), request.get("expected_plan_fingerprint")
    )
    record_schema, _ = _STUDY_SCHEMAS[plan["schema"]]
    fields = {"record", "expected_plan_fingerprint"}
    judgment_fields = _study_judgment_fields(plan["schema"], request)
    if plan["schema"] in _CALIBRATED_SCHEMAS:
        fields.update(_CALIBRATION_FIELDS)
    _object(request, fields | judgment_fields)
    if record_schema != retained["schema"] or pin != retained.get("plan_fingerprint"):
        raise ArtifactError("gym_study_plan_pin_mismatch")
    replayed = _collect(
        plan,
        pin,
        episodes,
        retained.get("sources"),
        runner,
        judgment_evidence={key: request[key] for key in judgment_fields},
        calibration={key: request[key] for key in _CALIBRATION_FIELDS}
        if plan["schema"] in _CALIBRATED_SCHEMAS
        else None,
        system_verifier=system_verifier,
        judgment_deadline=judgment_deadline,
    )
    if encode_episode(replayed, max_depth=STUDY_DEPTH) != encode_episode(
        retained, max_depth=STUDY_DEPTH
    ):
        raise ArtifactError("gym_study_replay_mismatch")
    return {
        "verified": True,
        "plan_fingerprint": pin,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }
