import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from open_evals_engine.contracts import EvalCase, EvalSetContract, MetricSpec
from open_evals_engine.evaluators import UnsupportedMetricError
from open_evals_engine.promptfoo_config import PromptfooConfigBuilder
from open_evals_engine.promptfoo_evaluation import (
    PromptfooEvaluationRunner,
    promptfoo_attempt_environment,
)
from open_evals_engine.provider_profiles import resolve_provider_profile


class PromptfooConfigTests(unittest.TestCase):
    def setUp(self):
        self.profile = SimpleNamespace(
            id="fixture.default",
            role="target",
            transport="promptfoo_builtin",
            model="fixture-model",
            promptfoo_id="fixture:chat:fixture-model",
            request={},
            fallbacks=(),
        )

    def builder(self, **callbacks):
        def resolve(profile_id, role):
            return resolve_provider_profile(
                profile_id,
                role=role,
                default_profile_id=lambda role: self.profile.id,
                lookup_profile={self.profile.id: self.profile}.get,
                lookup_model={
                    "fixture-model": SimpleNamespace(
                        provider="fixture",
                        status="active",
                        execution_ready=True,
                        supports_text=True,
                    )
                }.get,
            )

        return PromptfooConfigBuilder(
            resolve_provider=resolve,
            compile_rubric=lambda *args: self.fail("No rubric should be requested"),
            promptfoo_version=lambda: "0.123.0",
            **callbacks,
        )

    @staticmethod
    def arguments(metric):
        return dict(
            eval_set=EvalSetContract(
                name="fixture", target_slug="support", evaluators=(metric,)
            ),
            pairs=[EvalCase(input="hello", expected="hola", metadata={"id": "row-1"})],
            slug="support",
            mode="test",
            target_kind="invoke_platform_target",
            external_url=None,
            run_id="run-1",
            metadata={},
        )

    def build(self, metric, **callbacks):
        return self.builder(**callbacks).build_config(**self.arguments(metric))

    def test_compiles_using_only_the_hosts_fixture_registry(self):
        config = self.build(MetricSpec(name="response", metric_id="string_equals"))
        self.assertEqual(config["providers"][0]["id"], self.profile.promptfoo_id)
        self.assertEqual(
            config["providers"][0]["label"], "support:invoke_platform_target"
        )
        self.assertEqual(
            config["tests"][0]["assert"],
            [
                {
                    "metric": "response",
                    "type": "equals",
                    "value": "{{ expected }}",
                    "weight": 1.0,
                }
            ],
        )

    def test_python_assertion_requires_an_isolation_check_that_can_veto_it(self):
        metric = MetricSpec(
            name="fixture",
            metric_id="python_assertion",
            params={"source": "fixture.py"},
        )
        with self.assertRaisesRegex(
            UnsupportedMetricError, "requires host-approved isolation"
        ):
            self.build(metric)

        def deny(candidate):
            self.assertIs(candidate, metric)
            raise RuntimeError("fixture isolation unavailable")

        with self.assertRaisesRegex(RuntimeError, "fixture isolation unavailable"):
            self.build(metric, require_python_isolation=deny)

    @unittest.skipUnless(os.name == "posix", "Promptfoo uses process groups")
    def test_runs_compiled_contract_and_preserves_evidence_on_retry(self):
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            binary_fixture = """
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
if args == ["--version"]:
    print("0.123.0")
    sys.exit()
assert args[0] == "eval"
assert "--no-cache" in args
assert "open-evals-run-id=run-1" in args and "open-evals-slug=support" in args
config_path = Path(args[args.index("-c") + 1])
assert Path(os.environ["HOME"]) == config_path.parent == Path.cwd()
assert os.environ["PROMPTFOO_CACHE_PATH"] == str(config_path.parent / ".promptfoo-cache")
config = json.loads(config_path.read_text())
assert config["tests"][0]["assert"][0]["type"] == "equals"
result = {"results": [{"vars": {"row_id": "row-1"}, "success": False, "tokensUsed": 2}]}
Path(args[args.index("-o") + 1]).write_text(json.dumps(result))
sys.exit(100)
"""
            runner = PromptfooEvaluationRunner(
                self.builder(),
                executable=[sys.executable, "-I", "-B", "-c", binary_fixture],
                work_dir=root,
                serialize_config=json.dumps,
                working_directory=lambda attempt: attempt,
                environment=lambda attempt, use_cache: promptfoo_attempt_environment(
                    {}, run_dir=attempt, cache_root=root if use_cache else attempt
                ),
            )
            args = self.arguments(
                MetricSpec(name="response", metric_id="string_equals")
            )
            args["mode"] = "calibration"
            original = runner.run_eval(**args)
            self.assertEqual(original["status"], "completed", original.get("stderr"))
            original_result = Path(original["result_path"])
            original_bytes = original_result.read_bytes()
            retry = runner.run_eval(**args)
            self.assertEqual(retry["status"], "completed")
            self.assertEqual(retry["exit_code"], 100)
            self.assertEqual(retry["runtime_promptfoo_version"], "0.123.0")
            self.assertEqual(retry["output_items"][0]["row_id"], "row-1")
            self.assertEqual(retry["usage"]["tokens"], 2)
            self.assertEqual(retry["eval_id"], original["eval_id"])
            self.assertEqual(retry["config_text"], original["config_text"])
            self.assertNotEqual(retry["result_path"], str(original_result))
            self.assertEqual(original_result.read_bytes(), original_bytes)
