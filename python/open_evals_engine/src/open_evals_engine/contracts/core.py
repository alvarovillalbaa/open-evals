"""Evaluation definitions, execution requests, measurements and gate results."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

OutcomeClass = Literal[
    "passed",
    "failed_task",
    "failed_verifier",
    "inconclusive_infrastructure",
    "cancelled",
    "invalid_protocol",
    "excluded_by_policy",
]


def is_scored(outcome: str | None) -> bool:
    """Only completed target judgments contribute to gate arithmetic."""
    return outcome in (None, "passed", "failed_task")


def is_inconclusive(outcome: str | None) -> bool:
    """Unknown outcome classes also fail closed until explicitly supported."""
    return not is_scored(outcome)


DatasetKind = Literal[
    "golden",
    "adversarial",
    "regression_bug",
    "calibration",
    "benchmark",
    "synthetic_seed",
    "real_world_snapshot",
    "fine_tuning_train",
    "fine_tuning_validation",
    "fine_tuning_holdout",
    "preference_train",
    "preference_validation",
    "preference_holdout",
]
DatasetSourceKind = Literal[
    "static",
    "synthetic",
    "real_world",
    "historical",
    "eval_run",
    "bug_case",
    "red_team",
    "production_snapshot",
]
EvaluationUnit = Literal[
    "llm_call",
    "agent_call",
    "agent_loop",
    "message_response_pair",
    "thread",
    "agent_session_trace",
    "workflow_trace",
    "rag_session",
    "evaluator",
]
Criticality = Literal["critical", "standard", "diagnostic"]

# The case variables every metric, rubric, and Promptfoo test sees. There is no
# alias layer: a dataset row, a rubric template, and a metric binding all use
# exactly these names.
CASE_VARIABLES = (
    "input",
    "output",
    "expected",
    "context",
    "history",
    "trace",
    "metadata",
)


@dataclass(frozen=True)
class EvalThreshold:
    name: str
    value: float
    weight: float = 1.0
    hard_fail_below: float | None = None
    failure_policy: Literal["soft_fail", "hard_fail"] = "soft_fail"
    failure_taxonomy: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class MetricSpec:
    """One named measurement bound to exactly one registered implementation.

    ``metric_id`` is a key of ``open_evals_engine.evaluators.METRIC_IMPLEMENTATIONS``
    and is the only thing that decides how the value is computed. ``name`` is
    what reports and gates call it, so several specs can reuse one
    implementation (every rubric judge is ``llm_rubric``) under distinct names.

    ``params`` values written as ``"$<path>"`` bind to the case variables at
    execution time (``"$expected.route"``). ``applies_when`` lists case paths
    that must be present for the metric to run on a row at all; a row without
    them is outside the metric's scope rather than a failure.

    ``require_applicable`` says the run is meaningless without this metric: when
    no row is in its scope, its gate hard-fails instead of reading as a pass.
    That is how a suite whose purpose is a check (routing, authority) cannot
    pass on data that never exercised it.
    """

    name: str
    metric_id: str
    thresholds: tuple[EvalThreshold, ...] = field(default_factory=tuple)
    criticality: Criticality = "standard"
    evaluation_units: tuple[EvaluationUnit, ...] = ("message_response_pair",)
    rubric_path: str | None = None
    params: dict[str, Any] = field(default_factory=dict)
    applies_when: tuple[str, ...] = field(default_factory=tuple)
    require_applicable: bool = False
    provider_profile: str | None = None
    children: tuple[MetricSpec, ...] = field(default_factory=tuple)
    # Empty means the metric applies to every dataset in the eval set.
    dataset_names: tuple[str, ...] = field(default_factory=tuple)
    metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def primary_threshold(self) -> EvalThreshold:
        if self.thresholds:
            return self.thresholds[0]
        return EvalThreshold(name="default", value=80.0, weight=1.0)


@dataclass(frozen=True)
class EvalDatasetContract:
    name: str
    source_path: str | None = None
    dataset_kind: DatasetKind = "golden"
    source_kind: DatasetSourceKind = "static"
    link_key: str = "id"
    evaluator_names: tuple[str, ...] = field(default_factory=tuple)
    required: bool = True
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class EvalSetContract:
    name: str
    target_slug: str
    target_type: Literal[
        "llm",
        "agent",
        "chat",
        "workflow",
        "pipeline",
        "rag",
        "self_improvement",
        "engineering_harness",
        "evaluator",
        "multi_agent_chain",
    ] = "agent"
    archetype: str | None = None
    datasets: tuple[EvalDatasetContract, ...] = field(default_factory=tuple)
    evaluators: tuple[MetricSpec, ...] = field(default_factory=tuple)
    eval_set_threshold: EvalThreshold = field(
        default_factory=lambda: EvalThreshold(name="eval_set", value=80.0)
    )
    ci_threshold: EvalThreshold = field(
        default_factory=lambda: EvalThreshold(name="ci", value=80.0)
    )
    risk_profile: Literal["low_medium_risk_default", "high_risk", "critical_risk"] = (
        "low_medium_risk_default"
    )
    metadata: dict[str, Any] = field(default_factory=dict)
    metadata_fields: tuple[str, ...] = field(default_factory=tuple)

    @property
    def golden_datasets(self) -> tuple[EvalDatasetContract, ...]:
        """Return the golden datasets in this eval set."""
        return tuple(
            dataset for dataset in self.datasets if dataset.dataset_kind == "golden"
        )


@dataclass(frozen=True)
class EvalRunRequest:
    eval_set: EvalSetContract
    mode: Literal[
        "calibration",
        "smoke",
        "pr",
        "predeploy",
        "nightly",
        "weekly",
        "production_sample",
        "certification",
    ] = "smoke"
    source: Literal["golden", "synthetic", "real_world", "mixed"] = "golden"
    dataset_kinds: tuple[DatasetKind, ...] = ("golden",)
    row_limit: int | None = None
    # Persisted run-spec key: whether judges may see the row's ``expected``.
    include_golden_output: bool = False
    is_calibration: bool = False
    sequence_level: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class EvalCase:
    """One dataset row as every metric and rubric sees it."""

    input: Any
    output: Any = None
    expected: Any = None
    context: Any = None
    history: list[dict[str, Any]] = field(default_factory=list)
    trace: list[dict[str, Any]] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def row_id(self) -> str | None:
        value = (self.metadata or {}).get("row_id")
        return None if value in (None, "") else str(value)

    def to_vars(self) -> dict[str, Any]:
        """The Promptfoo test ``vars`` for this case, keyed by CASE_VARIABLES."""
        return {
            "input": self.input,
            "output": self.output,
            "expected": self.expected,
            "context": self.context,
            "history": list(self.history or []),
            "trace": list(self.trace or []),
            "metadata": dict(self.metadata or {}),
            "row_id": self.row_id,
        }


@dataclass(frozen=True)
class MetricResult:
    evaluator_name: str
    row_id: str
    dataset_name: str | None = None
    dataset_kind: DatasetKind | None = None
    value: float | str | bool | None = None
    confidence: float | None = None
    reasoning: str = ""
    annotation: str = ""
    passed: bool | None = None
    # Which code actually produced ``value``. Recorded on every row so a stored
    # result proves its own provenance instead of relying on the metric name.
    metric_id: str | None = None
    metric_implementation_id: str | None = None
    metric_implementation_version: int | None = None
    # sha256 over the evidence paths granted to this metric's judge view.
    evidence_view_fingerprint: str | None = None
    outcome: OutcomeClass | None = None


@dataclass(frozen=True)
class EvalGateResult:
    name: str
    score: float | None
    passed: bool
    final_decision: Literal["pass", "soft_fail", "hard_fail"]
    failure_type: Literal[
        "none",
        "metric_threshold_failure",
        "hard_fail_condition",
        "mixed",
    ] = "none"
    details: dict[str, Any] = field(default_factory=dict)


_MISSING = object()


def resolve_case_path(case_vars: dict[str, Any], path: str) -> Any:
    """Return the value at a dotted case path, or ``None`` when absent."""
    current: Any = case_vars
    for part in path.split("."):
        if isinstance(current, dict):
            current = current.get(part, _MISSING)
        else:
            current = getattr(current, part, _MISSING)
        if current is _MISSING:
            return None
    return current


def is_applicable(spec: MetricSpec, case_vars: dict[str, Any]) -> bool:
    """Whether every ``applies_when`` path carries a value on this case."""
    return all(
        _is_present(resolve_case_path(case_vars, path)) for path in spec.applies_when
    )


def bind_params(params: dict[str, Any], case_vars: dict[str, Any]) -> dict[str, Any]:
    """Resolve ``"$<path>"`` parameter values against one case."""
    bound: dict[str, Any] = {}
    for key, value in params.items():
        if isinstance(value, str) and value.startswith("$"):
            bound[key] = resolve_case_path(case_vars, value[1:])
        else:
            bound[key] = value
    return bound


def extract_text(value: Any) -> str:
    """Best-effort text extraction for provider samples and Message JSON blobs."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float, bool)):
        return str(value)
    if isinstance(value, list):
        return "\n".join(part for part in (extract_text(v) for v in value) if part)
    if isinstance(value, dict):
        for key in (
            "output_text",
            "text",
            "content",
            "final_text",
            "answer",
            "response",
            "message",
        ):
            candidate = value.get(key)
            if candidate:
                return extract_text(candidate)
        if "choices" in value:
            return extract_text(value.get("choices"))
        return ""
    return str(value)


def coerce_string_tuple(value: Any) -> tuple[str, ...]:
    """Normalize a supported scalar or sequence into a tuple of strings."""
    if value in (None, ""):
        return ()
    if isinstance(value, str):
        return (value,)
    if isinstance(value, (list, tuple, set)):
        return tuple(str(item) for item in value if item not in (None, ""))
    return ()


def _is_present(value: Any) -> bool:
    return value not in (None, "", [], {})


__all__ = (
    "CASE_VARIABLES",
    "Criticality",
    "DatasetKind",
    "DatasetSourceKind",
    "EvalCase",
    "EvalDatasetContract",
    "EvalGateResult",
    "EvalRunRequest",
    "EvalSetContract",
    "EvalThreshold",
    "EvaluationUnit",
    "MetricResult",
    "MetricSpec",
    "OutcomeClass",
    "bind_params",
    "coerce_string_tuple",
    "extract_text",
    "is_applicable",
    "is_inconclusive",
    "is_scored",
    "resolve_case_path",
)
