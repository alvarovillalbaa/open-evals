"""Exercise the Clous pinned runner with vendored and wheel-backed batch policies."""

from __future__ import annotations

import argparse
import importlib
import json
import os
import subprocess
import sys
from contextlib import nullcontext
from dataclasses import replace
from functools import partial
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from zipfile import ZipFile

INSTRUMENT = (
    "services/ai/evals/execution/batches.py",
    "services/ai/evals/execution/pinned.py",
    "services/ai/evals/repository_execution.py",
)


def _probe(
    root: Path, engine: Path, stage: Path, mode: str, *, report_parity=False
) -> dict:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from check_clous_coverage_cutover import _CandidateFinder
    from django.conf import settings

    sys.path[:0] = [str(engine), str(root)]
    settings.configure(BASE_DIR=root)
    finder = _CandidateFinder(root)
    if mode in {"wheel", "old"}:
        sys.meta_path.insert(0, finder)
    namespace = "clous_evals_core" if mode == "vendor" else "open_evals_engine"
    contract = importlib.import_module(f"{namespace}.contracts")
    calls = []
    omit_usage = False

    def materialize(batch, **_):
        calls.append([row.row_id for row in batch])
        usage = {"available": not omit_usage, "cost_usd": 0.25, "tokens": 5}
        return [
            replace(row, metadata={**row.metadata, "eval_target_usage": usage})
            for row in batch
        ]

    def unexpected(*_args, **_kwargs):
        raise AssertionError("A fixture crossed a provider or storage boundary")

    fixture = {
        "evaluations.services.production": SimpleNamespace(
            validate_execution=lambda _: None
        ),
        "lib.configs.evals_config": SimpleNamespace(get_eval_set_contract=unexpected),
        "services.ai.evals.contextual_execution": SimpleNamespace(
            materialize_batch=materialize, prepare_pairs=unexpected
        ),
        "services.ai.evals.promptfoo_provider": SimpleNamespace(
            PromptfooEvalsProvider=unexpected
        ),
        "services.ai.evals.targets": SimpleNamespace(
            EvalTargetCancelled=type("EvalTargetCancelled", (Exception,), {})
        ),
        "services.security.encryption": SimpleNamespace(
            get_encryption_service=unexpected
        ),
    }
    with patch.dict(sys.modules, fixture):
        from services.ai.evals import repository_execution as repository
        from services.ai.evals.execution import batches, pinned
        from services.ai.evals.execution.errors import EvaluationExecutionError

        metadata = [
            {"key": key, "value_type": "string", "string_value": value}
            for key, value in {
                "provisioned_by": "provision_eval_runs",
                "instrument_commit": "candidate",
            }.items()
        ]
        execution = SimpleNamespace(
            pk="run",
            repository_commit="baseline",
            target_key="fixture",
            configuration_checksum=repository.tree_checksum(
                stage, ("fixture.py",), slug="fixture"
            ),
            dataset_revision=SimpleNamespace(
                pk="revision", checksum="d" * 64, row_count=5
            ),
            execution_adapter_key="provided_output",
            execution_adapter_version=1,
            plan_fingerprint="a" * 64,
            grader_key="synthetic-set",
            grader_version=1,
            calibration_key="",
            target_object_id="target",
            evaluator_pins={},
            target_content_type=SimpleNamespace(
                model_class=lambda: SimpleNamespace(
                    _meta=SimpleNamespace(label="fixture.Target")
                )
            ),
        )
        # Read a checked receipt from the bounded stage using the real verifier.
        verify = partial(repository.verify_repository_execution, root=stage)
        dataset = contract.EvalDatasetContract(
            name="rows", dataset_kind="synthetic_seed"
        )
        evaluator = contract.MetricSpec(name="valid", metric_id="json_valid")
        eval_set = contract.EvalSetContract(
            name="synthetic-set",
            target_slug="fixture",
            evaluators=(evaluator,),
            eval_set_threshold=contract.EvalThreshold("eval_set", 90),
        )
        execution.plan_snapshot = {
            "metadata": metadata,
            "mode": "pr",
            "execution": {"provider": "promptfoo", "provider_version": 1},
            "thresholds": {"dataset_pass_rate_threshold": 90},
        }

        def run(*, bad_first=False, budget=None, cancel=False, grade=unexpected):
            calls.clear()
            execution.plan_snapshot["stop_policy"] = {"batch_size": 2, **(budget or {})}
            pairs = [
                contract.EvalCase(
                    input="synthetic",
                    output="invalid" if bad_first and number == 0 else "{}",
                    metadata={"row_id": str(number)},
                )
                for number in range(5)
            ]
            with (
                patch.object(
                    pinned,
                    "prepare_pinned_evidence",
                    return_value=(eval_set, dataset, pairs),
                ),
                patch.object(
                    pinned,
                    "_cancellation_requested",
                    side_effect=lambda _: cancel and bool(calls),
                ),
            ):
                result = pinned.execute_pinned_evaluation(
                    execution, provider=SimpleNamespace(run_eval=grade)
                )
            assert [row for batch in calls for row in batch] == result[
                "executed_row_ids"
            ]
            return result

        def summarize(result):
            return {
                key: result[key]
                for key in (
                    "status",
                    "executed_row_ids",
                    "unrun_row_ids",
                    "batch_progress",
                    "final_report",
                )
            }

        legacy_progress = getattr(batches, "update_row_batch_progress", None)
        observe_legacy = (
            patch.object(batches, "update_row_batch_progress", wraps=legacy_progress)
            if legacy_progress is not None
            else nullcontext()
        )
        with (
            patch.object(repository, "behavior_sources", return_value=("fixture.py",)),
            patch.object(repository, "verify_repository_execution", verify),
            observe_legacy as vendored_update,
        ):
            if mode == "source":
                try:
                    run()
                except EvaluationExecutionError as exc:
                    assert "installed Open Evals engine" in str(exc) and not calls
                else:
                    raise AssertionError(
                        "Repository execution accepted an unattested source tree"
                    )
                execution.plan_snapshot["metadata"] = []
                evidence = None
            else:
                evidence = verify(execution)
            if mode == "old":
                try:
                    run()
                except EvaluationExecutionError as exc:
                    assert "does not support batch stopping" in str(exc) and not calls
                else:
                    raise AssertionError("A wheel without batch stopping started a run")
                return {
                    "missing_capability_rejected_before_materialization": True,
                    "engine": evidence["engine_source_sha256"],
                }

            def check(result, status, rows, reason=None):
                assert result["status"] == status, result
                assert len(result["executed_row_ids"]) == rows, result
                assert (result["batch_progress"]["stop_reason"] or {}).get(
                    "type"
                ) == reason, result
                return summarize(result)

            outcomes = {
                "complete": check(run(), "passed", 5),
                "impossible": check(
                    run(bad_first=True), "withheld", 2, "dataset_pass_impossible"
                ),
                "token_budget": check(
                    run(budget={"max_tokens": 10}),
                    "withheld",
                    2,
                    "token_limit_exceeded",
                ),
                "zero_budget": check(
                    run(budget={"max_cost_usd": 0}), "withheld", 0, "zero_budget"
                ),
                "cancelled": check(run(cancel=True), "cancelled", 2),
            }
            omit_usage = True
            outcomes["missing_usage"] = check(
                run(budget={"max_tokens": 500}),
                "withheld",
                2,
                "usage_missing_for_budget_enforcement",
            )
            if mode == "vendor":
                assert vendored_update.call_count
            elif mode in {"cutover", "source"}:
                assert vendored_update is None
                execution.plan_snapshot["metadata"] = []
                omit_usage = False
                ordinary = run()
                assert ordinary["repository_execution"] is None
                assert summarize(ordinary) == outcomes["complete"]
            else:
                vendored_update.assert_not_called()
            if report_parity:
                from open_evals_engine.run_plan import encode_plan_metadata
                from services.ai.evals.execution.artifacts import canonical_json_bytes

                execution.plan_snapshot["metadata"] = []
                omit_usage = False
                full_results = {
                    "complete": run(),
                    "failed_score": run(
                        bad_first=True, budget={"math_early_stop": False}
                    ),
                    "cancelled": run(cancel=True),
                    "partial_budget": run(budget={"max_tokens": 10}),
                    "complete_over_budget": run(budget={"max_tokens": 24}),
                    "zero_budget": run(budget={"max_tokens": 0}),
                }
                original_eval_set = eval_set
                eval_set = replace(
                    eval_set,
                    eval_set_threshold=replace(
                        eval_set.eval_set_threshold, failure_policy="hard_fail"
                    ),
                )
                full_results["hard_failure"] = run(
                    bad_first=True, budget={"math_early_stop": False}
                )
                eval_set = original_eval_set
                assert full_results["hard_failure"]["status"] == "failed"
                assert (
                    full_results["hard_failure"]["final_report"]["recommended_action"]
                    == "block"
                )
                execution.plan_snapshot["metadata"] = encode_plan_metadata(
                    {
                        "coverage": "local_only_partial",
                        "excluded_evaluators": ["quality"],
                    }
                )
                execution.plan_snapshot["evaluator_names"] = ["valid"]
                full_results["local_only_partial"] = run()
                execution.plan_snapshot["metadata"] = []
                execution.plan_snapshot["evaluator_names"] = ["quality"]
                judge = contract.MetricSpec(name="quality", metric_id="llm_rubric")
                eval_set = replace(eval_set, evaluators=(judge,))
                execution.evaluator_pins = {
                    "evaluators": [
                        {
                            "evaluator_name": "quality",
                            "kind": "llm_judge",
                            "can_influence_gate": False,
                        }
                    ]
                }

                def grade(*, failure=False, pairs, **_):
                    return {
                        "status": "completed",
                        "output_items": [
                            {
                                "row_id": pair.row_id,
                                "results": [
                                    {
                                        "name": "quality",
                                        "error": "fixture verifier failure",
                                    }
                                    if failure
                                    else {
                                        "name": "quality",
                                        "value": 100,
                                        "passed": True,
                                    }
                                ],
                            }
                            for pair in pairs
                        ],
                        "usage": {"available": True, "cost_usd": 0, "tokens": 0},
                    }

                full_results["shadow_only"] = run(grade=grade)
                eval_set = replace(eval_set, evaluators=(evaluator, judge))
                execution.plan_snapshot["evaluator_names"] = ["valid", "quality"]
                full_results["mixed_shadow"] = run(grade=partial(grade, failure=True))
                execution.evaluator_pins["evaluators"][0]["can_influence_gate"] = True
                full_results["authorized_inconclusive"] = run(
                    grade=partial(grade, failure=True),
                    budget={"math_early_stop": False},
                )
                assert full_results["shadow_only"]["status"] == "withheld"
                assert full_results["mixed_shadow"]["status"] == "passed"
                assert full_results["authorized_inconclusive"]["status"] == "withheld"
                assert full_results["complete_over_budget"]["unrun_row_ids"] == []
                assert (
                    full_results["complete_over_budget"]["final_report"][
                        "comparability"
                    ]
                    == "execution_policy_stop"
                )
                assert (
                    full_results["local_only_partial"]["coverage"]["promotion_eligible"]
                    is False
                )
        proof = {"cases": outcomes, "translated_consumers": finder.rewritten}
        if report_parity:
            proof["reports"] = {
                name: {
                    "sha256": sha256(canonical_json_bytes(result)).hexdigest(),
                    "status": result["status"],
                    "comparability": result["final_report"]["comparability"],
                }
                for name, result in full_results.items()
            }
        if mode in {"wheel", "cutover", "source"}:
            from open_evals_engine.batching import RowBatchProgress

            assert (
                Path(sys.modules[RowBatchProgress.__module__].__file__)
                .resolve()
                .is_relative_to(engine)
            )
            assert not any(
                name.split(".", 1)[0] == "clous_evals_core" for name in sys.modules
            )
            if evidence is not None:
                proof["engine"] = evidence["engine_source_sha256"]
            if mode in {"cutover", "source"}:
                portable = getattr(batches, "execute_portable_batches", None)
                if portable is None:
                    from open_evals_engine import matrix

                    assert batches.evaluate_core_metrics is matrix.evaluate_core_metrics
                else:
                    from open_evals_engine.batch_execution import execute_row_batches

                    assert portable is execute_row_batches
                    assert (
                        Path(sys.modules[portable.__module__].__file__)
                        .resolve()
                        .is_relative_to(engine)
                    )
                proof["ordinary_run_matches"] = True
            if mode == "source":
                proof["repository_without_install_rejected_before_materialization"] = (
                    True
                )
        return proof


def _stage(root: Path, stage: Path, pin: dict | None) -> None:
    from open_evals_engine.artifacts import encode_artifact

    for relative in INSTRUMENT:
        target = stage / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((root / relative).read_bytes())
    behavior = b"scenario = 'synthetic'\n"
    (stage / "fixture.py").write_bytes(behavior)
    instrument = sha256(
        b"".join(
            b"path="
            + relative.encode()
            + b"\n"
            + (stage / relative).read_bytes()
            + b"\n"
            for relative in sorted(INSTRUMENT)
        )
    ).hexdigest()
    identity = {"instrument_checksum": instrument}
    if pin is not None:
        raw_pin = encode_artifact(pin)
        path = stage / "packages/open-evals-engine.pin.json"
        path.parent.mkdir()
        path.write_bytes(raw_pin)
        pin_digest = sha256(raw_pin).hexdigest()
        source = pin["source_sha256"]
        identity.update(
            instrument_checksum=sha256(
                f"repository={instrument}\npin={pin_digest}\nengine={source}\n".encode()
            ).hexdigest(),
            engine_source_sha256=source,
            engine_wheel_sha256=pin["wheel_sha256"],
        )
    receipt = {
        "evaluation_execution_id": "run",
        "behavior_commit": "baseline",
        "instrument_commit": "candidate",
        "behavior_checksum": sha256(
            b"slug=fixture\npath=fixture.py\n" + behavior + b"\n"
        ).hexdigest(),
        **identity,
    }
    (stage / ".clous-evaluation-source.json").write_bytes(encode_artifact(receipt))


def main() -> None:
    from open_evals_engine.distribution import pin_engine_wheel

    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("clous-root", "clous-python", "wheel", "prior-wheel"):
        parser.add_argument(f"--{argument}", type=Path, required=True)
    args = parser.parse_args()
    root = args.clous_root.resolve()
    with TemporaryDirectory(prefix="open-evals-batch-cutover-") as scratch:
        results = {}
        for mode, wheel in (
            ("vendor", None),
            ("wheel", args.wheel),
            ("old", args.prior_wheel),
        ):
            temporary = Path(scratch).resolve() / mode
            stage = temporary / "stage"
            stage.mkdir(parents=True)
            package = root / "packages/clous-evals-core"
            pin = None
            if wheel is not None:
                pin = pin_engine_wheel(wheel)
                package = temporary / "package"
                with ZipFile(wheel) as archive:
                    archive.extractall(package)
            _stage(root, stage, pin)
            child = subprocess.run(
                [
                    "/usr/bin/sandbox-exec",
                    "-p",
                    "(version 1)(allow default)(deny network*)(deny file-write*)",
                    str(args.clous_python.absolute()),
                    "-I",
                    "-B",
                    str(Path(__file__).resolve()),
                    "--probe",
                    str(root),
                    str(package),
                    str(stage),
                    mode,
                ],
                cwd=root,
                env={"PATH": os.defpath},
                capture_output=True,
                check=False,
                timeout=30,
            )
            if child.returncode:
                raise SystemExit(child.stderr.decode())
            results[mode] = json.loads(child.stdout)
    assert results["wheel"]["cases"] == results["vendor"]["cases"]
    print(
        json.dumps(
            {
                "cases": results["wheel"]["cases"],
                "engine_source_sha256": results["wheel"]["engine"],
                "translated_consumers": results["wheel"]["translated_consumers"],
                "prior_wheel": results["old"],
                "matching_reports": True,
                "clous_sources": {
                    path: sha256((root / path).read_bytes()).hexdigest()
                    for path in INSTRUMENT
                },
            },
            sort_keys=True,
            indent=2,
        )
    )


if __name__ == "__main__":
    if len(sys.argv) == 6 and sys.argv[1] in {"--probe", "--probe-reports"}:
        print(
            json.dumps(
                _probe(
                    *(Path(value) for value in sys.argv[2:5]),
                    sys.argv[5],
                    report_parity=sys.argv[1] == "--probe-reports",
                )
            )
        )
    else:
        main()
