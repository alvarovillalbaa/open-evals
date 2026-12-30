"""Compare paired gym policies using the original episodes and fixture replay."""

from __future__ import annotations

from fractions import Fraction
from pathlib import Path
from time import monotonic
from typing import Any

from .artifacts import PLAN_BYTES, ArtifactError, parse_artifact
from .calibration.heldout import SOURCE_QUALIFICATION_SCHEMA, verify_judge_calibration
from .calibration.paired import CalibrationCohortExclusions, _check_release_overlap
from .gym_episode import (
    AGENT_RECORD_SCHEMA,
    GymEpisodeRunner,
    _copy_json,
    _hash,
    _IDENTITY,
    _object,
    _SHA256,
    encode_episode,
    read_gym_agent_pin,
)
from .gym_judgment import (
    gym_calibration_instrument,
    prepare_gym_judge_case,
    read_gym_calibration_stage,
    read_gym_evidence_view,
    replay_gym_judge_case,
    require_gym_calibration_stage,
    required_gym_semantic_checks,
)
from .system_verifier import SYSTEM_REPLAY_TIMEOUT

PLAN_SCHEMA = "open-evals-gym-release-plan-v1"
RECORD_SCHEMA = "open-evals-gym-release-comparison-v1"
REWARD_PLAN_SCHEMA = "open-evals-gym-release-plan-v2"
REWARD_RECORD_SCHEMA = "open-evals-gym-release-comparison-v2"
JUDGED_PLAN_SCHEMA = "open-evals-gym-release-plan-v3"
JUDGED_RECORD_SCHEMA = "open-evals-gym-release-comparison-v3"
CALIBRATED_PLAN_SCHEMA = "open-evals-gym-release-plan-v4"
CALIBRATED_RECORD_SCHEMA = "open-evals-gym-release-comparison-v4"
STAGED_PLAN_SCHEMA = "open-evals-gym-release-plan-v5"
STAGED_RECORD_SCHEMA = "open-evals-gym-release-comparison-v5"
CALIBRATED_RECORD_SCHEMAS = (CALIBRATED_RECORD_SCHEMA, STAGED_RECORD_SCHEMA)
_RECORD_SCHEMAS = {
    PLAN_SCHEMA: RECORD_SCHEMA,
    REWARD_PLAN_SCHEMA: REWARD_RECORD_SCHEMA,
    JUDGED_PLAN_SCHEMA: JUDGED_RECORD_SCHEMA,
    CALIBRATED_PLAN_SCHEMA: CALIBRATED_RECORD_SCHEMA,
    STAGED_PLAN_SCHEMA: STAGED_RECORD_SCHEMA,
}
GYM_RELEASE_BYTES = 24_000_000
GYM_EVIDENCE_DEPTH = 50  # The graph archive has its own depth limit.
_ARMS = ("baseline", "candidate")


def read_gym_reward_policy(value: Any) -> dict[str, int | float]:
    policy = _object(value, {"maximum_case_drop", "maximum_mean_drop"})
    if any(
        type(limit) not in (int, float) or not 0 <= limit <= 128 * 10**12
        for limit in policy.values()
    ):
        raise ArtifactError("invalid_gym_reward_limit")
    return policy


def read_gym_judgment_policy(value: Any) -> dict:
    policy = _object(value, {"binding_fingerprint", "view"})
    binding = policy["binding_fingerprint"]
    if not isinstance(binding, str) or not _SHA256.fullmatch(binding):
        raise ArtifactError("invalid_gym_judgment_pin")
    read_gym_evidence_view(policy["view"])
    return policy


def read_gym_judgments(value: Any, expected_rows: set[str]) -> dict:
    judgments = _object(value, set(_ARMS))
    for arm in _ARMS:
        _object(judgments[arm], expected_rows)
    return judgments


def read_gym_calibration_pins(pins: Any) -> dict:
    if (
        not isinstance(pins, dict)
        or not 1 <= len(pins) <= 32
        or any(
            not isinstance(check, str)
            or not _IDENTITY.fullmatch(check)
            or not isinstance(pin, str)
            or not _SHA256.fullmatch(pin)
            for check, pin in pins.items()
        )
        or len(set(pins.values())) != len(pins)
    ):
        raise ArtifactError("invalid_gym_calibration_pins")
    return pins


def read_gym_staged_calibration_pins(value: Any) -> list[dict]:
    error = "invalid_gym_calibration_pins"
    if not isinstance(value, list) or not 2 <= len(value) <= 32:
        raise ArtifactError(error)
    pins, targets = set(), set()
    has_stage = False
    for item in value:
        fields = {"check_id", "qualification_fingerprint"}
        if isinstance(item, dict) and "stage" in item:
            fields.add("stage")
        pin = _object(item, fields)
        check, fingerprint = pin["check_id"], pin["qualification_fingerprint"]
        if (
            not isinstance(check, str)
            or not _IDENTITY.fullmatch(check)
            or not isinstance(fingerprint, str)
            or not _SHA256.fullmatch(fingerprint)
            or fingerprint in pins
        ):
            raise ArtifactError(error)
        stage = read_gym_calibration_stage(pin["stage"]) if "stage" in pin else {}
        target = (check, stage.get("kind"), stage.get("memberId"))
        if target in targets:
            raise ArtifactError(error)
        targets.add(target)
        pins.add(fingerprint)
        has_stage |= bool(stage)
    if not has_stage:
        raise ArtifactError(error)
    return value


def _read_release_plan(value: Any) -> dict[str, Any]:
    schema = value.get("schema") if isinstance(value, dict) else None
    calibrated = schema in (CALIBRATED_PLAN_SCHEMA, STAGED_PLAN_SCHEMA)
    judged = schema == JUDGED_PLAN_SCHEMA or calibrated
    reward_policy = schema == REWARD_PLAN_SCHEMA or (
        judged and "reward_policy" in value
    )
    plan = _object(
        _copy_json(value, PLAN_BYTES),
        {
            "schema",
            "baseline_agent",
            "candidate_agent",
            "absolute_threshold",
            "maximum_regression",
            "cases",
        }
        | ({"reward_policy"} if reward_policy else set())
        | ({"judgment_policy"} if judged else set())
        | ({"calibration"} if calibrated else set()),
    )
    if not isinstance(schema, str) or schema not in _RECORD_SCHEMAS:
        raise ArtifactError("unsupported_gym_release_plan")
    if reward_policy:
        read_gym_reward_policy(plan["reward_policy"])
    if judged:
        read_gym_judgment_policy(plan["judgment_policy"])
    if schema == STAGED_PLAN_SCHEMA:
        read_gym_staged_calibration_pins(plan["calibration"])
    elif calibrated:
        read_gym_calibration_pins(plan["calibration"])
    agents = [read_gym_agent_pin(plan[arm + "_agent"]) for arm in _ARMS]
    if agents[0]["fingerprint"] == agents[1]["fingerprint"]:
        raise ArtifactError("gym_release_requires_distinct_agent_bindings")
    for key in ("absolute_threshold", "maximum_regression"):
        if type(plan[key]) not in (int, float) or not 0 <= plan[key] <= 100:
            raise ArtifactError("invalid_gym_release_threshold")
    cases = plan["cases"]
    if not isinstance(cases, list) or not 1 <= len(cases) <= 32:
        raise ArtifactError("invalid_gym_release_cases")
    seen = set()
    case_fields = {"row_id", "baseline_fingerprint", "candidate_fingerprint"}
    if judged:
        case_fields.update(arm + "_judgment_fingerprint" for arm in _ARMS)
    for raw in cases:
        case = _object(raw, case_fields)
        row = case["row_id"]
        if not isinstance(row, str) or not _IDENTITY.fullmatch(row) or row in seen:
            raise ArtifactError("invalid_gym_release_cases")
        seen.add(row)
        for arm in _ARMS:
            pin = case[arm + "_fingerprint"]
            if not isinstance(pin, str) or not _SHA256.fullmatch(pin):
                raise ArtifactError("invalid_gym_release_episode_pin")
            if judged:
                judgment = case[arm + "_judgment_fingerprint"]
                if not isinstance(judgment, str) or not _SHA256.fullmatch(judgment):
                    raise ArtifactError("invalid_gym_judgment_pin")
    return plan


def gym_release_plan_fingerprint(value: Any) -> dict[str, str]:
    """Normalize the plan and return its independent verification pin."""
    return {"plan_fingerprint": _hash(_read_release_plan(value))}


def _read_arm(plan: dict, episodes: Any, arm: str) -> dict[str, dict]:
    pins = {case["row_id"]: case[arm + "_fingerprint"] for case in plan["cases"]}
    if not isinstance(episodes, list) or len(episodes) != len(pins):
        raise ArtifactError("gym_release_coverage_mismatch")
    records = {}
    for episode in episodes:
        if (
            not isinstance(episode, dict)
            or episode.get("schema") != AGENT_RECORD_SCHEMA
        ):
            raise ArtifactError("gym_release_requires_managed_episodes")
        episode_plan = episode.get("plan")
        if not isinstance(episode_plan, dict):
            raise ArtifactError("invalid_gym_plan")
        row = episode_plan.get("row_id")
        if not isinstance(row, str) or row in records or row not in pins:
            raise ArtifactError("gym_release_coverage_mismatch")
        if (
            episode.get("fingerprint") != pins[row]
            or episode_plan.get("agent") != plan[arm + "_agent"]
        ):
            raise ArtifactError("gym_release_episode_pin_mismatch")
        records[row] = episode
    return records


def _case_instrument(plan: dict) -> dict:
    return {
        key: value for key, value in plan.items() if key not in {"agent", "episode_id"}
    }


def _project(episode: dict) -> dict:
    return {
        "decision": episode["decision"],
        "end": episode["end"],
        "steps": len(episode["steps"]),
        "total_reward": episode["total_reward"],
        "total_agent_tokens": episode["total_agent_tokens"],
    }


def _regressed_checks(before: dict, after: dict) -> list[dict]:
    left, right = before["checks"], after["checks"]
    checks = [
        {"check": key}
        for key in ("end", "reward", "agent_tokens")
        if left.get(key) is True and right.get(key) is False
    ]
    checks.extend(
        {"check": "state_equals", "assertion_index": index}
        for index, (old, new) in enumerate(
            zip(left["state_equals"], right["state_equals"], strict=True)
        )
        if old["passed"] and not new["passed"]
    )
    return checks


def _compare_rewards(rows: list[dict], policy: dict, reasons: list[str]) -> dict:
    baseline, candidate = (
        [Fraction(str(row[arm]["total_reward"])) for row in rows] for arm in _ARMS
    )
    baseline_total, candidate_total = sum(baseline), sum(candidate)
    mean_delta = (candidate_total - baseline_total) / len(rows)
    case_limit = -Fraction(str(policy["maximum_case_drop"]))
    regressed = [
        {"row_id": row["row_id"], "reward_delta": float(after - before)}
        for row, before, after in zip(rows, baseline, candidate, strict=True)
        if after - before < case_limit
    ]
    if regressed:
        reasons.append("maximum_case_reward_drop_exceeded")
    if mean_delta < -Fraction(str(policy["maximum_mean_drop"])):
        reasons.append("maximum_mean_reward_drop_exceeded")
    return {
        "baseline_mean": float(baseline_total / len(rows)),
        "candidate_mean": float(candidate_total / len(rows)),
        "mean_delta": float(mean_delta),
        "case_regressions": regressed,
    }


def replay_gym_calibration(
    plan: dict, artifact: dict, supplied: Any, excluded: CalibrationCohortExclusions
) -> dict:
    pins = plan["calibration"]
    checks = required_gym_semantic_checks(artifact)
    staged = isinstance(pins, list)
    if staged:
        targets = {pin["qualification_fingerprint"]: pin for pin in pins}
    else:
        targets = {
            check: {"check_id": check, "qualification_fingerprint": fingerprint}
            for check, fingerprint in pins.items()
        }
    sources = _object(supplied, set(targets))
    if checks.keys() != {
        target["check_id"] for target in targets.values() if "stage" not in target
    }:
        raise ArtifactError("gym_calibration_semantic_coverage_mismatch")
    policy = plan["judgment_policy"]
    result = {}
    for key, target in targets.items():
        check, stage = target["check_id"], target.get("stage")
        if stage is not None:
            if check not in checks:
                raise ArtifactError("gym_calibration_requires_required_semantic_check")
            require_gym_calibration_stage(checks[check], stage)
        source = sources[key]
        if (
            not isinstance(source, dict)
            or source.get("schema") != SOURCE_QUALIFICATION_SCHEMA
            or source.get("fingerprint") != target["qualification_fingerprint"]
        ):
            raise ArtifactError("gym_calibration_qualification_pin_mismatch")
        receipt = verify_judge_calibration(source)
        fit = source["fit"]
        expected = gym_calibration_instrument(
            policy["binding_fingerprint"], policy["view"], check, stage
        )
        if (
            fit["plan"]["instrument"] != expected
            or fit["threshold"] != 0.5
            or fit["plan"]["policy"]["thresholds"] != [0.5]
        ):
            raise ArtifactError("gym_calibration_instrument_or_threshold_mismatch")
        _check_release_overlap(source, "heldout", excluded)
        result[key] = {
            "fingerprint": receipt["fingerprint"],
            "decision": receipt["decision"],
            **({"check_id": check} if staged else {}),
            **({"stage": stage} if stage is not None else {}),
        }
    return result


def _compare(
    plan: dict,
    request: dict,
    runner: GymEpisodeRunner,
    system_verifier: Path | None,
    judgment_deadline: float,
) -> dict:
    fields = (
        {"sources", "plan"}
        if "plan" in request
        else {
            "sources",
            "record",
            "expected_plan_fingerprint",
        }
    )
    policy = plan.get("judgment_policy")
    if "calibration" in plan:
        fields.add("calibration")
    _object(request, fields | ({"judgments"} if policy is not None else set()))
    judgments = None
    if policy is not None:
        if system_verifier is None:
            raise ArtifactError("gym_release_system_verifier_required")
        judgments = read_gym_judgments(
            request["judgments"], {case["row_id"] for case in plan["cases"]}
        )
    sources = _object(request["sources"], set(_ARMS))
    baseline, candidate = (_read_arm(plan, sources[arm], arm) for arm in _ARMS)
    rows = []
    for case in plan["cases"]:
        row = case["row_id"]
        before, after = baseline[row], candidate[row]
        instrument = _case_instrument(before["plan"])
        if encode_episode(instrument) != encode_episode(
            _case_instrument(after["plan"])
        ):
            raise ArtifactError("gym_release_case_instrument_mismatch")
        for episode in (before, after):
            if runner.verify(episode)["decision"] == "infrastructure_error":
                raise ArtifactError("gym_release_episode_incomplete")
        if encode_episode(before["opening"]) != encode_episode(after["opening"]):
            raise ArtifactError("gym_release_opening_mismatch")
        rows.append(
            {
                "row_id": row,
                "instrument_fingerprint": _hash(instrument),
                "baseline": _project(before),
                "candidate": _project(after),
                "required_regressions": _regressed_checks(before, after),
            }
        )
        if judgments is not None:
            receipts = {}
            for arm, episode in zip(_ARMS, (before, after), strict=True):
                projected = prepare_gym_judge_case(
                    {
                        "record": episode,
                        "expected_fingerprint": case[arm + "_fingerprint"],
                        "view": policy["view"],
                    }
                )
                receipt = replay_gym_judge_case(
                    projected,
                    judgments[arm][row],
                    artifact_pin=case[arm + "_judgment_fingerprint"],
                    binding_pin=policy["binding_fingerprint"],
                    system_verifier=system_verifier,
                    timeout=judgment_deadline - monotonic(),
                )
                receipts[arm] = {
                    "case_id": projected["case"]["caseId"],
                    "artifact_fingerprint": receipt["artifact_fingerprint"],
                    "verification_fingerprint": receipt["fingerprint"],
                    "decision": receipt["decision"],
                }
            rows[-1]["judgments"] = receipts

    baseline_passes = sum(row["baseline"]["decision"] == "pass" for row in rows)
    candidate_passes = sum(row["candidate"]["decision"] == "pass" for row in rows)
    baseline_rate = baseline_passes / len(rows) * 100
    candidate_rate = candidate_passes / len(rows) * 100
    delta = (candidate_passes - baseline_passes) / len(rows) * 100
    reasons = []
    if candidate_rate < plan["absolute_threshold"]:
        reasons.append("absolute_threshold_failed")
    if delta < -plan["maximum_regression"]:
        reasons.append("maximum_regression_exceeded")
    if any(row["required_regressions"] for row in rows):
        reasons.append("required_check_regression")
    if judgments is not None:
        if any(
            row["judgments"][arm]["decision"] == "incomplete"
            for row in rows
            for arm in _ARMS
        ):
            reasons.append("gym_judgment_incomplete")
        if any(row["judgments"]["candidate"]["decision"] == "fail" for row in rows):
            reasons.append("candidate_gym_judgment_failed")
    metered = "reward_policy" in plan
    reward = _compare_rewards(rows, plan["reward_policy"], reasons) if metered else None
    calibration = None
    if "calibration" in plan:
        artifact = judgments["baseline"][rows[0]["row_id"]]
        excluded = CalibrationCohortExclusions(
            case_ids=frozenset(
                row["judgments"][arm]["case_id"] for row in rows for arm in _ARMS
            )
            | frozenset(row["row_id"] for row in rows),
            source_fingerprints=frozenset(
                case[arm + suffix]
                for case in plan["cases"]
                for arm in _ARMS
                for suffix in ("_fingerprint", "_judgment_fingerprint")
            ),
        )
        calibration = replay_gym_calibration(
            plan, artifact, request["calibration"], excluded
        )
        if any(item["decision"] != "pass" for item in calibration.values()):
            reasons.append("gym_calibration_gate_failed")
    record = {
        "schema": _RECORD_SCHEMAS[plan["schema"]],
        "plan": plan,
        "plan_fingerprint": _hash(plan),
        "decision": "fail" if reasons else "pass",
        "report": {
            "baseline_passes": baseline_passes,
            "candidate_passes": candidate_passes,
            "baseline_pass_rate": baseline_rate,
            "candidate_pass_rate": candidate_rate,
            "delta": delta,
            "reasons": reasons,
            "cases": rows,
            **({"reward": reward} if metered else {}),
            **({"calibration": calibration} if calibration is not None else {}),
        },
    }
    return {**record, "fingerprint": _hash(record)}


def read_gym_comparison_request(value: Any) -> dict:
    # The graph verifier receives the original member order from the JS archive.
    request = parse_artifact(
        encode_episode(value, max_depth=GYM_EVIDENCE_DEPTH, sort_keys=False),
        GYM_RELEASE_BYTES,
    )
    if not isinstance(request, dict):
        raise ArtifactError("invalid_gym_fields")
    return request


def compare_gym_release(
    value: Any,
    runner: GymEpisodeRunner,
    *,
    system_verifier: Path | None = None,
    judgment_deadline: float | None = None,
) -> dict:
    deadline = (
        monotonic() + SYSTEM_REPLAY_TIMEOUT
        if judgment_deadline is None
        else judgment_deadline
    )
    request = read_gym_comparison_request(value)
    return _compare(
        _read_release_plan(request.get("plan")),
        request,
        runner,
        system_verifier,
        deadline,
    )


def verify_gym_release(
    value: Any,
    runner: GymEpisodeRunner,
    *,
    system_verifier: Path | None = None,
    judgment_deadline: float | None = None,
) -> dict:
    deadline = (
        monotonic() + SYSTEM_REPLAY_TIMEOUT
        if judgment_deadline is None
        else judgment_deadline
    )
    request = read_gym_comparison_request(value)
    record = _object(
        request.get("record"),
        {"schema", "plan", "plan_fingerprint", "decision", "report", "fingerprint"},
    )
    plan = _read_release_plan(record["plan"])
    if record["schema"] != _RECORD_SCHEMAS[plan["schema"]]:
        raise ArtifactError("unsupported_gym_release_record")
    pin = _hash(plan)
    if (
        record["plan_fingerprint"] != pin
        or request.get("expected_plan_fingerprint") != pin
    ):
        raise ArtifactError("gym_release_plan_pin_mismatch")
    replayed = _compare(plan, request, runner, system_verifier, deadline)
    if encode_episode(record) != encode_episode(replayed):
        raise ArtifactError("gym_release_replay_mismatch")
    return {
        "verified": True,
        "plan_fingerprint": pin,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }
