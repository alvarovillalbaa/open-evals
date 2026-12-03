import json
import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.release_alert_delivery import deliver_release_alerts
from open_evals_engine.comparison.release_alert_outbox import commit_release_alerts
from test_artifacts import PACKAGE
from test_release_evidence import CLI, alert_input, fixture
from test_release_sources import digest


class ReleaseAlertDeliveryTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory(prefix="open-evals-release-alert-delivery-")
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.outbox = self.folder / "outbox"
        self.state = self.folder / "state"
        self.outbox.mkdir(mode=0o700)
        self.state.mkdir(mode=0o700)
        _, self.passing = fixture()
        self.evidence = {**self.passing, "comparisons": {}}
        self.policy = alert_input(self.evidence)["policy"]
        self.policy_pin = digest(self.policy)
        self.seen = []
        self.config = {
            "root": self.outbox,
            "state_root": self.state,
            "policy": self.policy,
            "expected_policy_fingerprint": self.policy_pin,
            "receiver_id": "test-inbox",
            "routes": {"release-review": self.accept, "on-call": self.accept},
        }

    def commit(self, offset, *, passed=False, root=None, timestamp_offset=0):
        request = alert_input(
            self.passing if passed else self.evidence,
            f"private-release-{offset}",
            1_790_000_000_000 + offset + timestamp_offset,
        )
        request.pop("history")
        request.pop("policy")
        return commit_release_alerts(
            request, root=root or self.outbox, policy=self.policy
        )

    def accept(self, intent):
        self.seen.append(intent)
        return {
            "idempotency_key": intent["idempotency_key"],
            "payload_fingerprint": digest(intent),
        }

    def deliver(self, **overrides):
        return deliver_release_alerts(**(self.config | overrides))

    def test_delivers_only_routed_aggregate_intents_and_paginates(self):
        entries = [self.commit(i, passed=i == 4) for i in range(1, 5)]
        first = self.deliver(limit=2)
        self.assertEqual(
            (first["next_sequence"], first["newly_confirmed"], first["has_more"]),
            (2, 2, True),
        )
        second = self.deliver(limit=2)
        self.assertEqual(
            (second["next_sequence"], second["newly_confirmed"], second["has_more"]),
            (4, 2, False),
        )
        self.assertEqual(self.deliver()["newly_confirmed"], 0)
        self.assertEqual(
            [intent["route"] for intent in self.seen],
            ["release-review"] * 2 + ["on-call"] * 2,
        )
        allowed = {
            "schema",
            "scope",
            "policy_fingerprint",
            "report_ref",
            "observed_at_ms",
            "idempotency_key",
            "route",
            "trigger",
            "target_ref",
            "severity",
            "consecutive_observations",
            "metrics",
        }
        for intent, entry in zip(
            self.seen, [entries[0]] * 2 + [entries[2]] * 2, strict=True
        ):
            self.assertEqual(set(intent), allowed)
            self.assertEqual(intent["report_ref"], entry["receipt"]["report_ref"])
            data = encode_artifact(intent)
            self.assertNotIn(b"private-release", data)
            self.assertNotIn(b"confirmations", data)

    def test_rejects_changed_policy_route_and_receiver_and_rewritten_outbox(self):
        self.commit(1)
        with self.assertRaisesRegex(ArtifactError, "policy_changed"):
            self.deliver(expected_policy_fingerprint="a" * 64)
        with self.assertRaisesRegex(ArtifactError, "receiver_routes_mismatch"):
            self.deliver(routes={"release-review": self.accept})
        with self.assertRaisesRegex(ArtifactError, "requires_separate_state"):
            self.deliver(state_root=self.outbox)
        self.assertEqual(self.seen, [])
        self.deliver()
        with self.assertRaisesRegex(ArtifactError, "checkpoint_mismatch"):
            self.deliver(receiver_id="different-inbox")
        alternative = self.folder / "alternative"
        alternative.mkdir(mode=0o700)
        self.commit(1, root=alternative, timestamp_offset=1)
        self.commit(2, root=alternative, timestamp_offset=1)
        with self.assertRaisesRegex(ArtifactError, "outbox_changed"):
            self.deliver(root=alternative)
        self.assertEqual(len(self.seen), 2)

    def test_unconfirmed_receipt_leaves_the_observation_uncommitted(self):
        self.commit(1)

        def wrong(intent):
            return {**self.accept(intent), "payload_fingerprint": "a" * 64}

        with self.assertRaisesRegex(ArtifactError, "receipt_mismatch"):
            self.deliver(routes={"release-review": wrong, "on-call": self.accept})
        self.assertEqual(len(self.seen), 1)
        self.assertEqual(self.deliver()["next_sequence"], 1)
        self.assertEqual(self.seen[0], self.seen[1])

    def test_cli_resumes_after_receiver_process_exit_with_one_acceptance_per_key(self):
        first = self.commit(1)
        first_key, second_key = [
            signal["idempotency_key"] for signal in first["receipt"]["signals"]
        ]
        policy_file = self.folder / "policy.json"
        policy_file.write_bytes(encode_artifact(self.policy))
        receipts = self.folder / "receipts"
        receipts.mkdir()
        (self.folder / "fixture_receiver.py").write_text(
            """import hashlib
import os
from pathlib import Path
from open_evals_engine.artifacts import encode_artifact

RECEIVER_ID = 'fixture-inbox'

def accept(intent):
    directory = Path(os.environ['FIXTURE_RECEIPTS'])
    key = intent['idempotency_key']
    receipt = {'idempotency_key': key, 'payload_fingerprint': hashlib.sha256(encode_artifact(intent)).hexdigest()}
    payload = encode_artifact(receipt)
    with (directory / 'attempts').open('a') as log:
        log.write(key + '\\n')
    archive = directory / key
    if archive.exists():
        assert archive.read_bytes() == payload
    else:
        with archive.open('xb') as target:
            target.write(payload)
            target.flush()
            os.fsync(target.fileno())
    if os.environ.get('FIXTURE_EXIT_KEY') == key:
        os._exit(77)
    return receipt

ROUTES = {'release-review': accept, 'on-call': accept}
""",
            encoding="utf-8",
        )
        env = {
            **os.environ,
            "PYTHONPATH": os.pathsep.join([str(PACKAGE / "src"), str(self.folder)]),
            "PYTHONDONTWRITEBYTECODE": "1",
            "FIXTURE_RECEIPTS": str(receipts),
        }
        command = [
            "node",
            str(CLI),
            "engine",
            "release-alerts-deliver",
            "--alert-outbox",
            str(self.outbox),
            "--alert-policy",
            str(policy_file),
            "--alert-policy-fingerprint",
            self.policy_pin,
            "--state",
            str(self.state),
            "--receiver-module",
            "fixture_receiver",
        ]
        result = subprocess.run(command, capture_output=True, env=env, timeout=15)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(list(receipts.iterdir()), [])
        command.append("--execute")
        lost = subprocess.run(
            command,
            capture_output=True,
            env=env | {"FIXTURE_EXIT_KEY": second_key},
            timeout=15,
        )
        self.assertEqual(lost.returncode, 77, lost.stderr)
        with (
            subprocess.Popen(
                command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env
            ) as one,
            subprocess.Popen(
                command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env
            ) as two,
        ):
            confirmations = []
            for worker in (one, two):
                output, error = worker.communicate(timeout=15)
                self.assertEqual(worker.returncode, 0, error)
                summary = json.loads(output)
                self.assertEqual(summary["next_sequence"], 1)
                confirmations.append(summary["newly_confirmed"])
        self.assertEqual(sorted(confirmations), [0, 1])
        self.assertEqual(
            (receipts / "attempts").read_text().splitlines(),
            [first_key, second_key, second_key],
        )
        self.assertEqual(
            {file.name for file in receipts.iterdir()} - {"attempts"},
            {first_key, second_key},
        )
