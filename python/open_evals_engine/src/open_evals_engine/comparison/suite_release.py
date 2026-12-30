"""Verify a pinned engine suite and identify its retained calibration exclusions."""

from __future__ import annotations

from typing import Any

from ..artifacts import ArtifactError
from ..calibration.judge_score_review import judge_score_review_fingerprints
from ..calibration.paired import CalibrationCohortExclusions
from ..judge_scores import judge_score_source_fingerprints
from ..suites import verify_source_suite, verify_suite
from .release import _PIN, _exact, _identity


def replay_engine_suite(
    value: Any, target: str, expected: str
) -> tuple[dict, CalibrationCohortExclusions]:
    fields = {"record", "expected_plan_fingerprint"}
    has_sources = isinstance(value, dict) and "sources" in value
    if has_sources:
        fields.add("sources")
    source = _exact(value, fields | {"expected_record_fingerprint"})
    if source["expected_plan_fingerprint"] != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    record = source["record"]
    pin = _identity(source["expected_record_fingerprint"], _PIN)
    if not isinstance(record, dict) or record.get("fingerprint") != pin:
        raise ArtifactError("release_evidence_engine_suite_record_pin_mismatch")
    verification = {key: source[key] for key in fields}
    verified = (verify_source_suite if has_sources else verify_suite)(verification)
    if record["plan"]["suite_id"] != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")

    case_ids: set[str] = set()
    evidence_fingerprints: set[str] = set()
    source_fingerprints = {
        result["source_fingerprint"]
        for agent in record["agents"]
        for result in agent["datasets"]
    }
    source_fingerprints.add(verified["fingerprint"])
    for agent in record["plan"]["agents"]:
        for dataset in agent["datasets"]:
            if not has_sources:
                matrix = dataset
            elif dataset["kind"] == "matrix":
                matrix = dataset["plan"]
            else:
                collection = source["sources"][dataset["fingerprint"]]
                matrix = collection["report"]["plan"]
                if dataset["kind"] == "judge-scores":
                    archive = collection["archive"]
                    source_fingerprints.update(
                        judge_score_source_fingerprints(collection["report"], archive)
                    )
                    evidence_fingerprints.update(
                        judge_score_review_fingerprints(archive["request"])
                    )
                else:
                    source_fingerprints.add(matrix["source_sha256"])
            if has_sources and dataset["kind"] == "openai-evals":
                case_ids.update(matrix["rows"])
            else:
                case_ids.update(row["row_id"] for row in matrix["rows"])

    return {
        "source_fingerprint": verified["fingerprint"],
        "decision": "pass" if verified["decision"] == "pass" else "fail",
    }, CalibrationCohortExclusions(
        frozenset(case_ids),
        frozenset(source_fingerprints),
        frozenset(evidence_fingerprints),
    )
