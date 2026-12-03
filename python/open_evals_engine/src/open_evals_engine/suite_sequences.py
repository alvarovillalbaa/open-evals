"""Run ordered suite gates and replay the exact prefix that was reached."""

from __future__ import annotations

import json
from collections.abc import Callable
from hashlib import sha256
from typing import Any

from . import __version__
from .artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
)
from .contracts.sequencing import sequence_phases, should_continue_after_phase
from .promptfoo import (
    _components,
    _matched_rows,
    import_promptfoo,
    promptfoo_case_fingerprint,
    read_promptfoo_collection_manifest,
)
from .suites import (
    PLAN_SCHEMA as NATIVE_SUITE,
    POLICY_PLAN_SCHEMA as POLICY_NATIVE_SUITE,
    POLICY_SOURCE_PLAN_SCHEMA as POLICY_MIXED_SUITE,
    SOURCE_PLAN_SCHEMA as MIXED_SUITE,
    _MAX_MEASUREMENTS,
    _bounded,
    _exact,
    _native_dataset,
    _read_agent,
    _read_suite_header,
    _suite_pin,
    _validate_agent_datasets,
    execute_source_suite,
    execute_suite,
)

PLAN_SCHEMA = "open-evals-suite-sequence-plan-v1"
RECORD_SCHEMA = "open-evals-suite-sequence-run-v1"
COLLECTION_PLAN_SCHEMA = "open-evals-suite-sequence-plan-v2"
COLLECTION_RECORD_SCHEMA = "open-evals-suite-sequence-schedule-v1"
EXECUTION_RECEIPT_SUITE = "open-evals-execution-receipt-suite-v1"
RUN_BYTES = RECORD_BYTES
RECEIPT_BYTES = RECORD_BYTES + 1024
VERIFY_BYTES = 2 * RECORD_BYTES
_MAX_PHASES = 8
_MAX_RECEIPTS = 32


def _encode_execution_evidence(value: dict[str, Any]) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def project_execution_receipt(
    *,
    run_id: str,
    plan_fingerprint: str,
    status: str,
    archive: dict[str, Any] | None,
    encode: Callable[[dict[str, Any]], bytes] = _encode_execution_evidence,
) -> dict[str, str]:
    """Project an authorized host archive into a staged suite receipt."""
    _identifier(run_id)
    _suite_pin(plan_fingerprint)
    decision = "hard_fail"
    if archive is None:
        evidence = {
            "evaluation_run_id": run_id,
            "plan_fingerprint": plan_fingerprint,
            "status": _identifier(status),
        }
    else:
        if (
            not isinstance(archive, dict)
            or archive.get("schema") != "evaluation_run_result"
            or type(archive.get("schema_version")) is not int
            or archive["schema_version"] != 1
            or archive.get("evaluation_run_id") != run_id
            or archive.get("plan_fingerprint") != plan_fingerprint
        ):
            raise ArtifactError("suite_sequence_archive_identity_mismatch")
        evidence = archive
        final, agent, ci = [
            archive.get(name) or {} for name in ("final_report", "agent_gate", "ci_gate")
        ]
        if not all(isinstance(report, dict) for report in (final, agent, ci)):
            raise ArtifactError("invalid_suite_sequence_archive_gates")
        decisions = [report.get("final_decision") for report in (final, agent, ci)]
        if (
            archive.get("status") == "passed"
            and decisions == ["pass", "pass", "pass"]
            and final.get("review_required") is False
            and archive.get("unrun_row_ids") == []
            and archive.get("executed_row_ids")
            and agent.get("passed") is True
            and ci.get("passed") is True
        ):
            decision = "pass"
        elif "soft_fail" in decisions and all(
            mark in ("pass", "soft_fail") for mark in decisions
        ):
            decision = "soft_fail"
    try:
        evidence_sha256 = sha256(encode(evidence)).hexdigest()
    except (ValueError, TypeError, RecursionError) as error:
        raise ArtifactError("invalid_suite_sequence_archive_evidence") from error
    return {
        "plan_fingerprint": plan_fingerprint,
        "evidence_sha256": evidence_sha256,
        "decision": decision,
    }


def prepare_execution_receipt(value: Any) -> dict[str, str]:
    request = _exact(
        value,
        {"run_id", "plan_fingerprint", "status", "archive", "expected_evidence_sha256"},
    )
    expected = _suite_pin(request["expected_evidence_sha256"])
    receipt = project_execution_receipt(
        run_id=request["run_id"],
        plan_fingerprint=request["plan_fingerprint"],
        status=request["status"],
        archive=request["archive"],
    )
    if receipt["evidence_sha256"] != expected:
        raise ArtifactError("suite_sequence_archive_evidence_mismatch")
    return receipt


def _read_receipt_suite(value: Any) -> dict[str, str]:
    suite = _exact(value, {"schema", "suite_id", "runs"})
    runs = suite["runs"]
    if not isinstance(runs, dict) or not 1 <= len(runs) <= _MAX_RECEIPTS:
        raise ArtifactError("suite_sequence_receipt_count_outside_limits")
    return {_identifier(run): _suite_pin(pin) for run, pin in runs.items()}


def _receipt_suite(suite: dict, received: Any) -> tuple[dict, dict]:
    runs = _read_receipt_suite(suite)
    receipts = _exact(received, set(runs))
    decisions, evidence = set(), {}
    for run_id, value in receipts.items():
        receipt = _exact(value, {"plan_fingerprint", "evidence_sha256", "decision"})
        if receipt["plan_fingerprint"] != runs[run_id]:
            raise ArtifactError("suite_sequence_receipt_plan_mismatch")
        decision = receipt["decision"]
        if decision not in ("pass", "soft_fail", "hard_fail"):
            raise ArtifactError("invalid_suite_sequence_receipt_decision")
        decisions.add(decision)
        evidence[run_id] = _suite_pin(receipt["evidence_sha256"])
    if len(set(evidence.values())) != len(receipts):
        raise ArtifactError("duplicate_suite_sequence_receipt")
    body = {
        "plan_fingerprint": _fingerprint(suite),
        "decision": next(
            mark for mark in ("hard_fail", "soft_fail", "pass") if mark in decisions
        ),
        "gates": {"execution_receipts": receipts},
    }
    return {**body, "fingerprint": _fingerprint(body)}, evidence


def _collections(suite: Any) -> dict[str, dict[str, Any]]:
    collections = {}
    plan, _, _, _ = _read_suite_header(suite, suite["schema"])
    agents = set()
    measurements = 0
    for raw in plan["agents"]:
        agent = _read_agent(raw)
        if agent["id"] in agents:
            raise ArtifactError("duplicate_suite_agent_identity")
        agents.add(agent["id"])
        batches = []
        for dataset in agent["datasets"]:
            if isinstance(dataset, dict) and dataset.get("kind") == "matrix":
                batch = _native_dataset(
                    _exact(dataset, {"kind", "plan"})["plan"], wrapped=True
                )
                batches.append((batch.plan, batch.instrument))
                measurements += batch.measurements
            else:
                identifier, matrix = _read_collection(dataset, collections)
                collections[identifier] = dataset
                batches.append((matrix, dataset["instrument_sha256"]))
                measurements += sum(len(row["evaluators"]) for row in matrix["rows"])
        _validate_agent_datasets(agent["id"], batches)
    if not collections or measurements > _MAX_MEASUREMENTS:
        raise ArtifactError("suite_size_outside_limits")
    return collections


def _read_collection(value: Any, existing: dict) -> tuple[str, dict]:
    declared = _exact(
        value, {"kind", "collection_id", "instrument_sha256", "manifest", "expected"}
    )
    if declared["kind"] != "promptfoo":
        raise ArtifactError("unsupported_suite_dataset_source")
    identifier = _identifier(declared["collection_id"])
    if identifier in existing:
        raise ArtifactError("duplicate_suite_sequence_collection")
    _suite_pin(declared["instrument_sha256"])
    manifest = declared["manifest"]
    rows = read_promptfoo_collection_manifest(manifest)
    expected = _exact(
        declared["expected"], {"version", "config_sha256", "runtime_sha256", "cases"}
    )
    if (
        not isinstance(expected["version"], str)
        or not 1 <= len(expected["version"]) <= 128
    ):
        raise ArtifactError("invalid_suite_sequence_collection_version")
    for key in ("config_sha256", "runtime_sha256"):
        _suite_pin(expected[key])
    for digest in _exact(expected["cases"], set(rows)).values():
        _suite_pin(digest)
    return identifier, manifest


def _bind_collection(declared: dict[str, Any], value: Any) -> tuple[dict, dict, str]:
    source = _exact(value, {"export", "expected_export_fingerprint"})
    pin = _suite_pin(source["expected_export_fingerprint"])
    export = source["export"]
    if not isinstance(export, dict) or _fingerprint(export) != pin:
        raise ArtifactError("suite_sequence_expected_export_mismatch")
    expected = declared["expected"]
    metadata, config, runtime = (
        export.get(key) for key in ("metadata", "config", "runtimeOptions")
    )
    if (
        not isinstance(metadata, dict)
        or metadata.get("promptfooVersion") != expected["version"]
        or not isinstance(config, dict)
        or _fingerprint(
            {key: val for key, val in config.items() if key != "outputPath"}
        )
        != expected["config_sha256"]
        or not isinstance(runtime, dict)
        or _fingerprint(runtime) != expected["runtime_sha256"]
    ):
        raise ArtifactError("suite_sequence_collection_instrument_mismatch")
    plan = declared["manifest"]
    rows = {row["row_id"]: row["evaluators"] for row in plan["rows"]}
    matched = _matched_rows(plan, export, rows)
    cases = {key: promptfoo_case_fingerprint(row) for key, row in matched.items()}
    if cases != expected["cases"]:
        raise ArtifactError("suite_sequence_collection_cases_mismatch")
    for key, row in matched.items():
        components = _components(row, rows[key])
        if not components:
            continue
        assertions = row["testCase"].get("assert")
        if not isinstance(assertions, list):
            raise ArtifactError("suite_sequence_collection_assertions_mismatch")
        planned = {encode_artifact(assertion) for assertion in assertions}
        if any(
            encode_artifact(entry["assertion"]) not in planned
            for entry in components.values()
        ):
            raise ArtifactError("suite_sequence_collection_assertions_mismatch")
    report = import_promptfoo(
        {"plan": {**plan, "source_sha256": pin}, "export": export}
    )
    return (
        {
            "kind": "promptfoo",
            "fingerprint": report["fingerprint"],
            "plan_fingerprint": report["plan_fingerprint"],
            "instrument_sha256": declared["instrument_sha256"],
        },
        {"report": report, "export": export},
        pin,
    )


def _collected_suite(
    suite: dict,
    supplied: Any,
    seen_exports: set[str],
    seen_evaluations: set[str],
) -> tuple[dict, dict]:
    collections = _collections(suite)
    supplied = _exact(supplied, set(collections))
    descriptors, archives, fingerprints = {}, {}, {}
    for identifier, declared in collections.items():
        descriptor, archive, pin = _bind_collection(declared, supplied[identifier])
        evaluation = archive["export"].get("evalId")
        if not isinstance(evaluation, str) or not 1 <= len(evaluation) <= 256:
            raise ArtifactError("invalid_suite_source_execution_identity")
        if pin in seen_exports or evaluation in seen_evaluations:
            raise ArtifactError("duplicate_suite_sequence_collection_export")
        seen_exports.add(pin)
        seen_evaluations.add(evaluation)
        descriptors[identifier] = descriptor
        archives[descriptor["fingerprint"]] = archive
        fingerprints[identifier] = pin
    agents = [
        {
            **agent,
            "datasets": [
                descriptors[item["collection_id"]]
                if item["kind"] == "promptfoo"
                else item
                for item in agent["datasets"]
            ],
        }
        for agent in suite["agents"]
    ]
    return execute_source_suite(
        {"plan": {**suite, "agents": agents}, "sources": archives}
    ), fingerprints


def prepare_suite_sequence(value: Any) -> dict[str, Any]:
    plan = _exact(
        json.loads(_bounded(value, PLAN_BYTES)),
        {"schema", "sequence_id", "strategy", "phases"},
    )
    if plan["schema"] not in (PLAN_SCHEMA, COLLECTION_PLAN_SCHEMA) or plan[
        "strategy"
    ] not in ("smart", "ordered"):
        raise ArtifactError("unsupported_suite_sequence_plan")
    _identifier(plan["sequence_id"])
    phases = plan["phases"]
    if not isinstance(phases, list) or not 1 <= len(phases) <= _MAX_PHASES:
        raise ArtifactError("suite_sequence_size_outside_limits")
    identities = []
    collection_ids: set[str] = set()
    receipt_ids: set[str] = set()
    collection_plan = plan["schema"] == COLLECTION_PLAN_SCHEMA
    schemas = (NATIVE_SUITE, MIXED_SUITE, POLICY_NATIVE_SUITE, POLICY_MIXED_SUITE)
    if collection_plan:
        schemas += (EXECUTION_RECEIPT_SUITE,)
    for raw in phases:
        phase = _exact(raw, {"id", "suite"})
        identities.append(_identifier(phase["id"]))
        suite = phase["suite"]
        if not isinstance(suite, dict) or suite.get("schema") not in schemas:
            raise ArtifactError("unsupported_suite_sequence_phase")
        _identifier(suite.get("suite_id"))
        if collection_plan and suite["schema"] in (MIXED_SUITE, POLICY_MIXED_SUITE):
            declared = _collections(suite)
            if collection_ids.intersection(declared):
                raise ArtifactError("duplicate_suite_sequence_collection")
            collection_ids.update(declared)
        if suite["schema"] == EXECUTION_RECEIPT_SUITE:
            runs = _read_receipt_suite(suite)
            if receipt_ids.intersection(runs):
                raise ArtifactError("duplicate_suite_sequence_execution_id")
            receipt_ids.update(runs)
    if len(set(identities)) != len(identities):
        raise ArtifactError("duplicate_suite_sequence_phase")
    if plan["strategy"] == "smart" and identities != [
        phase.name for phase in sequence_phases("smart")
    ]:
        raise ArtifactError("invalid_smart_suite_sequence_order")
    return {"plan": plan, "plan_fingerprint": _fingerprint(plan)}


def _execute(
    plan: Any, pin: Any, sources: Any, *, schedule: bool = False
) -> dict[str, Any]:
    prepared = prepare_suite_sequence(plan)
    if prepared["plan"]["schema"] != (
        COLLECTION_PLAN_SCHEMA if schedule else PLAN_SCHEMA
    ):
        raise ArtifactError("unsupported_suite_sequence_plan")
    if prepared["plan_fingerprint"] != pin:
        raise ArtifactError("suite_sequence_expected_plan_mismatch")
    phases = prepared["plan"]["phases"]
    external_phases = {
        phase["id"]
        for phase in phases
        if phase["suite"]["schema"] in (MIXED_SUITE, POLICY_MIXED_SUITE, EXECUTION_RECEIPT_SUITE)
    }
    if not isinstance(sources, dict) or not sources.keys() <= external_phases:
        raise ArtifactError("unexpected_suite_sequence_source")

    decision = "pass"
    stopped_after = None
    next_phase = None
    reports = []
    seen_exports: set[str] = set()
    seen_evaluations: set[str] = set()
    seen_receipts: set[str] = set()
    consumed = set()
    for phase in phases:
        phase_id, suite = phase["id"], phase["suite"]
        identity = {"id": phase_id, "suite_id": suite["suite_id"]}
        if stopped_after is not None:
            reports.append({**identity, "state": "skipped"})
            continue
        if next_phase is not None:
            reports.append({**identity, "state": "pending"})
            continue
        evidence = {}
        if phase_id in external_phases:
            if phase_id not in sources:
                if not schedule:
                    raise ArtifactError("missing_suite_sequence_source")
                next_phase = phase_id
                reports.append({**identity, "state": "awaiting_sources"})
                continue
            if schedule:
                if suite["schema"] == EXECUTION_RECEIPT_SUITE:
                    result, fingerprints = _receipt_suite(suite, sources[phase_id])
                    if seen_receipts.intersection(fingerprints.values()):
                        raise ArtifactError("duplicate_suite_sequence_receipt")
                    seen_receipts.update(fingerprints.values())
                else:
                    result, fingerprints = _collected_suite(
                        suite, sources[phase_id], seen_exports, seen_evaluations
                    )
                evidence = {"source_fingerprints": fingerprints}
                consumed.add(phase_id)
            else:
                result = execute_source_suite(
                    {"plan": suite, "sources": sources[phase_id]}
                )
        else:
            result = execute_suite(suite)
        decision = result["decision"]
        reports.append(
            {
                **identity,
                "state": "completed",
                "suite_fingerprint": result["fingerprint"],
                "suite_plan_fingerprint": result["plan_fingerprint"],
                "decision": decision,
                "gates": result["gates"],
                **evidence,
            }
        )
        if not should_continue_after_phase({"ci_gate": {"final_decision": decision}}):
            stopped_after = phase_id

    if schedule and consumed != sources.keys():
        raise ArtifactError("suite_sequence_source_for_unreached_phase")
    body = {
        "schema": COLLECTION_RECORD_SCHEMA if schedule else RECORD_SCHEMA,
        "engine_version": __version__,
        **prepared,
        "phases": reports,
        "stopped_after": stopped_after,
        "decision": None if next_phase is not None else decision,
        **({"next_phase": next_phase} if schedule else {}),
    }
    record = {**body, "fingerprint": _fingerprint(body)}
    _bounded(record, RECORD_BYTES - 1024)
    return record


def execute_suite_sequence(value: Any) -> dict[str, Any]:
    return _run_request(value, schedule=False)


def schedule_suite_sequence(value: Any) -> dict[str, Any]:
    return _run_request(value, schedule=True)


def _run_request(value: Any, *, schedule: bool) -> dict[str, Any]:
    required = {"plan", "plan_fingerprint"}
    request = _fields(value, required, required | {"sources"})
    _bounded(request, RUN_BYTES)
    return _execute(
        request["plan"],
        request["plan_fingerprint"],
        request.get("sources", {}),
        schedule=schedule,
    )


def verify_suite_sequence(value: Any) -> dict[str, Any]:
    required = {"record", "expected_plan_fingerprint"}
    request = _fields(value, required, required | {"sources"})
    _bounded(request, VERIFY_BYTES)
    record = request["record"]
    if not isinstance(record, dict) or record.get("schema") not in (
        RECORD_SCHEMA,
        COLLECTION_RECORD_SCHEMA,
    ):
        raise ArtifactError("unsupported_suite_sequence_record")
    pin = request["expected_plan_fingerprint"]
    if pin != record.get("plan_fingerprint"):
        raise ArtifactError("suite_sequence_expected_plan_mismatch")
    schedule = record["schema"] == COLLECTION_RECORD_SCHEMA
    replayed = _execute(
        record.get("plan"), pin, request.get("sources", {}), schedule=schedule
    )
    if encode_artifact(record) != encode_artifact(replayed):
        raise ArtifactError("suite_sequence_record_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
        **({"next_phase": replayed["next_phase"]} if schedule else {}),
    }
