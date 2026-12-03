"""Make behavior pins depend on committed bytes while staged verification checks the overlay."""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.calibration.paired import (
    SUITE_PLAN_SCHEMA,
    execute_pair_protocol,
    prepare_pair_suite,
)
from open_evals_engine.change_impact import (
    REQUEST_SCHEMA as IMPACT_REQUEST_SCHEMA,
)
from open_evals_engine.change_impact import project_change_impact
from open_evals_engine.comparison.release import (
    REPOSITORY_SOURCE_RECORD_SCHEMA,
    SLICED_SOURCE_PLAN_SCHEMA,
    compare_release_sources,
    prepare_repository_release_sources,
    verify_release_sources,
)
from open_evals_engine.comparison.release_evidence import (
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.openai_evals_archive import pin_openai_evals
from open_evals_engine.repository_behavior import (
    PAIR_REQUEST_SCHEMA,
    REQUEST_SCHEMA,
    BehaviorFingerprintError,
    filesystem_tree_checksum,
    git_behavior_checksum,
    git_blob,
    git_tracked_paths,
    merge_base,
    pin_repository_behavior,
    prepare_repository_pair,
    resolve_commit,
    verify_repository_behavior,
    verify_repository_pair,
)
from open_evals_engine.repository_staging import (
    EXECUTION_REQUEST_SCHEMA,
    RepositoryExecutionScope,
    overlay_repository_behavior,
    stage_repository_execution,
    stage_repository_pair,
    verify_repository_execution,
    verify_staged_instrument,
    verify_staged_repository_pair,
)
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE
from test_paired_calibration import fixture as calibration_fixture
from test_release_sources import openai_request, repin_openai_arm


def repository_calibration(target):
    protocol = calibration_fixture("stability", 5, [((80, 80), (81, 81))])
    suite = prepare_pair_suite(
        {
            "schema": SUITE_PLAN_SCHEMA,
            "target": target,
            "protocols": {"quality": protocol["protocol_fingerprint"]},
        }
    )
    record = execute_pair_protocol(protocol)
    return {
        "plan": suite["plan"],
        "plan_fingerprint": suite["fingerprint"],
        "results": {
            "quality": {"record": record, "fingerprint": record["fingerprint"]}
        },
    }


def repository_release_evidence(target, verification):
    impact = project_change_impact(
        {
            "schema": IMPACT_REQUEST_SCHEMA,
            "changed_paths": ["src/tool/nested.txt"],
            "policy": {
                "behavior": {"paths": [], "prefixes": ["src/"]},
                "instrument": {"paths": [], "prefixes": []},
                "static": {"paths": [], "prefixes": []},
                "model_routes": [
                    {"match": {"paths": [], "prefixes": ["src/"]}, "targets": [target]}
                ],
                "calibration_routes": [],
            },
        }
    )
    pin = {
        "record": impact,
        "expected_request_fingerprint": impact["request_fingerprint"],
    }
    evidence = prepare_release_evidence(
        {
            "impact": pin,
            "comparison_plans": {target: verification["expected_plan_fingerprint"]},
            "calibration_plans": {},
        }
    )
    return {
        **evidence,
        "impact": pin,
        "comparisons": {target: verification},
        "calibrations": {},
    }


class RepositoryBehaviorTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="open-evals-repository-behavior-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.git("init", "-q")
        self.git("config", "user.email", "fixture@open-evals.invalid")
        self.git("config", "user.name", "Open Evals Fixture")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "core.hooksPath", "/dev/null")
        self.write("src/tool.txt", b"file\xff\r\n")
        self.write("src/tool/nested.txt", b"nested")
        self.write("judge.txt", b"instructions")
        self.baseline = self.commit("baseline")
        self.request = {
            "schema": REQUEST_SCHEMA,
            "target": "tool-agent",
            "ref": "HEAD",
            "sources": ["missing", "src/tool.txt", "src", "src"],
        }

    def git(self, *args):
        return subprocess.run(
            ["git", "-C", str(self.root), *args], capture_output=True, check=True
        ).stdout

    def write(self, path, content):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)

    def commit(self, description):
        self.git("add", "-A")
        self.git("commit", "-qm", description)
        return resolve_commit("HEAD", repo_root=self.root)

    def test_stage_authorized_runs_uses_one_instrument_and_rechecks_each_receipt(self):
        self.write("src/tool.txt", b"candidate")
        self.write("judge.txt", b"candidate instrument")
        candidate = self.commit("candidate instrument and behavior")
        scope = RepositoryExecutionScope(
            target="tool-agent",
            behavior_sources=("src",),
            instrument_sources=("judge.txt",),
            receipt_path=".evaluation-receipt.json",
            engine_pin_path="engine-pin.json",
        )
        checksums = set()
        for index, commit in enumerate((self.baseline, candidate)):
            pins = {
                "evaluation_execution_id": f"run-{index}",
                "behavior_commit": commit,
                "instrument_commit": candidate,
                "behavior_checksum": git_behavior_checksum(
                    scope.target, commit, scope.behavior_sources, repo_root=self.root
                ),
            }
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                receipt = stage_repository_execution(
                    root, repo_root=self.root, scope=scope, pins=pins
                )
                assert receipt == verify_repository_execution(
                    root, scope=scope, pins=pins
                )
                checksums.add(receipt["instrument_checksum"])
                assert (root / "judge.txt").read_bytes() == b"candidate instrument"
                assert (root / "src/tool.txt").read_bytes() == git_blob(
                    commit, "src/tool.txt", repo_root=self.root
                )
                with self.assertRaisesRegex(BehaviorFingerprintError, "pinned run"):
                    verify_repository_execution(
                        root,
                        scope=scope,
                        pins={**pins, "evaluation_execution_id": "other"},
                    )
                (root / "judge.txt").write_bytes(b"modified instrument")
                with self.assertRaisesRegex(
                    BehaviorFingerprintError, "source bytes changed"
                ):
                    verify_repository_execution(root, scope=scope, pins=pins)
        assert len(checksums) == 1

    def test_single_execution_cli_replays_only_the_retained_receipt(self):
        self.write("src/tool.txt", b"candidate behavior")
        self.write("judge.txt", b"fixed instrument")
        candidate = self.commit("candidate for one reserved run")
        request = {
            "schema": EXECUTION_REQUEST_SCHEMA,
            "scope": {
                "target": "tool-agent",
                "behavior_sources": ["src"],
                "instrument_sources": ["judge.txt"],
                "receipt_path": ".execution.json",
                "engine_pin_path": "engine-pin.json",
            },
            "pins": {
                "evaluation_execution_id": "run-baseline",
                "behavior_commit": self.baseline,
                "instrument_commit": candidate,
                "behavior_checksum": git_behavior_checksum(
                    "tool-agent", self.baseline, ["src"], repo_root=self.root
                ),
            },
        }
        destination = self.root / "staged"
        command = ["node", "apps/cli/bin/open-evals.mjs", "engine"]
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
        }

        def invoke(operation, body, dest, *options):
            return subprocess.run(
                [*command, operation, "-", "--destination", str(dest), *options],
                cwd=PACKAGE.parents[1],
                env=env,
                input=encode_artifact(body),
                capture_output=True,
                timeout=15,
            )

        stage = "behavior-execution-stage"
        verify = "behavior-execution-verify"
        repo = ("--repo-root", str(self.root))
        created = invoke(stage, request, destination, *repo)
        assert created.returncode == 0, created.stderr
        retained = json.loads(created.stdout)
        assert (destination / "src/tool.txt").read_bytes() == b"file\xff\r\n"
        assert (destination / "judge.txt").read_bytes() == b"fixed instrument"
        proof = {
            "request": request,
            "receipt": retained,
            "expected_fingerprint": retained["fingerprint"],
        }
        checked = invoke(verify, proof, destination)
        assert checked.returncode == 0, checked.stderr
        assert checked.stdout == created.stdout
        wrong_pin = invoke(
            verify, {**proof, "expected_fingerprint": "0" * 64}, destination
        )
        assert wrong_pin.returncode == 2
        assert b"repository_execution_receipt_pin_mismatch" in wrong_pin.stderr

        assert invoke(stage, request, destination, *repo).returncode == 1
        assert invoke(verify, proof, destination).stdout == created.stdout
        occupied = self.root / "occupied.json"
        occupied.write_bytes(b"preserve existing result")
        rejected = self.root / "rejected"
        assert (
            invoke(stage, request, rejected, *repo, "--out", str(occupied)).returncode
            == 1
        )
        assert occupied.read_bytes() == b"preserve existing result"
        assert not rejected.exists()
        strict = {
            **request,
            "scope": {**request["scope"], "require_wheel_receipt": True},
        }
        missing = invoke(stage, strict, rejected, *repo)
        assert missing.returncode == 2 and b"engine pin is missing" in missing.stderr
        assert not rejected.exists()

        (destination / "judge.txt").write_bytes(b"edited instrument")
        saved = destination / ".execution.json"
        raw = json.loads(saved.read_bytes())
        raw["instrument_checksum"] = filesystem_tree_checksum(
            destination, ["judge.txt"]
        )
        saved.write_bytes(encode_artifact(raw))
        edited = invoke(verify, proof, destination)
        assert edited.returncode == 2
        assert b"repository_staged_execution_mismatch" in edited.stderr

    def test_staged_wheel_binding_accepts_an_optional_vendored_path(self):
        (self.root / "judge.txt").write_bytes(b"instrument")
        pin = {"source_sha256": "1" * 64, "wheel_sha256": "2" * 64}
        pin_bytes = encode_artifact(pin)
        (self.root / "engine-pin.json").write_bytes(pin_bytes)
        tree_digest = filesystem_tree_checksum(self.root, ("judge.txt",))
        binding = (
            f"repository={tree_digest}\n"
            f"pin={sha256(pin_bytes).hexdigest()}\n"
            f"engine={pin['source_sha256']}\n"
        )
        request = {
            "schema": "open-evals-staged-instrument-request-v1",
            "sources": ["judge.txt"],
            "engine_pin_path": "engine-pin.json",
            "expected_instrument_checksum": sha256(binding.encode()).hexdigest(),
        }
        with patch(
            "open_evals_engine.distribution.verify_installed_engine",
            return_value={"source_sha256": pin["source_sha256"]},
        ) as attest:
            original = verify_staged_instrument(request, destination=self.root)
            self.assertEqual(
                original,
                verify_staged_instrument(
                    {**request, "vendored_engine_path": "vendored"},
                    destination=self.root,
                ),
            )
        attest.assert_called_with(pin, require_wheel_receipt=True)
        self.assertEqual(original["engine_wheel_sha256"], pin["wheel_sha256"])

    def test_retains_overlap_and_git_order_in_staged_behavior(self):
        # A plain string sorts 'tool.txt' ahead of 'tool/nested.txt'. Path's
        # component order is different and remains the legacy instrument order.
        expected = sha256(
            b"slug=tool-agent\npath=src/tool.txt\nfile\xff\r\n\n"
            b"path=src/tool/nested.txt\nnested\npath=src/tool.txt\nfile\xff\r\n\n"
        ).hexdigest()
        pin = pin_repository_behavior(self.request, repo_root=self.root)
        self.assertEqual(pin["sources"], ["missing", "src", "src/tool.txt"])
        self.assertEqual(pin["behavior_checksum"], expected)
        self.assertEqual(
            filesystem_tree_checksum(self.root, pin["sources"], slug="tool-agent"),
            expected,
        )
        instrument = sha256(
            b"path=src/tool/nested.txt\nnested\npath=src/tool.txt\nfile\xff\r\n\n"
        ).hexdigest()
        self.assertEqual(filesystem_tree_checksum(self.root, ["src"]), instrument)

    def test_commit_pins_ignore_instrument_changes_and_dirty_files(self):
        pin = pin_repository_behavior(self.request, repo_root=self.root)
        self.write("judge.txt", b"replacement rubric")
        judge_commit = self.commit("instrument only")
        self.assertNotEqual(pin["commit"], judge_commit)
        self.assertEqual(
            pin_repository_behavior(self.request, repo_root=self.root)[
                "behavior_checksum"
            ],
            pin["behavior_checksum"],
        )
        self.write("src/tool/nested.txt", b"updated behavior")
        self.assertTrue(
            verify_repository_behavior(pin, repo_root=self.root)["verified"]
        )
        self.assertNotEqual(
            filesystem_tree_checksum(self.root, pin["sources"], slug="tool-agent"),
            pin["behavior_checksum"],
        )
        candidate = self.commit("changed behavior")
        self.assertNotEqual(
            pin_repository_behavior(self.request, repo_root=self.root)[
                "behavior_checksum"
            ],
            pin["behavior_checksum"],
        )
        self.assertEqual(
            merge_base(candidate, "HEAD~2", repo_root=self.root), self.baseline
        )
        self.assertTrue(
            verify_repository_behavior(pin, repo_root=self.root)["verified"]
        )
        with self.assertRaisesRegex(ArtifactError, "repository_behavior_pin_mismatch"):
            verify_repository_behavior(
                {**pin, "commit": candidate}, repo_root=self.root
            )

    def test_uses_literal_utf8_paths_and_rejects_unsafe_staged_evidence(self):
        self.write("src/horário.txt", b"literal")
        self.write("src/*.txt", b"star")
        commit = self.commit("literal names")
        self.assertEqual(
            git_tracked_paths(commit, "src/*.txt", repo_root=self.root), ["src/*.txt"]
        )
        self.assertEqual(
            git_blob(commit, "src/horário.txt", repo_root=self.root), b"literal"
        )
        self.assertNotEqual(
            git_behavior_checksum("case", commit, ["src"], repo_root=self.root),
            git_behavior_checksum("case", commit, ["src/*.txt"], repo_root=self.root),
        )
        for path in ("/outside", "src/../judge.txt", "bad\nname", ""):
            with self.subTest(path=path), self.assertRaises(BehaviorFingerprintError):
                pin_repository_behavior(
                    {**self.request, "sources": [path]}, repo_root=self.root
                )
        (self.root / "src" / "link").symlink_to(self.root / "judge.txt")
        with self.assertRaisesRegex(
            BehaviorFingerprintError, "regular repository files"
        ):
            filesystem_tree_checksum(self.root, ["src"], slug="case")

    def test_node_cli_preserves_the_retained_pin(self):
        command = ["node", "apps/cli/bin/open-evals.mjs", "engine"]
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
        }

        def invoke(operation, payload):
            return subprocess.run(
                [*command, operation, "-", "--repo-root", str(self.root)],
                cwd=PACKAGE.parents[1],
                env=env,
                input=encode_artifact(payload),
                capture_output=True,
                timeout=10,
            )

        created = invoke("behavior-pin", self.request)
        self.assertEqual(created.returncode, 0, created.stderr)
        pin = json.loads(created.stdout)
        verified = invoke("behavior-verify", pin)
        self.assertEqual(verified.returncode, 0, verified.stderr)
        self.assertEqual(
            json.loads(verified.stdout),
            verify_repository_behavior(pin, repo_root=self.root),
        )
        tampered = invoke("behavior-verify", {**pin, "behavior_checksum": "0" * 64})
        self.assertEqual(tampered.returncode, 2)
        self.assertIn(b"repository_behavior_pin_mismatch", tampered.stderr)

    def pair_request(self, upstream):
        return {
            "schema": PAIR_REQUEST_SCHEMA,
            "target": "tool-agent",
            "candidate_ref": "HEAD",
            "upstream_ref": upstream,
            "behavior_sources": ["src"],
            "instrument_sources": ["judge.txt"],
        }

    def test_pair_rejects_missing_or_overlapping_sources(self):
        request = self.pair_request(self.baseline)
        for changes, diagnostic in (
            (
                {"instrument_sources": ["src/tool.txt"]},
                "repository_pair_overlapping_sources",
            ),
            (
                {"instrument_sources": ["absent"]},
                "repository_pair_instrument_sources_missing",
            ),
            (
                {"behavior_sources": ["absent"]},
                "repository_pair_behavior_sources_missing",
            ),
        ):
            with (
                self.subTest(diagnostic=diagnostic),
                self.assertRaisesRegex(ArtifactError, diagnostic),
            ):
                prepare_repository_pair({**request, **changes}, repo_root=self.root)

        self.write("judge.txt", b"instrument only")
        self.commit("updated evaluator")
        pair = prepare_repository_pair(request, repo_root=self.root)
        self.assertEqual(pair["status"], "behavior_unchanged")
        with self.assertRaisesRegex(
            ArtifactError, "repository_pair_behavior_unchanged"
        ):
            prepare_repository_release_sources(
                {
                    "pair": pair,
                    "expected_pair_fingerprint": pair["fingerprint"],
                    "absolute_threshold": 100,
                    "maximum_regression": 0,
                    "baseline": {},
                    "candidate": {},
                }
            )

    def test_stage_cleans_failed_export_and_respects_existing_destination(self):
        self.write("src/tool/nested.txt", b"modified candidate")
        self.write(".gitattributes", b"judge.txt export-ignore\n")
        self.commit("candidate archive omits the instrument")
        pair = prepare_repository_pair(
            self.pair_request(self.baseline), repo_root=self.root
        )
        proof = {"plan": pair, "expected_fingerprint": pair["fingerprint"]}
        destination = self.root / "staged"
        destination.mkdir()
        marker = destination / "keep"
        marker.write_text("must survive")
        with self.assertRaises(FileExistsError):
            stage_repository_pair(proof, repo_root=self.root, destination=destination)
        self.assertEqual(marker.read_text(), "must survive")
        with self.assertRaisesRegex(
            ArtifactError, "repository_staged_instrument_mismatch"
        ):
            stage_repository_pair(
                proof, repo_root=self.root, destination=self.root / "fresh"
            )
        self.assertFalse((self.root / "fresh").exists())

    def test_overlay_rejects_symlinked_ancestors(self):
        tree = self.root / "staged"
        tree.mkdir()
        protected = tree / "instrument"
        protected.mkdir()
        rubric = protected / "judge.txt"
        rubric.write_text("must survive")
        (tree / "src").symlink_to(protected, target_is_directory=True)
        with self.assertRaisesRegex(
            BehaviorFingerprintError, "Unsafe repository overlay path"
        ):
            overlay_repository_behavior(
                tree, self.baseline, ["src/judge.txt"], repo_root=self.root
            )
        self.assertEqual(rubric.read_text(), "must survive")

    def test_repository_openai_release_keeps_independent_instrument_pins(self):
        archive_pair = openai_request()
        baseline_archive = archive_pair["sources"]["baseline"]["archive"]
        criteria = baseline_archive["evaluation"]["testing_criteria"]
        self.write("judge.txt", encode_artifact(criteria) + b"\n")
        self.write("src/tool/nested.txt", b"candidate behavior")
        self.commit("reviewed candidate and OpenAI criteria")
        pair = prepare_repository_pair(
            self.pair_request(self.baseline), repo_root=self.root
        )
        proof = {"plan": pair, "expected_fingerprint": pair["fingerprint"]}
        destination = self.root / "staged-openai"
        staged = stage_repository_pair(
            proof, repo_root=self.root, destination=destination
        )
        provider_pin = pin_openai_evals(baseline_archive)["instrument_sha256"]
        self.assertNotEqual(pair["instrument_checksum"], provider_pin)
        for side in ("baseline", "candidate"):
            staged_criteria = json.loads(
                (destination / side / "judge.txt").read_bytes()
            )
            self.assertEqual(
                sha256(encode_artifact(staged_criteria)).hexdigest(), provider_pin
            )

        def prepare(archives):
            return {
                "pair": pair,
                "expected_pair_fingerprint": pair["fingerprint"],
                "absolute_threshold": 85,
                "maximum_regression": 2,
                "openai_instrument_sha256": provider_pin,
                **{
                    side: {
                        "behavior_commit": staged[side]["behavior_commit"],
                        "instrument_commit": staged[side]["instrument_commit"],
                        "instrument_checksum": staged[side]["instrument_checksum"],
                        "source": {
                            **archives["plan"][side],
                            "behavior_checksum": staged[side]["behavior_checksum"],
                        },
                    }
                    for side in ("baseline", "candidate")
                },
            }

        request = prepare(archive_pair)
        absent_provider = {
            key: value
            for key, value in request.items()
            if key != "openai_instrument_sha256"
        }
        with self.assertRaisesRegex(
            ArtifactError, "repository_release_openai_instrument_required"
        ):
            prepare_repository_release_sources(absent_provider)
        mixed = deepcopy(request)
        mixed["candidate"]["source"] = {
            key: value
            for key, value in mixed["candidate"]["source"].items()
            if key not in ("observation_fields", "plan_fingerprint")
        }
        mixed["candidate"]["source"]["kind"] = "engine"
        with self.assertRaisesRegex(
            ArtifactError, "repository_release_openai_arms_must_match"
        ):
            prepare_repository_release_sources(mixed)
        mixed["baseline"]["source"] = {
            key: value
            for key, value in mixed["baseline"]["source"].items()
            if key not in ("observation_fields", "plan_fingerprint")
        }
        mixed["baseline"]["source"]["kind"] = "engine"
        with self.assertRaisesRegex(
            ArtifactError, "repository_release_unexpected_openai_instrument"
        ):
            prepare_repository_release_sources(mixed)

        prepared = prepare_repository_release_sources(request)
        source_request = {"plan": prepared["plan"], "sources": archive_pair["sources"]}
        result = compare_release_sources(source_request)
        self.assertEqual(result["decision"], "pass")
        self.assertEqual(result["plan"]["openai_instrument_sha256"], provider_pin)
        self.assertEqual(
            result["comparison"]["report"]["instrument_checksum"],
            pair["instrument_checksum"],
        )
        self.assertNotIn(b"Private", encode_artifact(result))
        verification = {
            "record": result,
            "sources": archive_pair["sources"],
            "expected_plan_fingerprint": prepared["plan_fingerprint"],
        }
        self.assertTrue(verify_release_sources(verification)["verified"])
        self.assertEqual(
            check_release_evidence(
                repository_release_evidence(pair["target"], verification)
            )["decision"],
            "pass",
        )

        changed = deepcopy(archive_pair)
        changed["sources"]["candidate"]["archive"]["evaluation"]["testing_criteria"][0][
            "model"
        ] = "different-evaluator"
        repin_openai_arm(changed, "candidate")
        changed_plan = prepare_repository_release_sources(prepare(changed))["plan"]
        with self.assertRaisesRegex(
            ArtifactError, "openai_evals_release_instrument_pin_mismatch"
        ):
            compare_release_sources(
                {"plan": changed_plan, "sources": changed["sources"]}
            )
        wrong_pin = {**prepared["plan"], "openai_instrument_sha256": "0" * 64}
        with self.assertRaisesRegex(
            ArtifactError, "openai_evals_release_instrument_pin_mismatch"
        ):
            compare_release_sources({**source_request, "plan": wrong_pin})
        altered_git = {**prepared["plan"], "instrument_checksum": provider_pin}
        with self.assertRaisesRegex(
            ArtifactError, "repository_release_instrument_mismatch"
        ):
            compare_release_sources({**source_request, "plan": altered_git})

    def test_replay_git_pair_and_remeasure_both_arms_on_one_instrument(self):
        self.write("src/tool/nested.txt", b"upstream-only revision")
        upstream = self.commit("unrelated upstream work")
        self.git("checkout", "--quiet", "--detach", self.baseline)
        self.write("src/tool/nested.txt", b"confirmed")
        self.write("src/check", b"candidate executable\n")
        (self.root / "src/check").chmod(0o755)
        self.write("judge.txt", b"confirmed")
        self.write("evals/rules.txt", b"top-level rubric")
        self.write("evals/rules/policy.txt", b"nested rubric")
        self.write(
            "runner.py",
            b"import json\nfrom pathlib import Path\n"
            b"print(json.dumps({'expected': Path('judge.txt').read_text(), "
            b"'output': Path('src/tool/nested.txt').read_text()}))\n",
        )
        candidate = self.commit("candidate behavior and shared reference")
        request = {
            **self.pair_request(upstream),
            "instrument_sources": ["evals", "judge.txt", "runner.py"],
        }
        pair = prepare_repository_pair(request, repo_root=self.root)
        self.assertEqual(pair["baseline"]["commit"], self.baseline)
        self.assertEqual(pair["candidate"]["commit"], candidate)
        self.assertEqual(pair["upstream_commit"], upstream)
        self.assertEqual(pair["status"], "ready")
        self.assertEqual(
            pair["instrument_checksum"],
            git_behavior_checksum(
                "", candidate, request["instrument_sources"], repo_root=self.root
            ),
        )
        original_pin = pair["fingerprint"]
        proof = {"plan": pair, "expected_fingerprint": original_pin}
        self.write("src/tool/nested.txt", b"dirty checkout")
        self.commit("head moved after planning")
        self.write("local-only.txt", b"untracked checkout content")
        self.assertTrue(verify_repository_pair(proof, repo_root=self.root)["verified"])
        forged = deepcopy(pair)
        forged["baseline"]["commit"] = upstream
        forged.pop("fingerprint")
        forged["fingerprint"] = sha256(encode_artifact(forged)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "repository_pair_replay_mismatch"):
            verify_repository_pair(
                {"plan": forged, "expected_fingerprint": forged["fingerprint"]},
                repo_root=self.root,
            )

        def invoke(operation, payload, *options):
            return subprocess.run(
                [
                    "node",
                    "apps/cli/bin/open-evals.mjs",
                    "engine",
                    operation,
                    "-",
                    *options,
                ],
                cwd=PACKAGE.parents[1],
                env={
                    **os.environ,
                    "OPEN_EVALS_PYTHON": sys.executable,
                    "PYTHONPATH": str(PACKAGE / "src"),
                },
                input=encode_artifact(payload),
                capture_output=True,
                check=True,
                timeout=10,
            ).stdout

        options = ("--repo-root", str(self.root))
        destination = self.root / "staged"
        stage_options = ("--destination", str(destination))
        stage_bytes = invoke("behavior-pair-stage", proof, *options, *stage_options)
        self.assertEqual(
            stage_bytes, invoke("behavior-pair-stage-verify", proof, *stage_options)
        )
        staged = json.loads(stage_bytes)
        self.assertEqual(staged["repository_pair_fingerprint"], original_pin)
        self.assertFalse((destination / "baseline/src/check").exists())
        self.assertTrue(os.access(destination / "candidate/src/check", os.X_OK))
        sources, receipts = {}, {}
        for side in ("baseline", "candidate"):
            arm = staged[side]
            root = destination / side
            self.assertFalse((root / "local-only.txt").exists())
            measured = json.loads(
                subprocess.check_output(
                    [sys.executable, "-I", "-B", "runner.py"],
                    cwd=root,
                    timeout=5,
                )
            )
            self.assertEqual(measured["expected"], "confirmed")
            sources[side] = execute_plan(
                {
                    "schema": "open-evals-engine-plan-v1",
                    "dataset": "git-pair-fixture",
                    "dataset_kind": "golden",
                    "eval_set": "shared-confirmation",
                    "threshold": 100,
                    "evaluators": [
                        {"name": "match", "metric_id": "rouge_l", "threshold": 100}
                    ],
                    "rows": [
                        {
                            "row_id": "case-1",
                            "input": "Confirm",
                            **measured,
                        }
                    ],
                }
            )
            receipts[side] = {
                "behavior_commit": arm["behavior_commit"],
                "instrument_commit": arm["instrument_commit"],
                "instrument_checksum": arm["instrument_checksum"],
                "source": {
                    "kind": "engine",
                    "run_id": side,
                    "behavior_checksum": arm["behavior_checksum"],
                    "result_fingerprint": sources[side]["fingerprint"],
                },
            }
        calibration = repository_calibration(pair["target"])
        sources["calibration"] = calibration
        catalog = {
            "row_attributes": {"case-1": {"locale": "es"}},
            "definitions": [
                {
                    "id": "spanish",
                    "where": [{"field": "locale", "operator": "equals", "value": "es"}],
                    "gates": {"minimum_rows": 1, "pass_rate_min": 1},
                }
            ],
        }
        release_request = {
            "pair": pair,
            "expected_pair_fingerprint": original_pin,
            "absolute_threshold": 100,
            "maximum_regression": 0,
            "calibration_plan_fingerprint": calibration["plan_fingerprint"],
            "slices": catalog,
            **receipts,
        }
        for field, swapped, error in (
            ("behavior_commit", upstream, "repository_release_behavior_mismatch"),
            ("instrument_commit", upstream, "repository_release_instrument_mismatch"),
            ("instrument_checksum", "0" * 64, "repository_release_instrument_mismatch"),
        ):
            with self.assertRaisesRegex(ArtifactError, error):
                prepare_repository_release_sources(
                    {
                        **release_request,
                        "baseline": {**receipts["baseline"], field: swapped},
                    }
                )
        with self.assertRaisesRegex(
            ArtifactError, "repository_pair_fingerprint_mismatch"
        ):
            prepare_repository_release_sources(
                {**release_request, "expected_pair_fingerprint": "0" * 64}
            )

        prepared = prepare_repository_release_sources(release_request)
        comparison_request = {"plan": prepared["plan"], "sources": sources}
        compared = compare_release_sources(comparison_request)
        self.assertEqual(compared["schema"], REPOSITORY_SOURCE_RECORD_SCHEMA)
        self.assertEqual(compared["plan"]["repository_pair"], pair)
        self.assertEqual(compared["decision"], "pass")
        self.assertEqual(compared["calibration"]["decision"], "pass")
        self.assertEqual(compared["slices"]["decision"], "pass")
        report = compared["comparison"]["report"]
        self.assertEqual(
            (report["baseline_score"], report["candidate_score"]), (0, 100)
        )
        self.assertEqual(report["improvement_count"], 1)
        verification_request = {
            "record": compared,
            "sources": sources,
            "expected_plan_fingerprint": prepared["plan_fingerprint"],
        }
        verified = verify_release_sources(verification_request)
        self.assertTrue(verified["verified"])

        evidence = repository_release_evidence(pair["target"], verification_request)
        release_report = check_release_evidence(evidence)
        self.assertEqual(release_report["decision"], "pass")
        self.assertEqual(
            release_report["comparisons"][pair["target"]]["source_fingerprint"],
            compared["fingerprint"],
        )
        missing_calibration = compare_release_sources(
            {
                **comparison_request,
                "sources": {**sources, "calibration": None},
            }
        )
        self.assertEqual(missing_calibration["comparison"]["decision"], "pass")
        self.assertEqual(missing_calibration["calibration"]["decision"], "missing")
        self.assertEqual(missing_calibration["decision"], "fail")
        raised_floor = deepcopy(release_request)
        raised_floor["slices"]["definitions"][0]["gates"]["minimum_rows"] = 2
        slice_failed = compare_release_sources(
            {
                **comparison_request,
                "plan": prepare_repository_release_sources(raised_floor)["plan"],
            }
        )
        self.assertEqual(slice_failed["comparison"]["decision"], "pass")
        self.assertEqual(slice_failed["calibration"]["decision"], "pass")
        self.assertEqual(slice_failed["slices"]["failed"], ["spanish"])
        self.assertEqual(slice_failed["decision"], "fail")
        wrong_catalog = {
            **release_request,
            "slices": {**catalog, "row_attributes": {"foreign": {"locale": "es"}}},
        }
        with self.assertRaisesRegex(
            ArtifactError, "release_slice_attributes_do_not_match_manifest"
        ):
            compare_release_sources(
                {
                    **comparison_request,
                    "plan": prepare_repository_release_sources(wrong_catalog)["plan"],
                }
            )
        swapped_instrument = {
            **prepared["plan"],
            "instrument_commit": upstream,
        }
        with self.assertRaisesRegex(
            ArtifactError, "repository_release_instrument_mismatch"
        ):
            compare_release_sources({**comparison_request, "plan": swapped_instrument})

        detached = {
            key: value
            for key, value in prepared["plan"].items()
            if key not in ("repository_pair", "slice_row_ids")
        }
        detached["schema"] = SLICED_SOURCE_PLAN_SCHEMA
        detached_record = compare_release_sources(
            {**comparison_request, "plan": detached}
        )
        with self.assertRaisesRegex(ArtifactError, "release_source_plan_pin_mismatch"):
            check_release_evidence(
                {
                    **evidence,
                    "comparisons": {
                        pair["target"]: {
                            **verification_request,
                            "record": detached_record,
                        }
                    },
                }
            )

        (destination / "baseline/judge.txt").write_text("changed after staging")
        with self.assertRaisesRegex(
            ArtifactError, "repository_staged_instrument_mismatch"
        ):
            verify_staged_repository_pair(proof, destination=destination)

        self.assertEqual(
            invoke(
                "behavior-pair-plan", {**request, "candidate_ref": candidate}, *options
            ),
            encode_artifact(pair) + b"\n",
        )
        self.assertTrue(
            json.loads(invoke("behavior-pair-verify", proof, *options))["verified"]
        )
        operations = (
            (
                "release-repository-source-plan",
                "sources/repository-plan",
                release_request,
                prepared,
            ),
            ("release-source-compare", "sources/compare", comparison_request, compared),
            ("release-source-verify", "sources/verify", verification_request, verified),
            ("release-evidence-check", "evidence/check", evidence, release_report),
        )
        token = "fixture-local-repository-release-source-plan-token"
        with make_server("127.0.0.1", 0, create_app(token)) as server:
            server_thread = threading.Thread(target=server.serve_forever)
            server_thread.start()
            try:
                for command, path, payload, expected in operations:
                    cli = invoke(command, payload)
                    self.assertEqual(cli, encode_artifact(expected) + b"\n")
                    route = f"http://127.0.0.1:{server.server_port}/v1/release/{path}"
                    with urlopen(
                        Request(
                            route,
                            data=encode_artifact(payload),
                            headers={
                                "Authorization": f"Bearer {token}",
                                "Content-Type": "application/json",
                            },
                        ),
                        timeout=8,
                    ) as response:
                        self.assertEqual((response.status, response.read()), (200, cli))
            finally:
                server.shutdown()
                server_thread.join(timeout=5)
