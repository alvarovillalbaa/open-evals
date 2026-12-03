"""Exercise scheduled execution through durable state, CLI and HTTP."""

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep, time_ns
from unittest import TestCase
from unittest.mock import patch

from open_evals_engine import suites
from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.release_evidence import prepare_release_evidence
from open_evals_engine.comparison.suite_window import (
    KIND,
    PLAN_SCHEMA,
    observe_suite_window,
    prepare_suite_window,
)
from open_evals_engine.comparison.suite_window_store import (
    close_suite_window,
    register_suite_window,
    run_suite_window,
)
from test_release_evidence import CLI, suite_release_fixture
from test_release_sources import digest
from test_suites import source_suite_fixture, suite_fixture


def window_request(record, opens=10, due=20):
    prepared = prepare_suite_window(
        {
            "schema": PLAN_SCHEMA,
            "suite_id": record["plan"]["suite_id"],
            "suite_plan_fingerprint": record["plan_fingerprint"],
            "opens_at_ms": opens,
            "due_at_ms": due,
        }
    )
    return {
        "plan": prepared["plan"],
        "expected_plan_fingerprint": prepared["plan_fingerprint"],
    }


class ScheduledSuiteJournalTests(TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(prefix="open-evals-suite-window-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        plan = suite_fixture()
        plan["agents"][0]["datasets"][1]["rows"][0]["output"] = "approved"
        self.record = suites.execute_suite(plan)
        self.window = window_request(self.record)
        self.run = {**self.window, "suite": {"plan": plan}}
        self.now = 0

    def action(self, action, value):
        return action(value, root=self.root, clock_ms=lambda: self.now)

    def test_closure_requires_registration_and_preserves_the_first_snapshot(self):
        self.now = 20
        with self.assertRaisesRegex(ArtifactError, "not_registered"):
            self.action(close_suite_window, self.window)
        with self.assertRaisesRegex(ArtifactError, "registration_after_open"):
            self.action(register_suite_window, self.window)
        self.now = 9
        registration = self.action(register_suite_window, self.window)
        with self.assertRaisesRegex(ArtifactError, "execution_outside_window"):
            self.action(run_suite_window, self.run)
        self.now = 19
        changed = deepcopy(self.run)
        changed["suite"]["plan"]["policy"]["ci_threshold"] = 75
        with self.assertRaisesRegex(ArtifactError, "suite_expected_plan_mismatch"):
            self.action(run_suite_window, changed)
        with self.assertRaisesRegex(ArtifactError, "window_still_open"):
            self.action(close_suite_window, self.window)
        self.now = 20
        closure = self.action(close_suite_window, self.window)
        self.assertIsNone(closure["snapshot"]["completion"])
        self.assertEqual(closure["record"]["status"], "missed")
        self.now = 50
        self.assertEqual(self.action(register_suite_window, self.window), registration)
        self.assertEqual(self.action(close_suite_window, self.window), closure)
        with self.assertRaisesRegex(ArtifactError, "window_closed"):
            self.action(run_suite_window, self.run)

        directory = self.root / self.window["expected_plan_fingerprint"]
        (directory / "closure.json").write_bytes(b"{}")
        with self.assertRaises(ArtifactError):
            self.action(close_suite_window, self.window)

    def test_interrupted_run_refuses_changed_retry_and_resumes_the_original_request(
        self,
    ):
        self.action(register_suite_window, self.window)
        self.now = 10
        evaluate = suites._evaluate_agent

        def interrupted(*args):
            directory = self.root / self.window["expected_plan_fingerprint"]
            self.assertTrue((directory / "claim.json").is_file())
            raise RuntimeError("simulated interrupted suite")

        with patch.object(suites, "_evaluate_agent", side_effect=interrupted):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                self.action(run_suite_window, self.run)
        changed = deepcopy(self.run)
        changed["suite"]["plan"]["policy"]["ci_threshold"] = 75
        with self.assertRaisesRegex(ArtifactError, "claim_request_mismatch"):
            self.action(run_suite_window, changed)
        self.now = 9
        with self.assertRaisesRegex(ArtifactError, "clock_moved_backwards"):
            self.action(run_suite_window, self.run)
        self.now = 11
        with (
            patch.object(suites, "_evaluate_agent", wraps=evaluate) as evaluations,
            ThreadPoolExecutor(max_workers=2) as workers,
        ):
            first, retry = workers.map(
                lambda _: self.action(run_suite_window, self.run), range(2)
            )
        self.assertEqual(evaluations.call_count, len(self.record["agents"]))
        self.assertEqual(first, retry)
        self.now = 20
        closure = self.action(close_suite_window, self.window)
        self.assertEqual(closure["snapshot"]["completion"], first)
        self.assertEqual(closure["record"]["status"], "completed")
        self.assertEqual(closure["record"]["decision"], "pass")
        self.assertEqual(self.action(run_suite_window, self.run), first)
        with self.assertRaisesRegex(ArtifactError, "claim_request_mismatch"):
            self.action(run_suite_window, changed)

    def test_claim_without_completion_cannot_attest_absence(self):
        self.action(register_suite_window, self.window)
        self.now = 19
        with patch.object(suites, "_evaluate_agent", side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                self.action(run_suite_window, self.run)
        self.now = 20
        with self.assertRaisesRegex(ArtifactError, "execution_unconfirmed"):
            self.action(close_suite_window, self.window)
        with self.assertRaisesRegex(ArtifactError, "execution_outside_window"):
            self.action(run_suite_window, self.run)
        self.assertFalse(
            (
                self.root / self.window["expected_plan_fingerprint"] / "closure.json"
            ).exists()
        )

    def test_deadline_crossing_retains_imported_completion_and_replays_a_miss(self):
        suite = source_suite_fixture()
        window = window_request(suites.execute_source_suite(suite))
        self.action(register_suite_window, window)
        clock = iter((19, 19, 20))
        completion = run_suite_window(
            {**window, "suite": suite}, root=self.root, clock_ms=lambda: next(clock)
        )
        self.now = 20
        close = self.action(close_suite_window, window)
        self.assertEqual(close["snapshot"]["completion"], completion)
        self.assertEqual(completion["completed_at_ms"], 20)
        self.assertEqual(close["record"]["status"], "missed")
        self.assertEqual(
            close["record"],
            observe_suite_window(
                {
                    **window,
                    "snapshot": close["snapshot"],
                    "expected_snapshot_fingerprint": close["snapshot_fingerprint"],
                }
            ),
        )

    def test_journal_rejects_group_writable_roots_and_symlink_occurrences(self):
        self.root.chmod(0o770)
        with self.assertRaisesRegex(ArtifactError, "owner_controlled_directory"):
            self.action(register_suite_window, self.window)
        self.root.chmod(0o700)
        (self.root / self.window["expected_plan_fingerprint"]).symlink_to(
            self.root, target_is_directory=True
        )
        with self.assertRaises(OSError):
            self.action(register_suite_window, self.window)

    def test_cli_and_authenticated_worker_share_the_journal_and_commit_the_miss(self):
        from test_release_terminal_api import TerminalReleaseWorkerTests

        worker = TerminalReleaseWorkerTests()
        worker.setUp()
        self.addCleanup(worker.doCleanups)

        def cli(action, value):
            result = subprocess.run(
                [
                    str(CLI),
                    "engine",
                    f"suite-window-{action}",
                    "-",
                    "--suite-window-journal",
                    str(self.root),
                ],
                input=encode_artifact(value),
                capture_output=True,
                timeout=10,
                env={
                    **os.environ,
                    "OPEN_EVALS_PYTHON": sys.executable,
                    "PYTHONDONTWRITEBYTECODE": "1",
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

        with worker.worker() as call:
            self.assertEqual(call("suites/windows/register", self.window)[0], 404)
        with worker.worker(suite_window_journal=self.root) as call:
            self.assertEqual(
                call("suites/windows/register", self.window, authorized=False)[0], 401
            )
            draft, evidence = suite_release_fixture()
            target = "another-target"
            opens = time_ns() // 1_000_000 + 3500
            due = opens + 2800
            completed = window_request(self.record, opens, due)
            missed = window_request(
                evidence["comparisons"][target]["record"], opens, due
            )
            registered = cli("register", completed)
            self.assertEqual(
                call("suites/windows/register", completed), (200, registered)
            )
            self.assertEqual(call("suites/windows/register", missed)[0], 200)
            sleep(max(0, opens / 1000 - time_ns() / 1_000_000_000))
            status, run = call(
                "suites/windows/run", {**completed, "suite": self.run["suite"]}
            )
            self.assertEqual(status, 200, run)
            self.assertEqual(run["suite"]["record"], self.record)
            self.assertLess(run["completed_at_ms"], due)
            sleep(max(0, due / 1000 - time_ns() / 1_000_000_000))
            status, closed = call("suites/windows/close", completed)
            self.assertEqual(status, 200, closed)
            self.assertEqual(closed["snapshot"]["completion"], run)
            self.assertEqual(cli("close", completed), closed)
            missed_close = cli("close", missed)
            self.assertEqual(call("suites/windows/close", missed), (200, missed_close))

            window_pin = missed["expected_plan_fingerprint"]
            draft["comparison_plans"][target] = {
                "kind": KIND,
                "plan_fingerprint": window_pin,
            }
            evidence.update(prepare_release_evidence(draft))
            evidence["comparisons"][target] = {
                "record": missed_close["record"],
                "expected_plan_fingerprint": window_pin,
                "expected_record_fingerprint": missed_close["record"]["fingerprint"],
                "snapshot": missed_close["snapshot"],
            }
            request = {
                "release_id": f"suite-window:{window_pin}",
                "observed_at_ms": missed_close["snapshot"]["closed_at_ms"],
                "policy_fingerprint": digest(worker.policy),
                "evidence": evidence,
            }
            status, archive = call("release/terminal/seal", request)
            self.assertEqual(status, 200, archive)
            status, result = call(
                "release/terminal/commit",
                {
                    "archive": archive,
                    "expected_fingerprint": archive["fingerprint"],
                },
            )
            self.assertEqual(status, 200, result)
            self.assertEqual(
                [signal["trigger"] for signal in result["entry"]["receipt"]["signals"]],
                ["scheduled_suite_missed"],
            )
