"""Project independently pinned repository execution evidence for release decisions."""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
from hmac import digest
from secrets import token_bytes
from typing import Any

from ..artifacts import PLAN_BYTES, ArtifactError, _fields, encode_artifact
from ..calibration.paired import CalibrationCohortExclusions, check_pair_suite
from .flips import ComparisonKey, Measurement, build_flip_matrix
from .paired_statistics import compile_paired_statistics
from .release import (
    _ID,
    _PIN,
    PLAN_SCHEMA,
    RELEASE_ROW_LIMIT,
    _digest,
    _projected_source_pin,
    prepare_repository_release_sources,
    summarize_paired_release,
)


@dataclass(frozen=True)
class RepositoryRunEvidence:
    """One run's authorized result and independently resolved execution pins.

    The protocol must bind the dataset, sampling, instrument configuration,
    and all evaluation boundaries held fixed across the two runs.
    """

    run_id: str
    target: str
    behavior_commit: str
    behavior_checksum: str
    result_checksum: str
    execution_status: str
    evaluator_name: str
    protocol: dict[str, Any]
    result: dict[str, Any]


class EvaluationComparisonError(ValueError):
    """Evidence is incomplete or measures a different instrument."""


def _number(value: Any) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
    ):
        raise EvaluationComparisonError("Evaluation score must be finite")
    if not 0 <= value <= 100:
        raise EvaluationComparisonError("Evaluation scores must use the 0–100 scale")
    return float(value)


def _measurements(result: dict[str, Any], *, evaluator: str) -> list[Measurement]:
    rows = (result.get("row_gate_summary") or {}).get("rows") or []
    ids = [str(row.get("row_id") or "") for row in rows]
    executed = result.get("executed_row_ids") or []
    if (
        not ids
        or any(not item for item in ids)
        or len(ids) != len(set(ids))
        or set(ids) != set(executed)
        or len(ids) != len(executed)
    ):
        raise EvaluationComparisonError(
            "Row evidence must match every executed row exactly"
        )
    measurements = []
    for row in rows:
        passed = row.get("passed")
        if not isinstance(passed, bool):
            raise EvaluationComparisonError(
                "Inconclusive row cannot influence a release gate"
            )
        measurements.append(
            Measurement(
                key=ComparisonKey(str(row["row_id"]), evaluator_name=evaluator),
                passed=passed,
                score=_number(row.get("weighted_score")),
                critical=bool(row.get("critical_failures")),
            )
        )
    return measurements


def _check_pair(
    *,
    baseline: RepositoryRunEvidence,
    candidate: RepositoryRunEvidence,
    instrument_commit: str | None,
) -> str:
    if (
        baseline.run_id == candidate.run_id
        or baseline.behavior_checksum == candidate.behavior_checksum
    ):
        raise EvaluationComparisonError(
            "Comparison requires different behavior identities"
        )
    if (
        baseline.protocol != candidate.protocol
        or baseline.target != candidate.target
        or baseline.evaluator_name != candidate.evaluator_name
    ):
        raise EvaluationComparisonError(
            "Candidate and baseline do not share exact dataset, selection, and evaluator pins"
        )
    if (
        baseline.execution_status != "succeeded"
        or candidate.execution_status != "succeeded"
    ):
        raise EvaluationComparisonError(
            "Both evaluation executions must have succeeded"
        )
    receipts = []
    for execution in (baseline, candidate):
        result = execution.result
        if result.get("evaluation_run_id") != execution.run_id:
            raise EvaluationComparisonError("Result belongs to another evaluation")
        receipt = result.get("repository_execution") or {}
        expected = {
            "evaluation_execution_id": execution.run_id,
            "behavior_commit": execution.behavior_commit,
            "behavior_checksum": execution.behavior_checksum,
            "instrument_commit": instrument_commit,
            "mode": "registered_behavior_overlay",
        }
        if (
            not instrument_commit
            or any(receipt.get(key) != value for key, value in expected.items())
            or not receipt.get("instrument_checksum")
        ):
            raise EvaluationComparisonError(
                "Verified repository execution evidence is required"
            )
        if result.get("status") not in {"passed", "soft_failed", "failed"}:
            raise EvaluationComparisonError("Incomplete evaluation cannot be compared")
        receipts.append(receipt)
    if receipts[0]["instrument_checksum"] != receipts[1]["instrument_checksum"]:
        raise EvaluationComparisonError(
            "Evaluator source bytes changed between executions"
        )
    return receipts[0]["instrument_checksum"]


def compare_repository_evidence(
    *,
    baseline: RepositoryRunEvidence,
    candidate: RepositoryRunEvidence,
    instrument_commit: str | None,
    absolute_threshold: float = 85,
    maximum_regression: float = 2,
) -> dict[str, Any]:
    """Apply the existing paired release rule to two host-authorized results."""
    absolute_threshold = _number(absolute_threshold)
    maximum_regression = _number(maximum_regression)
    instrument_checksum = _check_pair(
        baseline=baseline,
        candidate=candidate,
        instrument_commit=instrument_commit,
    )
    before = _measurements(baseline.result, evaluator=baseline.evaluator_name)
    after = _measurements(candidate.result, evaluator=candidate.evaluator_name)
    matrix = build_flip_matrix(before, after)
    baseline_score = _number((baseline.result.get("agent_gate") or {}).get("score"))
    candidate_score = _number((candidate.result.get("agent_gate") or {}).get("score"))
    try:
        metrics = summarize_paired_release(
            matrix,
            baseline_score=baseline_score,
            candidate_score=candidate_score,
            candidate_gate_passed=(
                candidate.result.get("status") == "passed"
                and (candidate.result.get("ci_gate") or {}).get("final_decision")
                == "pass"
            ),
            absolute_threshold=absolute_threshold,
            maximum_regression=maximum_regression,
        )
    except ArtifactError as exc:
        raise EvaluationComparisonError(
            "Evaluation row identities are not comparable"
        ) from exc
    return {
        "schema": "evaluation_comparison",
        "schema_version": 1,
        "baseline_run_id": baseline.run_id,
        "candidate_run_id": candidate.run_id,
        "target_slug": candidate.target,
        **metrics,
        "baseline_result_checksum": baseline.result_checksum,
        "candidate_result_checksum": candidate.result_checksum,
        "instrument_commit": instrument_commit,
        "instrument_checksum": instrument_checksum,
    }


def prepare_repository_comparison(
    *,
    baseline: RepositoryRunEvidence,
    candidate: RepositoryRunEvidence,
    instrument_commit: str | None,
    absolute_threshold: float = 85,
    maximum_regression: float = 2,
    encode: Callable[[dict[str, Any]], bytes] = encode_artifact,
    paired_statistics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Export two verified arms as a replayable plan with per-export opaque row IDs."""
    return _prepare_repository_comparison(
        baseline=baseline,
        candidate=candidate,
        instrument_commit=instrument_commit,
        absolute_threshold=absolute_threshold,
        maximum_regression=maximum_regression,
        encode=encode,
        key=token_bytes(32),
        paired_statistics=paired_statistics,
    )


def _opaque_case_id(key: bytes, row_id: str) -> str:
    return digest(key, row_id.encode("utf-8"), "sha256").hex()


def _prepare_repository_comparison(
    *,
    baseline: RepositoryRunEvidence,
    candidate: RepositoryRunEvidence,
    instrument_commit: str | None,
    absolute_threshold: float,
    maximum_regression: float,
    encode: Callable[[dict[str, Any]], bytes],
    key: bytes,
    paired_statistics: dict[str, Any] | None,
) -> dict[str, Any]:
    instrument_checksum = _check_pair(
        baseline=baseline,
        candidate=candidate,
        instrument_commit=instrument_commit,
    )
    hashes = (
        instrument_checksum,
        baseline.behavior_checksum,
        candidate.behavior_checksum,
        baseline.result_checksum,
        candidate.result_checksum,
    )
    if not all(isinstance(value, str) and _PIN.fullmatch(value) for value in hashes):
        raise EvaluationComparisonError(
            "Open Evals needs SHA-256 run and instrument pins"
        )
    if not all(
        isinstance(value, str) and _ID.fullmatch(value)
        for value in (
            baseline.run_id,
            candidate.run_id,
            candidate.target,
            instrument_commit,
        )
    ):
        raise EvaluationComparisonError(
            "Open Evals needs portable run and instrument IDs"
        )
    before = _measurements(baseline.result, evaluator=baseline.evaluator_name)
    after = _measurements(candidate.result, evaluator=candidate.evaluator_name)
    row_ids = {row.key.row_id for row in before}
    if row_ids != {row.key.row_id for row in after}:
        raise EvaluationComparisonError("Evaluation row identities are not comparable")
    if len(row_ids) > RELEASE_ROW_LIMIT:
        raise EvaluationComparisonError("Open Evals comparison exceeds the row limit")
    protocol_checksum = sha256(encode(baseline.protocol)).hexdigest()
    # Use a different secret for each exported pair. Neither source row IDs
    # nor a reusable key are needed to replay the portable decision.
    opaque_ids = {row_id: _opaque_case_id(key, row_id) for row_id in row_ids}

    def arm(
        execution: RepositoryRunEvidence, measurements: list[Measurement]
    ) -> dict[str, Any]:
        result = execution.result
        return {
            "run_id": execution.run_id,
            "target": execution.target,
            "behavior_checksum": execution.behavior_checksum,
            "result_checksum": execution.result_checksum,
            "instrument_commit": instrument_commit,
            "instrument_checksum": instrument_checksum,
            "protocol_checksum": protocol_checksum,
            "status": result["status"],
            "ci_passed": (result.get("ci_gate") or {}).get("final_decision") == "pass",
            "score": _number((result.get("agent_gate") or {}).get("score")),
            "executed_row_ids": sorted(opaque_ids.values()),
            "rows": sorted(
                (
                    {
                        "row_id": opaque_ids[row.key.row_id],
                        "score": row.score,
                        "passed": row.passed,
                        "critical": row.critical,
                    }
                    for row in measurements
                ),
                key=lambda row: row["row_id"],
            ),
        }

    plan = {
        "schema": PLAN_SCHEMA,
        "absolute_threshold": _number(absolute_threshold),
        "maximum_regression": _number(maximum_regression),
        "baseline": arm(baseline, before),
        "candidate": arm(candidate, after),
    }
    if paired_statistics is not None:
        plan["paired_statistics"] = compile_paired_statistics(
            paired_statistics, maximum_pairs=RELEASE_ROW_LIMIT
        )
    if len(encode(plan)) + 1 > PLAN_BYTES:
        raise EvaluationComparisonError("Open Evals comparison exceeds the byte limit")
    return plan


def _prepare_private_calibration(
    calibration: Any,
    aliases: Any,
    key: bytes,
    candidate: RepositoryRunEvidence,
    baseline: RepositoryRunEvidence,
) -> dict[str, Any]:
    if not isinstance(aliases, dict):
        raise ArtifactError("invalid_private_calibration_case_ids")
    rows = frozenset(candidate.result["executed_row_ids"])
    excluded = CalibrationCohortExclusions(
        rows, frozenset((baseline.result_checksum, candidate.result_checksum))
    )
    case_tokens = {}

    def collect(name: str, cohort: CalibrationCohortExclusions) -> None:
        canonical = aliases.get(name)
        if (
            not isinstance(canonical, dict)
            or canonical.keys() != cohort.case_ids
            or any(not isinstance(row, str) or not row for row in canonical.values())
            or len(set(canonical.values())) != len(canonical)
        ):
            raise ArtifactError("invalid_private_calibration_case_ids")
        if rows.intersection(canonical.values()):
            raise ArtifactError("calibration_release_cohort_overlap")
        case_tokens[name] = sorted(
            _opaque_case_id(key, row) for row in canonical.values()
        )

    suite = check_pair_suite(
        calibration,
        for_release=True,
        excluded=excluded,
        observe_cohort=collect,
        allow_full_pairwise=False,
    )
    if suite["target"] != candidate.target:
        raise ArtifactError("release_calibration_target_mismatch")
    if suite["missing"]:
        raise ArtifactError("private_calibration_evidence_incomplete")
    if aliases.keys() != case_tokens.keys():
        raise ArtifactError("invalid_private_calibration_case_ids")
    return {
        "calibration_plan_fingerprint": suite["plan_fingerprint"],
        "calibration_cohort": {
            "evidence_sha256": _digest(calibration),
            "case_tokens": case_tokens,
        },
    }


def prepare_staged_repository_comparison(
    *,
    baseline: RepositoryRunEvidence,
    candidate: RepositoryRunEvidence,
    instrument_commit: str | None,
    repository_proof: Any,
    absolute_threshold: float = 85,
    maximum_regression: float = 2,
    encode: Callable[[dict[str, Any]], bytes] = encode_artifact,
    paired_statistics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Bind authorized private-result projections to externally retained staging receipts."""
    fields = {"pair", "expected_pair_fingerprint", "staged_execution"}
    private_fields = {"calibration", "calibration_case_ids"}
    proof = _fields(repository_proof, fields, fields | private_fields)
    private = proof.keys() & private_fields
    if private and private != private_fields:
        raise ArtifactError("private_calibration_evidence_incomplete")
    key = token_bytes(32)
    projected = _prepare_repository_comparison(
        baseline=baseline,
        candidate=candidate,
        instrument_commit=instrument_commit,
        absolute_threshold=absolute_threshold,
        maximum_regression=maximum_regression,
        encode=encode,
        key=key,
        paired_statistics=paired_statistics,
    )
    sources = {side: projected[side] for side in ("baseline", "candidate")}
    calibration = (
        _prepare_private_calibration(
            proof["calibration"],
            proof["calibration_case_ids"],
            key,
            candidate,
            baseline,
        )
        if private
        else {}
    )
    request = {
        **{name: proof[name] for name in fields},
        **calibration,
        "absolute_threshold": projected["absolute_threshold"],
        "maximum_regression": projected["maximum_regression"],
        **{side: _projected_source_pin(source) for side, source in sources.items()},
    }
    if paired_statistics is not None:
        request["paired_statistics"] = projected["paired_statistics"]
    prepared = prepare_repository_release_sources(request)
    for side, run in (("baseline", baseline), ("candidate", candidate)):
        if (
            proof["staged_execution"][side]["receipt"]["execution"]
            != run.result["repository_execution"]
            or run.target != prepared["plan"]["target"]
        ):
            raise ArtifactError("repository_release_saved_execution_mismatch")
    if private:
        sources["calibration"] = proof["calibration"]
    return {**prepared, "sources": sources}
