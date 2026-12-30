"""Replay archived system comparisons with the installed system CLI."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ..artifacts import ArtifactError, parse_artifact
from ..calibration.paired import CalibrationCohortExclusions
from ..gym_episode import encode_episode
from ..system_verifier import verify_system_archive
from .release import _ID, _PIN, _digest, _exact, _identity

SYSTEM_OPERATIONS = {
    "harbor": ("harbor-comparison-verify", "expectedComparisonFingerprint"),
    "system": ("release-verify", "expectedPlanFingerprint"),
    "system-study": ("study-release-verify", "expectedPlanFingerprint"),
    "system-suite": ("suite-comparison-verify", "expectedComparisonFingerprint"),
    "scenario-campaign": ("campaign-comparison-verify", "expectedPlanFingerprint"),
    "scenario-study": ("campaign-study-verify", "expectedPlanFingerprint"),
}
QUALIFIED_EXPERIMENT = "qualified-prompt-experiment"
SINGLE_NODE_EXPERIMENT_PLAN = "open-evals-prompt-ab-plan-v3"
CAMPAIGN_EXPERIMENT_PLAN = "open-evals-prompt-ab-plan-v4"
STRUCTURAL_EXPERIMENT_PLAN = "open-evals-prompt-ab-plan-v5"
GRAPH_EXPERIMENTS = {
    CAMPAIGN_EXPERIMENT_PLAN: (
        "campaign",
        "campaignFingerprint",
        "experiment-campaign-verify",
        "open-evals-qualified-prompt-graph-ab-verification-v1",
    ),
    STRUCTURAL_EXPERIMENT_PLAN: (
        "workOrder",
        "workOrderFingerprint",
        "experiment-structural-verify",
        "open-evals-qualified-structural-graph-ab-verification-v1",
    ),
}
PROMPT_EXPERIMENT_KINDS = ("prompt-experiment", QUALIFIED_EXPERIMENT)
SYSTEM_COMPARISON_KINDS = (*SYSTEM_OPERATIONS, *PROMPT_EXPERIMENT_KINDS)
SYSTEM_REPLAY_BYTES = 24 * 1024 * 1024
SCENARIO_REPLAY_BYTES = 26 * 1024 * 1024
SCENARIO_STUDY_REPLAY_BYTES = SCENARIO_REPLAY_BYTES + 4 * 1024 * 1024 + 1024
PROMPT_EXPERIMENT_REPLAY_BYTES = 12 * 1024 * 1024
QUALIFIED_EXPERIMENT_REPLAY_BYTES = 32 * 1024 * 1024
SYSTEM_RELEASE_DEPTH = 50


def _exclusions(kind: str, record: dict) -> CalibrationCohortExclusions:
    plan = record["plan"]
    if kind == "harbor":
        return CalibrationCohortExclusions(
            case_ids=frozenset(case["taskId"] for case in record["report"]["cases"]),
            source_fingerprints=frozenset(
                (
                    record["fingerprint"],
                    record["comparisonFingerprint"],
                    record["workloadFingerprint"],
                    *(
                        pin
                        for arm in ("baseline", "candidate")
                        for pin in (
                            plan[arm]["expectedPlanFingerprint"],
                            plan[arm]["expectedSourceFingerprint"],
                            record[arm]["runFingerprint"],
                        )
                    ),
                )
            ),
        )
    if kind == "system":
        cases = plan["cases"]
        return CalibrationCohortExclusions(
            case_ids=frozenset(case["caseId"] for case in cases),
            source_fingerprints=frozenset(
                case[field]
                for case in cases
                for field in ("baselineFingerprint", "candidateFingerprint")
            ),
        )
    datasets = [
        dataset
        for arm in ("baseline", "candidate")
        for agent in plan[arm]["plan"]["agents"]
        for dataset in agent["datasets"]
    ]
    cases, pins = set(), set()
    for dataset in datasets:
        if dataset.get("kind") == "harbor":
            pins.add(dataset["source_fingerprint"])
        else:
            for case in dataset["cases"]:
                cases.add(case["case_id"])
                pins.add(case["artifact_fingerprint"])
    for dataset in record["report"]["harbor"]:
        cases.update(case["taskId"] for case in dataset["cases"])
    return CalibrationCohortExclusions(frozenset(cases), frozenset(pins))


def _replay_prompt_experiment(
    request: dict,
    record: dict,
    target: str,
    expected: str,
    pin: str,
    executable: Path | None,
    timeout: float,
) -> tuple[dict, CalibrationCohortExclusions]:
    cohort = record.get("cohort")
    plan = cohort.get("plan") if isinstance(cohort, dict) else None
    if not isinstance(plan, dict) or plan.get("fingerprint") != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    if plan.get("definitionId") != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")

    schema = plan.get("schema")
    if isinstance(schema, str) and schema in GRAPH_EXPERIMENTS:
        raise ArtifactError("release_evidence_experiment_qualification_required")
    graph = schema == SINGLE_NODE_EXPERIMENT_PLAN
    outcomes = record.get("outcomes")
    if not isinstance(outcomes, list):
        raise ArtifactError("invalid_release_evidence_experiment_outcomes")
    sources = request.get("sources")
    if graph:
        if not isinstance(sources, list) or len(sources) != len(outcomes):
            raise ArtifactError("release_evidence_experiment_graph_coverage_mismatch")
    elif "sources" in request:
        raise ArtifactError("unexpected_release_evidence_experiment_sources")

    command, payload = "experiment-verify", record
    receipt_fields = {"verified", "fingerprint", "decision"}
    if graph and outcomes:
        design = plan.get("design")
        selection = design.get("outcomeEvidence") if isinstance(design, dict) else None
        if not isinstance(selection, dict):
            raise ArtifactError("invalid_release_evidence_experiment_policy")
        command = "experiment-system-verify"
        payload = {
            "report": record,
            "reportFingerprint": pin,
            "promptNodeId": selection.get("promptNodeId"),
            "criticalCheckIds": selection.get("criticalCheckIds"),
            "sources": sources,
        }
        receipt_fields.add("verifiedGraphOutcomes")
    # Native graph artifacts hash the original input and output field order.
    raw = encode_episode(payload, max_depth=SYSTEM_RELEASE_DEPTH - 2, sort_keys=False)
    if len(raw) > PROMPT_EXPERIMENT_REPLAY_BYTES:
        raise ArtifactError("release_evidence_system_source_too_large")
    verified = _receipt(
        verify_system_archive(executable, timeout, command, raw), 8192, receipt_fields
    )
    decision = verified["decision"]
    if (
        verified["verified"] is not True
        or verified["fingerprint"] != pin
        or decision != record.get("decision")
        or decision not in ("candidate_eligible", "no_winner", "inconclusive")
        or (
            graph
            and outcomes
            and (
                type(verified["verifiedGraphOutcomes"]) is not int
                or verified["verifiedGraphOutcomes"] != len(outcomes)
            )
        )
    ):
        raise OSError("System release verifier returned a mismatched receipt")
    return {
        "source_fingerprint": pin,
        "decision": "pass" if decision == "candidate_eligible" else "fail",
    }, CalibrationCohortExclusions(
        case_ids=frozenset(_identity(item["requestId"], _ID) for item in outcomes)
        if graph
        else frozenset(),
        source_fingerprints=frozenset(
            (
                pin,
                _identity(cohort["fingerprint"], _PIN),
                *(_identity(item["evidenceFingerprint"], _PIN) for item in outcomes),
            )
        ),
    )


def _receipt(raw: bytes, limit: int, fields: set[str]) -> dict:
    try:
        return _exact(parse_artifact(raw, limit), fields)
    except ArtifactError as exc:
        raise OSError("System release verifier returned an invalid receipt") from exc


def _qualified_receipt_cohort(record: dict, receipt: dict) -> tuple[set[str], set[str]]:
    ids = {outcome["requestId"] for outcome in record["outcomes"]}
    pins = {
        receipt["fingerprint"],
        receipt["launchFingerprint"],
        receipt["qualificationFingerprint"],
        receipt["reportFingerprint"],
        receipt["planFingerprint"],
        record["cohort"]["fingerprint"],
        *(outcome["evidenceFingerprint"] for outcome in record["outcomes"]),
    }
    return ids, pins


def _qualified_exclusions(
    preparation: dict, record: dict, receipt: dict
) -> CalibrationCohortExclusions:
    proof = preparation["qualification"]["input"]
    attribution = proof["attribution"]
    ids, pins = _qualified_receipt_cohort(record, receipt)
    pins.add(attribution["expectedReportFingerprint"])
    for split in ("diagnosticCases", "protectedHoldout"):
        for case in attribution["plan"][split]:
            ids.add(case["caseId"])
            pins.add(case["inputFingerprint"])
    for study in (*attribution["studies"].values(), proof["study"]):
        archive = study["record"]
        selected = _exclusions("system", archive)
        ids.update(selected.case_ids)
        pins.update(selected.source_fingerprints)
        pins.add(archive["fingerprint"])
    optimizer = proof["optimizerStudy"]["record"]
    pins.add(optimizer["fingerprint"])
    for arm in optimizer["sources"].values():
        pins.add(arm["fingerprint"])
        for rows in arm["plan"]["datasets"].values():
            ids.update(row["id"] for row in rows)
    return CalibrationCohortExclusions(frozenset(ids), frozenset(pins))


def _qualified_graph_exclusions(
    qualification: dict, record: dict, receipt: dict, lineage_key: str, receipt_key: str
) -> CalibrationCohortExclusions:
    lineage = qualification[lineage_key]
    diagnostic = (
        lineage["diagnostic"]
        if lineage_key == "campaign"
        else lineage["draft"]["diagnostic"]
    )
    ids, pins = _qualified_receipt_cohort(record, receipt)
    ids.update(exposure["requestId"] for exposure in record["cohort"]["exposures"])
    pins.update(
        (
            receipt[receipt_key],
            lineage["expectedPlanFingerprint"],
            diagnostic["expectedPlanFingerprint"],
            diagnostic["expectedReportFingerprint"],
            qualification["expectedPlanFingerprint"],
        )
    )
    for split in ("diagnosticCases", "protectedHoldout"):
        for case in diagnostic["plan"][split]:
            ids.add(case["caseId"])
            pins.add(case["inputFingerprint"])
    pins.update(source["artifact"]["fingerprint"] for source in diagnostic["sources"])

    studies = [qualification["record"]["study"]]
    if lineage_key == "workOrder":
        studies.append(lineage["record"]["study"])
    for round_record in lineage["record"].get("rounds", ()):
        review = round_record["review"]
        pins.update((round_record["fingerprint"], review["fingerprint"]))
        for role in ("generator", "reviewer"):
            if review[role] is not None:
                pins.add(review[role]["fingerprint"])
        execution = round_record["execution"]
        if execution is not None:
            pins.add(execution["fingerprint"])
            studies.extend(item["record"] for item in execution["studies"].values())
    for study in studies:
        cohort = _exclusions("system", study)
        ids.update(cohort.case_ids)
        pins.update(cohort.source_fingerprints)
        pins.add(study["fingerprint"])
        pins.update(case["inputHash"] for case in study["plan"]["cases"])
        pins.update(
            measurement["fingerprint"]
            for measurement in study.get("repeatability", {}).values()
            if measurement is not None
        )
    for raw in qualification.get("calibration", {}).values():
        evidence = json.loads(raw)
        pins.add(evidence["fingerprint"])
        for row in (
            *evidence["fit"]["plan"]["calibration_rows"],
            *evidence["holdout_rows"],
        ):
            ids.add(row["id"])
            pins.add(row["source_sha256"])
    return CalibrationCohortExclusions(frozenset(ids), frozenset(pins))


def _replay_qualified_experiment(
    request: dict,
    record: dict,
    target: str,
    expected: str,
    pin: str,
    executable: Path | None,
    timeout: float,
) -> tuple[dict, CalibrationCohortExclusions]:
    cohort = record.get("cohort")
    plan = cohort.get("plan") if isinstance(cohort, dict) else None
    if not isinstance(plan, dict) or plan.get("definitionId") != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    schema = plan.get("schema")
    graph = GRAPH_EXPERIMENTS.get(schema) if isinstance(schema, str) else None
    outcomes, sources = record.get("outcomes"), request["sources"]
    if (
        (schema != SINGLE_NODE_EXPERIMENT_PLAN and graph is None)
        or not isinstance(outcomes, list)
        or not isinstance(sources, list)
        or len(sources) != len(outcomes)
    ):
        raise ArtifactError("release_evidence_experiment_graph_coverage_mismatch")
    preparation = request["preparation"]
    qualification = (
        preparation.get("qualification") if isinstance(preparation, dict) else None
    )
    if not isinstance(qualification, dict):
        raise ArtifactError("release_evidence_experiment_qualification_required")
    source_pins: dict[str, str] = {}
    if graph:
        lineage_key, receipt_key, command, receipt_schema = graph
        lineage = qualification.get(lineage_key)
        if not isinstance(lineage, dict):
            raise ArtifactError("release_evidence_experiment_qualification_required")
        qualified_pin = _identity(qualification.get("expectedRecordFingerprint"), _PIN)
        source_pins[receipt_key] = _identity(
            lineage.get("expectedRecordFingerprint"), _PIN
        )
    else:
        qualified_pin = _identity(qualification.get("expectedReportFingerprint"), _PIN)
        command = "experiment-qualified-verify"
        receipt_schema = "open-evals-qualified-prompt-ab-verification-v1"
    raw = encode_episode(
        {
            "preparation": preparation,
            "expectedLaunchFingerprint": expected,
            "report": record,
            "reportFingerprint": pin,
            "sources": sources,
        },
        max_depth=SYSTEM_RELEASE_DEPTH - 2,
        sort_keys=False,
    )
    if len(raw) > QUALIFIED_EXPERIMENT_REPLAY_BYTES:
        raise ArtifactError("release_evidence_system_source_too_large")
    receipt_fields = {
        "schema",
        "verified",
        "decision",
        "launchFingerprint",
        "planFingerprint",
        "qualificationFingerprint",
        "reportFingerprint",
        "verifiedGraphOutcomes",
        "fingerprint",
        *source_pins,
    }
    verified = _receipt(
        verify_system_archive(executable, timeout, command, raw),
        8192,
        receipt_fields,
    )
    decision = record.get("decision")
    fingerprint = _digest(
        {key: value for key, value in verified.items() if key != "fingerprint"}
    )
    if verified != {
        "schema": receipt_schema,
        "verified": True,
        "decision": decision,
        "launchFingerprint": expected,
        "planFingerprint": plan.get("fingerprint"),
        "qualificationFingerprint": qualified_pin,
        "reportFingerprint": pin,
        "verifiedGraphOutcomes": len(outcomes),
        **source_pins,
        "fingerprint": fingerprint,
    } or (
        verified["verified"] is not True
        or type(verified["verifiedGraphOutcomes"]) is not int
        or decision not in ("candidate_eligible", "no_winner", "inconclusive")
    ):
        raise OSError(
            "System release verifier returned a mismatched qualification receipt"
        )
    exclusions = (
        _qualified_graph_exclusions(
            qualification, record, verified, lineage_key, receipt_key
        )
        if graph
        else _qualified_exclusions(preparation, record, verified)
    )
    return {
        "source_fingerprint": pin,
        "decision": "pass" if decision == "candidate_eligible" else "fail",
    }, exclusions


def replay_system_comparison(
    value: Any,
    kind: str,
    target: str,
    expected: str,
    *,
    executable: Path | None,
    timeout: float,
) -> tuple[dict, CalibrationCohortExclusions]:
    fields = {
        "record",
        "expected_plan_fingerprint",
        "expected_record_fingerprint",
    }
    experiment = kind in PROMPT_EXPERIMENT_KINDS
    harbor = kind == "harbor"
    scenario_study = kind == "scenario-study"
    scenario = scenario_study or kind == "scenario-campaign"
    if kind == QUALIFIED_EXPERIMENT:
        fields.update(("preparation", "sources"))
    if not scenario_study and (
        not experiment or isinstance(value, dict) and "sources" in value
    ):
        fields.add("sources")
    if not (experiment or harbor) and isinstance(value, dict) and "calibration" in value:
        fields.add("calibration")
    if scenario_study and isinstance(value, dict) and "metric_evidence" in value:
        fields.add("metric_evidence")
    request = _exact(value, fields)
    if request["expected_plan_fingerprint"] != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    record = request["record"]
    pin = _identity(request["expected_record_fingerprint"], _PIN)
    if not isinstance(record, dict) or record.get("fingerprint") != pin:
        raise ArtifactError("release_evidence_system_record_pin_mismatch")
    if kind == QUALIFIED_EXPERIMENT:
        return _replay_qualified_experiment(
            request, record, target, expected, pin, executable, timeout
        )
    if experiment:
        return _replay_prompt_experiment(
            request, record, target, expected, pin, executable, timeout
        )
    if harbor:
        sources = _exact(request["sources"], {"baseline", "candidate"})
        for source in sources.values():
            plan = _exact(source, {"plan", "sources"})["plan"]
            if not isinstance(plan, dict) or plan.get("suite_id") != target:
                raise ArtifactError("release_evidence_comparison_target_mismatch")
    command, plan_field = SYSTEM_OPERATIONS[kind]
    payload = {
        field: request[field]
        for field in ("record", "sources", "calibration")
        if field in request
    }
    payload[plan_field] = expected
    if scenario_study:
        payload.update(expectedTarget=target, expectedRecordFingerprint=pin)
        if "metric_evidence" in request:
            payload["metricEvidence"] = request["metric_evidence"]
    if scenario:
        # Scenario archives also bind the field order in the original journal.
        raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
        maximum = (
            SCENARIO_STUDY_REPLAY_BYTES if scenario_study else SCENARIO_REPLAY_BYTES
        )
    else:
        # Graph artifacts include ordered input and output JSON in their pins.
        raw = encode_episode(
            payload, max_depth=SYSTEM_RELEASE_DEPTH - 2, sort_keys=False
        )
        maximum = SYSTEM_REPLAY_BYTES
    if len(raw) > maximum:
        raise ArtifactError("release_evidence_system_source_too_large")
    receipt_fields = {"verified", "fingerprint", "decision"}
    if kind not in ("harbor", "system-suite"):
        receipt_fields.add("planFingerprint")
    receipt_limit = 8192
    if scenario:
        receipt_fields.update(("caseIds", "sourceFingerprints"))
        receipt_limit = 1024 * 1024
    if scenario_study:
        receipt_fields.add("target")
    verified = _receipt(
        verify_system_archive(executable, timeout, command, raw),
        receipt_limit,
        receipt_fields,
    )
    if (
        verified["verified"] is not True
        or verified["fingerprint"] != pin
        or verified["decision"] != record.get("decision")
        or verified["decision"] not in ("pass", "fail")
        or verified.get("planFingerprint", expected) != expected
    ):
        raise OSError("System release verifier returned a mismatched receipt")
    if kind == "system" and record["plan"]["systemId"] != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    if kind == "system-study" and record["systemId"] != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    if kind == "scenario-campaign" and record["plan"]["target"] != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    if scenario_study and verified["target"] != target:
        raise OSError("Scenario study verifier returned a mismatched target")
    if scenario and not all(
        isinstance(verified[field], list) for field in ("caseIds", "sourceFingerprints")
    ):
        raise OSError("Scenario campaign verifier returned an invalid cohort")
    if scenario:
        exclusions = CalibrationCohortExclusions(
            frozenset(_identity(case, _ID) for case in verified["caseIds"]),
            frozenset(_identity(pin, _PIN) for pin in verified["sourceFingerprints"]),
        )
    elif kind == "system-study":
        study = request["sources"]["study"]
        selected = _exclusions("system", study)
        repeatability_pins = {
            measurement["fingerprint"]
            for measurement in study.get("repeatability", {}).values()
            if measurement is not None
        }
        exclusions = CalibrationCohortExclusions(
            selected.case_ids,
            selected.source_fingerprints | {study["fingerprint"], pin} | repeatability_pins,
        )
    else:
        exclusions = _exclusions(kind, record)
    return {
        "source_fingerprint": pin,
        "decision": verified["decision"],
    }, exclusions
