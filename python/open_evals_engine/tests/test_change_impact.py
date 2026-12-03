"""Check path routing, replay and the same decision through CLI and HTTP."""

import json
import os
import re
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.baselines import write_baseline
from open_evals_engine.change_impact import (
    BASELINE_RECORD_SCHEMA,
    BASELINE_REQUEST_SCHEMA,
    REQUEST_SCHEMA,
    PathSelector,
    capture_change_impact,
    project_change_impact,
    summarize_change_impact,
    targets_from_keyed_diff,
    verify_change_impact,
)
from open_evals_engine.comparison.release_evidence import prepare_release_evidence
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE, TOKEN, QuietHandler


def selector(*, paths=(), prefixes=()):
    return {"paths": list(paths), "prefixes": list(prefixes)}


def route(targets, **match):
    return {"match": selector(**match), "targets": targets}


def fixture():
    return {
        "schema": REQUEST_SCHEMA,
        "changed_paths": [
            "./.github/workflows/test.yml",
            "targets\\support\\answer.py",
            "targets/common.py",
            "prompts/judge/support.md",
            "docs/readme.md",
        ],
        "policy": {
            "behavior": selector(prefixes=["targets/"]),
            "instrument": selector(prefixes=["prompts/judge/"]),
            "static": selector(prefixes=[".github/workflows/", "docs/"]),
            "model_routes": [
                route(["support"], prefixes=["targets/support/"]),
                route(["billing", "support"], paths=["targets/common.py"]),
                route(["wide"], prefixes=["targets/support/", "targets/billing/"]),
            ],
            "calibration_routes": [
                route(["shared-calibration"], prefixes=["prompts/judge/"]),
                route(["support-calibration"], paths=["prompts/judge/support.md"]),
            ],
        },
    }


class ChangeImpactTests(unittest.TestCase):
    def test_catalog_order_and_judge_scope_feed_independent_checks(self):
        original = fixture()
        record = project_change_impact(original)
        self.assertEqual(record["model_eval_slugs"], ["billing", "support"])
        self.assertEqual(
            record["judge_calibration_slugs"],
            ["shared-calibration", "support-calibration"],
        )
        self.assertEqual(
            record["static_validation_only"],
            [".github/workflows/test.yml", "docs/readme.md"],
        )
        self.assertEqual(record["changed_paths"][1], "targets/support/answer.py")
        self.assertTrue(record["judge_calibration_required"])
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(
            record["request_fingerprint"], sha256(encode_artifact(original)).hexdigest()
        )
        original["changed_paths"].clear()
        self.assertEqual(len(record["request"]["changed_paths"]), 5)

    def test_unmapped_behavior_and_instrument_fail_closed_independently(self):
        value = fixture()
        value["changed_paths"].extend(["targets/orphan.py", "new-rubric/schema.json"])
        value["policy"]["instrument"]["prefixes"].append("new-rubric/")
        record = project_change_impact(value)
        self.assertEqual(record["unmapped_behavior_paths"], ["targets/orphan.py"])
        self.assertEqual(
            record["unmapped_judge_instrument_paths"], ["new-rubric/schema.json"]
        )
        self.assertEqual(record["decision"], "fail")
        self.assertTrue(record["blocked"])
        value["changed_paths"].remove("targets/orphan.py")
        self.assertEqual(project_change_impact(value)["decision"], "fail")
        value["changed_paths"].remove("new-rubric/schema.json")
        self.assertEqual(project_change_impact(value)["decision"], "pass")

    def test_adapter_rejects_partial_instrument_routes(self):
        calls = []
        calibrated_paths = []

        def model(path):
            calls.append(path)
            return ["registered"] if path == "app/model.py" else []

        def calibrate(path):
            calibrated_paths.append(path)
            return ["reference"] if path == "judges/covered.md" else []

        result = summarize_change_impact(
            [
                "app/model.py",
                "./app/model.py",
                "judges/covered.md",
                "judges/uncovered.md",
            ],
            behavior=PathSelector(prefixes=("app/",)),
            instrument=PathSelector(prefixes=("judges/",)),
            static=PathSelector(),
            model_targets_for_path=model,
            calibration_targets_for_path=calibrate,
        )
        self.assertEqual(
            calls, ["app/model.py", "judges/covered.md", "judges/uncovered.md"]
        )
        self.assertEqual(calibrated_paths, ["judges/covered.md", "judges/uncovered.md"])
        self.assertEqual(result["model_eval_slugs"], ["registered"])
        self.assertEqual(result["judge_calibration_slugs"], ["reference"])
        self.assertEqual(result["unmapped_behavior_paths"], [])
        self.assertEqual(
            result["unmapped_judge_instrument_paths"], ["judges/uncovered.md"]
        )
        self.assertTrue(result["blocked"])

    def test_capture_freezes_embedded_routes_for_portable_replay(self):
        paths = [f"app/{index}.py" for index in range(620)] + ["./judges/unmapped.md"]
        options = {
            "behavior": PathSelector(prefixes=("app/",)),
            "instrument": PathSelector(prefixes=("judges/",)),
            "static": PathSelector(),
            "model_targets_for_path": lambda path: (
                ["runtime"] if path.startswith("app/") else []
            ),
            "calibration_targets_for_path": lambda _: [],
        }
        report = capture_change_impact(paths, **options)
        expected = summarize_change_impact(paths, **options)
        self.assertTrue(all(report[key] == value for key, value in expected.items()))
        self.assertEqual(len(report["request"]["policy"]["model_routes"]), 2)
        receipt = verify_change_impact(
            {
                "record": report,
                "expected_request_fingerprint": report["request_fingerprint"],
            }
        )
        self.assertEqual(receipt["decision"], "fail")

    def test_local_baselines_keep_uncovered_judges_blocked(self):
        value = fixture()
        value["policy"]["calibration_routes"] = []
        value["changed_paths"].append("prompts/judge/uncovered.md")
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            for slug in ("support-judge", "common-judge"):
                write_baseline(
                    directory=directory,
                    slug=slug,
                    payload={"instrument_paths": [r".\prompts\judge\support.md"]},
                )
            record = project_change_impact(value, baseline_directory=directory)
            self.assertEqual(
                record["judge_calibration_slugs"], ["common-judge", "support-judge"]
            )
            self.assertEqual(
                record["unmapped_judge_instrument_paths"],
                ["prompts/judge/uncovered.md"],
            )
            self.assertEqual(record["decision"], "fail")
            self.assertEqual(value["policy"]["calibration_routes"], [])
            self.assertEqual(project_change_impact(record["request"]), record)
            with self.assertRaisesRegex(ArtifactError, "already_declared"):
                project_change_impact(record["request"], baseline_directory=directory)
            (directory / "incomplete.json").write_text("{", encoding="utf-8")
            with self.assertRaisesRegex(
                ArtifactError, "Invalid judge calibration baseline"
            ):
                project_change_impact(value, baseline_directory=directory)

    def test_pinned_baselines_refuse_changed_files_with_the_same_routes(self):
        value = fixture()
        value.update(schema=BASELINE_REQUEST_SCHEMA, calibration_baseline_pins={})
        value["policy"]["calibration_routes"] = []
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            path = write_baseline(
                directory=directory,
                slug="support",
                payload={
                    "instrument_paths": ["prompts/judge/support.md"],
                    "review_notes": "private baseline review",
                },
            )
            write_baseline(
                directory=directory,
                slug="unrelated",
                payload={"instrument_paths": ["prompts/judge/elsewhere.md"]},
            )
            original = path.read_bytes()
            report = project_change_impact(value, baseline_directory=directory)
            self.assertEqual(report["schema"], BASELINE_RECORD_SCHEMA)
            self.assertEqual(report["decision"], "pass")
            self.assertEqual(
                report["request"]["calibration_baseline_pins"],
                {"support": sha256(original).hexdigest()},
            )
            self.assertNotIn(b"private baseline review", encode_artifact(report))
            verification = {
                "record": report,
                "expected_request_fingerprint": report["request_fingerprint"],
            }
            self.assertEqual(
                verify_change_impact(verification, baseline_directory=directory),
                {
                    **verify_change_impact(verification),
                    "calibration_baselines_verified": True,
                },
            )
            approval = prepare_release_evidence(
                {
                    "impact": verification,
                    "comparison_plans": {
                        target: "a" * 64 for target in report["model_eval_slugs"]
                    },
                    "calibration_plans": {"support": "b" * 64},
                }
            )
            self.assertEqual(
                approval["plan"]["impact_fingerprint"], report["fingerprint"]
            )

            path.write_bytes(original + b"\n")
            changed = project_change_impact(value, baseline_directory=directory)
            self.assertEqual(
                changed["judge_calibration_slugs"], report["judge_calibration_slugs"]
            )
            self.assertNotEqual(
                changed["request_fingerprint"], report["request_fingerprint"]
            )
            with self.assertRaisesRegex(ArtifactError, "baseline_inventory_changed"):
                verify_change_impact(verification, baseline_directory=directory)
            self.assertTrue(verify_change_impact(verification)["verified"])
            path.unlink()
            uncovered = project_change_impact(value, baseline_directory=directory)
            self.assertEqual(uncovered["decision"], "fail")
            with self.assertRaisesRegex(ArtifactError, "baseline_inventory_changed"):
                verify_change_impact(verification, baseline_directory=directory)
            path.write_bytes(original)
            self.assertTrue(
                verify_change_impact(verification, baseline_directory=directory)[
                    "verified"
                ]
            )
            path.write_bytes(
                original.replace(
                    b'"target_slug":', b'"target_slug": "support", "target_slug":'
                )
            )
            with self.assertRaisesRegex(
                ArtifactError, "Invalid judge calibration baseline"
            ):
                project_change_impact(value, baseline_directory=directory)

    def test_pinned_baseline_keys_must_match_every_selected_target(self):
        value = {**fixture(), "schema": BASELINE_REQUEST_SCHEMA}
        for pins in (
            {},
            {"shared-calibration": "a" * 64},
            {"shared-calibration": "a", "support-calibration": "b" * 64},
        ):
            with (
                self.subTest(pins=pins),
                self.assertRaisesRegex(
                    ArtifactError, "invalid_change_impact_calibration_baseline_pins"
                ),
            ):
                project_change_impact({**value, "calibration_baseline_pins": pins})
        original = project_change_impact(fixture())
        with (
            TemporaryDirectory() as temporary,
            self.assertRaisesRegex(ArtifactError, "calibration_baseline_pins_required"),
        ):
            verify_change_impact(
                {
                    "record": original,
                    "expected_request_fingerprint": original["request_fingerprint"],
                },
                baseline_directory=Path(temporary),
            )

    def test_keyed_diff_reads_only_the_named_file_and_keeps_fallback_available(self):
        source = '    "first": {\n        "model": "new",\n    },\n    "second": {\n        "model": "same",\n    },\n'
        first = '+++ b/config.py\n@@ -2 +2 @@\n-        "model": "old",\n+        "model": "new",\n'
        second = "+++ b/other.py\n@@ -5 +5 @@\n-old\n+new\n"
        options = {
            "path": "config.py",
            "header_pattern": re.compile(r'^\s{4}"([^"]+)":\s*\{'),
            "targets_by_key": {"first": "one", "second": "two"},
        }
        self.assertEqual(
            targets_from_keyed_diff(
                diff=first + second, read_source=lambda: source, **options
            ),
            ["one"],
        )
        self.assertEqual(
            targets_from_keyed_diff(
                diff=second,
                read_source=lambda: self.fail("read unrelated file"),
                **options,
            ),
            [],
        )

    def test_keyed_diff_counts_marker_like_lines_as_hunk_content(self):
        options = {
            "header_pattern": re.compile(r'^\s{4}"([^"]+)":\s*\{'),
            "targets_by_key": {"first": "one", "second": "two"},
        }
        for path, marker_suffix, replacement in (
            ("config.py", "", "replacement"),
            ("config.py", "", "++ b/other.py"),
            ("model config.py", "\t", "replacement"),
        ):
            with self.subTest(path=path, replacement=replacement):
                source = f'    "first": {{\n{replacement}\n    "second": {{\n'
                diff = (
                    f"--- a/{path}{marker_suffix}\n+++ b/{path}{marker_suffix}\n"
                    f"@@ -2,2 +2,2 @@\n--- deleted text\n+{replacement}\n"
                    '     "second": {\n'
                )
                self.assertEqual(
                    targets_from_keyed_diff(
                        path=path, diff=diff, read_source=lambda: source, **options
                    ),
                    ["one"],
                )

    def test_keyed_diff_cannot_select_a_file_from_an_unrelated_hunk(self):
        diff = (
            "--- a/other.py\n+++ b/other.py\n@@ -1 +1,2 @@\n"
            "-old\n+++ b/config.py\n+new\n"
        )
        self.assertEqual(
            targets_from_keyed_diff(
                path="config.py",
                diff=diff,
                read_source=lambda: self.fail("read source named only in hunk content"),
                header_pattern=re.compile(r'^\s{4}"([^"]+)":\s*\{'),
                targets_by_key={"first": "one"},
            ),
            [],
        )

    def test_keyed_diff_uses_git_line_numbers_after_unicode_separators(self):
        source = '    "first": {\nabc\u2028def\u2028ghi\n    "second": {\nreplacement\n'
        diff = "+++ b/config.py\n@@ -4 +4 @@\n-old\n+replacement\n"
        self.assertEqual(
            targets_from_keyed_diff(
                path="config.py",
                diff=diff,
                read_source=lambda: source,
                header_pattern=re.compile(r'^\s{4}"([^"]+)":\s*\{'),
                targets_by_key={"first": "one", "second": "two"},
            ),
            ["two"],
        )

    def test_keyed_diff_keeps_fallback_for_a_truncated_hunk(self):
        diff = "+++ b/config.py\n@@ -2,2 +2,2 @@\n-old\n+replacement\n"
        self.assertEqual(
            targets_from_keyed_diff(
                path="config.py",
                diff=diff,
                read_source=lambda: self.fail("read source for an incomplete hunk"),
                header_pattern=re.compile(r'^\s{4}"([^"]+)":\s*\{'),
                targets_by_key={"first": "one"},
            ),
            [],
        )

    def test_keyed_diff_accepts_git_output_with_spaces_and_no_final_newline(self):
        path = "after/model config.txt"
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "before").mkdir()
            (root / "after").mkdir()
            (root / "before/model config.txt").write_text(
                '    "first": {\n-- old', encoding="utf-8"
            )
            source = root / path
            source.write_text('    "first": {\n++ new', encoding="utf-8")
            patch_output = subprocess.run(
                [
                    "git",
                    "diff",
                    "--no-index",
                    "--no-ext-diff",
                    "--no-color",
                    "--",
                    "before/model config.txt",
                    path,
                ],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(patch_output.returncode, 1, patch_output.stderr)
            self.assertEqual(
                targets_from_keyed_diff(
                    path=path,
                    diff=patch_output.stdout,
                    read_source=lambda: source.read_text(encoding="utf-8"),
                    header_pattern=re.compile(r'^\s{4}"([^"]+)":\s*\{'),
                    targets_by_key={"first": "one"},
                ),
                ["one"],
            )

    def test_replay_rejects_rehashed_tamper_and_invalid_policy(self):
        value = fixture()
        record = project_change_impact(value)
        verification = {
            "record": record,
            "expected_request_fingerprint": record["request_fingerprint"],
        }
        self.assertEqual(
            verify_change_impact(verification),
            {
                "verified": True,
                "fingerprint": record["fingerprint"],
                "decision": "pass",
            },
        )
        edited = {key: val for key, val in record.items() if key != "fingerprint"}
        edited["model_eval_slugs"] = ["unrelated"]
        forged = {**edited, "fingerprint": sha256(encode_artifact(edited)).hexdigest()}
        with self.assertRaisesRegex(
            ArtifactError, "change_impact_record_replay_mismatch"
        ):
            verify_change_impact({**verification, "record": forged})
        with self.assertRaisesRegex(
            ArtifactError, "change_impact_expected_request_mismatch"
        ):
            verify_change_impact(
                {**verification, "expected_request_fingerprint": "0" * 64}
            )
        for path in ("/etc/passwd", "targets/../elsewhere", "foo\0bar", ""):
            with (
                self.subTest(path=path),
                self.assertRaisesRegex(ArtifactError, "invalid_change_impact_path"),
            ):
                project_change_impact({**value, "changed_paths": [path]})
        changed = deepcopy(value)
        changed["policy"]["model_routes"].append(route(["all"]))
        with self.assertRaisesRegex(ArtifactError, "empty_change_impact_rule"):
            project_change_impact(changed)

    def test_node_cli_and_bearer_worker_reproduce_blocked_impact(self):
        value = fixture()
        value["changed_paths"].append("targets/orphan.py")
        value["changed_paths"].extend(f"docs/{index}.md" for index in range(4_330))
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
        }
        with patch.dict(os.environ, env, clear=True):
            app = create_app(TOKEN)

        def cli(action, payload, status, *options):
            result = subprocess.run(
                [
                    "node",
                    "apps/cli/bin/open-evals.mjs",
                    "engine",
                    f"change-impact-{action}",
                    "-",
                    *options,
                ],
                cwd=PACKAGE.parents[1],
                env=env,
                input=encode_artifact(payload),
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(result.returncode, status, result.stderr.decode())
            return result.stdout

        report = cli("project", value, 3)
        record = json.loads(report)
        self.assertEqual(len(record["changed_paths"]), 4_336)
        self.assertEqual(record["unmapped_behavior_paths"], ["targets/orphan.py"])
        verification = {
            "record": record,
            "expected_request_fingerprint": record["request_fingerprint"],
        }
        verified = cli("verify", verification, 0)
        self.assertEqual(json.loads(verified)["decision"], "fail")
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            service = Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}
            )
            service.start()

            def post(action, value, token=TOKEN):
                wire = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/change-impact/{action}",
                    data=encode_artifact(value),
                    headers={
                        "Authorization": "Bearer " + token,
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(wire, timeout=8) as response:
                    return response.read()

            try:
                self.assertEqual(post("project", value), report)
                self.assertEqual(post("verify", verification), verified)
                with self.assertRaises(HTTPError) as refused:
                    post("project", value, token="denied")
                self.assertEqual(refused.exception.code, 401)
                with self.assertRaises(HTTPError) as edited:
                    post(
                        "verify",
                        {**verification, "expected_request_fingerprint": "0" * 64},
                    )
                self.assertEqual(edited.exception.code, 422)
                local = fixture()
                local["policy"]["calibration_routes"] = []
                with TemporaryDirectory() as temporary:
                    directory = Path(temporary)
                    path = write_baseline(
                        directory=directory,
                        slug="local-support",
                        payload={
                            "instrument_paths": ["prompts/judge/support.md"],
                            "private_review_note": "local-only reviewer text",
                        },
                    )
                    captured_bytes = cli(
                        "project", local, 0, "--calibration-baselines", str(directory)
                    )
                    pinned = {
                        **local,
                        "schema": BASELINE_REQUEST_SCHEMA,
                        "calibration_baseline_pins": {},
                    }
                    pinned_bytes = cli(
                        "project", pinned, 0, "--calibration-baselines", str(directory)
                    )
                    pinned_report = json.loads(pinned_bytes)
                    pinned_verification = {
                        "record": pinned_report,
                        "expected_request_fingerprint": pinned_report[
                            "request_fingerprint"
                        ],
                    }
                    pinned_verified = cli(
                        "verify",
                        pinned_verification,
                        0,
                        "--calibration-baselines",
                        str(directory),
                    )
                    self.assertEqual(
                        post("project", pinned_report["request"]), pinned_bytes
                    )
                    self.assertEqual(
                        {
                            **json.loads(post("verify", pinned_verification)),
                            "calibration_baselines_verified": True,
                        },
                        json.loads(pinned_verified),
                    )
                    path.write_bytes(path.read_bytes() + b"\n")
                    self.assertEqual(
                        cli(
                            "verify",
                            pinned_verification,
                            2,
                            "--calibration-baselines",
                            str(directory),
                        ),
                        b"",
                    )
                captured = json.loads(captured_bytes)
                self.assertEqual(captured["judge_calibration_slugs"], ["local-support"])
                self.assertNotIn(b"local-only reviewer text", captured_bytes)
                self.assertNotIn(str(directory).encode(), captured_bytes)
                self.assertEqual(post("project", captured["request"]), captured_bytes)
                self.assertEqual(
                    json.loads(
                        post(
                            "verify",
                            {
                                "record": captured,
                                "expected_request_fingerprint": captured[
                                    "request_fingerprint"
                                ],
                            },
                        )
                    )["decision"],
                    "pass",
                )
                with self.assertRaises(HTTPError) as directory_input:
                    post("project", {**local, "baseline_directory": str(directory)})
                self.assertEqual(directory_input.exception.code, 422)
            finally:
                server.shutdown()
                service.join(timeout=2)

    def test_change_list_limit_is_independent_of_policy_limits(self):
        value = fixture()
        value["changed_paths"] = [f"docs/{index}.md" for index in range(8_192)]
        self.assertEqual(project_change_impact(value)["decision"], "pass")
        value["changed_paths"].append("docs/overflow.md")
        with self.assertRaisesRegex(ArtifactError, "change_impact_size_outside_limits"):
            project_change_impact(value)

        value = fixture()
        value["policy"]["static"]["paths"] = [
            f"docs/{index}.md" for index in range(513)
        ]
        with self.assertRaisesRegex(ArtifactError, "change_impact_size_outside_limits"):
            project_change_impact(value)
