import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from open_evals_engine.artifacts import encode_artifact
from open_evals_engine.comparison.release_alert_outbox import (
    read_projected_release_report,
)
from open_evals_engine.comparison.release_evidence import prepare_release_evidence
from open_evals_engine.comparison.release_terminal import (
    encode_terminal_release,
    seal_terminal_release,
)
from open_evals_engine.gym_episode import GymEpisodeRunner
from open_evals_engine.local_server import make_local_server
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE, TOKEN
from test_gym_episode import ENVIRONMENTS
from test_release_evidence import (
    CLI,
    COUNCIL,
    add_system_evidence,
    alert_input,
    fixture,
    mixed_fixture,
)
from test_release_sources import digest


class TerminalReleaseWorkerTests(TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(prefix="open-evals-terminal-http-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.outbox = self.root / "outbox"
        self.outbox.mkdir(mode=0o700)
        draft, evidence = fixture()
        target = "confirmations"
        self.projection = evidence["comparisons"][target]["record"]["comparison"]
        pin = digest(self.projection["plan"])
        draft["comparison_plans"][target] = pin
        evidence.update(prepare_release_evidence(draft))
        evidence["comparisons"][target] = {
            "record": self.projection,
            "expected_plan_fingerprint": pin,
        }
        del evidence["comparisons"]["another-target"]
        self.policy = alert_input(evidence)["policy"]
        self.policy_file = self.root / "policy.json"
        self.policy_file.write_bytes(encode_artifact(self.policy))
        self.request = {
            "release_id": "terminal-http-fixture",
            "observed_at_ms": 1_790_000_000_000,
            "policy_fingerprint": digest(self.policy),
            "evidence": evidence,
        }

    @contextmanager
    def worker(self, *, configured=True, **options):
        env = {
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONPATH": os.pathsep.join(
                (str(PACKAGE / "src"), str(Path(__file__).parent))
            ),
        }
        if configured:
            options.update(alert_outbox=self.outbox, alert_policy=self.policy_file)
        with patch.dict(os.environ, env):
            app = create_app(TOKEN, max_active_jobs=2, **options)
        with make_local_server(0, app, 2) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()

            def call(path, payload=None, *, authorized=True, timeout=30):
                headers = {"Content-Type": "application/json"}
                if authorized:
                    headers["Authorization"] = "Bearer " + TOKEN
                data = (
                    None
                    if payload is None
                    else encode_terminal_release(payload, sort_keys=False)
                )
                request = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/{path}",
                    data=data,
                    headers=headers,
                )
                try:
                    with urlopen(request, timeout=timeout) as response:
                        self.assertEqual(response.headers["Cache-Control"], "no-store")
                        return response.status, json.load(response)
                except HTTPError as error:
                    with error:
                        return error.code, json.load(error)

            try:
                yield call
            finally:
                server.shutdown()
                thread.join(timeout=5)

    def test_commits_the_exact_reviewed_archive_after_restart_and_binds_the_policy(
        self,
    ):
        seal, commit, read = (
            "release/terminal/seal",
            "release/terminal/commit",
            "release/alerts/read",
        )
        expected = seal_terminal_release(self.request)
        with self.worker(configured=False) as offline:
            self.assertEqual(offline(seal, self.request, authorized=False)[0], 401)
            self.assertEqual(offline(seal, self.request), (200, expected))
            status, passed = offline(seal, {**self.request, "evidence": fixture()[1]})
            self.assertEqual((status, passed["report"]["decision"]), (200, "pass"))
            self.assertEqual(offline(commit, {})[0], 404)
            self.assertEqual(list(self.outbox.iterdir()), [])

        envelope = {
            "archive": expected,
            "expected_fingerprint": expected["fingerprint"],
        }
        query = {"after_sequence": 0, "limit": 32}
        with self.worker() as call:
            status, capabilities = call("capabilities")
            self.assertEqual(status, 200)
            self.assertTrue(
                {"/v1/" + seal, "/v1/" + commit}.issubset(
                    {item["path"] for item in capabilities["routes"]}
                )
            )
            self.assertEqual(call(commit, envelope, authorized=False)[0], 401)
            self.assertEqual(
                call(commit, {**envelope, "expected_fingerprint": "a" * 64})[0], 422
            )
            self.assertEqual(call(commit, {**envelope, "outbox": "untrusted"})[0], 422)
            self.assertEqual(call(seal, self.request), (200, expected))
            self.assertEqual(call(read, query)[1]["observations"], [])
            changed_policy = {**self.policy, "revision": "changed"}
            self.policy_file.write_bytes(encode_artifact(changed_policy))
            self.assertEqual(call(commit, envelope)[0], 422)
            status, reassigned = call(
                seal, {**self.request, "policy_fingerprint": digest(changed_policy)}
            )
            self.assertEqual(status, 200)
            self.assertEqual(
                call(
                    commit,
                    {
                        "archive": reassigned,
                        "expected_fingerprint": reassigned["fingerprint"],
                    },
                )[0],
                422,
            )
            self.assertEqual(list(self.outbox.iterdir()), [])
            self.policy_file.write_bytes(encode_artifact(self.policy))
            with ThreadPoolExecutor(max_workers=2) as pool:
                jobs = [pool.submit(call, commit, envelope) for _ in range(2)]
                first, retry = [job.result(timeout=30) for job in jobs]
            self.assertEqual(first, retry)
            status, receipt = first
            self.assertEqual(status, 200)
            self.assertEqual(receipt["terminal_fingerprint"], expected["fingerprint"])
            self.assertEqual(receipt["entry"]["receipt"]["release_decision"], "fail")
            self.assertEqual(receipt["entry"]["sequence"], 1)
            self.assertNotIn(b"result_checksum", encode_artifact(receipt))

        with self.worker() as restarted:
            self.assertEqual(restarted(commit, envelope), first)
            self.assertEqual(
                restarted(read, query)[1]["observations"], [receipt["entry"]]
            )
        refs = receipt["entry"]["receipt"]["report_ref"]
        candidate = self.projection["plan"]["candidate"]
        self.assertEqual(
            read_projected_release_report(
                root=self.outbox,
                policy_fingerprint=digest(self.policy),
                **refs,
                target_ref=digest(
                    [
                        self.policy["scope"],
                        self.projection["plan"]["candidate"]["target"],
                    ]
                ),
            ),
            {key: candidate[key] for key in ("run_id", "result_checksum")},
        )

    def test_replays_a_mixed_gym_and_system_release_through_both_routes(self):
        draft, evidence = mixed_fixture(case_limit=0.25, kind="gym")
        comparison = json.loads((COUNCIL / "comparison.json").read_bytes())
        add_system_evidence(
            draft,
            evidence,
            comparison["plan"]["systemId"],
            "system",
            comparison,
            (COUNCIL / "approved-plan.sha256").read_text().strip(),
            json.loads((COUNCIL / "request.json").read_bytes())["sources"],
        )
        request = {**self.request, "evidence": evidence}
        with patch.dict(os.environ, {"OPEN_EVALS_PYTHON": sys.executable}):
            expected = seal_terminal_release(
                request,
                load_gym_runner=lambda: GymEpisodeRunner(ENVIRONMENTS),
                system_verifier=CLI,
            )
        with self.worker(gym_registry="test_gym_episode", system_verifier=CLI) as call:
            status, actual = call("release/terminal/seal", request, timeout=40)
            self.assertEqual(status, 200)
            self.assertEqual(
                encode_terminal_release(actual), encode_terminal_release(expected)
            )
            envelope = {
                "archive": actual,
                "expected_fingerprint": expected["fingerprint"],
            }
            status, accepted = call("release/terminal/commit", envelope, timeout=40)
            self.assertEqual(status, 200)
            self.assertEqual(accepted["terminal_fingerprint"], expected["fingerprint"])
            self.assertEqual(
                accepted["entry"]["receipt"]["report_ref"]["report_fingerprint"],
                expected["report"]["fingerprint"],
            )

    def test_review_and_acknowledgment_bind_the_first_operator_to_the_routed_alert(
        self,
    ):
        commit = "release/terminal/commit"
        review, acknowledge, read = (
            "release/alerts/review",
            "release/alerts/acknowledge",
            "release/alerts/read",
        )
        policy_pin = digest(self.policy)
        query = {"limit": 1, "after_sequence": 0}

        def commit_observation(call, **fields):
            archive = seal_terminal_release({**self.request, **fields})
            status, result = call(
                commit,
                {"archive": archive, "expected_fingerprint": archive["fingerprint"]},
            )
            self.assertEqual(status, 200)
            return result["entry"]

        with self.worker() as display_only:
            first = commit_observation(display_only)
            next_entry = commit_observation(
                display_only,
                release_id="repeat-fixture",
                observed_at_ms=self.request["observed_at_ms"] + 1,
            )
            (suppressed,) = next_entry["receipt"]["signals"]
            self.assertEqual(suppressed["disposition"], "cooldown")
            self.assertEqual(display_only(acknowledge, {})[0], 404)
            self.assertEqual(display_only(review, query, authorized=False)[0], 401)
            status, page = display_only(review, query)
            self.assertEqual(status, 200)
            self.assertTrue(page["has_more"])
            (item,) = page["alerts"]
            self.assertIsNone(item["acknowledgment"])
            self.assertEqual(item["report_ref"], first["receipt"]["report_ref"])
            second = display_only(
                review,
                {
                    **query,
                    "after_sequence": page["next_sequence"],
                    "expected_policy_fingerprint": policy_pin,
                },
            )[1]
            self.assertEqual(
                (second["alerts"], second["next_sequence"], second["has_more"]),
                ([], 2, False),
            )
            original = display_only(read, {**query, "limit": 2})
            self.assertNotIn(b"result_checksum", encode_artifact(page))

        request = {
            "sequence": item["sequence"],
            "expected_entry_fingerprint": item["entry_fingerprint"],
            "expected_policy_fingerprint": policy_pin,
            "idempotency_key": item["signal"]["idempotency_key"],
        }
        with self.worker(alert_operator_id="reviewer-a") as first_worker:
            self.assertEqual(
                first_worker(acknowledge, request, authorized=False)[0], 401
            )
            for edit in (
                {"operator_id": "spoofed"},
                {"expected_operator_id": "reviewer-b"},
                {"expected_operator_id": None},
                {"expected_entry_fingerprint": "0" * 64},
                {"expected_policy_fingerprint": "0" * 64},
                {"idempotency_key": "eval-alert:" + "0" * 64},
                {"sequence": 3},
                {
                    "sequence": next_entry["sequence"],
                    "expected_entry_fingerprint": next_entry["fingerprint"],
                    "idempotency_key": suppressed["idempotency_key"],
                },
            ):
                self.assertEqual(first_worker(acknowledge, {**request, **edit})[0], 422)
            self.assertIsNone(
                first_worker(review, query)[1]["alerts"][0]["acknowledgment"]
            )
            with self.worker(alert_operator_id="reviewer-b") as second_worker:
                with ThreadPoolExecutor(2) as pool:
                    jobs = [
                        pool.submit(
                            worker,
                            acknowledge,
                            {**request, "expected_operator_id": operator},
                        )
                        for worker, operator in (
                            (first_worker, "reviewer-a"),
                            (second_worker, "reviewer-b"),
                        )
                    ]
                    initial, concurrent = [job.result(timeout=30) for job in jobs]
            self.assertEqual(initial, concurrent)
        status, ack = initial
        self.assertEqual(status, 200)
        self.assertIn(ack["operator_id"], {"reviewer-a", "reviewer-b"})
        self.assertEqual(ack["entry_fingerprint"], first["fingerprint"])
        self.assertEqual(
            ack["fingerprint"],
            digest({key: value for key, value in ack.items() if key != "fingerprint"}),
        )
        with self.worker(alert_operator_id="restart-operator") as restarted:
            self.assertEqual(restarted(acknowledge, request), initial)
            self.assertEqual(
                restarted(
                    acknowledge, {**request, "expected_operator_id": "restart-operator"}
                ),
                initial,
            )
            self.assertEqual(
                restarted(review, query)[1]["alerts"][0]["acknowledgment"], ack
            )
            self.assertEqual(restarted(read, {**query, "limit": 2}), original)

        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        common = [
            "-",
            "--alert-outbox",
            str(self.outbox),
            "--alert-policy",
            str(self.policy_file),
            "--alert-policy-fingerprint",
            policy_pin,
        ]

        def local(command, data, *args):
            return subprocess.run(
                [str(CLI), "engine", command, *common, *args],
                env=env,
                input=encode_artifact(data),
                capture_output=True,
                timeout=15,
            )

        self.assertEqual(
            local(
                "release-alerts-acknowledge", request, "--operator-id", "local"
            ).returncode,
            2,
        )
        retried = local(
            "release-alerts-acknowledge", request, "--operator-id", "local", "--execute"
        )
        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertEqual(json.loads(retried.stdout), ack)
        displayed = local("release-alerts-review", query)
        self.assertEqual(displayed.returncode, 0, displayed.stderr)
        self.assertEqual(
            json.loads(displayed.stdout)["alerts"][0]["acknowledgment"], ack
        )

        ack_files = list((self.outbox / policy_pin).glob("ack-*"))
        self.assertEqual(len(ack_files), 1)
        ack_files[0].write_bytes(encode_artifact({**ack, "operator_id": "tampered"}))
        with self.worker(alert_operator_id="audit") as audited:
            self.assertEqual(audited(review, query)[0], 422)
            self.assertEqual(audited(acknowledge, request)[0], 422)
            self.assertEqual(audited(read, {**query, "limit": 2}), original)
