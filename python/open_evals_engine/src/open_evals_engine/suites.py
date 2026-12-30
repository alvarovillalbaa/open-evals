"""Run and replay deterministic multi-dataset, multi-agent evaluation suites."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import asdict, dataclass, replace
from functools import partial
from typing import Any

from . import __version__
from .aggregation import (
    evaluate_agent_gate,
    evaluate_ci_gate,
    evaluate_evaluator_gate,
    evaluate_run_gate,
)
from .aggregation.thresholds import RISK_PROFILE_TO_GROUP
from .aggregation.suite_policy import (
    Observation,
    compile_suite_policy,
    evaluate_policy_dataset,
    reduce_observations,
)
from .artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _bounded_number,
    _execute_matrix,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    read_matrix_plan,
    validate_json,
)
from .contracts import (
    EvalGateResult,
    EvalSetContract,
    EvalThreshold,
    MetricResult,
    MetricSpec,
)
from .judge_scores import score_spec, verify_judge_scores
from .openai_evals_archive import openai_evals_spec, verify_openai_evals
from .promptfoo import _spec as promptfoo_spec
from .promptfoo import verify_promptfoo

PLAN_SCHEMA = "open-evals-suite-plan-v1"
RECORD_SCHEMA = "open-evals-suite-run-v1"
SOURCE_PLAN_SCHEMA = "open-evals-suite-plan-v2"
SOURCE_RECORD_SCHEMA = "open-evals-suite-run-v2"
POLICY_PLAN_SCHEMA = "open-evals-suite-plan-v3"
POLICY_RECORD_SCHEMA = "open-evals-suite-run-v3"
POLICY_SOURCE_PLAN_SCHEMA = "open-evals-suite-plan-v4"
POLICY_SOURCE_RECORD_SCHEMA = "open-evals-suite-run-v4"
SOURCE_RUN_BYTES = RECORD_BYTES
SOURCE_VERIFY_BYTES = 2 * RECORD_BYTES
_MAX_DATASETS = 16
_MAX_MEASUREMENTS = 4096


@dataclass(frozen=True)
class _Dataset:
    descriptor: dict[str, Any]
    plan: dict[str, Any]
    specs: tuple[MetricSpec, ...]
    measurements: int
    run: Callable[[], dict[str, Any]]
    instrument: str | None = None
    source_fingerprint: str | None = None
    provider_execution_key: tuple[str, ...] | None = None
    source_sha256: str | None = None


def _exact(value: Any, keys: set[str]) -> dict[str, Any]:
    return _fields(value, keys, keys)


def _bounded(value: Any, maximum: int) -> bytes:
    try:
        validate_json(value)
        raw = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(raw) > maximum:
        raise ArtifactError("artifact_too_large")
    return raw


def _native_dataset(value: Any, *, wrapped: bool) -> _Dataset:
    plan, specs, rows = read_matrix_plan(value)
    descriptor = {"kind": "matrix", "plan": plan} if wrapped else plan
    return _Dataset(
        descriptor,
        plan,
        specs,
        len(rows) * len(specs),
        partial(_execute_matrix, plan, specs, rows),
    )


def _suite_pin(value: Any) -> str:
    if (
        not isinstance(value, str)
        or len(value) != 64
        or any(c not in "0123456789abcdef" for c in value)
    ):
        raise ArtifactError("invalid_suite_source_pin")
    return value


def _dataset(value: Any, sources: dict[str, Any] | None) -> _Dataset:
    if sources is None:
        return _native_dataset(value, wrapped=False)
    kind = value.get("kind") if isinstance(value, dict) else None
    if kind == "matrix":
        return _native_dataset(_exact(value, {"kind", "plan"})["plan"], wrapped=True)
    if kind not in ("promptfoo", "openai-evals", "judge-scores"):
        raise ArtifactError("unsupported_suite_dataset_source")
    descriptor = _exact(
        value, {"kind", "fingerprint", "plan_fingerprint", "instrument_sha256"}
    )
    fingerprint = _suite_pin(descriptor["fingerprint"])
    import_pin = _suite_pin(descriptor["plan_fingerprint"])
    instrument = _suite_pin(descriptor["instrument_sha256"])
    if fingerprint not in sources:
        raise ArtifactError("missing_suite_source")
    if kind == "judge-scores":
        source = _exact(sources[fingerprint], {"report", "archive"})
        verified = verify_judge_scores({**source, "expected_fingerprint": fingerprint})
        report = source["report"]
        if import_pin != report["plan_fingerprint"]:
            raise ArtifactError("suite_source_plan_mismatch")
        if instrument != report["plan"]["instrument_sha256"]:
            raise ArtifactError("suite_source_instrument_mismatch")
        execution_key = None
        spec = score_spec
        source_sha256 = report["source_sha256"]
    elif kind == "openai-evals":
        source = _exact(sources[fingerprint], {"report", "archive"})
        verified = verify_openai_evals({**source, "expected_plan_fingerprint": import_pin})
        report = source["report"]
        if instrument != report["source"]["instrument_sha256"]:
            raise ArtifactError("suite_source_instrument_mismatch")
        execution_key = (kind, report["source"]["eval_id"], report["source"]["run_id"])
        spec = openai_evals_spec
        source_sha256 = report["plan"]["source_sha256"]
    else:
        source = _exact(sources[fingerprint], {"report", "export"})
        verified = verify_promptfoo({**source, "expected_plan_fingerprint": import_pin})
        report = source["report"]
        evaluation_id = source["export"].get("evalId")
        if evaluation_id is not None and (
            not isinstance(evaluation_id, str) or not 1 <= len(evaluation_id) <= 256
        ):
            raise ArtifactError("invalid_suite_source_execution_identity")
        execution_key = (kind, evaluation_id) if evaluation_id is not None else None
        spec = promptfoo_spec
        source_sha256 = report["plan"]["source_sha256"]
    if verified["fingerprint"] != fingerprint:
        raise ArtifactError("suite_source_fingerprint_mismatch")
    plan = report["plan"]
    return _Dataset(
        descriptor,
        plan,
        tuple(map(spec, plan["evaluators"])),
        len(report["results"]),
        lambda: report,
        instrument,
        fingerprint,
        execution_key,
        source_sha256,
    )


def _read_agent(value: Any) -> dict[str, Any]:
    agent = _exact(
        value,
        {
            "id",
            "risk_profile",
            "eval_set_threshold",
            "dataset_pass_rate_threshold",
            "datasets",
        },
    )
    _identifier(agent["id"])
    risk = agent["risk_profile"]
    if not isinstance(risk, str) or risk not in RISK_PROFILE_TO_GROUP:
        raise ArtifactError("invalid_suite_risk_profile")
    _bounded_number(agent["dataset_pass_rate_threshold"], 0, 100)
    raw = agent["datasets"]
    if not isinstance(raw, list) or not 1 <= len(raw) <= _MAX_DATASETS:
        raise ArtifactError("suite_size_outside_limits")
    _bounded_number(agent["eval_set_threshold"], 0, 100)
    return agent


def _agent_plan(
    value: Any, ci_threshold: float, sources: dict[str, Any] | None
) -> tuple[dict[str, Any], EvalSetContract, list[_Dataset]]:
    agent = _read_agent(value)
    name, risk = agent["id"], agent["risk_profile"]

    batches = [_dataset(item, sources) for item in agent["datasets"]]
    _validate_agent_datasets(
        name, [(batch.plan, batch.instrument) for batch in batches]
    )
    evaluators = {spec.name: spec for batch in batches for spec in batch.specs}
    contract = EvalSetContract(
        name,
        target_slug=name,
        risk_profile=risk,
        eval_set_threshold=EvalThreshold(
            "eval_set", _bounded_number(agent["eval_set_threshold"], 0, 100)
        ),
        ci_threshold=EvalThreshold("ci", ci_threshold),
        evaluators=tuple(evaluators.values()),
    )
    return (
        {**agent, "datasets": [batch.descriptor for batch in batches]},
        contract,
        batches,
    )


def _validate_agent_datasets(name: str, batches: list[tuple[dict, str | None]]) -> None:
    datasets = set()
    definitions: dict[str, tuple[bytes, str | None]] = {}
    version = next(
        (
            matrix.get("eval_set_version")
            for matrix, instrument in batches
            if instrument is None
        ),
        None,
    )
    for matrix, instrument in batches:
        dataset = matrix["dataset"]
        if dataset in datasets or matrix["eval_set"] != name:
            raise ArtifactError("invalid_suite_dataset_identity")
        if instrument is None and matrix.get("eval_set_version") != version:
            raise ArtifactError("suite_eval_set_versions_do_not_match")
        datasets.add(dataset)
        for selector in matrix["evaluators"]:
            encoded = (encode_artifact(selector), instrument)
            key = selector["name"]
            if key in definitions and definitions[key] != encoded:
                raise ArtifactError("suite_evaluator_definition_changed")
            definitions[key] = encoded


def _evaluate_agent(
    agent: dict[str, Any],
    contract: EvalSetContract,
    batches: list[_Dataset],
    *,
    aggregation: dict | None = None,
) -> tuple[dict[str, Any], EvalGateResult]:
    reports, gates = [], []
    dataset_assessments: list[Observation] = []
    measured: dict[str, list[MetricResult]] = {
        spec.name: [] for spec in contract.evaluators
    }
    for batch in batches:
        result = batch.run()
        dataset = EvalGateResult(**result["gates"]["dataset"])
        if result["decision"] == "hard_fail":
            dataset = replace(
                dataset,
                passed=False,
                final_decision="hard_fail",
                failure_type="hard_fail_condition",
                details={**dataset.details, "matrix_hard_failure": True},
            )
        gates.append(dataset)
        for item in result["results"]:
            measured[item["evaluator_name"]].append(MetricResult(**item))
        reports.append(
            {
                "dataset": dataset.name,
                "source_fingerprint": result["fingerprint"],
                "matrix_decision": result["decision"],
                "gate": asdict(dataset),
                "unusable_metrics": result["unusable_metrics"],
                "uncovered_rows": result["uncovered_rows"],
                **{
                    key: result[key]
                    for key in (
                        "batch_progress",
                        "executed_row_ids",
                        "unexecuted_row_ids",
                    )
                    if key in result
                },
                **(
                    {"kind": batch.descriptor["kind"]}
                    if "kind" in batch.descriptor
                    else {}
                ),
            }
        )
        if aggregation is not None:
            assessment, details = evaluate_policy_dataset(
                aggregation, contract.name, batch.plan, result
            )
            dataset_assessments.append(assessment)
            reports[-1]["aggregation"] = details
    evaluators = [
        evaluate_evaluator_gate(spec, measured[spec.name])
        for spec in contract.evaluators
    ]
    overall = evaluate_agent_gate(
        contract,
        gates,
        evaluators,
        dataset_pass_rate_threshold=float(agent["dataset_pass_rate_threshold"]),
    )
    if aggregation is not None:
        policy = aggregation["agent"]
        weights = (
            [policy["weights"][batch.plan["dataset_kind"]] for batch in batches]
            if policy["reducer"] == "weighted_mean"
            else None
        )
        outcome = reduce_observations(
            policy, dataset_assessments, contract.eval_set_threshold.value, weights=weights
        )
        pass_rate = 100 * sum(item.passed for item in dataset_assessments) / len(batches)
        reasons = outcome.reasons
        if pass_rate < float(agent["dataset_pass_rate_threshold"]):
            reasons += ("required_dataset_pass_rate_not_met",)
        if overall.final_decision == "hard_fail":
            reasons += ("legacy_evidence_hard_failure",)
        outcome = Observation(
            outcome.score,
            not reasons,
            outcome.hard_fail or overall.final_decision == "hard_fail",
            reasons,
        )
        overall = _policy_gate(
            contract.name,
            outcome,
            {
                "risk_group": overall.details["risk_group"],
                "threshold": contract.eval_set_threshold.value,
                "dataset_pass_rate": pass_rate,
                "dataset_pass_rate_threshold": agent["dataset_pass_rate_threshold"],
                "reducer": policy["reducer"],
            },
        )
    return {
        "id": contract.name,
        "datasets": reports,
        "evaluators": [asdict(gate) for gate in evaluators],
        "gate": asdict(overall),
    }, overall


def _policy_gate(name: str, value: Observation, details: dict) -> EvalGateResult:
    decision = "hard_fail" if value.hard_fail else "pass" if value.passed else "soft_fail"
    return EvalGateResult(
        name=name,
        score=value.score,
        passed=value.passed,
        final_decision=decision,
        failure_type=(
            "hard_fail_condition"
            if value.hard_fail
            else "none"
            if value.passed
            else "metric_threshold_failure"
        ),
        details={**details, "reasons": list(value.reasons)},
    )


def execute_suite(value: Any) -> dict[str, Any]:
    """Recompute all matrices and apply the dataset, agent, risk and CI gates."""
    return _execute_suite(value, sources=None)


def _read_suite_header(
    value: Any,
    schema: str,
) -> tuple[dict[str, Any], float, float, dict[str, float]]:
    fields = {"schema", "suite_id", "agents", "policy"}
    if schema in (POLICY_PLAN_SCHEMA, POLICY_SOURCE_PLAN_SCHEMA):
        fields.add("aggregation")
    plan = _exact(value, fields)
    if plan["schema"] != schema:
        raise ArtifactError("unsupported_suite_plan")
    _identifier(plan["suite_id"])
    policy = _exact(
        plan["policy"], {"overall_threshold", "ci_threshold", "criticality_thresholds"}
    )
    overall_threshold = _bounded_number(policy["overall_threshold"], 0, 100)
    ci_threshold = _bounded_number(policy["ci_threshold"], 0, 100)
    thresholds = _fields(
        policy["criticality_thresholds"], set(), set(RISK_PROFILE_TO_GROUP.values())
    )
    criticality = {
        group: _bounded_number(threshold, 0, 100)
        for group, threshold in thresholds.items()
    }
    agents = plan["agents"]
    if not isinstance(agents, list) or not 1 <= len(agents) <= _MAX_DATASETS:
        raise ArtifactError("suite_size_outside_limits")
    dataset_count = sum(
        len(agent["datasets"])
        for agent in agents
        if isinstance(agent, dict) and isinstance(agent.get("datasets"), list)
    )
    if dataset_count > _MAX_DATASETS:
        raise ArtifactError("suite_size_outside_limits")
    return plan, overall_threshold, ci_threshold, criticality


def _execute_suite(
    value: Any,
    *,
    sources: dict[str, Any] | None,
    expected_plan_fingerprint: str | None = None,
    before_execution: Callable[[], None] | None = None,
) -> dict[str, Any]:
    schemas = (
        (PLAN_SCHEMA, POLICY_PLAN_SCHEMA)
        if sources is None
        else (SOURCE_PLAN_SCHEMA, POLICY_SOURCE_PLAN_SCHEMA)
    )
    decoded = json.loads(_bounded(value, PLAN_BYTES))
    schema = decoded.get("schema") if isinstance(decoded, dict) else None
    if schema not in schemas:
        raise ArtifactError("unsupported_suite_plan")
    plan, overall_threshold, ci_threshold, criticality = _read_suite_header(
        decoded, schema
    )
    parsed = [_agent_plan(agent, ci_threshold, sources) for agent in plan["agents"]]
    ids = {contract.name for _, contract, _ in parsed}
    if len(ids) != len(parsed):
        raise ArtifactError("duplicate_suite_agent_identity")
    batches = [batch for _, _, datasets in parsed for batch in datasets]
    if sum(batch.measurements for batch in batches) > _MAX_MEASUREMENTS:
        raise ArtifactError("suite_size_outside_limits")
    external = [batch for batch in batches if batch.source_fingerprint is not None]
    execution_ids = [
        batch.provider_execution_key
        for batch in external
        if batch.provider_execution_key is not None
    ]
    if len({batch.source_sha256 for batch in external}) != len(external) or len(
        set(execution_ids)
    ) != len(execution_ids):
        raise ArtifactError("duplicate_suite_source")
    if sources is not None and sources.keys() != {
        batch.source_fingerprint for batch in external
    }:
        raise ArtifactError("unexpected_suite_source")

    aggregation, aggregation_pin = None, None
    if "aggregation" in plan:
        aggregation, aggregation_pin = compile_suite_policy(
            plan["aggregation"],
            {
                contract.name: [batch.plan for batch in matrices]
                for _, contract, matrices in parsed
            },
        )
    sealed_plan = {**plan, "agents": [agent for agent, _, _ in parsed]}
    plan_fingerprint = _fingerprint(sealed_plan)
    if expected_plan_fingerprint is not None and plan_fingerprint != expected_plan_fingerprint:
        raise ArtifactError("suite_expected_plan_mismatch")
    if before_execution is not None:
        before_execution()
    evaluate_agent = (
        _evaluate_agent
        if aggregation is None
        else partial(_evaluate_agent, aggregation=aggregation)
    )
    evaluated = [
        evaluate_agent(agent, contract, matrices) for agent, contract, matrices in parsed
    ]
    agent_gates = [gate for _, gate in evaluated]
    run = evaluate_run_gate(
        agent_gates,
        groups={gate.name: gate.details["risk_group"] for gate in agent_gates},
        criticality_thresholds=criticality,
        overall_threshold=overall_threshold,
    )
    record_schema = RECORD_SCHEMA if sources is None else SOURCE_RECORD_SCHEMA
    if aggregation is None:
        ci = evaluate_ci_gate(agent_gates, threshold=ci_threshold)
    else:
        policy = aggregation["cross_agent"]
        weights = (
            [policy["weights"][item.name] for item in agent_gates]
            if policy["reducer"] == "weighted_mean"
            else None
        )
        cross = reduce_observations(
            policy,
            [
                Observation(item.score, item.passed, item.final_decision == "hard_fail")
                for item in agent_gates
            ],
            ci_threshold,
            weights=weights,
        )
        ci = _policy_gate(
            "ci", cross, {"threshold": ci_threshold, "reducer": policy["reducer"]}
        )
        record_schema = POLICY_RECORD_SCHEMA if sources is None else POLICY_SOURCE_RECORD_SCHEMA
    decisions = (run.final_decision, ci.final_decision)
    decision = (
        "hard_fail"
        if "hard_fail" in decisions
        else "soft_fail"
        if "soft_fail" in decisions
        else "pass"
    )
    record = {
        "schema": record_schema,
        "engine_version": __version__,
        "plan": sealed_plan,
        "plan_fingerprint": plan_fingerprint,
        "agents": [report for report, _ in evaluated],
        "gates": {"run": asdict(run), "ci": asdict(ci)},
        "decision": decision,
    }
    if aggregation_pin is not None:
        record["aggregation_fingerprint"] = aggregation_pin
    sealed = {**record, "fingerprint": _fingerprint(record)}
    _bounded(sealed, RECORD_BYTES - 1024)
    return sealed


def verify_suite(value: Any) -> dict[str, Any]:
    """Recompute the sealed suite and verify its independently retained plan pin."""
    _bounded(value, RECORD_BYTES)
    request = _exact(value, {"record", "expected_plan_fingerprint"})
    return _verify_suite(request, sources=None)


def _verify_suite(
    request: dict[str, Any], *, sources: dict[str, Any] | None
) -> dict[str, Any]:
    record = request["record"]
    schemas = (
        (RECORD_SCHEMA, POLICY_RECORD_SCHEMA)
        if sources is None
        else (SOURCE_RECORD_SCHEMA, POLICY_SOURCE_RECORD_SCHEMA)
    )
    if not isinstance(record, dict) or record.get("schema") not in schemas:
        raise ArtifactError("unsupported_suite_record")
    if request["expected_plan_fingerprint"] != record.get("plan_fingerprint"):
        raise ArtifactError("suite_expected_plan_mismatch")
    replayed = _execute_suite(record.get("plan"), sources=sources)
    if encode_artifact(record) != encode_artifact(replayed):
        raise ArtifactError("suite_record_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def _source_map(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or len(value) > _MAX_DATASETS:
        raise ArtifactError("suite_size_outside_limits")
    return value


def execute_source_suite(value: Any) -> dict[str, Any]:
    """Run native matrices and replay externally produced evidence in one suite."""
    request = _exact(json.loads(_bounded(value, SOURCE_RUN_BYTES)), {"plan", "sources"})
    return _execute_suite(request["plan"], sources=_source_map(request["sources"]))


def execute_pinned_suite(
    value: Any, *, expected_plan_fingerprint: str, before_execution: Callable[[], None]
) -> dict[str, Any]:
    """Validate the exact suite before allowing the scheduler to claim execution."""
    request = _fields(
        json.loads(_bounded(value, SOURCE_RUN_BYTES)), {"plan"}, {"plan", "sources"}
    )
    return _execute_suite(
        request["plan"],
        sources=_source_map(request["sources"]) if "sources" in request else None,
        expected_plan_fingerprint=expected_plan_fingerprint,
        before_execution=before_execution,
    )


def verify_source_suite(value: Any) -> dict[str, Any]:
    """Replay the suite with its separately retained original archives."""
    _bounded(value, SOURCE_VERIFY_BYTES)
    request = _exact(value, {"record", "expected_plan_fingerprint", "sources"})
    return _verify_suite(request, sources=_source_map(request["sources"]))
