import sys
import types

import pytest

from open_evals_optimizers import (
    OptimizerState,
    OptimizerTask,
    capability_report,
    fapo_route,
    hill_climb,
    run_dspy_official,
    run_gepa_official,
    run_smac_official,
    run_tpe_official,
    structured_genetic_round,
)


def test_capability_report_is_honest_about_optional_engines():
    report = capability_report()
    assert any(item.id == "gepa" for item in report)
    assert any(item.id == "hill_climb" and item.enabled for item in report)


def test_hill_climb_never_sees_blind_holdout():
    state = OptimizerState(campaign_id="camp", budget_remaining=1, blind_holdout_visible=False)
    next_state = hill_climb(state, [])
    assert next_state.candidates[0].mutation_operator == "rewrite_one_component"


def test_blind_holdout_visibility_is_blocked():
    state = OptimizerState(campaign_id="camp", budget_remaining=1, blind_holdout_visible=True)
    try:
        hill_climb(state, [])
    except ValueError as error:
        assert "blind_holdout" in str(error)
    else:
        raise AssertionError("expected blind holdout guard")


def test_structured_ga_has_instruction_mutation_operators():
    state = structured_genetic_round(OptimizerState(campaign_id="camp"))
    assert state.candidates[0].mutation_operator in {
        "delete_one_instruction",
        "split_one_instruction",
        "tighten_rule",
        "relax_rule",
        "reorder_constraints",
        "add_example",
        "remove_example",
        "simplify_repetitive_language",
    }


def test_fapo_evaluator_defect_does_not_mutate_target_prompt():
    decision = fapo_route("evaluator defect")
    assert decision.engine == "instrument_review"
    assert decision.requires_review is True


def test_official_gepa_adapter_fails_honestly_when_missing(monkeypatch):
    monkeypatch.setattr("open_evals_optimizers.engines._has", lambda module: False)
    with pytest.raises(RuntimeError, match="gepa_not_installed"):
        run_gepa_official(OptimizerTask(prompt="base"), evaluate=None, propose=None)


def test_official_search_adapters_fail_honestly_when_missing():
    report = capability_report()
    if not any(item.id == "tpe" and item.enabled for item in report):
        with pytest.raises(RuntimeError, match="optuna_not_installed"):
            run_tpe_official(edit_count=1, trials=3, seed=7, evaluate=lambda _edits: 0)
    if not any(item.id == "smac" and item.enabled for item in report):
        with pytest.raises(RuntimeError, match="smac_not_installed"):
            run_smac_official(edit_count=1, trials=3, seed=7, evaluate=lambda _edits: 0)


def test_tpe_scores_real_edit_combinations_with_a_fixed_trial_budget():
    pytest.importorskip("optuna")
    evaluated = []

    def objective(edits):
        evaluated.append(edits)
        return -1 if 1 in edits else int(0 in edits)

    winner = run_tpe_official(edit_count=2, trials=6, seed=7, evaluate=objective)
    assert len(evaluated) == 7
    assert evaluated[0] == []
    assert [0] in evaluated and any(1 in edits for edits in evaluated)
    assert winner == [0]


@pytest.mark.parametrize("edit_count", [1, 2, 6])
def test_smac_scores_distinct_configurations_and_preserves_first_best(edit_count):
    pytest.importorskip("smac")
    evaluated = []

    def objective(edits):
        evaluated.append(tuple(edits))
        return int(0 in edits)

    assert run_smac_official(edit_count=edit_count, trials=6, seed=7, evaluate=objective) == [0]
    assert len(evaluated) == len(set(evaluated)) == min(7, 2 ** edit_count)
    assert evaluated[:2] == [(), (0,)]


@pytest.fixture
def gepa_task():
    pytest.importorskip("gepa")
    return OptimizerTask(
        prompt="base",
        mutable_component_ids=["policy"],
        train_examples=[{"id": "train-1"}],
        validation_examples=[{"id": "val-1"}, {"id": "val-2"}],
        max_metric_calls=7,
    )


def test_official_gepa_uses_training_feedback_and_selects_on_search_validation(gepa_task):
    calls = []

    def evaluate(prompt, example):
        row_id = example.pop("id")
        calls.append((prompt, row_id))
        return float(prompt == "improved"), f"feedback for {row_id}"

    def propose(prompt, feedback):
        assert prompt == "base"
        assert feedback == [{"score": 0.0, "feedback": "feedback for train-1"}]
        return "improved"

    result = run_gepa_official(gepa_task, evaluate=evaluate, propose=propose)
    assert result == {
        "engine": "gepa",
        "result": {
            "selection": "search_validation",
            "component_id": "policy",
            "prompt": "improved",
            "baseline_validation_score": 0.0,
            "validation_score": 1.0,
            "metric_calls": 6,
            "proposal_calls": 1,
        },
    }
    assert calls == [
        ("base", "val-1"), ("base", "val-2"), ("base", "train-1"),
        ("improved", "train-1"), ("improved", "val-1"), ("improved", "val-2"),
    ]
    assert gepa_task.train_examples == [{"id": "train-1"}]


def test_official_gepa_stops_before_a_round_that_cannot_be_funded(gepa_task):
    gepa_task.max_metric_calls = 5

    def evaluate(_prompt, row):
        assert row["id"].startswith("val")
        return 0.0, "baseline"

    def propose(*_args):
        pytest.fail("GEPA began an unfunded round")

    result = run_gepa_official(gepa_task, evaluate=evaluate, propose=propose)["result"]
    assert result["prompt"] == "base"
    assert result["metric_calls"] == 2
    assert result["proposal_calls"] == 0


def test_official_gepa_improves_the_incumbent_across_two_rounds(gepa_task):
    gepa_task.max_metric_calls = 10
    scores = {"base": 0.0, "first": 0.5, "second": 1.0}
    parents = []

    def propose(prompt, _feedback):
        parents.append(prompt)
        return {"base": "first", "first": "second"}[prompt]

    result = run_gepa_official(
        gepa_task, evaluate=lambda prompt, row: (scores[prompt], row["id"]), propose=propose,
    )["result"]
    assert parents == ["base", "first"]
    assert result["prompt"] == "second"
    assert result["metric_calls"] == 10
    assert result["proposal_calls"] == 2


def test_official_gepa_respects_a_proposal_budget_even_with_metrics_remaining(gepa_task):
    gepa_task.max_metric_calls = 10
    result = run_gepa_official(
        gepa_task, evaluate=lambda prompt, row: (float(prompt == "improved") / 2, row["id"]),
        propose=lambda *_: "improved", max_proposals=1,
    )["result"]
    assert result["prompt"] == "improved"
    assert result["metric_calls"] == 6
    assert result["proposal_calls"] == 1


def test_official_gepa_prefers_baseline_when_proposal_only_improves_training(gepa_task):
    def evaluate(prompt, row):
        if row["id"].startswith("train"):
            return float(prompt == "overfit"), "training feedback"
        return (0.5 if prompt == "base" else 0.25), "validation feedback"

    result = run_gepa_official(
        gepa_task, evaluate=evaluate, propose=lambda *_: "overfit",
    )["result"]
    assert result["prompt"] == "base"
    assert result["validation_score"] == 0.5
    assert result["metric_calls"] == 6
    assert result["proposal_calls"] == 1


def test_gepa_exports_worker_qualification_search_with_node_compatible_input_pins(gepa_task):
    gepa_task.prompt = "Same text"
    gepa_task.mutable_component_ids = ["rules"]
    gepa_task.train_examples = [{"id": "train-1", "input": 'Entrena 🙂\n"uno"'}]
    gepa_task.validation_examples = [{"id": "validation-1", "input": "Valida\tacción"}]

    def evaluate(prompt, row):
        return float(prompt == "Repaired"), row["input"]

    result = run_gepa_official(gepa_task, evaluate=evaluate, propose=lambda *_: "Repaired")
    assert result["qualification_search"] == {
        "algorithm": "fixed-component",
        "componentId": "rules",
        "baselineComponentSha256": "d963de6e9c06fad2ccffe9fd346906bc89bf6a838bbd02926a5dd7005ce174af",
        "trainInputSha256": "4a67b5170b098e76b5c4b8062dc2ccd652ff8e05d098049c96d34b6f4440cc45",
        "validationInputSha256": "f7ed4c8cd961d342ca260a158e4477c92244499a56df40ffea3453b016c60ea8",
        "replacement": "Repaired",
    }
    retained = run_gepa_official(gepa_task, evaluate=evaluate, propose=lambda *_: "Same text")
    assert "qualification_search" not in retained


def test_official_gepa_rejects_reused_row_ids_before_callbacks(gepa_task):
    gepa_task.validation_examples = gepa_task.train_examples

    def unexpected(*_args):
        pytest.fail("GEPA invoked a callback for overlapping splits")

    with pytest.raises(ValueError, match="unique IDs"):
        run_gepa_official(gepa_task, evaluate=unexpected, propose=unexpected)


def test_official_gepa_fails_when_proposal_callback_returns_invalid_text(gepa_task):
    with pytest.raises(ValueError, match="nonempty component text"):
        run_gepa_official(
            gepa_task, evaluate=lambda *_: (0.0, "feedback"), propose=lambda *_: "  ",
        )


def test_official_gepa_fails_when_metric_returns_nonfinite_score(gepa_task):
    with pytest.raises(ValueError, match="score in"):
        run_gepa_official(
            gepa_task, evaluate=lambda *_: (float("nan"), "feedback"), propose=lambda *_: "new",
        )


def test_dspy_adapter_calls_official_compile_shape(monkeypatch):
    fake = types.ModuleType("dspy")

    class MIPROv2:
        def compile(self, examples):
            return {"compiled_examples": len(examples)}

    fake.MIPROv2 = MIPROv2
    monkeypatch.setitem(sys.modules, "dspy", fake)
    monkeypatch.setattr("open_evals_optimizers.engines._has", lambda module: module == "dspy")
    result = run_dspy_official("dspy_mipro_v2", OptimizerTask(prompt="base", train_examples=[{"x": 1}]))
    assert result["engine"] == "dspy_mipro_v2"
    assert result["result"]["compiled_examples"] == 1
