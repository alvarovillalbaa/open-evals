"""Exercise the trust pin and mandatory replay of a pinned comparison."""

from __future__ import annotations

import hashlib
import json
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from open_evals_engine.comparison.pinned_wheel import compare_with_pinned_engine


class PinnedReleaseTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(prefix="pinned-release-test-")
        self.addCleanup(directory.cleanup)
        self.wheel = Path(directory.name) / "fixture.whl"
        self.original = b"receipt fixture"
        self.wheel.write_bytes(self.original)
        self.pin = hashlib.sha256(self.original).hexdigest()
        self.plan = {"description": "test comparison"}
        self.record = {
            "plan": self.plan,
            "report": {"passed": False},
            "decision": "fail",
            "fingerprint": "a" * 64,
        }

    @patch("open_evals_engine.comparison.pinned_wheel.subprocess.run")
    def test_rejects_changed_archive_before_execution(self, child):
        self.wheel.write_bytes(b"different bytes")
        with self.assertRaisesRegex(ValueError, "does not match the approved SHA-256"):
            compare_with_pinned_engine(plan=self.plan, wheel=self.wheel, wheel_sha256=self.pin)
        child.assert_not_called()

    @patch("open_evals_engine.comparison.pinned_wheel.subprocess.run")
    def test_rejects_duplicate_calibration_keys_before_execution(self, child):
        calibration = self.wheel.with_name("calibration.json")
        calibration.write_text('{"evidence":{},"evidence":{}}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate JSON keys"):
            compare_with_pinned_engine(
                plan=self.plan,
                wheel=self.wheel,
                wheel_sha256=self.pin,
                calibration_plan_sha256="b" * 64,
                calibration_input=calibration,
            )
        child.assert_not_called()

    def test_uses_only_the_staged_wheel_and_requires_a_matching_replay(self):
        calls = []

        def child(args, *, input, cwd, env, **options):
            archive, command, stdin = args[-3:]
            self.assertEqual(stdin, "-")
            self.assertIn("-I", args)
            self.assertIn("-S", args)
            self.assertEqual(env, {})
            self.assertEqual(Path(archive).parent, cwd)
            self.assertNotEqual(Path(archive), self.wheel)
            self.assertEqual(Path(archive).read_bytes(), self.original)
            self.assertEqual(options["timeout"], 15)
            calls.append(command)
            if command == "release-compare":
                self.assertEqual(json.loads(input), self.plan)
                self.wheel.write_bytes(b"replacement after staging")
                return subprocess.CompletedProcess(args, 3, json.dumps(self.record).encode())
            self.assertEqual(command, "release-verify")
            self.assertEqual(json.loads(input), self.record)
            receipt = {"verified": True, "decision": "pass", "fingerprint": self.record["fingerprint"]}
            return subprocess.CompletedProcess(args, 0, json.dumps(receipt).encode())

        with patch("open_evals_engine.comparison.pinned_wheel.subprocess.run", side_effect=child):
            with self.assertRaisesRegex(ValueError, "could not be verified"):
                compare_with_pinned_engine(
                    plan=self.plan, wheel=self.wheel, wheel_sha256=self.pin
                )
        self.assertEqual(calls, ["release-compare", "release-verify"])
