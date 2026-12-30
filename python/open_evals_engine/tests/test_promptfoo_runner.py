import json
import os
import signal
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from open_evals_engine.promptfoo_runner import (
    prepare_promptfoo_run_directory,
    run_promptfoo,
)


@unittest.skipUnless(os.name == "posix", "Promptfoo cancellation uses process groups")
class PromptfooRunnerTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="open-evals-promptfoo-runner-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.directory = self.root / "run"

    def run_child(self, source, *, cache_enabled=False, **callbacks):
        attempt = prepare_promptfoo_run_directory(self.directory)
        return run_promptfoo(
            [sys.executable, "-I", "-B", "-c", source],
            run_dir=attempt,
            config_text="description: local fixture ☃\n",
            cwd=self.root,
            env={"PROMPTFOO_RUNNER_FIXTURE": "test"},
            cache_enabled=cache_enabled,
            tags={"target": "fixture"},
            **callbacks,
        )

    def test_completes_on_assertion_failure_and_keeps_strict_rows_and_usage(self):
        started = []
        record = self.run_child(
            r"""
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
assert args[0] == "eval"
assert "--no-share" in args and "--no-cache" in args
assert args[-2:] == ["--tag", "target=fixture"]
assert os.environ["PROMPTFOO_RUNNER_FIXTURE"] == "test"
assert Path(args[args.index("-c") + 1]).read_text() == "description: local fixture ☃\n"
Path(args[args.index("-o") + 1]).write_text(json.dumps({"results": [
    {"vars": {"row_id": "fixture"}, "response": {"output": "answer"},
     "success": False, "tokensUsed": 9, "costUsd": 0.002},
    {"response": {"output": "unidentified"}, "success": False},
]}))
print("é" * 9000 + "done", end="")
print("diagnostic", file=sys.stderr, end="")
sys.exit(100)
""",
            on_process_started=started.append,
        )
        self.assertEqual(record["status"], "completed")
        self.assertEqual(record["exit_code"], 100)
        self.assertEqual(
            [item["row_id"] for item in record["output_items"]], ["fixture", None]
        )
        self.assertEqual(
            record["usage"], {"available": True, "tokens": 9, "cost_usd": 0.002}
        )
        self.assertEqual(record["stdout"], "é" * 7996 + "done")
        self.assertEqual(record["stderr"], "diagnostic")
        self.assertEqual(len(started), 1)

    def test_retry_does_not_reuse_previous_result_and_classifies_process_errors(self):
        old = self.run_child(
            "import sys; from pathlib import Path; "
            'Path(sys.argv[sys.argv.index("-o") + 1]).write_text("[]")'
        )
        old_path = Path(old["result_path"])
        self.assertEqual(json.loads(old_path.read_bytes()), [])
        for source, expected in (
            (
                'import sys; assert "--no-cache" not in sys.argv',
                "promptfoo_results_missing",
            ),
            ("raise SystemExit(7)", "promptfoo_eval_failed"),
            (
                "import sys; from pathlib import Path; "
                'Path(sys.argv[sys.argv.index("-o") + 1]).write_text("{")',
                "promptfoo_results_invalid_json",
            ),
        ):
            with self.subTest(expected=expected):
                record = self.run_child(source, cache_enabled=True)
                self.assertEqual(record["status"], "failed")
                self.assertEqual(record["error"].split(":")[0], expected)
                self.assertNotIn("output_items", record)
                self.assertNotEqual(record["result_path"], str(old_path))
        self.assertEqual(old_path.read_text(), "[]")

    def test_cancels_the_started_process_group_and_keeps_terminal_diagnostics(self):
        pids = []
        record = self.run_child(
            "import time; time.sleep(60)",
            on_process_started=pids.append,
            should_cancel=lambda: bool(pids),
        )
        self.assertEqual(record["status"], "canceled")
        self.assertEqual(record["error"], "manual_cancel")
        self.assertEqual(record["exit_code"], -signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.kill(pids[0], 0)

    def test_pinned_version_controls_whether_the_eval_can_start(self):
        fixture = """
import os, sys
from pathlib import Path
if sys.argv[1] == "--version":
    assert os.environ["PROMPTFOO_DISABLE_TELEMETRY"] == "true"
    if os.environ.get("PROMPTFOO_DISABLE_UPDATE") != "true":
        print("A newer Promptfoo release is available.")
    print("0.121.17")
    sys.exit()
assert sys.argv[1] == "eval"
Path(sys.argv[sys.argv.index("-o") + 1]).write_text("[]")
"""
        started = []
        failed = self.run_child(
            fixture, expected_version="0.124.0", on_process_started=started.append
        )
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["error"], "promptfoo_runtime_version_mismatch")
        self.assertEqual(failed["runtime_promptfoo_version"], "0.121.17")
        self.assertEqual(failed["expected_promptfoo_version"], "0.124.0")
        self.assertFalse(Path(failed["config_path"]).exists())
        self.assertFalse(Path(failed["result_path"]).exists())
        self.assertEqual(started, [])
        unavailable = self.run_child("raise SystemExit(2)", expected_version="0.124.0")
        self.assertEqual(unavailable["error"], "promptfoo_runtime_version_unavailable")
        self.assertFalse(Path(unavailable["config_path"]).exists())
        passing = self.run_child(
            fixture, expected_version="0.121.17", on_process_started=started.append
        )
        self.assertEqual(passing["status"], "completed")
        self.assertEqual(passing["runtime_promptfoo_version"], "0.121.17")
        self.assertEqual(len(started), 1)

    def test_start_callback_failure_reaps_the_started_child(self):
        pids = []

        def reject(pid):
            pids.append(pid)
            raise RuntimeError("receipt could not be saved")

        with self.assertRaisesRegex(RuntimeError, "receipt could not be saved"):
            self.run_child("import time; time.sleep(60)", on_process_started=reject)
        with self.assertRaises(ProcessLookupError):
            os.kill(pids[0], 0)
