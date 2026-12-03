import json
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.release import (
    compare_release_sources,
    prepare_projected_release_sources,
)
from open_evals_engine.comparison.release_alert_outbox import (
    read_projected_release_report,
    read_release_alerts,
)
from open_evals_engine.comparison.release_evidence import prepare_release_evidence
from open_evals_engine.comparison.release_terminal import (
    commit_terminal_release,
    encode_terminal_release,
    seal_terminal_release,
)
from open_evals_engine.gym_episode import GymEpisodeRunner
from test_gym_episode import ENVIRONMENTS
from test_release_evidence import alert_input, fixture, mixed_fixture
from test_release_sources import calibrated_request, digest, verify_request


class TerminalReleaseTests(TestCase):
    def setUp(self):
        directory = TemporaryDirectory(prefix="open-evals-terminal-release-")
        self.addCleanup(directory.cleanup)
        self.outbox = Path(directory.name)
        _, evidence = fixture()
        del evidence["comparisons"]["confirmations"]
        self.policy = alert_input(evidence)["policy"]
        self.request = {
            "release_id": "fixture-release",
            "observed_at_ms": 1_790_000_000_000,
            "policy_fingerprint": digest(self.policy),
            "evidence": evidence,
        }

    def commit(self, archive, pin, **values):
        return commit_terminal_release(
            archive,
            expected_fingerprint=pin,
            root=self.outbox,
            **({"policy": self.policy} | values),
        )

    def test_seal_replay_and_retry_return_the_same_failing_outbox_entry(self):
        archive = seal_terminal_release(self.request)
        pin = archive["fingerprint"]
        reconstructed = json.loads(encode_terminal_release(archive))
        receipt = self.commit(reconstructed, pin)
        self.assertEqual(self.commit(reconstructed, pin), receipt)
        self.assertEqual(receipt["terminal_fingerprint"], pin)
        entry = receipt["entry"]
        self.assertEqual(entry["receipt"]["release_decision"], "fail")
        self.assertEqual(
            entry["receipt"]["report_ref"]["report_fingerprint"],
            archive["report"]["fingerprint"],
        )
        self.assertEqual(
            read_release_alerts(
                {"after_sequence": 0, "limit": 32}, root=self.outbox, policy=self.policy
            )["observations"],
            [entry],
        )

    def test_reseal_does_not_reuse_the_previous_approval(self):
        original = seal_terminal_release(self.request)
        for edited in (
            {"release_id": "other-release"},
            {"observed_at_ms": self.request["observed_at_ms"] + 1},
            {"policy_fingerprint": "a" * 64},
        ):
            with self.subTest(edited=edited):
                updated = seal_terminal_release({**self.request, **edited})
                with self.assertRaisesRegex(ArtifactError, "archive_pin_mismatch"):
                    self.commit(updated, original["fingerprint"])
        with self.assertRaisesRegex(ArtifactError, "policy_mismatch"):
            self.commit(
                original,
                original["fingerprint"],
                policy={**self.policy, "revision": "other"},
            )
        tampered = deepcopy(original)
        tampered["report"]["decision"] = "pass"
        with self.assertRaisesRegex(ArtifactError, "archive_pin_mismatch"):
            self.commit(tampered, original["fingerprint"])
        self.assertEqual(list(self.outbox.iterdir()), [])

    def test_a_self_consistent_forged_report_still_has_to_replay(self):
        archive = seal_terminal_release(self.request)
        report = archive["report"]
        report["decision"] = "pass"
        report["fingerprint"] = digest(
            {key: value for key, value in report.items() if key != "fingerprint"}
        )
        body = {key: value for key, value in archive.items() if key != "fingerprint"}
        archive["fingerprint"] = sha256(encode_terminal_release(body)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "release_alert_report_pin_mismatch"):
            self.commit(archive, archive["fingerprint"])
        self.assertEqual(list(self.outbox.iterdir()), [])

    def test_gym_replay_survives_terminal_archive_round_trip(self):
        _, inputs = mixed_fixture(kind="gym")
        runner = GymEpisodeRunner(ENVIRONMENTS)

        def load_gym():
            return runner

        archive = seal_terminal_release(
            {**self.request, "evidence": inputs}, load_gym_runner=load_gym
        )
        reconstructed = json.loads(encode_terminal_release(archive))
        self.assertEqual(
            reconstructed["report"]["comparisons"]["another-target"]["kind"], "gym"
        )
        result = self.commit(
            reconstructed, archive["fingerprint"], load_gym_runner=load_gym
        )
        self.assertEqual(
            result["entry"]["receipt"]["release_decision"],
            archive["report"]["decision"],
        )

    def projected_archive(self, *, calibrated=False):
        draft, evidence = fixture()
        target = "confirmations"
        projection = evidence["comparisons"][target]["record"]["comparison"]
        candidate = projection["plan"]["candidate"]
        if calibrated:
            original = calibrated_request()
            prepared = prepare_projected_release_sources(
                {
                    "comparison_plan": projection["plan"],
                    "calibration_plan_fingerprint": original["plan"][
                        "calibration_plan_fingerprint"
                    ],
                }
            )
            request = {
                "plan": prepared["plan"],
                "sources": {
                    **prepared["sources"],
                    "calibration": original["sources"]["calibration"],
                },
            }
            evidence["comparisons"][target] = verify_request(
                request, compare_release_sources(request)
            )
            plan_pin = prepared["plan_fingerprint"]
        else:
            plan_pin = digest(projection["plan"])
            evidence["comparisons"][target] = {
                "record": projection,
                "expected_plan_fingerprint": plan_pin,
            }
        draft["comparison_plans"][target] = plan_pin
        evidence.update(prepare_release_evidence(draft))
        archive = seal_terminal_release({**self.request, "evidence": evidence})
        lookup = {
            "root": self.outbox,
            "policy_fingerprint": self.request["policy_fingerprint"],
            "plan_fingerprint": archive["report"]["plan_fingerprint"],
            "report_fingerprint": archive["report"]["fingerprint"],
            "target_ref": digest([self.policy["scope"], target]),
        }
        return (
            archive,
            lookup,
            {key: candidate[key] for key in ("run_id", "result_checksum")},
        )

    def test_projected_lookup_survives_interrupted_append_and_keeps_public_page_aggregate(
        self,
    ):
        archive, lookup, candidate = self.projected_archive()
        self.assertIsNone(read_projected_release_report(**lookup))
        pin = archive["fingerprint"]
        with patch(
            "open_evals_engine.comparison.release_alert_outbox._append",
            side_effect=OSError("fixture interruption"),
        ):
            with self.assertRaises(OSError):
                self.commit(archive, pin)
        query = {"after_sequence": 0, "limit": 32}
        self.assertEqual(
            read_release_alerts(query, root=self.outbox, policy=self.policy)[
                "observations"
            ],
            [],
        )
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(self.commit, archive, pin) for _ in range(2)]
            result, retry = [job.result(timeout=5) for job in jobs]
        self.assertEqual(result, retry)
        self.assertEqual(read_projected_release_report(**lookup), candidate)
        for reference in (None, "0" * 64):
            self.assertIsNone(
                read_projected_release_report(**{**lookup, "target_ref": reference})
            )
        page = read_release_alerts(query, root=self.outbox, policy=self.policy)
        self.assertEqual(page["observations"], [result["entry"]])
        self.assertNotIn(b"result_checksum", encode_artifact(page))
        self.assertNotIn(b"run_id", encode_artifact(page))

    def test_lookup_supports_calibrated_projections_and_rejects_modified_index(self):
        archive, lookup, candidate = self.projected_archive(calibrated=True)
        self.commit(archive, archive["fingerprint"])
        self.assertEqual(read_projected_release_report(**lookup), candidate)
        with self.assertRaisesRegex(
            ArtifactError, "invalid_release_alert_report_index"
        ):
            read_projected_release_report(**{**lookup, "plan_fingerprint": "a" * 64})
        index_path = (
            self.outbox
            / lookup["policy_fingerprint"]
            / ("report-" + lookup["report_fingerprint"])
        )
        document = json.loads(index_path.read_bytes())
        document["bindings"][lookup["target_ref"]]["result_checksum"] = "a" * 64
        index_path.write_bytes(encode_artifact(document))
        with self.assertRaisesRegex(
            ArtifactError, "invalid_release_alert_report_index"
        ):
            read_projected_release_report(**lookup)
        with self.assertRaisesRegex(
            ArtifactError, "release_alert_report_index_conflict"
        ):
            self.commit(archive, archive["fingerprint"])
