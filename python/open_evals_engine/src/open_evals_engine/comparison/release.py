"""Replay a release comparison from authorized, paired run measurements."""

from __future__ import annotations

import re
from collections.abc import Callable
from hashlib import sha256
from typing import Any

from ..artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    encode_artifact,
    execute_plan,
    validate_json,
    verify_record,
)
from ..bfcl_agentic_gym import bfcl_agentic_gym_matrix
from ..calibration.judge_score_review import judge_score_review_fingerprints
from ..calibration.paired import CalibrationCohortExclusions, check_pair_suite
from ..gym_episode import GymEpisodeRunner, read_gym_agent_pin
from ..judge_scores import judge_score_source_fingerprints, verify_judge_scores
from ..openai_evals_archive import openai_evals_release_protocol, verify_openai_evals
from ..promptfoo import VERIFY_BYTES, promptfoo_release_protocol, verify_promptfoo
from ..repository_behavior import read_repository_pair
from ..repository_staging import (
    read_repository_execution_proof,
    wheel_bound_instrument_checksum,
)
from .flips import ComparisonKey, FlipMatrix, Measurement, build_flip_matrix
from .paired_statistics import compile_paired_statistics, evaluate_paired_statistics
from .release_slices import compile_release_slices, evaluate_release_slices

PLAN_SCHEMA = "open-evals-release-comparison-plan-v1"
RELEASE_ROW_LIMIT = 4096
RECORD_SCHEMA = "open-evals-release-comparison-v1"
PROJECTION_SCHEMA = "open-evals-release-projection-v1"
PROMPTFOO_PROJECTION_SCHEMA = "open-evals-promptfoo-release-projection-v1"
OPENAI_EVALS_PROJECTION_SCHEMA = "open-evals-openai-archive-release-projection-v1"
JUDGE_SCORE_PROJECTION_SCHEMA = "open-evals-judge-score-release-projection-v1"
PROJECTION_BYTES = VERIFY_BYTES + 4096
SOURCE_PLAN_SCHEMA = "open-evals-release-source-plan-v1"
SOURCE_RECORD_SCHEMA = "open-evals-release-source-comparison-v1"
CALIBRATED_SOURCE_PLAN_SCHEMA = "open-evals-release-source-plan-v2"
CALIBRATED_SOURCE_RECORD_SCHEMA = "open-evals-release-source-comparison-v2"
SLICED_SOURCE_PLAN_SCHEMA = "open-evals-release-source-plan-v3"
SLICED_SOURCE_RECORD_SCHEMA = "open-evals-release-source-comparison-v3"
REPOSITORY_SOURCE_PLAN_SCHEMA = "open-evals-release-source-plan-v4"
REPOSITORY_SOURCE_RECORD_SCHEMA = "open-evals-release-source-comparison-v4"
STAGED_SOURCE_PLAN_SCHEMA = "open-evals-release-source-plan-v5"
STAGED_SOURCE_RECORD_SCHEMA = "open-evals-release-source-comparison-v5"
STAGED_PROJECTED_PLAN_SCHEMA = "open-evals-release-source-plan-v6"
STAGED_PROJECTED_RECORD_SCHEMA = "open-evals-release-source-comparison-v6"
PRIVATE_CALIBRATED_PLAN_SCHEMA = "open-evals-release-source-plan-v7"
PRIVATE_CALIBRATED_RECORD_SCHEMA = "open-evals-release-source-comparison-v7"
PROJECTED_SOURCE_PLAN_BYTES = 2 * PLAN_BYTES
SOURCE_COMPARE_BYTES = 2 * VERIFY_BYTES + 4096
SOURCE_VERIFY_BYTES = SOURCE_COMPARE_BYTES + RECORD_BYTES
BFCL_AGENTIC_GYM_SOURCE = "bfcl-agentic-gym"
JUDGE_SCORE_SOURCE = "judge-scores"
_ARMS = ("baseline", "candidate")
_COMPARISON_FIELDS = {"schema", "absolute_threshold", "maximum_regression", *_ARMS}
_PIN = re.compile(r"[0-9a-f]{64}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
_RUN_FIELDS = {
    "run_id",
    "target",
    "behavior_checksum",
    "result_checksum",
    "protocol_checksum",
    "instrument_commit",
    "instrument_checksum",
    "status",
    "ci_passed",
    "score",
    "executed_row_ids",
    "rows",
}
_ORIGIN_FIELDS = {
    "run_id",
    "behavior_checksum",
    "instrument_commit",
    "instrument_checksum",
}


def _exact(value: Any, fields: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != fields:
        raise ArtifactError("invalid_release_fields")
    return value


def _identity(value: Any, match: re.Pattern[str] = _ID) -> str:
    if not isinstance(value, str) or not match.fullmatch(value):
        raise ArtifactError("invalid_release_identity")
    return value


def _score(value: Any) -> float:
    if type(value) not in (int, float) or not 0 <= value <= 100:
        raise ArtifactError("invalid_release_score")
    return float(value)


def _digest(value: Any) -> str:
    return sha256(encode_artifact(value)).hexdigest()


def _statistics_policy(plan: dict) -> dict[str, Any]:
    if "paired_statistics" not in plan:
        return {}
    return {
        "paired_statistics": compile_paired_statistics(
            plan["paired_statistics"], maximum_pairs=RELEASE_ROW_LIMIT
        )
    }


def _read_comparison_plan(value: Any) -> dict[str, Any]:
    fields = _COMPARISON_FIELDS
    if isinstance(value, dict) and "paired_statistics" in value:
        fields = fields | {"paired_statistics"}
    return _exact(value, fields)


def _read_run(value: Any) -> dict[str, Any]:
    run = _exact(value, _RUN_FIELDS)
    for key in ("run_id", "target", "instrument_commit"):
        _identity(run[key])
    for key in (
        "behavior_checksum",
        "result_checksum",
        "protocol_checksum",
        "instrument_checksum",
    ):
        _identity(run[key], _PIN)
    if (
        run["status"] not in ("passed", "soft_failed", "failed")
        or type(run["ci_passed"]) is not bool
    ):
        raise ArtifactError("invalid_release_status")
    rows = run["rows"]
    executed = run["executed_row_ids"]
    if (
        not isinstance(rows, list)
        or not isinstance(executed, list)
        or not 1 <= len(rows) == len(executed) <= RELEASE_ROW_LIMIT
    ):
        raise ArtifactError("invalid_release_rows")
    by_id = {}
    for raw in rows:
        row = _exact(raw, {"row_id", "score", "passed", "critical"})
        row_id = _identity(row["row_id"])
        if (
            row_id in by_id
            or type(row["passed"]) is not bool
            or type(row["critical"]) is not bool
        ):
            raise ArtifactError("invalid_release_row_verdict")
        by_id[row_id] = {**row, "score": _score(row["score"])}
    if sorted(_identity(row_id) for row_id in executed) != sorted(by_id):
        raise ArtifactError("release_rows_do_not_match_manifest")
    return {
        **run,
        "executed_row_ids": sorted(by_id),
        "score": _score(run["score"]),
        "rows": [by_id[row_id] for row_id in sorted(by_id)],
    }


def _measurements(run: dict[str, Any]) -> list[Measurement]:
    return [
        Measurement(
            ComparisonKey(row["row_id"], run["protocol_checksum"]),
            row["passed"],
            row["score"],
            row["critical"],
        )
        for row in run["rows"]
    ]


def summarize_paired_release(
    matrix: FlipMatrix,
    *,
    baseline_score: float,
    candidate_score: float,
    candidate_gate_passed: bool,
    absolute_threshold: float,
    maximum_regression: float,
    paired_statistics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Apply the release verdict to a host-authorized, fully paired matrix."""
    if (
        not matrix.paired
        or matrix.unpaired_baseline
        or matrix.unpaired_candidate
        or matrix.indeterminate
    ):
        raise ArtifactError("release_rows_not_comparable")
    before, after = _score(baseline_score), _score(candidate_score)
    threshold, regression = _score(absolute_threshold), _score(maximum_regression)
    if type(candidate_gate_passed) is not bool:
        raise ArtifactError("invalid_release_status")
    delta = after - before
    reasons = []
    if not candidate_gate_passed:
        reasons.append("candidate_gate_failed")
    if after < threshold:
        reasons.append("absolute_threshold_failed")
    if delta < -regression:
        reasons.append("maximum_regression_exceeded")
    if matrix.critical_regressions:
        reasons.append("critical_row_regression")
    statistical_report = {}
    if paired_statistics is not None:
        policy = compile_paired_statistics(
            paired_statistics, maximum_pairs=RELEASE_ROW_LIMIT
        )
        report, statistical_reasons = evaluate_paired_statistics(matrix, policy)
        statistical_report["paired_statistics"] = report
        reasons.extend(statistical_reasons)
    return {
        "baseline_score": before,
        "candidate_score": after,
        "score_delta": delta,
        "absolute_threshold": threshold,
        "maximum_regression": regression,
        "passed": not reasons,
        "reasons": reasons,
        "regression_count": matrix.regression,
        "improvement_count": matrix.improvement,
        "pass_to_fail_rate": matrix.pass_to_fail_rate,
        "fail_to_pass_rate": matrix.fail_to_pass_rate,
        "paired_rows": matrix.paired,
        "critical_regressions": matrix.critical_regressions,
        **statistical_report,
    }


def compare_release_runs(value: Any) -> dict[str, Any]:
    """Check matched runs and return a sealed comparison with aggregate results."""
    plan = _read_comparison_plan(value)
    if plan["schema"] != PLAN_SCHEMA:
        raise ArtifactError("unsupported_release_plan")
    threshold = _score(plan["absolute_threshold"])
    regression = _score(plan["maximum_regression"])
    before, after = _read_run(plan["baseline"]), _read_run(plan["candidate"])
    if any(before[key] == after[key] for key in ("run_id", "behavior_checksum")):
        raise ArtifactError("release_requires_distinct_run_and_behavior")
    if any(
        before[key] != after[key]
        for key in (
            "target",
            "protocol_checksum",
            "instrument_commit",
            "instrument_checksum",
        )
    ):
        raise ArtifactError("release_instrument_or_protocol_mismatch")
    if before["executed_row_ids"] != after["executed_row_ids"]:
        raise ArtifactError("release_rows_not_comparable")
    matrix = build_flip_matrix(_measurements(before), _measurements(after))
    statistics = _statistics_policy(plan)
    report = {
        "schema": "evaluation_comparison",
        "schema_version": 1,
        "baseline_run_id": before["run_id"],
        "candidate_run_id": after["run_id"],
        "target_slug": after["target"],
        **summarize_paired_release(
            matrix,
            baseline_score=before["score"],
            candidate_score=after["score"],
            candidate_gate_passed=after["status"] == "passed" and after["ci_passed"],
            absolute_threshold=threshold,
            maximum_regression=regression,
            **statistics,
        ),
        "baseline_result_checksum": before["result_checksum"],
        "candidate_result_checksum": after["result_checksum"],
        "instrument_commit": before["instrument_commit"],
        "instrument_checksum": before["instrument_checksum"],
    }
    record = {
        "schema": RECORD_SCHEMA,
        "plan": {
            **plan,
            "baseline": before,
            "candidate": after,
            "absolute_threshold": threshold,
            "maximum_regression": regression,
            **statistics,
        },
        "report": report,
        "decision": "pass" if report["passed"] else "fail",
    }
    if len(encode_artifact(record["plan"])) > PLAN_BYTES:
        raise ArtifactError("release_plan_too_large")
    return {**record, "fingerprint": _digest(record)}


def verify_release_comparison(value: Any) -> dict[str, Any]:
    record = _exact(value, {"schema", "plan", "report", "decision", "fingerprint"})
    if record["schema"] != RECORD_SCHEMA:
        raise ArtifactError("unsupported_release_record")
    replayed = compare_release_runs(record["plan"])
    if encode_artifact(replayed) != encode_artifact(record):
        raise ArtifactError("release_comparison_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def _bounded_source_artifact(value: Any, limit: int) -> bytes:
    try:
        validate_json(value)
        data = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_release_source_text") from exc
    if len(data) > limit:
        raise ArtifactError("release_source_artifact_too_large")
    return data


def _read_source_pin(arm: Any, *, allow_projection: bool) -> dict:
    required = {"kind", "run_id", "behavior_checksum", "result_fingerprint"}
    kind = arm.get("kind") if isinstance(arm, dict) else None
    if kind in ("promptfoo", "openai-evals"):
        required.add("plan_fingerprint")
        if kind == "openai-evals":
            required.add("observation_fields")
    elif kind == JUDGE_SCORE_SOURCE:
        required.update({"plan_fingerprint", "archive_sha256"})
    elif kind == "projection" and allow_projection:
        required.add("projection_fingerprint")
    elif kind not in ("engine", BFCL_AGENTIC_GYM_SOURCE):
        raise ArtifactError("unsupported_release_source_kind")
    return _exact(arm, required)


def _project_source_arm(
    plan: dict,
    arm: Any,
    source: Any,
    load_gym_runner: Callable[[], GymEpisodeRunner] | None,
) -> dict:
    pin = _read_source_pin(
        arm,
        allow_projection=plan["schema"]
        in (
            CALIBRATED_SOURCE_PLAN_SCHEMA,
            SLICED_SOURCE_PLAN_SCHEMA,
            STAGED_PROJECTED_PLAN_SCHEMA,
            PRIVATE_CALIBRATED_PLAN_SCHEMA,
        )
        or (plan["schema"] == SOURCE_PLAN_SCHEMA and "paired_statistics" in plan),
    )
    kind = pin["kind"]
    result_fingerprint = _identity(pin["result_fingerprint"], _PIN)
    request = {
        "target": plan["target"],
        "origin": {
            "run_id": _identity(pin["run_id"]),
            "behavior_checksum": _identity(pin["behavior_checksum"], _PIN),
            "instrument_commit": plan["instrument_commit"],
            "instrument_checksum": plan["instrument_checksum"],
        },
    }
    if kind == "projection":
        expected = _identity(pin["projection_fingerprint"], _PIN)
        if (
            not isinstance(source, dict)
            or _digest(source) != expected
            or source.get("target") != plan["target"]
            or source.get("result_checksum") != result_fingerprint
            or any(source.get(key) != value for key, value in request["origin"].items())
        ):
            raise ArtifactError("release_projection_pin_mismatch")
        return source
    if kind == JUDGE_SCORE_SOURCE:
        source = _exact(source, {"report", "archive"})
        record = source["report"]
        request.update(
            schema=JUDGE_SCORE_PROJECTION_SCHEMA,
            source={
                **source,
                "expected_fingerprint": result_fingerprint,
                "expected_plan_fingerprint": pin["plan_fingerprint"],
                "expected_archive_sha256": pin["archive_sha256"],
            },
        )
    elif kind in ("promptfoo", "openai-evals"):
        is_openai = kind == "openai-evals"
        source = _exact(source, {"report", "archive" if is_openai else "export"})
        record = source["report"]
        request.update(
            schema=OPENAI_EVALS_PROJECTION_SCHEMA
            if is_openai
            else PROMPTFOO_PROJECTION_SCHEMA,
            source={
                **source,
                "expected_plan_fingerprint": _identity(pin["plan_fingerprint"], _PIN),
            },
        )
        if is_openai:
            request["observation_fields"] = pin["observation_fields"]
    else:
        if kind == BFCL_AGENTIC_GYM_SOURCE:
            if load_gym_runner is None:
                raise ArtifactError("release_source_gym_registry_required")
            agent = read_gym_agent_pin(
                source.get("agent") if isinstance(source, dict) else None
            )
            if agent["fingerprint"] != request["origin"]["behavior_checksum"]:
                raise ArtifactError("release_source_gym_behavior_pin_mismatch")
            record = execute_plan(bfcl_agentic_gym_matrix(source, load_gym_runner()))
        else:
            record = source
        request.update(schema=PROJECTION_SCHEMA, record=record)
    if not isinstance(record, dict) or record.get("fingerprint") != result_fingerprint:
        raise ArtifactError("release_source_result_pin_mismatch")
    return project_release_run(
        request, openai_instrument_sha256=plan.get("openai_instrument_sha256")
    )


def _projected_source_pin(source: dict) -> dict[str, Any]:
    return {
        "kind": "projection",
        "run_id": source["run_id"],
        "behavior_checksum": source["behavior_checksum"],
        "result_fingerprint": source["result_checksum"],
        "projection_fingerprint": _digest(source),
    }


def prepare_projected_release_sources(value: Any) -> dict[str, Any]:
    """Bind authorized row projections and any approved release policy."""
    _bounded_source_artifact(value, PROJECTED_SOURCE_PLAN_BYTES)
    request = _fields(
        value,
        {"comparison_plan"},
        {"comparison_plan", "calibration_plan_fingerprint", "slices"},
    )
    sliced = "slices" in request
    calibrated = "calibration_plan_fingerprint" in request
    comparison = _read_comparison_plan(request["comparison_plan"])
    if comparison["schema"] != PLAN_SCHEMA:
        raise ArtifactError("unsupported_release_plan")
    _bounded_source_artifact(comparison, PLAN_BYTES)
    statistics = _statistics_policy(comparison)
    if not (sliced or calibrated or statistics):
        raise ArtifactError("release_projection_requires_calibration_or_slices")
    sources = {side: _read_run(comparison[side]) for side in _ARMS}
    candidate = sources["candidate"]
    plan = {
        "schema": SLICED_SOURCE_PLAN_SCHEMA
        if sliced
        else CALIBRATED_SOURCE_PLAN_SCHEMA
        if calibrated
        else SOURCE_PLAN_SCHEMA,
        "target": candidate["target"],
        "instrument_commit": candidate["instrument_commit"],
        "instrument_checksum": candidate["instrument_checksum"],
        "absolute_threshold": _score(comparison["absolute_threshold"]),
        "maximum_regression": _score(comparison["maximum_regression"]),
        **{side: _projected_source_pin(source) for side, source in sources.items()},
        **statistics,
    }
    if calibrated:
        plan["calibration_plan_fingerprint"] = _identity(
            request["calibration_plan_fingerprint"], _PIN
        )
    if sliced:
        if sources["baseline"]["executed_row_ids"] != candidate["executed_row_ids"]:
            raise ArtifactError("release_rows_not_comparable")
        plan["slices"] = compile_release_slices(
            request["slices"], candidate["executed_row_ids"]
        )
        _bounded_source_artifact(plan, PLAN_BYTES)
    return {"plan": plan, "plan_fingerprint": _digest(plan), "sources": sources}


def _repository_pair(value: Any, expected: Any) -> dict:
    pair = read_repository_pair(value, expected)
    if pair["status"] != "ready":
        raise ArtifactError("repository_pair_behavior_unchanged")
    return pair


def _repository_source_pin(value: Any, *, allow_projection: bool = False) -> dict:
    pin = _read_source_pin(value, allow_projection=allow_projection)
    if pin["kind"] == BFCL_AGENTIC_GYM_SOURCE:
        raise ArtifactError("unsupported_repository_release_source_kind")
    _identity(pin["run_id"])
    _identity(pin["result_fingerprint"], _PIN)
    if pin["kind"] == "projection":
        _identity(pin["projection_fingerprint"], _PIN)
    elif pin["kind"] != "engine":
        _identity(pin["plan_fingerprint"], _PIN)
    if pin["kind"] == JUDGE_SCORE_SOURCE:
        _identity(pin["archive_sha256"], _PIN)
    return pin


def _check_repository_projection_kinds(arms: dict, *, projected: bool) -> None:
    if projected and any(arms[side]["kind"] != "projection" for side in _ARMS):
        raise ArtifactError("repository_release_projection_arms_must_match")


def _read_calibration_cohort(value: Any) -> dict:
    witness = _exact(value, {"evidence_sha256", "case_tokens"})
    _identity(witness["evidence_sha256"], _PIN)
    cohorts = witness["case_tokens"]
    if not isinstance(cohorts, dict) or not 1 <= len(cohorts) <= 128:
        raise ArtifactError("invalid_private_calibration_cohort")
    for evaluator, tokens in cohorts.items():
        _identity(evaluator)
        if not isinstance(tokens, list) or not tokens:
            raise ArtifactError("invalid_private_calibration_cohort")
        if tokens != sorted({_identity(token, _PIN) for token in tokens}):
            raise ArtifactError("invalid_private_calibration_cohort")
    return witness


def _verify_repository_openai_instrument(plan: dict) -> None:
    kinds = {plan[side]["kind"] for side in _ARMS}
    if "openai-evals" in kinds:
        if kinds != {"openai-evals"}:
            raise ArtifactError("repository_release_openai_arms_must_match")
        if "openai_instrument_sha256" not in plan:
            raise ArtifactError("repository_release_openai_instrument_required")
        _identity(plan["openai_instrument_sha256"], _PIN)
    elif "openai_instrument_sha256" in plan:
        raise ArtifactError("repository_release_unexpected_openai_instrument")


def _repository_staged_instrument(pair: dict, arms: dict, value: Any) -> str:
    evidence = _exact(value, {"engine_pin_sha256", *_ARMS})
    pin_checksum = _identity(evidence["engine_pin_sha256"], _PIN)
    instruments = []
    for side in _ARMS:
        scope, pins, receipt = read_repository_execution_proof(evidence[side])
        if (
            not scope.require_wheel_receipt
            or scope.target != pair["target"]
            or scope.behavior_sources != tuple(pair["behavior_sources"])
            or scope.instrument_sources != tuple(pair["instrument_sources"])
        ):
            raise ArtifactError("repository_release_staged_scope_mismatch")
        expected_pins = {
            "evaluation_execution_id": arms[side]["run_id"],
            "behavior_commit": pair[side]["commit"],
            "behavior_checksum": pair[side]["behavior_checksum"],
            "instrument_commit": pair["candidate"]["commit"],
        }
        execution = _exact(
            receipt["execution"],
            {
                *expected_pins,
                "mode",
                "instrument_checksum",
                "engine_source_sha256",
                "engine_wheel_sha256",
            },
        )
        if (
            pins != expected_pins
            or arms[side]["behavior_checksum"] != pins["behavior_checksum"]
            or any(execution[key] != expected for key, expected in pins.items())
            or execution["mode"] != "registered_behavior_overlay"
        ):
            raise ArtifactError("repository_release_staged_execution_mismatch")
        engine_source = _identity(execution["engine_source_sha256"], _PIN)
        engine_wheel = _identity(execution["engine_wheel_sha256"], _PIN)
        bound_checksum = wheel_bound_instrument_checksum(
            pair["instrument_checksum"], pin_checksum, engine_source
        )
        if execution["instrument_checksum"] != bound_checksum:
            raise ArtifactError("repository_release_instrument_mismatch")
        instruments.append((bound_checksum, engine_wheel))
    if instruments[0] != instruments[1]:
        raise ArtifactError("repository_release_instrument_mismatch")
    return instruments[0][0]


def _repository_git_arm(pair: dict, side: str, value: Any) -> dict:
    receipt = _exact(
        value, {"source", "behavior_commit", "instrument_commit", "instrument_checksum"}
    )
    pin = _repository_source_pin(receipt["source"])
    if (
        pin["behavior_checksum"] != pair[side]["behavior_checksum"]
        or receipt["behavior_commit"] != pair[side]["commit"]
    ):
        raise ArtifactError("repository_release_behavior_mismatch")
    if (
        receipt["instrument_commit"] != pair["candidate"]["commit"]
        or receipt["instrument_checksum"] != pair["instrument_checksum"]
    ):
        raise ArtifactError("repository_release_instrument_mismatch")
    return pin


def prepare_repository_release_sources(value: Any) -> dict[str, Any]:
    """Seal the Git pair, authorized run pins and any required release checks."""
    _bounded_source_artifact(value, PLAN_BYTES)
    required = {
        "pair",
        "expected_pair_fingerprint",
        "absolute_threshold",
        "maximum_regression",
        *_ARMS,
    }
    request = _fields(
        value,
        required,
        required
        | {
            "calibration_plan_fingerprint",
            "calibration_cohort",
            "slices",
            "openai_instrument_sha256",
            "staged_execution",
            "paired_statistics",
        },
    )
    pair = _repository_pair(request["pair"], request["expected_pair_fingerprint"])
    staged = "staged_execution" in request
    schema = REPOSITORY_SOURCE_PLAN_SCHEMA
    if staged:
        arms = {
            side: _repository_source_pin(request[side], allow_projection=True)
            for side in _ARMS
        }
        projected = any(arms[side]["kind"] == "projection" for side in _ARMS)
        _check_repository_projection_kinds(arms, projected=projected)
        schema = (
            STAGED_PROJECTED_PLAN_SCHEMA if projected else STAGED_SOURCE_PLAN_SCHEMA
        )
        instrument_checksum = _repository_staged_instrument(
            pair, arms, request["staged_execution"]
        )
    else:
        projected = False
        arms = {side: _repository_git_arm(pair, side, request[side]) for side in _ARMS}
        instrument_checksum = pair["instrument_checksum"]
    if projected and "calibration_plan_fingerprint" in request:
        if "calibration_cohort" not in request:
            raise ArtifactError("private_calibration_cohort_required")
        schema = PRIVATE_CALIBRATED_PLAN_SCHEMA
    elif "calibration_cohort" in request:
        raise ArtifactError("unexpected_private_calibration_cohort")
    if arms["baseline"]["run_id"] == arms["candidate"]["run_id"]:
        raise ArtifactError("release_requires_distinct_run_and_behavior")
    plan = {
        "schema": schema,
        "repository_pair": pair,
        "target": pair["target"],
        "instrument_commit": pair["candidate"]["commit"],
        "instrument_checksum": instrument_checksum,
        "absolute_threshold": _score(request["absolute_threshold"]),
        "maximum_regression": _score(request["maximum_regression"]),
        **arms,
        **_statistics_policy(request),
    }
    if staged:
        plan["staged_execution"] = request["staged_execution"]
    if schema == PRIVATE_CALIBRATED_PLAN_SCHEMA:
        plan["calibration_cohort"] = _read_calibration_cohort(
            request["calibration_cohort"]
        )
    if "openai_instrument_sha256" in request:
        plan["openai_instrument_sha256"] = request["openai_instrument_sha256"]
    _verify_repository_openai_instrument(plan)
    if "calibration_plan_fingerprint" in request:
        plan["calibration_plan_fingerprint"] = _identity(
            request["calibration_plan_fingerprint"], _PIN
        )
    if "slices" in request:
        catalog = _exact(request["slices"], {"definitions", "row_attributes"})
        attributes = catalog["row_attributes"]
        if (
            not isinstance(attributes, dict)
            or not 1 <= len(attributes) <= RELEASE_ROW_LIMIT
        ):
            raise ArtifactError("release_slice_attributes_do_not_match_manifest")
        row_ids = sorted(_identity(key) for key in attributes)
        plan["slices"] = compile_release_slices(catalog, row_ids)
        plan["slice_row_ids"] = row_ids
    _bounded_source_artifact(plan, PLAN_BYTES)
    return {
        "plan": plan,
        "plan_fingerprint": _digest(plan),
        "repository_pair_fingerprint": pair["fingerprint"],
    }


def _verify_repository_source_plan(plan: dict) -> None:
    value = plan["repository_pair"]
    pair = _repository_pair(
        value, value.get("fingerprint") if isinstance(value, dict) else None
    )
    if plan["target"] != pair["target"]:
        raise ArtifactError("repository_release_target_mismatch")
    schema = plan["schema"]
    projected = schema in (STAGED_PROJECTED_PLAN_SCHEMA, PRIVATE_CALIBRATED_PLAN_SCHEMA)
    if (
        schema == STAGED_PROJECTED_PLAN_SCHEMA
        and "calibration_plan_fingerprint" in plan
    ):
        raise ArtifactError("private_calibration_cohort_required")
    if schema == PRIVATE_CALIBRATED_PLAN_SCHEMA:
        _read_calibration_cohort(plan["calibration_cohort"])
    arms = {
        side: _repository_source_pin(plan[side], allow_projection=projected)
        for side in _ARMS
    }
    _check_repository_projection_kinds(arms, projected=projected)
    instrument_checksum = (
        _repository_staged_instrument(pair, arms, plan["staged_execution"])
        if projected or schema == STAGED_SOURCE_PLAN_SCHEMA
        else pair["instrument_checksum"]
    )
    if (
        plan["instrument_commit"] != pair["candidate"]["commit"]
        or plan["instrument_checksum"] != instrument_checksum
    ):
        raise ArtifactError("repository_release_instrument_mismatch")
    for side in _ARMS:
        if arms[side]["behavior_checksum"] != pair[side]["behavior_checksum"]:
            raise ArtifactError("repository_release_behavior_mismatch")
    _verify_repository_openai_instrument(plan)


def release_calibration_exclusions(
    record: dict[str, Any], sources: dict[str, Any] | None = None
) -> CalibrationCohortExclusions:
    """Project comparable identities from verified release evidence."""
    comparison = record if sources is None else record["comparison"]
    arms = comparison["plan"]
    pins = {arms[side]["result_checksum"] for side in _ARMS}
    evidence = set()
    if sources is not None:
        for side in _ARMS:
            kind = record["plan"][side]["kind"]
            if kind in ("promptfoo", "openai-evals"):
                pins.add(sources[side]["report"]["plan"]["source_sha256"])
            elif kind == JUDGE_SCORE_SOURCE:
                arm = sources[side]
                pins.update(
                    judge_score_source_fingerprints(arm["report"], arm["archive"])
                )
                evidence.update(
                    judge_score_review_fingerprints(arm["archive"]["request"])
                )
            elif kind == BFCL_AGENTIC_GYM_SOURCE:
                pins.update(
                    case["observed"]["expected_fingerprint"]
                    for case in sources[side]["cases"]
                )
    return CalibrationCohortExclusions(
        case_ids=frozenset(arms["candidate"]["executed_row_ids"]),
        source_fingerprints=frozenset(pins),
        evidence_fingerprints=frozenset(evidence),
    )


def _check_release_calibration(
    plan: dict, source: Any, excluded: CalibrationCohortExclusions
) -> dict:
    expected = _identity(plan["calibration_plan_fingerprint"], _PIN)
    if source is None:
        return {
            "plan_fingerprint": expected,
            "report_fingerprint": None,
            "decision": "missing",
        }
    request = _exact(source, {"plan", "plan_fingerprint", "results"})
    if request["plan_fingerprint"] != expected:
        raise ArtifactError("release_calibration_plan_pin_mismatch")
    report = check_release_calibration_suite(plan, request, excluded)
    if report["target"] != plan["target"]:
        raise ArtifactError("release_calibration_target_mismatch")
    return {
        "plan_fingerprint": expected,
        "report_fingerprint": report["fingerprint"],
        "decision": report["decision"],
    }


def check_release_calibration_suite(
    plan: dict | None, source: dict, excluded: CalibrationCohortExclusions
) -> dict:
    """Replay the approved suite in the same case namespace as a private projection."""
    schema = plan["schema"] if plan is not None else None
    if schema == STAGED_PROJECTED_PLAN_SCHEMA:
        raise ArtifactError("private_calibration_cohort_required")
    if schema != PRIVATE_CALIBRATED_PLAN_SCHEMA:
        return check_pair_suite(source, for_release=True, excluded=excluded)
    witness = _read_calibration_cohort(plan["calibration_cohort"])
    if (
        source["plan_fingerprint"] != plan["calibration_plan_fingerprint"]
        or _digest(source) != witness["evidence_sha256"]
    ):
        raise ArtifactError("private_calibration_evidence_pin_mismatch")
    tokens = witness["case_tokens"]
    if (
        not isinstance(source["results"], dict)
        or tokens.keys() != source["results"].keys()
    ):
        raise ArtifactError("private_calibration_cohort_mismatch")

    def check(name: str, cohort: CalibrationCohortExclusions) -> None:
        if len(tokens[name]) != len(cohort.case_ids):
            raise ArtifactError("private_calibration_cohort_mismatch")
        if excluded.case_ids.intersection(tokens[name]):
            raise ArtifactError("calibration_release_cohort_overlap")

    return check_pair_suite(
        source, for_release=True, excluded=excluded, observe_cohort=check
    )


def _compare_release_sources(
    value: Any, sources: Any, load_gym_runner: Callable[[], GymEpisodeRunner] | None
) -> dict:
    fields = {
        "schema",
        "target",
        "instrument_commit",
        "instrument_checksum",
        "absolute_threshold",
        "maximum_regression",
        *_ARMS,
    }
    schema = value.get("schema") if isinstance(value, dict) else None
    record_schemas = {
        SOURCE_PLAN_SCHEMA: SOURCE_RECORD_SCHEMA,
        CALIBRATED_SOURCE_PLAN_SCHEMA: CALIBRATED_SOURCE_RECORD_SCHEMA,
        SLICED_SOURCE_PLAN_SCHEMA: SLICED_SOURCE_RECORD_SCHEMA,
        REPOSITORY_SOURCE_PLAN_SCHEMA: REPOSITORY_SOURCE_RECORD_SCHEMA,
        STAGED_SOURCE_PLAN_SCHEMA: STAGED_SOURCE_RECORD_SCHEMA,
        STAGED_PROJECTED_PLAN_SCHEMA: STAGED_PROJECTED_RECORD_SCHEMA,
        PRIVATE_CALIBRATED_PLAN_SCHEMA: PRIVATE_CALIBRATED_RECORD_SCHEMA,
    }
    if not isinstance(schema, str) or schema not in record_schemas:
        raise ArtifactError("unsupported_release_source_plan")
    staged = schema in (
        STAGED_SOURCE_PLAN_SCHEMA,
        STAGED_PROJECTED_PLAN_SCHEMA,
        PRIVATE_CALIBRATED_PLAN_SCHEMA,
    )
    repository = staged or schema == REPOSITORY_SOURCE_PLAN_SCHEMA
    sliced = schema == SLICED_SOURCE_PLAN_SCHEMA or (repository and "slices" in value)
    calibrated = schema in (
        CALIBRATED_SOURCE_PLAN_SCHEMA,
        PRIVATE_CALIBRATED_PLAN_SCHEMA,
    ) or ((sliced or repository) and "calibration_plan_fingerprint" in value)
    if repository:
        fields.add("repository_pair")
        if staged:
            fields.add("staged_execution")
        if "openai_instrument_sha256" in value:
            fields.add("openai_instrument_sha256")
        if sliced:
            fields.add("slice_row_ids")
    if calibrated:
        fields.add("calibration_plan_fingerprint")
    if schema == PRIVATE_CALIBRATED_PLAN_SCHEMA:
        fields.add("calibration_cohort")
    if sliced:
        fields.add("slices")
    if "paired_statistics" in value:
        fields.add("paired_statistics")
    plan = _exact(value, fields)
    statistics = _statistics_policy(plan)
    if repository:
        _verify_repository_source_plan(plan)
    _identity(plan["target"])
    _identity(plan["instrument_commit"])
    _identity(plan["instrument_checksum"], _PIN)
    threshold = _score(plan["absolute_threshold"])
    regression = _score(plan["maximum_regression"])
    source_pair = _exact(sources, {*_ARMS, "calibration"} if calibrated else set(_ARMS))
    arms = {
        side: _project_source_arm(plan, plan[side], source_pair[side], load_gym_runner)
        for side in _ARMS
    }
    if all(plan[side]["kind"] == JUDGE_SCORE_SOURCE for side in _ARMS):
        baseline, candidate = (
            judge_score_source_fingerprints(
                source_pair[side]["report"], source_pair[side]["archive"]
            )
            for side in _ARMS
        )
        if baseline & candidate:
            raise ArtifactError("release_judge_score_evidence_reused")
    comparison = compare_release_runs(
        {
            "schema": PLAN_SCHEMA,
            "absolute_threshold": threshold,
            "maximum_regression": regression,
            **arms,
            **statistics,
        }
    )
    result = {
        "schema": record_schemas[schema],
        "plan": plan,
        "plan_fingerprint": _digest(plan),
        "comparison": comparison,
        "decision": comparison["decision"],
    }
    if calibrated:
        calibration = _check_release_calibration(
            plan,
            source_pair["calibration"],
            release_calibration_exclusions(result, source_pair),
        )
        result["calibration"] = calibration
        if calibration["decision"] != "pass":
            result["decision"] = "fail"
    if sliced:
        if repository and plan["slice_row_ids"] != sorted(
            comparison["plan"]["candidate"]["executed_row_ids"]
        ):
            raise ArtifactError("release_slice_attributes_do_not_match_manifest")
        slices = evaluate_release_slices(plan["slices"], comparison["plan"])
        result["slices"] = slices
        if slices["decision"] != "pass":
            result["decision"] = "fail"
    sealed = {**result, "fingerprint": _digest(result)}
    _bounded_source_artifact(sealed, RECORD_BYTES)
    return sealed


def compare_release_sources(
    value: Any, *, load_gym_runner: Callable[[], GymEpisodeRunner] | None = None
) -> dict:
    """Replay both original sources and compare the approved release evidence."""
    _bounded_source_artifact(value, SOURCE_COMPARE_BYTES)
    request = _exact(value, {"plan", "sources"})
    return _compare_release_sources(
        request["plan"], request["sources"], load_gym_runner
    )


def verify_release_sources(
    value: Any, *, load_gym_runner: Callable[[], GymEpisodeRunner] | None = None
) -> dict:
    """Rebuild a saved comparison against the separately retained plan pin."""
    _bounded_source_artifact(value, SOURCE_VERIFY_BYTES)
    request = _exact(value, {"record", "sources", "expected_plan_fingerprint"})
    record = request["record"]
    schema = record.get("schema") if isinstance(record, dict) else None
    if schema not in (
        SOURCE_RECORD_SCHEMA,
        CALIBRATED_SOURCE_RECORD_SCHEMA,
        SLICED_SOURCE_RECORD_SCHEMA,
        REPOSITORY_SOURCE_RECORD_SCHEMA,
        STAGED_SOURCE_RECORD_SCHEMA,
        STAGED_PROJECTED_RECORD_SCHEMA,
        PRIVATE_CALIBRATED_RECORD_SCHEMA,
    ):
        raise ArtifactError("unsupported_release_source_record")
    fields = {
        "schema",
        "plan",
        "plan_fingerprint",
        "comparison",
        "decision",
        "fingerprint",
    }
    if schema in (CALIBRATED_SOURCE_RECORD_SCHEMA, PRIVATE_CALIBRATED_RECORD_SCHEMA):
        fields.add("calibration")
    if schema in (
        SLICED_SOURCE_RECORD_SCHEMA,
        REPOSITORY_SOURCE_RECORD_SCHEMA,
        STAGED_SOURCE_RECORD_SCHEMA,
        STAGED_PROJECTED_RECORD_SCHEMA,
        PRIVATE_CALIBRATED_RECORD_SCHEMA,
    ):
        plan = record.get("plan")
        if schema == SLICED_SOURCE_RECORD_SCHEMA or (
            isinstance(plan, dict) and "slices" in plan
        ):
            fields.add("slices")
        if isinstance(plan, dict) and "calibration_plan_fingerprint" in plan:
            fields.add("calibration")
    record = _exact(record, fields)
    expected = _identity(request["expected_plan_fingerprint"], _PIN)
    if expected != record["plan_fingerprint"] or expected != _digest(record["plan"]):
        raise ArtifactError("release_source_plan_pin_mismatch")
    saved = _bounded_source_artifact(record, RECORD_BYTES)
    replayed = _compare_release_sources(
        record["plan"], request["sources"], load_gym_runner
    )
    if encode_artifact(replayed) != saved:
        raise ArtifactError("release_source_comparison_replay_mismatch")
    return {
        "verified": True,
        "plan_fingerprint": expected,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def project_release_run(
    value: Any, *, openai_instrument_sha256: str | None = None
) -> dict[str, Any]:
    """Project a replayed run into the release gate's evidence contract."""
    schema = value.get("schema") if isinstance(value, dict) else None
    if schema == JUDGE_SCORE_PROJECTION_SCHEMA:
        return _project_judge_score_run(value)
    if schema in (PROMPTFOO_PROJECTION_SCHEMA, OPENAI_EVALS_PROJECTION_SCHEMA):
        is_openai = schema == OPENAI_EVALS_PROJECTION_SCHEMA
        keys = {"schema", "target", "origin", "source"}
        if is_openai:
            keys.add("observation_fields")
        request = _exact(value, keys)
        target = _identity(request["target"])
        origin = _exact(request["origin"], _ORIGIN_FIELDS)
        source = request["source"]
        verification = (
            verify_openai_evals(source) if is_openai else verify_promptfoo(source)
        )
        record = source["report"]
        if record["unusable_metrics"] or record["uncovered_rows"]:
            raise ArtifactError("release_run_has_unusable_evidence")
        plan = record["plan"]
        protocol = {"target": target, "engine_version": record["engine_version"]}
        if is_openai:
            if origin["run_id"] != record["source"]["run_id"]:
                raise ArtifactError("openai_evals_release_run_identity_mismatch")
            expected_instrument = (
                origin["instrument_checksum"]
                if openai_instrument_sha256 is None
                else _identity(openai_instrument_sha256, _PIN)
            )
            if expected_instrument != record["source"]["instrument_sha256"]:
                raise ArtifactError("openai_evals_release_instrument_pin_mismatch")
            if openai_instrument_sha256 is not None:
                protocol["openai_instrument_sha256"] = expected_instrument
            protocol["openai_evals"] = openai_evals_release_protocol(
                plan, source["archive"], request["observation_fields"]
            )
            row_ids = plan["rows"]
        else:
            protocol["promptfoo"] = promptfoo_release_protocol(plan, source["export"])
            row_ids = [row["row_id"] for row in plan["rows"]]
        return _project_gates(
            target=target,
            origin=origin,
            verification=verification,
            protocol=protocol,
            gates=record["gates"],
            row_ids=row_ids,
        )
    request = _exact(value, {"schema", "target", "origin", "record"})
    if request["schema"] != PROJECTION_SCHEMA:
        raise ArtifactError("unsupported_release_projection")
    target = _identity(request["target"])
    origin = _exact(request["origin"], _ORIGIN_FIELDS)
    record = request["record"]
    verification = verify_record(record)
    if record.get("unexecuted_row_ids") or (record.get("batch_progress") or {}).get(
        "stop_reason"
    ):
        raise ArtifactError("release_run_stopped_by_policy")
    if record["unusable_metrics"] or record["uncovered_rows"]:
        raise ArtifactError("release_run_has_unusable_evidence")
    plan = record["plan"]
    # Record observation provenance in the result fingerprint. The protocol
    # covers the instrument, including every declared row-level binding.
    rows = _release_case_inputs(plan["rows"])
    protocol_rows = (
        rows
        if "batch_progress" in record
        else sorted(rows, key=lambda row: row["row_id"])
    )
    protocol = {
        "target": target,
        "engine_version": record["engine_version"],
        "plan": {**plan, "rows": protocol_rows},
    }
    return _project_gates(
        target=target,
        origin=origin,
        verification=verification,
        protocol=protocol,
        gates=record["gates"],
        row_ids=[row["row_id"] for row in record["sample_manifest"]],
    )


def _release_case_inputs(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            key: item
            for key, item in row.items()
            if key not in {"output", "trace", "observation_provenance"}
        }
        for row in rows
    ]


def _project_judge_score_run(value: Any) -> dict[str, Any]:
    request = _exact(value, {"schema", "target", "origin", "source"})
    target = _identity(request["target"])
    origin = _exact(request["origin"], _ORIGIN_FIELDS)
    verification_fields = {"report", "archive", "expected_fingerprint"}
    source = _exact(
        request["source"],
        verification_fields | {"expected_plan_fingerprint", "expected_archive_sha256"},
    )
    verified = verify_judge_scores({key: source[key] for key in verification_fields})
    report, archive = source["report"], source["archive"]
    if report["plan_fingerprint"] != _identity(
        source["expected_plan_fingerprint"], _PIN
    ):
        raise ArtifactError("release_judge_score_plan_pin_mismatch")
    if _digest(archive) != _identity(source["expected_archive_sha256"], _PIN):
        raise ArtifactError("release_judge_score_archive_pin_mismatch")
    if report["unusable_metrics"] or report["uncovered_rows"]:
        raise ArtifactError("release_run_has_unusable_evidence")
    plan = report["plan"]
    cases = _release_case_inputs(
        [entry["case"] for entry in archive["request"]["cases"]]
    )
    protocol = {
        "target": target,
        "engine_version": report["engine_version"],
        "judge_scores": {key: item for key, item in plan.items() if key != "rows"},
        "cases": sorted(cases, key=lambda row: row["row_id"]),
    }
    return _project_gates(
        target=target,
        origin=origin,
        verification=verified,
        protocol=protocol,
        gates=report["gates"],
        row_ids=[row["row_id"] for row in plan["rows"]],
    )


def _project_gates(
    *,
    target: str,
    origin: dict[str, Any],
    verification: dict[str, Any],
    protocol: dict[str, Any],
    gates: dict[str, Any],
    row_ids: list[str],
) -> dict[str, Any]:
    status = {"pass": "passed", "soft_fail": "soft_failed", "hard_fail": "failed"}
    decision = verification["decision"]
    return _read_run(
        {
            **origin,
            "target": target,
            "result_checksum": verification["fingerprint"],
            "protocol_checksum": _digest(protocol),
            "status": status[decision],
            "ci_passed": decision == "pass",
            "score": gates["eval_set"]["score"],
            "executed_row_ids": row_ids,
            "rows": [
                {
                    "row_id": row["row_id"],
                    "score": row["weighted_score"],
                    "passed": row["passed"],
                    "critical": bool(row["critical_failures"]),
                }
                for row in gates["rows"]["rows"]
            ],
        }
    )
