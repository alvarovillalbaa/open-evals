"""Exercise score-free Clous preview projections and portable protocol sealing."""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from check_clous_calibration_export import ALIAS, ARMS, DATASET, ROW, RUNS, fixture
from check_clous_release_parity import _archive_helpers, _module

from open_evals_engine.calibration.paired import (
    execute_pair_protocol,
    prepare_pair_protocol_from_previews,
    verify_pair_record,
)


@dataclass(frozen=True)
class EvalSet:
    target_slug: str
    evaluators: tuple


def verify_preview(root: Path, *, use_open_evals: bool = False) -> dict[str, str]:
    sys.path.insert(0, str(root))
    if use_open_evals:
        from open_evals_engine.evidence import DEFAULT_JUDGE_VIEW
        from open_evals_engine.promptfoo_results import (
            output_items_from_promptfoo_results,
            rubric_component_metadata,
        )
    else:
        sys.path.insert(0, str(root / "packages/clous-evals-core"))
        from clous_evals_core.evidence import DEFAULT_JUDGE_VIEW
        from services.ai.evals.promptfoo_results import (
            output_items_from_promptfoo_results,
            rubric_component_metadata,
        )

    from services.ai.evals.judge_capture import (
        JUDGE_EVIDENCE_HEADER,
        compile_judge_capture,
    )

    directory = root / "services/ai/evals"
    local = _module(
        directory / "providers/calibration_preview.py",
        "preview_local_provider_fixture",
        {},
    )
    _sealed, sources, executions, results = fixture("stability")
    for arm, identifier in RUNS.items():
        executions[identifier].run.status = "queued"
        executions[identifier].rubric = arm
        executions[identifier].plan_snapshot["metadata"] = [
            {
                "key": "calibration_slot",
                "value_type": "string",
                "string_value": f"slot-{arm}",
            }
        ]
    member = SimpleNamespace(user=object(), workspace=object())
    state = SimpleNamespace(
        value="baseline", calls=[], before_read=None, payload="synthetic case"
    )
    scratch = []

    def get(**selection):
        assert selection["actor"] is member.user
        assert selection["workspace"] is member.workspace
        assert selection["workspace_member"] is member
        execution = executions[selection["evaluation_execution_id"]]
        if state.before_read:
            state.before_read(execution)
        state.value = execution.rubric
        return execution

    def prepare(execution):
        state.calls.append("prepare")
        evaluator = SimpleNamespace(name="quality", metric_id="llm_rubric")
        return EvalSet("fixture", (evaluator,)), None, [SimpleNamespace(row_id=ROW)]

    def materialize(rows, *, plan, should_cancel):
        assert plan["target_kind"] == "provided_output" and not should_cancel()
        state.calls.append("materialize")
        return rows

    def redact(rows):
        state.calls.append("redact")
        return rows

    artifacts = _archive_helpers(root)
    with TemporaryDirectory(prefix="calibration-preview-binary-fixture-") as sandbox:
        base_dir = Path(sandbox)
        package = base_dir / "node_modules/promptfoo"
        package.mkdir(parents=True)
        (package / "package.json").write_text(
            json.dumps({"version": "0.124.0", "bin": {"promptfoo": "runner.js"}})
        )
        (package / "runner.js").touch()

        class Renderer:
            def __init__(self, *, work_dir):
                self.base_dir, self.work_dir = base_dir, Path(work_dir)
                scratch.append(self.work_dir)

            def build_config(self, **_kwargs):
                template = (
                    f"SYSTEM:\n{state.value}\n\nUSER:\n{JUDGE_EVIDENCE_HEADER}"
                    + DEFAULT_JUDGE_VIEW.render_evidence_block()
                )
                assertion = {
                    "type": "llm-rubric",
                    "metric": "quality",
                    "value": template,
                }
                binding = compile_judge_capture(
                    assertion,
                    DEFAULT_JUDGE_VIEW,
                    provider_fingerprint="fixture",
                    promptfoo_version="0.124.0",
                )
                assertion["provider"] = {
                    "id": "remote-inference-placeholder",
                    "label": "fixture",
                    "config": {"judge_capture": binding},
                }
                return {
                    "providers": [{"id": "remote-target-placeholder"}],
                    "tests": [
                        {
                            "vars": {"input": state.payload, "output": "frozen answer"},
                            "assert": [assertion],
                        }
                    ],
                }

            def run_eval(self, **kwargs):
                assert (
                    kwargs["mode"] == "calibration"
                    and kwargs["target_kind"] == "provided_output"
                )
                assert self._subprocess_cwd(self.work_dir) == self.work_dir
                with patch.dict(
                    os.environ,
                    {
                        "OPENAI_API_KEY": "fixture",
                        "PROMPTFOO_CONFIG_DIR": "/fixture-shared-config",
                    },
                ):
                    env = self._subprocess_env(self.work_dir)
                assert (
                    "OPENAI_API_KEY" not in env
                    and env["PROMPTFOO_DISABLE_TELEMETRY"] == "true"
                )
                assert env["PROMPTFOO_CONFIG_DIR"] == str(self.work_dir / ".promptfoo")
                config = self.build_config(**kwargs)
                test = config["tests"][0]
                (assertion,) = test["assert"]
                judge = assertion["provider"]
                target = config["providers"][0]
                assert judge["id"] == target["id"] and judge["id"].startswith("file://")
                result = local.call_api("", target, {"vars": test["vars"]})
                rubric = (
                    assertion["value"]
                    .replace("{{ input }}", state.payload)
                    .replace("{{ output }}", result["output"])
                )
                grade = local.call_api(
                    rubric,
                    judge,
                    {
                        "prompt": {"label": "llm-rubric", "raw": rubric},
                        "vars": {"output": result["output"], "rubric": rubric},
                    },
                )
                return {
                    "status": "completed",
                    "output_items": output_items_from_promptfoo_results(
                        [
                            {
                                "vars": {"row_id": ROW},
                                "gradingResult": {
                                    "componentResults": [
                                        {
                                            "assertion": assertion,
                                            "pass": True,
                                            "score": 1,
                                            "metadata": grade["metadata"],
                                        }
                                    ]
                                },
                            }
                        ]
                    ),
                }

        def result(evaluation_execution_id, **authority):
            get(evaluation_execution_id=evaluation_execution_id, **authority)
            return results[evaluation_execution_id]

        service = SimpleNamespace(get=get, result=result)
        export = _module(
            directory / "calibration_export.py",
            "preview_export_fixture",
            {
                "services.ai.evals.execution.artifacts": artifacts,
                "services.ai.evals.run": SimpleNamespace(
                    EvaluationExecutionService=service
                ),
            },
        )
        runtime = _module(
            directory / "calibration_preview.py",
            "preview_runtime_fixture",
            {
                "services.ai.evals.calibration_export": export,
                "services.ai.evals.contextual_execution": SimpleNamespace(
                    materialize_batch=materialize
                ),
                "services.ai.evals.execution.pinned": SimpleNamespace(
                    prepare_pinned_evidence=prepare
                ),
                "services.ai.evals.privacy": SimpleNamespace(redact_pairs=redact),
                "services.ai.evals.promptfoo_capabilities": SimpleNamespace(
                    installed_promptfoo_version=lambda: "0.124.0"
                ),
                "services.ai.evals.promptfoo_provider": SimpleNamespace(
                    PromptfooEvalsProvider=Renderer
                ),
                "services.ai.evals.repository_execution": SimpleNamespace(
                    verify_repository_execution=lambda run: None
                ),
                "services.ai.evals.run": SimpleNamespace(
                    EvaluationExecutionService=service
                ),
                "services.ai.evals.promptfoo_results": SimpleNamespace(
                    rubric_component_metadata=rubric_component_metadata
                ),
            },
        )
        with patch.dict(
            sys.modules,
            {
                "evaluations.services.production": SimpleNamespace(
                    validate_execution=lambda run: None
                )
            },
        ):

            def preview(arm):
                return runtime.preview_clous_calibration_run(
                    workspace_member=member, slot=f"slot-{arm}", sources=sources
                )

            previews = {arm: preview(arm) for arm in ARMS}
            assert state.calls == ["prepare", "materialize", "redact"] * 2
            assert all(not path.exists() for path in scratch)
            assert previews["baseline"]["rows"] == previews["candidate"]["rows"]
            assert (
                previews["baseline"]["instrument_sha256"]
                != previews["candidate"]["instrument_sha256"]
            )
            assert all(item["dataset_sha256"] == DATASET for item in previews.values())
            assert all(item["rows"].keys() == {ALIAS} for item in previews.values())
            sealed = prepare_pair_protocol_from_previews(
                {"check": "stability", "threshold": 5, "pairs": [previews]}
            )
            assert all(
                private not in json.dumps(sealed)
                for private in (ROW, "frozen answer", *RUNS.values())
            )
            controls = (
                ("package:fixture:load", "literal case"),
                ("{{ expected }}", "literal case"),
                ({"$ref": "fixture.json"}, "literal case"),
            )
            for payload, expected in controls:
                state.payload = payload
                try:
                    preview("baseline")
                except ValueError as error:
                    assert expected in str(error)
                else:
                    raise AssertionError("Nonliteral content reached the renderer")
            state.payload = "synthetic case"
            with patch.object(
                runtime, "installed_promptfoo_version", return_value="0.121.17"
            ):
                try:
                    preview("baseline")
                except ValueError as error:
                    assert "pinned installed Promptfoo" in str(error)
                else:
                    raise AssertionError("Preview accepted an unpinned build")
            count = iter(("queued", "running"))
            state.before_read = lambda execution: setattr(
                execution.run, "status", next(count)
            )
            try:
                preview("baseline")
            except ValueError as error:
                assert "started before preview" in str(error)
            else:
                raise AssertionError(
                    "Preview accepted a run that started while rendering"
                )

    state.before_read = None
    for arm, identifier in RUNS.items():
        executions[identifier].run.status = "succeeded"
        case_receipt = results[identifier]["rows"][0]["assertions"][0]["judge_prompt"][
            "case"
        ]
        case_receipt.update(
            sha256=previews[arm]["rows"][ALIAS],
            instrument_sha256=previews[arm]["instrument_sha256"],
        )

    def collect():
        return export.export_clous_calibration_input(
            workspace_member=member,
            sealed=sealed,
            retained_fingerprint=sealed["fingerprint"],
            sources=sources,
        )

    record = execute_pair_protocol(collect())
    assert record["decision"] == "fail"
    verification = verify_pair_record(
        {"record": record, "fingerprint": record["fingerprint"]}
    )
    assert verification == {
        "verified": True,
        "fingerprint": record["fingerprint"],
        "decision": "fail",
    }
    case_receipt["sha256"] = "0" * 64
    try:
        collect()
    except ValueError as error:
        expected = (
            "receipt_calibration_measurement_mismatch"
            if use_open_evals
            else "bound to its reserved evidence"
        )
        assert expected in str(error)
    else:
        raise AssertionError("Archive accepted a measurement against a changed case")
    return {
        "protocol_fingerprint": sealed["fingerprint"],
        "report_fingerprint": record["fingerprint"],
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("--clous-root", type=Path, required=True)
    cli.add_argument("--use-open-evals", action="store_true")
    arguments = cli.parse_args()
    print(
        json.dumps(
            verify_preview(
                arguments.clous_root, use_open_evals=arguments.use_open_evals
            )
        )
    )
