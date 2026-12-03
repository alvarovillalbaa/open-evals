"""Exercise deadline evidence from scheduler checkpoint through operator review."""

import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.release_alerts import plan_release_alerts
from open_evals_engine.comparison.release_evidence import (
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.comparison.release_terminal import seal_terminal_release
from open_evals_engine.comparison.suite_window import (
    KIND,
    PLAN_SCHEMA,
    SNAPSHOT_SCHEMA,
    observe_suite_window,
    pin_suite_window_snapshot,
    prepare_suite_window,
)
from test_release_evidence import CLI, alert_input, suite_release_fixture
from test_release_sources import digest, replace_pair_source
from test_suites import source_suite_fixture

OPENS = 1_790_000_000_000
DUE = OPENS + 1000
CLOSE = DUE + 1
TARGET = "another-target"


def fixture(*, completed_at=None, imported=False):
    draft, evidence = suite_release_fixture(
        source_suite_fixture() if imported else None
    )
    suite = evidence["comparisons"][TARGET]
    window = prepare_suite_window(
        {
            "schema": PLAN_SCHEMA,
            "suite_id": TARGET,
            "suite_plan_fingerprint": suite["expected_plan_fingerprint"],
            "opens_at_ms": OPENS,
            "due_at_ms": DUE,
        }
    )
    snapshot = {
        "schema": SNAPSHOT_SCHEMA,
        "window_fingerprint": window["plan_fingerprint"],
        "closed_at_ms": CLOSE,
        "completion": (
            {"completed_at_ms": completed_at, "suite": suite}
            if completed_at is not None
            else None
        ),
    }
    request = {
        "plan": window["plan"],
        "expected_plan_fingerprint": window["plan_fingerprint"],
        "snapshot": snapshot,
        "expected_snapshot_fingerprint": pin_suite_window_snapshot(snapshot)[
            "snapshot_fingerprint"
        ],
    }
    observation = observe_suite_window(request)
    draft["comparison_plans"][TARGET] = {
        "kind": KIND,
        "plan_fingerprint": window["plan_fingerprint"],
    }
    evidence.update(prepare_release_evidence(draft))
    evidence["comparisons"][TARGET] = {
        "record": observation,
        "expected_plan_fingerprint": window["plan_fingerprint"],
        "expected_record_fingerprint": observation["fingerprint"],
        "snapshot": snapshot,
    }
    return window, request, observation, evidence


class ScheduledSuiteWindowTests(unittest.TestCase):
    def test_closed_windows_distinguish_missing_late_and_failed_execution(self):
        for at, imported, status, decision in (
            (None, False, "missed", "fail"),
            (DUE, False, "missed", "fail"),
            (DUE - 1, False, "completed", "pass"),
            (OPENS, True, "completed", "fail"),
        ):
            with self.subTest(completed=at, imported=imported):
                window, _, record, evidence = fixture(
                    completed_at=at, imported=imported
                )
                self.assertEqual(
                    (record["status"], record["decision"]), (status, decision)
                )
                self.assertEqual(record["completion_at_ms"], at)
                report = check_release_evidence(evidence)
                self.assertEqual(report["decision"], decision)
                checked = report["comparisons"][TARGET]
                self.assertEqual(
                    checked,
                    {
                        "kind": KIND,
                        "source_fingerprint": record["fingerprint"],
                        "decision": decision,
                    },
                )
                alert = plan_release_alerts(
                    alert_input(
                        evidence,
                        release_id=window["release_id"],
                        observed_at_ms=CLOSE,
                        report=report,
                    )
                )
                triggers = [signal["trigger"] for signal in alert["signals"]]
                expected = (
                    ["scheduled_suite_missed"]
                    if status == "missed"
                    else ["comparison_failed"]
                    if decision == "fail"
                    else []
                )
                self.assertEqual(triggers, expected)

    def test_absence_requires_the_original_closed_checkpoint_and_approved_window(self):
        _, request, _, evidence = fixture(completed_at=DUE - 1)
        early = {**request["snapshot"], "closed_at_ms": DUE - 1}
        omitted = {**request["snapshot"], "completion": None}
        with self.assertRaisesRegex(ArtifactError, "window_still_open"):
            observe_suite_window(
                {
                    **request,
                    "snapshot": early,
                    "expected_snapshot_fingerprint": pin_suite_window_snapshot(early)[
                        "snapshot_fingerprint"
                    ],
                }
            )
        with self.assertRaisesRegex(ArtifactError, "snapshot_pin_mismatch"):
            observe_suite_window({**request, "snapshot": omitted})
        with self.assertRaisesRegex(ArtifactError, "window_pin_mismatch"):
            observe_suite_window({**request, "expected_plan_fingerprint": "0" * 64})
        edited = deepcopy(evidence)
        source = edited["comparisons"][TARGET]
        record = source["record"]
        record["status"] = "missed"
        record["fingerprint"] = digest(
            {k: v for k, v in record.items() if k != "fingerprint"}
        )
        source["expected_record_fingerprint"] = record["fingerprint"]
        with self.assertRaisesRegex(ArtifactError, "observation_differs_from_replay"):
            check_release_evidence(edited)

        missing = deepcopy(evidence)
        del missing["comparisons"][TARGET]
        alert = plan_release_alerts(alert_input(missing))
        self.assertEqual(
            [signal["trigger"] for signal in alert["signals"]],
            ["comparison_missing"],
        )

        input_pin = request["snapshot"]["completion"]["suite"]["record"]["fingerprint"]
        evidence["calibrations"]["judge-a"] = replace_pair_source(
            evidence["calibrations"]["judge-a"], input_pin
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(evidence)

    def test_cli_and_authenticated_worker_commit_and_review_one_missed_occurrence(self):
        from test_release_terminal_api import TerminalReleaseWorkerTests

        window, request, record, evidence = fixture()

        def cli(action, value):
            return subprocess.run(
                [str(CLI), "engine", f"suite-window-{action}", "-"],
                input=encode_artifact(value),
                capture_output=True,
                timeout=10,
                env={
                    **os.environ,
                    "OPEN_EVALS_PYTHON": sys.executable,
                    "PYTHONDONTWRITEBYTECODE": "1",
                },
            )

        for action, argument, expected, code in (
            ("plan", request["plan"], window, 0),
            (
                "snapshot-pin",
                request["snapshot"],
                pin_suite_window_snapshot(request["snapshot"]),
                0,
            ),
            ("observe", request, record, 3),
        ):
            result = cli(action, argument)
            self.assertEqual(result.returncode, code, result.stderr)
            self.assertEqual(json.loads(result.stdout), expected)

        worker = TerminalReleaseWorkerTests()
        worker.setUp()
        self.addCleanup(worker.doCleanups)
        policy = alert_input(evidence)["policy"]
        terminal_request = {
            "evidence": evidence,
            "release_id": window["release_id"],
            "observed_at_ms": CLOSE,
            "policy_fingerprint": digest(policy),
        }
        for field, value, reason in (
            ("release_id", "another-release", "release_id_mismatch"),
            ("observed_at_ms", DUE, "release_time_mismatch"),
        ):
            with self.assertRaisesRegex(ArtifactError, reason):
                seal_terminal_release({**terminal_request, field: value})
        expected = seal_terminal_release(terminal_request)
        with worker.worker() as call:
            self.assertEqual(
                call("suites/windows/observe", request, authorized=False)[0], 401
            )
            self.assertEqual(
                call("suites/windows/plan", request["plan"]), (200, window)
            )
            self.assertEqual(
                call("suites/windows/snapshot-pin", request["snapshot"])[0], 200
            )
            self.assertEqual(call("suites/windows/observe", request), (200, record))
            _, archived = call("release/terminal/seal", terminal_request)
            self.assertEqual(archived, expected)
            submission = {
                "archive": archived,
                "expected_fingerprint": archived["fingerprint"],
            }
            status, committed = call("release/terminal/commit", submission)
            self.assertEqual(status, 200, committed)
            self.assertEqual(
                call("release/terminal/commit", submission), (200, committed)
            )
            signals = committed["entry"]["receipt"]["signals"]
            self.assertEqual(len(signals), 1)
            self.assertEqual(signals[0]["trigger"], "scheduled_suite_missed")
            self.assertEqual(signals[0]["metrics"], {})
            status, review = call(
                "release/alerts/review", {"after_sequence": 0, "limit": 10}
            )
            self.assertEqual(status, 200, review)
            self.assertEqual([row["signal"] for row in review["alerts"]], signals)
