"""Compile and replay declarative reducers over verified suite measurements."""

from __future__ import annotations

from dataclasses import dataclass
from math import fsum
from typing import Any

from ..artifacts import (
    PLAN_BYTES,
    ArtifactError,
    _DATASET_KINDS,
    _bounded_number,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
)
from ..uncertainty import wilson_lower_pass_rate

_SCORE_REDUCERS = {"min", "mean", "pass_rate", "lower_confidence_bound"}
_LEVELS = ("row", "task", "dataset", "agent", "cross_agent")


@dataclass(frozen=True)
class Observation:
    score: float | None
    passed: bool
    hard_fail: bool = False
    reasons: tuple[str, ...] = ()

    def to_dict(self) -> dict:
        return {
            "score": self.score,
            "passed": self.passed,
            "hard_fail": self.hard_fail,
            "reasons": list(self.reasons),
        }


def _names(value: Any, allowed: set[str]) -> list[str]:
    if not isinstance(value, list) or len(value) > len(allowed):
        raise ArtifactError("invalid_suite_aggregation_selection")
    names = [_identifier(name) for name in value]
    if len(set(names)) != len(names) or set(names) - allowed:
        raise ArtifactError("invalid_suite_aggregation_selection")
    return names


def _level(value: Any, level: str, names: set[str]) -> dict:
    accepts_weights = level in ("row", "agent", "cross_agent")
    optional = {"minimum_inputs", "confidence"}
    if level in ("row", "task", "dataset"):
        optional.add("threshold")
    if level == "row":
        optional |= {"require_all", "hard_fail_metrics"}
    if level == "dataset":
        optional.add("score_floor")
    if accepts_weights and level != "row":
        optional.add("weights")
    fields = {"reducer"}
    policy = _fields(value, fields, fields | optional)
    reducer = policy["reducer"]
    if not isinstance(reducer, str) or (
        reducer not in _SCORE_REDUCERS
        and not (accepts_weights and reducer == "weighted_mean")
    ):
        raise ArtifactError("invalid_suite_aggregation_reducer")
    if level in ("row", "task") and "threshold" not in policy:
        raise ArtifactError("suite_aggregation_threshold_required")
    if "threshold" in policy:
        _bounded_number(policy["threshold"], 0, 100)
    if "score_floor" in policy:
        _bounded_number(policy["score_floor"], 0, 100)
    minimum = policy.get("minimum_inputs", 1)
    if type(minimum) is not int or not 1 <= minimum <= 4096:
        raise ArtifactError("invalid_suite_aggregation_minimum")
    if reducer == "lower_confidence_bound":
        _bounded_number(policy.get("confidence"), 0.5, 0.999)
    elif "confidence" in policy:
        raise ArtifactError("unexpected_suite_aggregation_confidence")
    if reducer == "weighted_mean" and level in ("agent", "cross_agent"):
        weights = _fields(policy.get("weights"), names, names)
        if any(
            _bounded_number(weight, 0, 1_000_000) == 0 for weight in weights.values()
        ):
            raise ArtifactError("invalid_suite_aggregation_weight")
    elif "weights" in policy:
        raise ArtifactError("unexpected_suite_aggregation_weights")
    if level == "row":
        for key in ("require_all", "hard_fail_metrics"):
            _names(policy.get(key, []), names)
    return policy


def _task_groups(value: Any, row_ids: list[str]) -> dict[str, list[str]]:
    if not isinstance(value, dict) or not 1 <= len(value) <= len(row_ids):
        raise ArtifactError("invalid_suite_task_partition")
    allowed, assigned = set(row_ids), set()
    for task, raw in value.items():
        _identifier(task)
        members = _names(raw, allowed)
        if not members or assigned.intersection(members):
            raise ArtifactError("invalid_suite_task_partition")
        assigned.update(members)
    if assigned != allowed:
        raise ArtifactError("invalid_suite_task_partition")
    return value


def compile_suite_policy(
    value: Any, matrices: dict[str, list[dict]]
) -> tuple[dict, str]:
    """Bind reducer configuration and the exact approved row partition."""
    levels = set(_LEVELS)
    raw = _fields(value, levels, levels | {"task_groups"})
    datasets = [matrix for group in matrices.values() for matrix in group]
    identities = {
        "row": {
            metric["name"] for matrix in datasets for metric in matrix["evaluators"]
        },
        "agent": {matrix["dataset_kind"] for matrix in datasets},
        "cross_agent": set(matrices),
    }
    compiled = {
        level: _level(raw[level], level, identities.get(level, set()))
        for level in _LEVELS
    }
    declarations = _fields(raw.get("task_groups", {}), set(), set(matrices))
    grouped = {}
    for agent, agent_matrices in matrices.items():
        named = _fields(
            declarations.get(agent, {}),
            set(),
            {matrix["dataset"] for matrix in agent_matrices},
        )
        grouped[agent] = {}
        for matrix in agent_matrices:
            name = matrix["dataset"]
            rows = matrix["rows"]
            row_ids = [row["row_id"] if isinstance(row, dict) else row for row in rows]
            grouped[agent][name] = (
                _task_groups(named[name], row_ids)
                if name in named
                else {row: [row] for row in row_ids}
            )
    compiled["task_groups"] = grouped
    return compiled, _fingerprint(compiled)


def prepare_suite_policy(value: Any) -> dict:
    """Validate the policy against declared manifests before collecting evidence."""
    validate_json(value)
    if len(encode_artifact(value)) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    fields = {"aggregation", "matrices"}
    request = _fields(value, fields, fields)
    _, fingerprint = _compile_policy_manifests(
        request["aggregation"], request["matrices"]
    )
    return {"aggregation_fingerprint": fingerprint}


def _compile_policy_manifests(aggregation: Any, matrices: Any) -> tuple[dict, str]:
    if not isinstance(matrices, dict) or not 1 <= len(matrices) <= 16:
        raise ArtifactError("invalid_suite_aggregation_manifests")
    dataset_count = measurements = 0
    for agent, datasets in matrices.items():
        _identifier(agent)
        if not isinstance(datasets, list) or not 1 <= len(datasets) <= 16:
            raise ArtifactError("invalid_suite_aggregation_manifests")
        seen_datasets = set()
        for raw in datasets:
            fields = {"dataset", "dataset_kind", "evaluators", "rows"}
            matrix = _fields(raw, fields, fields)
            name = _identifier(matrix["dataset"])
            kind, evaluators, rows = (
                matrix["dataset_kind"],
                matrix["evaluators"],
                matrix["rows"],
            )
            if (
                name in seen_datasets
                or not isinstance(kind, str)
                or kind not in _DATASET_KINDS
                or not isinstance(evaluators, list)
                or not 1 <= len(evaluators) <= 32
                or not isinstance(rows, list)
                or not 1 <= len(rows) <= 4096
            ):
                raise ArtifactError("invalid_suite_aggregation_manifests")
            metric_names = [
                _identifier(_fields(metric, {"name"}, {"name"})["name"])
                for metric in evaluators
            ]
            if len(set(map(_identifier, rows))) != len(rows) or len(
                set(metric_names)
            ) != len(evaluators):
                raise ArtifactError("invalid_suite_aggregation_manifests")
            seen_datasets.add(name)
            dataset_count += 1
            measurements += len(rows) * len(evaluators)
            if dataset_count > 16 or measurements > 4096:
                raise ArtifactError("invalid_suite_aggregation_manifests")
    return compile_suite_policy(aggregation, matrices)


def reduce_observations(
    policy: dict,
    inputs: list[Observation],
    threshold: float,
    *,
    weights: list[float] | None = None,
) -> Observation:
    reducer = policy["reducer"]
    reasons = []
    score = None
    hard = any(item.hard_fail for item in inputs)
    if len(inputs) < policy.get("minimum_inputs", 1):
        hard = True
        reasons.append("insufficient_inputs")
    else:
        count = len(inputs)
        passed = sum(item.passed for item in inputs)
        scores = [item.score for item in inputs if item.score is not None]
        if reducer == "pass_rate":
            score = passed / count * 100
        elif reducer == "lower_confidence_bound":
            score = wilson_lower_pass_rate(passed, count, policy["confidence"])
        elif len(scores) != count:
            hard = True
            reasons.append("unscored_input")
        elif reducer == "min":
            score = min(scores)
        elif reducer == "mean":
            score = fsum(scores) / count
        else:
            assert weights is not None
            score = fsum(
                score * weight for score, weight in zip(scores, weights, strict=True)
            ) / fsum(weights)
    if hard:
        reasons.append("hard_failure")
    if score is not None and score < threshold:
        reasons.append("threshold_not_met")
    floor = policy.get("score_floor")
    if floor is not None and any(
        item.score is None or item.score < floor for item in inputs
    ):
        reasons.append("score_floor_not_met")
    return Observation(score, not reasons, hard, tuple(reasons))


def _row_observation(policy: dict, row: dict | None) -> Observation:
    if row is None:
        return Observation(None, False, True, ("missing_row_evidence",))
    measurements = {
        metric["evaluator_name"]: metric for metric in row["evaluator_decisions"]
    }
    inputs = [
        Observation(metric["score"], metric["passed"])
        for metric in measurements.values()
    ]
    reduced = reduce_observations(
        policy,
        inputs,
        policy["threshold"],
        weights=[metric["weight"] for metric in measurements.values()],
    )
    failed = {name for name, metric in measurements.items() if not metric["passed"]}
    required = set(policy.get("require_all", []))
    hard_metrics = set(policy.get("hard_fail_metrics", []))
    hard_metric_failed = bool(
        hard_metrics - measurements.keys() or hard_metrics & failed
    )
    requirements_failed = bool(required - measurements.keys() or required & failed)
    reasons = reduced.reasons
    if requirements_failed:
        reasons += ("required_evaluator_failed_or_missing",)
    if hard_metric_failed:
        reasons += ("hard_fail_evaluator_failed_or_missing",)
    if row["critical_failures"]:
        reasons += ("critical_evaluator_failed",)
    hard = reduced.hard_fail or hard_metric_failed or bool(row["critical_failures"])
    return Observation(reduced.score, not reasons, hard, reasons)


def evaluate_policy_dataset(
    policy: dict, agent: str, matrix: dict, result: dict
) -> tuple[Observation, dict]:
    rows = {row["row_id"]: row for row in result["gates"]["rows"]["rows"]}
    gate, details = _reduce_dataset(
        policy, agent, matrix["dataset"], matrix["threshold"], rows
    )
    if result["decision"] == "hard_fail":
        gate = Observation(
            gate.score, False, True, (*gate.reasons, "matrix_hard_failure")
        )
        details["gate"] = gate.to_dict()
    return gate, details


def _reduce_dataset(
    policy: dict, agent: str, name: str, threshold: float, rows: dict
) -> tuple[Observation, dict]:
    groups = policy["task_groups"][agent][name]
    observations = {
        row: _row_observation(policy["row"], rows.get(row))
        for members in groups.values()
        for row in members
    }
    tasks = {
        task: reduce_observations(
            policy["task"],
            [observations[row] for row in members],
            policy["task"]["threshold"],
        )
        for task, members in groups.items()
    }
    dataset_policy = policy["dataset"]
    gate = reduce_observations(
        dataset_policy,
        list(tasks.values()),
        dataset_policy.get("threshold", threshold),
    )
    return gate, {
        "gate": gate.to_dict(),
        "tasks": {key: task.to_dict() for key, task in tasks.items()},
        "rows": {key: row.to_dict() for key, row in observations.items()},
    }


def bound_graph_suite_datasets(value: Any) -> dict:
    """Find the first prefix whose dataset cannot pass with perfect remaining rows."""
    validate_json(value)
    if len(encode_artifact(value)) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    fields = {"aggregation", "matrices", "checks"}
    request = _fields(value, fields, fields)
    matrices = request["matrices"]
    policy, fingerprint = _compile_policy_manifests(request["aggregation"], matrices)
    checks = request["checks"]
    if not isinstance(checks, list) or not 1 <= len(checks) <= 128:
        raise ArtifactError("invalid_graph_dataset_bound")

    first_stop = None
    for index, raw in enumerate(checks):
        fields = {"system_id", "dataset_id", "threshold", "outcomes"}
        check = _fields(raw, fields, fields)
        system_id = _identifier(check["system_id"])
        dataset_id = _identifier(check["dataset_id"])
        threshold = _bounded_number(check["threshold"], 0, 100)
        matrix = next(
            (
                item
                for item in matrices.get(system_id, ())
                if item["dataset"] == dataset_id
            ),
            None,
        )
        if matrix is None or matrix["evaluators"] != [{"name": "system-case"}]:
            raise ArtifactError("invalid_graph_dataset_bound")
        outcomes = check["outcomes"]
        row_ids = matrix["rows"]
        if (
            not isinstance(outcomes, list)
            or not 1 <= len(outcomes) <= len(row_ids)
            or any(type(outcome) is not bool for outcome in outcomes)
        ):
            raise ArtifactError("invalid_graph_dataset_bound")
        if first_stop is not None:
            continue

        # The system-case metric is binary. Every reducer and gate here is
        # monotone over a fixed partition when a failed row becomes a pass.
        optimistic = outcomes + [True] * (len(row_ids) - len(outcomes))
        rows = {
            row_id: {
                "critical_failures": [],
                "evaluator_decisions": [
                    {
                        "evaluator_name": "system-case",
                        "score": 100 if passed else 0,
                        "weight": 1,
                        "passed": passed,
                    }
                ],
            }
            for row_id, passed in zip(row_ids, optimistic, strict=True)
        }
        gate, _ = _reduce_dataset(policy, system_id, dataset_id, threshold, rows)
        if not gate.passed:
            first_stop = {
                "check_index": index,
                "max_possible_score": gate.score,
                "threshold": policy["dataset"].get("threshold", threshold),
                "reasons": list(gate.reasons),
            }
    return {"aggregation_fingerprint": fingerprint, "stop": first_stop}
