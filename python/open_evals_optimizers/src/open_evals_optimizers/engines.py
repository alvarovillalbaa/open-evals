from __future__ import annotations

import importlib
import importlib.util
import json
import random
from collections.abc import Callable, Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Literal

from pydantic import BaseModel, Field


EngineId = Literal["one_shot", "hill_climb", "structured_ga", "gepa", "dspy_mipro_v2", "dspy_gepa", "dspy_bootstrap_fewshot", "dspy_copro", "tpe", "smac"]


class Capability(BaseModel):
    id: EngineId
    enabled: bool
    reason: str
    official_package: str | None = None


class Candidate(BaseModel):
    candidate_id: str
    prompt_version_id: str
    parents: list[str] = Field(default_factory=list)
    generation: int = 0
    mutation_operator: str
    hypothesis: str
    affected_component_ids: list[str]
    patch: dict[str, str]
    status: Literal["draft", "evaluated", "qualified", "rejected"] = "draft"


class Evaluation(BaseModel):
    candidate_id: str
    quality: float
    safety: float
    cost: float
    latency: float


class OptimizerTask(BaseModel):
    prompt: str
    train_examples: list[dict[str, Any]] = Field(default_factory=list)
    validation_examples: list[dict[str, Any]] = Field(default_factory=list)
    mutable_component_ids: list[str] = Field(default_factory=list)
    metric_name: str = "score"
    max_metric_calls: int = 8
    seed: int = 7


class OptimizerState(BaseModel):
    campaign_id: str
    generation: int = 0
    candidates: list[Candidate] = Field(default_factory=list)
    budget_remaining: int = 0
    blind_holdout_visible: bool = False


@dataclass(frozen=True)
class RouteDecision:
    category: str
    engine: str
    requires_review: bool
    reason: str


def _has(module: str) -> bool:
    return importlib.util.find_spec(module) is not None


def capability_report() -> list[Capability]:
    gepa_available = _has("gepa")
    dspy_available = _has("dspy")
    optuna_available = _has("optuna")
    smac_available = _has("smac")
    return [
        Capability(id="one_shot", enabled=True, reason="local structured candidate generation"),
        Capability(id="hill_climb", enabled=True, reason="deterministic local eval loop"),
        Capability(id="structured_ga", enabled=True, reason="component-aware mutation operators are built in"),
        Capability(id="gepa", enabled=gepa_available, official_package="gepa", reason="uses official gepa package when installed" if gepa_available else "install optional extra open-evals-optimizers[gepa]"),
        Capability(id="dspy_mipro_v2", enabled=dspy_available, official_package="dspy", reason="uses official DSPy when installed" if dspy_available else "install optional extra open-evals-optimizers[dspy]"),
        Capability(id="dspy_gepa", enabled=dspy_available, official_package="dspy", reason="uses official DSPy when installed" if dspy_available else "install optional extra open-evals-optimizers[dspy]"),
        Capability(id="dspy_bootstrap_fewshot", enabled=dspy_available, official_package="dspy", reason="uses official DSPy when installed" if dspy_available else "install optional extra open-evals-optimizers[dspy]"),
        Capability(id="dspy_copro", enabled=dspy_available, official_package="dspy", reason="uses official DSPy when installed" if dspy_available else "install optional extra open-evals-optimizers[dspy]"),
        Capability(id="tpe", enabled=optuna_available, official_package="optuna", reason="uses Optuna TPE when installed" if optuna_available else "install optional extra open-evals-optimizers[search]"),
        Capability(id="smac", enabled=smac_available, official_package="smac", reason="uses official SMAC when installed" if smac_available else "install optional extra open-evals-optimizers[smac]"),
    ]


def run_gepa_official(
    task: OptimizerTask,
    *,
    evaluate: Callable[[str, dict[str, Any]], tuple[float, str]],
    propose: Callable[[str, list[dict[str, float | str]]], str],
    max_proposals: int | None = None,
) -> dict[str, Any]:
    """Run GEPA search with a caller-supplied metric and training feedback proposer."""
    if not _has("gepa"):
        raise RuntimeError("gepa_not_installed")
    gepa = importlib.import_module("gepa")
    from gepa.core.adapter import EvaluationBatch

    baseline = task.prompt
    if not baseline.strip() or len(task.mutable_component_ids) > 1:
        raise ValueError("GEPA requires prompt text for one editable component")
    component = task.mutable_component_ids[0] if task.mutable_component_ids else "prompt"
    if not component.strip():
        raise ValueError("GEPA component ID must be nonempty")
    if max_proposals is not None and (type(max_proposals) is not int or max_proposals < 1):
        raise ValueError("GEPA proposal budget must be a positive integer")
    train = deepcopy(task.train_examples)
    validation = deepcopy(task.validation_examples)
    if not train or not validation:
        raise ValueError("GEPA requires nonempty training and search validation sets")
    row_ids = [row.get("id") for row in train + validation]
    if any(not isinstance(row_id, str) or not row_id.strip() for row_id in row_ids):
        raise ValueError("GEPA examples require nonempty string IDs")
    if len(set(row_ids)) != len(row_ids):
        raise ValueError("GEPA requires unique IDs across training and search validation")
    if task.max_metric_calls < len(validation):
        raise ValueError("GEPA metric budget cannot score the validation baseline")

    budget = task.max_metric_calls
    train_ids = set(row_ids[:len(train)])
    minibatch_size = min(3, len(train))
    round_ceiling = 2 * minibatch_size + len(validation)
    metric_calls = proposal_calls = 0
    proposal_error: Exception | None = None

    class PromptAdapter:
        def evaluate(
            self,
            batch: list[dict[str, Any]],
            candidate: dict[str, str],
            capture_traces: bool = False,
        ) -> EvaluationBatch[dict[str, float | str], None]:
            nonlocal metric_calls
            if metric_calls + len(batch) > budget:
                raise RuntimeError("gepa_metric_budget_exhausted")
            if capture_traces and any(row["id"] not in train_ids for row in batch):
                raise RuntimeError("gepa_reflection_requires_training_rows")
            scores = []
            feedback_rows = []
            for example in batch:
                metric_calls += 1
                score, feedback = evaluate(candidate[component], deepcopy(example))
                if type(score) not in (int, float) or not 0 <= score <= 1 or not isinstance(feedback, str):
                    raise ValueError("GEPA metric must return a score in [0, 1] and text feedback")
                scores.append(float(score))
                if capture_traces:
                    feedback_rows.append({"score": float(score), "feedback": feedback})
            return EvaluationBatch([None] * len(batch), scores, feedback_rows if capture_traces else None)

        def make_reflective_dataset(
            self,
            candidate: dict[str, str],
            batch: EvaluationBatch[dict[str, float | str], None],
            components_to_update: list[str],
        ) -> dict[str, list[dict[str, float | str]]]:
            return {component: batch.trajectories or []}

        def propose_new_texts(
            self,
            candidate: dict[str, str],
            feedback: Mapping[str, Sequence[Mapping[str, float | str]]],
            components_to_update: list[str],
        ) -> dict[str, str]:
            nonlocal proposal_calls, proposal_error
            proposal_calls += 1
            try:
                text = propose(candidate[component], [dict(row) for row in feedback[component]])
                if not isinstance(text, str) or not text.strip():
                    raise ValueError("GEPA proposer must return nonempty component text")
                return {component: text}
            except Exception as error:
                # GEPA can skip an iteration after a proposal error.
                proposal_error = error
                raise

    class QuietLogger:
        def log(self, message: str) -> None:
            pass

    def stop_before_next_round(_state: Any) -> bool:
        # Each round can score a parent and child minibatch plus the full child validation set.
        supplied_proposals = max_proposals is not None and proposal_calls >= max_proposals
        return proposal_error is not None or supplied_proposals or budget - metric_calls < round_ceiling

    result = gepa.optimize(
        seed_candidate={component: baseline},
        trainset=train,
        valset=validation,
        adapter=PromptAdapter(),
        reflection_minibatch_size=minibatch_size,
        stop_callbacks=stop_before_next_round,
        use_merge=False,
        val_evaluation_policy="full_eval",
        seed=task.seed,
        logger=QuietLogger(),
        raise_on_exception=True,
    )
    if proposal_error is not None:
        raise proposal_error
    replacement = result.best_candidate[component]
    output = {
        "engine": "gepa",
        "result": {
            "selection": "search_validation",
            "component_id": component,
            "prompt": replacement,
            "baseline_validation_score": result.val_aggregate_scores[0],
            "validation_score": result.val_aggregate_scores[result.best_idx],
            "metric_calls": metric_calls,
            "proposal_calls": proposal_calls,
        },
    }
    if replacement != baseline and all(isinstance(row.get("input"), str) for row in train + validation):
        def inputs_digest(rows: list[dict[str, Any]]) -> str:
            pairs = [(row["id"], row["input"]) for row in rows]
            encoded = json.dumps(pairs, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            return sha256(encoded).hexdigest()

        try:
            output["qualification_search"] = {
                "algorithm": "fixed-component",
                "componentId": component,
                "baselineComponentSha256": sha256(baseline.encode("utf-8")).hexdigest(),
                "trainInputSha256": inputs_digest(train),
                "validationInputSha256": inputs_digest(validation),
                "replacement": replacement,
            }
        except UnicodeEncodeError:
            # A candidate can qualify through the worker only with UTF-8 source inputs.
            pass
    return output


def run_dspy_official(engine_id: Literal["dspy_mipro_v2", "dspy_gepa", "dspy_bootstrap_fewshot", "dspy_copro"], task: OptimizerTask) -> dict[str, Any]:
    if not _has("dspy"):
        raise RuntimeError("dspy_not_installed")
    dspy = importlib.import_module("dspy")
    class_name = {
        "dspy_mipro_v2": "MIPROv2",
        "dspy_gepa": "GEPA",
        "dspy_bootstrap_fewshot": "BootstrapFewShot",
        "dspy_copro": "COPRO",
    }[engine_id]
    optimizer = getattr(dspy, class_name, None) or getattr(getattr(dspy, "teleprompt", object()), class_name, None)
    if optimizer is None:
        raise RuntimeError(f"dspy_engine_unavailable:{class_name}")
    instance = optimizer()
    if hasattr(instance, "compile"):
        return _coerce_result(instance.compile(task.train_examples), engine_id)
    if callable(instance):
        return _coerce_result(instance(task.train_examples), engine_id)
    raise RuntimeError(f"dspy_engine_api_unsupported:{class_name}")


def run_tpe_official(
    *,
    edit_count: int,
    trials: int,
    seed: int,
    evaluate: Callable[[list[int]], float],
) -> list[int]:
    """Search combinations of approved edits using the caller's validation metric."""
    if not _has("optuna"):
        raise RuntimeError("optuna_not_installed")
    if (
        type(edit_count) is not int or not 1 <= edit_count <= 6
        or type(trials) is not int or not 3 <= trials <= 6
        or type(seed) is not int or not 0 <= seed <= 0xFFFF_FFFF
    ):
        raise ValueError("Invalid TPE search bounds")
    optuna = importlib.import_module("optuna")
    sampler = optuna.samplers.TPESampler(seed=seed, n_startup_trials=3)
    study = optuna.create_study(direction="maximize", sampler=sampler)
    dimensions = [f"edit_{index}" for index in range(edit_count)]
    baseline = dict.fromkeys(dimensions, False)
    study.enqueue_trial(baseline)
    study.enqueue_trial({**baseline, dimensions[0]: True})

    def objective(trial: Any) -> float:
        edits = [
            index for index, name in enumerate(dimensions)
            if trial.suggest_categorical(name, [False, True])
        ]
        score = evaluate(edits)
        if type(score) not in (int, float) or not -1 <= score <= 1:
            raise ValueError("Invalid TPE validation score")
        return score

    study.optimize(objective, n_trials=1 + trials)
    return [index for index, name in enumerate(dimensions) if study.best_params[name]]


def run_smac_official(
    *,
    edit_count: int,
    trials: int,
    seed: int,
    evaluate: Callable[[list[int]], float],
) -> list[int]:
    """Use SMAC ask/tell with a bounded space of approved Boolean edits."""
    if not _has("smac"):
        raise RuntimeError("smac_not_installed")
    if (
        type(edit_count) is not int or not 1 <= edit_count <= 6
        or type(trials) is not int or not 3 <= trials <= 6
        or type(seed) is not int or not 0 <= seed <= 0xFFFF_FFFF
    ):
        raise ValueError("Invalid SMAC search bounds")
    smac = importlib.import_module("smac")
    configspace = importlib.import_module("ConfigSpace")
    TrialValue = importlib.import_module("smac.runhistory.dataclasses").TrialValue
    names = [f"edit_{index}" for index in range(edit_count)]
    space = configspace.ConfigurationSpace(seed=seed)
    space.add([configspace.Categorical(name, [False, True], default=False) for name in names])
    total = min(1 + trials, 2 ** edit_count)

    best_score = float("-inf")
    winner: list[int] = []
    seen: set[tuple[int, ...]] = set()
    with TemporaryDirectory(prefix="open-evals-smac-") as directory:
        scenario = smac.Scenario(space, deterministic=True, output_directory=Path(directory), n_trials=total, seed=seed)
        default = space.get_default_configuration()
        first = configspace.Configuration(space, values={**dict(default), names[0]: True})
        design = smac.HyperparameterOptimizationFacade.get_initial_design(
            scenario, n_configs=0, additional_configs=[default, first],
        )
        intensifier = smac.HyperparameterOptimizationFacade.get_intensifier(scenario, max_config_calls=1)
        optimizer = smac.HyperparameterOptimizationFacade(
            scenario, initial_design=design, intensifier=intensifier, overwrite=True, logging_level=False,
        )
        for _ in range(total):
            trial = optimizer.ask()
            edits = tuple(index for index, name in enumerate(names) if trial.config[name])
            if edits in seen:
                raise RuntimeError("SMAC proposed a duplicate configuration")
            seen.add(edits)
            score = evaluate(list(edits))
            if type(score) not in (int, float) or not -1 <= score <= 1:
                raise ValueError("Invalid SMAC validation score")
            optimizer.tell(trial, TrialValue(cost=2.0 - score))
            if score > best_score:
                best_score = score
                winner = list(edits)
    return winner


def hill_climb(state: OptimizerState, evaluations: list[Evaluation]) -> OptimizerState:
    if state.blind_holdout_visible:
        raise ValueError("blind_holdout_must_not_be_visible_to_optimizer")
    if state.budget_remaining <= 0:
        return state
    best = max(evaluations, key=lambda item: (item.quality, item.safety, -item.cost, -item.latency), default=None)
    component = "decision-rules"
    patch_text = "Tighten eligibility verification and explicitly deny completion claims without tool confirmation."
    candidate = Candidate(
        candidate_id=f"{state.campaign_id}-hc-{state.generation + 1}",
        prompt_version_id=f"prompt-{state.campaign_id}-hc-{state.generation + 1}",
        parents=[best.candidate_id] if best else [],
        generation=state.generation + 1,
        mutation_operator="rewrite_one_component",
        hypothesis="A scoped rewrite should reduce policy failures without changing locked safety text.",
        affected_component_ids=[component],
        patch={component: patch_text},
    )
    return state.model_copy(update={"generation": state.generation + 1, "budget_remaining": state.budget_remaining - 1, "candidates": [*state.candidates, candidate]})


def structured_genetic_round(state: OptimizerState, seed: int = 7) -> OptimizerState:
    if state.blind_holdout_visible:
        raise ValueError("blind_holdout_must_not_be_visible_to_optimizer")
    rng = random.Random(seed + state.generation)
    operators = [
        "delete_one_instruction",
        "split_one_instruction",
        "tighten_rule",
        "relax_rule",
        "reorder_constraints",
        "add_example",
        "remove_example",
        "simplify_repetitive_language",
    ]
    operator = rng.choice(operators)
    candidate = Candidate(
        candidate_id=f"{state.campaign_id}-ga-{state.generation + 1}",
        prompt_version_id=f"prompt-{state.campaign_id}-ga-{state.generation + 1}",
        parents=[item.candidate_id for item in state.candidates[-2:]],
        generation=state.generation + 1,
        mutation_operator=operator,
        hypothesis=f"{operator} may improve instruction following while preserving safety.",
        affected_component_ids=["decision-rules"],
        patch={"decision-rules": operator.replace("_", " ")},
    )
    return state.model_copy(update={"generation": state.generation + 1, "candidates": [*state.candidates, candidate]})


def fapo_route(category: str) -> RouteDecision:
    routes = {
        "prompt deficiency": RouteDecision("prompt deficiency", "gepa_or_hill_climb", False, "prompt-addressable failures may use prompt optimizers"),
        "parameter deficiency": RouteDecision("parameter deficiency", "bounded_parameter_search", False, "parameters can be searched without prompt mutation"),
        "retrieval/data deficiency": RouteDecision("retrieval/data deficiency", "data_work_order", True, "retrieval fixes require owner review"),
        "evaluator defect": RouteDecision("evaluator defect", "instrument_review", True, "target prompt optimization must stop"),
        "dataset defect": RouteDecision("dataset defect", "instrument_review", True, "target prompt optimization must stop"),
        "pipeline structure": RouteDecision("pipeline structure", "sandboxed_structural_work_order", True, "structural work cannot auto-merge"),
        "transient provider failure": RouteDecision("transient provider failure", "retry_or_postpone", False, "provider instability should not mutate prompts"),
    }
    return routes.get(category, RouteDecision("unknown", "review", True, "ambiguous attribution needs more evidence"))


def _coerce_result(value: Any, engine: str) -> dict[str, Any]:
    if isinstance(value, BaseModel):
        payload = value.model_dump()
    elif isinstance(value, dict):
        payload = value
    else:
        payload = {"repr": repr(value)}
    return {"engine": engine, "result": payload}
