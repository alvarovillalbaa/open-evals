"""Replay and reject pinned upstream-format FAPO comparisons."""

import hashlib
import json
import os
import stat
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.change_impact import (
    REQUEST_SCHEMA as IMPACT_SCHEMA,
    project_change_impact,
)
from open_evals_engine.comparison.release_evidence import (
    MIXED_REQUEST_SCHEMA,
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.fapo_archive import (
    RELEASE_PLAN_SCHEMA,
    REQUEST_SCHEMA,
    compare_fapo_archives,
    prepare_fapo_release,
)
from open_evals_engine.fapo_handoff import REQUEST_SCHEMA as HANDOFF_REQUEST_SCHEMA
from open_evals_engine.fapo_handoff import (
    OPTIMIZER_HANDOFF_SCHEMA,
    OPTIMIZER_REQUEST_SCHEMA,
    RELEASE_KIND as OPTIMIZER_KIND,
    RELEASE_PLAN_SCHEMA as OPTIMIZER_PLAN_SCHEMA,
    prepare_fapo_handoff,
    prepare_fapo_optimizer_release,
)
from open_evals_engine.worker_api import create_app
from test_blind_review import CLI, TOKEN
from test_pairwise_qualification import (
    fixture as calibration_fixture,
    pairwise_suite,
    suite_result,
)


def upstream_hash(value):
    return (
        "sha256:"
        + hashlib.sha256(
            json.dumps(
                value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ).encode()
        ).hexdigest()
    )


def seal(manifest, files):
    manifest["artifacts"] = {
        name: {
            "bytes": len(raw.encode()),
            "sha256": "sha256:" + hashlib.sha256(raw.encode()).hexdigest(),
        }
        for name, raw in files.items()
        if name != "run_manifest.json"
    }
    files["run_manifest.json"] = json.dumps(manifest, indent=2) + "\n"
    return {
        "files": files,
        "expected_manifest_sha256": hashlib.sha256(
            files["run_manifest.json"].encode()
        ).hexdigest(),
    }


def bundle(
    run,
    scores,
    *,
    prompt="f",
    tenant="private-tenant",
    scorer="c",
    rows=None,
    dataset="a",
    started_at=None,
):
    rows = rows or ["private-case-α", "private-case-b"]
    path = "private/dataset.jsonl"

    def fact(character):
        return {"status": "available", "fingerprint": "sha256:" + character * 64}

    controls = {
        key: fact("a")
        for key in (
            "skills",
            "chain_parameters",
            "chain_structure",
            "provider",
            "model",
            "sampling",
            "mcp_capabilities",
        )
    }
    for key in ("provider", "model", "sampling", "mcp_capabilities"):
        controls[key]["resolved"] = {
            "status": "available",
            "value": {"temperature": 1.0},
        }
    identity = {
        "schema_version": "fafo-run-identity-v1",
        "declared_variant_dimensions": ["prompts"],
        "always_controls": {
            "ordered_case_ids": rows,
            "ordered_case_ids_fingerprint": upstream_hash(
                {"kind": "ordered_case_ids", "value": rows}
            ),
            "case_id_set_fingerprint": upstream_hash(
                {"kind": "case_id_set", "value": sorted(rows)}
            ),
            "dataset_path": path,
            "dataset": fact(dataset),
            "split": fact("b"),
            "scorer": fact(scorer),
            "metric": fact("d"),
        },
        "control_dimensions": controls,
        "variants": {"prompts": fact(prompt)},
    }
    identity["identity_fingerprint"] = upstream_hash(identity)
    progress = {
        "run_id": run,
        "status": "completed",
        "total_cases": 2,
        "completed_cases": 2,
        "successful_cases": 2,
        "attempted_case_ids": rows,
        "successful_case_ids": rows,
        "failed_case_ids": [],
        "in_flight_case_ids": [],
    }
    if started_at is not None:
        progress["started_at"] = started_at
    results = [
        {
            "case_id": row,
            "execution_status": "succeeded",
            "composite_score": score,
            "output": "private-answer",
        }
        for row, score in zip(rows, scores, strict=True)
    ]
    files = {
        "run_identity.json": json.dumps(identity, ensure_ascii=False),
        "progress.json": json.dumps(progress),
        "results.jsonl": "".join(
            json.dumps(row, ensure_ascii=False) + "\n" for row in results
        ),
        "run_config.json": json.dumps(
            {"dataset_path": path, "tenant_id": tenant, "run_id": run}
        ),
        "summary.md": "# private-summary\n",
    }
    manifest = {
        "schema_version": "fafo-run-bundle-manifest-v1",
        "hash_algorithm": "sha256",
        "run_id": run,
        "status": "completed",
        "run_identity_fingerprint": identity["identity_fingerprint"],
        "ordered_case_ids_fingerprint": identity["always_controls"][
            "ordered_case_ids_fingerprint"
        ],
        "result_count": 2,
        "successful_result_count": 2,
        "failed_result_count": 0,
    }
    return seal(manifest, files)


def comparison():
    return {
        "schema": REQUEST_SCHEMA,
        "baseline": bundle("private-baseline", (82, 67)),
        "candidate": bundle("private-candidate", (84, 91), prompt="e"),
        "policy": {
            "row_threshold": 80,
            "absolute_threshold": 85,
            "maximum_regression": 4,
        },
    }


def fapo_plan(source, target="assistant", allowed=("prompts",)):
    return {
        "schema": RELEASE_PLAN_SCHEMA,
        "target": target,
        "manifests": {
            arm: source[arm]["expected_manifest_sha256"]
            for arm in ("baseline", "candidate")
        },
        "allowed_variant_dimensions": list(allowed),
        "policy": source["policy"],
    }


def handoff_workspace(workspace, source):
    # Keep the recorded path from before the workspace was moved.
    origin = Path("/original/optimizer-workspace")
    terminal_test = {}
    for arm, key, name, score in (
        ("baseline", "baseline", "c000-test", 74.5),
        ("candidate", "best", "c001b-test-a2", 87.5),
    ):
        directory = workspace / "evals" / name
        directory.mkdir(parents=True)
        for filename, content in source[arm]["files"].items():
            (directory / filename).write_bytes(content.encode())
        terminal_test[key] = {
            "cases": 2,
            "failed": 0,
            "output_dirs": [str(origin / "evals" / name)],
            "score": score,
        }
    return [
        {"type": "baseline", "candidate_id": "c000"},
        {"type": "iteration", "candidate_id": "c001b", "accepted": True},
        {"type": "final", "test": None},
        {"type": "test_started", "best_candidate_id": "c001b"},
        {
            "type": "final",
            "best_candidate_id": "c001b",
            "best_config_path": str(origin / "best-config.json"),
            "test": terminal_test,
        },
    ]


def handoff_request(workspace, source, records):
    ledger = b"".join(encode_artifact(row) + b"\n" for row in records)
    (workspace / "ledger.jsonl").write_bytes(ledger)
    sealed = prepare_fapo_release(fapo_plan(source))
    return {
        "schema": HANDOFF_REQUEST_SCHEMA,
        "expected_ledger_sha256": hashlib.sha256(ledger).hexdigest(),
        "plan": sealed["plan"],
        "expected_plan_fingerprint": sealed["plan_fingerprint"],
    }


def routed_release(
    source, *, target="assistant", allowed=("prompts",), suite=None, optimizer=None
):
    approved = prepare_fapo_release(fapo_plan(source, target, allowed))
    calibrations = {suite["plan"]["target"]: suite} if suite else {}
    changed = ["app/model.py"]
    if calibrations:
        changed.append("judges/rubric.md")
    impact = project_change_impact(
        {
            "schema": IMPACT_SCHEMA,
            "changed_paths": changed,
            "policy": {
                "behavior": {"paths": [], "prefixes": ["app/"]},
                "instrument": {"paths": [], "prefixes": ["judges/"]},
                "static": {"paths": [], "prefixes": []},
                "model_routes": [
                    {"match": {"paths": [], "prefixes": ["app/"]}, "targets": [target]}
                ],
                "calibration_routes": [
                    {
                        "match": {"paths": [], "prefixes": ["judges/"]},
                        "targets": list(calibrations),
                    }
                ]
                if calibrations
                else [],
            },
        }
    )
    witness = {
        "record": impact,
        "expected_request_fingerprint": impact["request_fingerprint"],
    }
    report = compare_fapo_archives(source)
    release = prepare_release_evidence(
        {
            "schema": MIXED_REQUEST_SCHEMA,
            "impact": witness,
            "comparison_plans": {
                target: {
                    "kind": OPTIMIZER_KIND if optimizer else "fapo",
                    "plan_fingerprint": (
                        optimizer["expected_plan_fingerprint"]
                        if optimizer
                        else approved["plan_fingerprint"]
                    ),
                }
            },
            "calibration_plans": {
                target: suite["plan_fingerprint"]
                for target, suite in calibrations.items()
            },
        }
    )
    return {
        **release,
        "impact": witness,
        "comparisons": {
            target: optimizer
            or {
                "plan": approved["plan"],
                "expected_plan_fingerprint": approved["plan_fingerprint"],
                "record": report,
                "expected_record_fingerprint": report["fingerprint"],
                "sources": {
                    arm: source[arm]["files"] for arm in ("baseline", "candidate")
                },
            }
        },
        "calibrations": calibrations,
    }


class FapoComparisonTests(unittest.TestCase):
    def test_upstream_same_second_ids_require_distinct_starts_within_that_second(self):
        run = "hephaestus-private-tenant-a"
        source = {
            **comparison(),
            "baseline": bundle(run, (82, 67), started_at="1970-01-01T00:00:10.1Z"),
        }
        for timestamp, accepted in (
            ("1970-01-01T00:00:10.2+00:00", True),
            ("1970-01-01T00:00:10.1+00:00", False),
            ("1970-01-01T00:00:11.1+00:00", False),
            ("1970-01-01T00:00:10.2", False),
            (None, False),
        ):
            with self.subTest(timestamp=timestamp):
                request = {
                    **source,
                    "candidate": bundle(
                        run, (84, 91), prompt="e", started_at=timestamp
                    ),
                }
                if accepted:
                    self.assertEqual(compare_fapo_archives(request)["decision"], "pass")
                else:
                    with self.assertRaisesRegex(
                        ArtifactError, "fapo_comparison_run_mismatch"
                    ):
                        compare_fapo_archives(request)

    def test_final_test_handoff_from_cli_replays_in_release_worker(self):
        source = comparison()
        with TemporaryDirectory() as tmp:
            workspace = Path(tmp)
            records = handoff_workspace(workspace, source)
            request = handoff_request(workspace, source, records)
            output = workspace / "handoff.json"
            args = [
                "node",
                str(CLI),
                "engine",
                "fapo-handoff",
                "-",
                "--workspace",
                str(workspace),
                "--out",
                str(output),
            ]
            for expected in (0, 1):
                collected = subprocess.run(
                    args,
                    input=encode_artifact(request),
                    capture_output=True,
                    timeout=15,
                    env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
                )
                self.assertEqual(collected.returncode, expected, collected.stderr)
                self.assertEqual(collected.stdout, b"")
                self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
            exported = json.loads(output.read_bytes())
            self.assertEqual(exported, prepare_fapo_handoff(request, workspace))
            self.assertEqual(exported["selection"]["best_candidate_id"], "c001b")
            self.assertEqual(
                exported["comparison"]["record"], compare_fapo_archives(source)
            )
            blocked_source = {
                **source,
                "policy": {**source["policy"], "absolute_threshold": 100},
            }
            blocked = handoff_request(workspace, blocked_source, records)
            self.assertEqual(
                prepare_fapo_handoff(blocked, workspace)["decision"], "fail"
            )
        release = routed_release(source)
        release["comparisons"]["assistant"] = exported["comparison"]
        (receipt,) = self.assert_transport(
            "release-evidence-check", "/v1/release/evidence/check", ((release, 0),)
        )
        self.assertEqual(receipt["decision"], "pass")
        self.assertNotIn(b"private-", encode_artifact(receipt))

    def test_final_test_rejects_modified_pins_misbound_paths_and_symlinks(self):
        source = comparison()
        with TemporaryDirectory() as tmp:
            workspace = Path(tmp)
            records = handoff_workspace(workspace, source)
            request = handoff_request(workspace, source, records)
            bad_pin = {**request, "expected_ledger_sha256": "0" * 64}
            with self.assertRaisesRegex(ArtifactError, "fapo_ledger_pin_mismatch"):
                prepare_fapo_handoff(bad_pin, workspace)
            for change, error in (
                (
                    {"output_dirs": ["/elsewhere/evals/c001b-test-a2"]},
                    "invalid_fapo_final_test",
                ),
                (
                    {"output_dirs": ["/original/optimizer-workspace/evals/c001b-val"]},
                    "invalid_fapo_final_test",
                ),
                ({"score": 100}, "fapo_final_test_summary_mismatch"),
                ({"failed": 1}, "invalid_fapo_final_test"),
            ):
                with self.subTest(change=change):
                    altered = deepcopy(records)
                    altered[-1]["test"]["best"].update(change)
                    repinned = handoff_request(workspace, source, altered)
                    with self.assertRaisesRegex(ArtifactError, error):
                        prepare_fapo_handoff(repinned, workspace)
            with self.assertRaisesRegex(ArtifactError, "invalid_fapo_final_test"):
                prepare_fapo_handoff(
                    handoff_request(workspace, source, records[:-1]), workspace
                )
            handoff_request(workspace, source, records)
            evaluation = workspace / "evals" / "c000-test"
            original = evaluation.rename(workspace / "other")
            evaluation.symlink_to(original, target_is_directory=True)
            with self.assertRaisesRegex(ArtifactError, "invalid_fapo_workspace_file"):
                prepare_fapo_handoff(request, workspace)

    def test_optimizer_release_replays_private_handoff_after_workspace_is_gone(self):
        source = comparison()
        evidence = []
        with TemporaryDirectory() as tmp:
            workspace = Path(tmp)
            legacy = handoff_request(
                workspace, source, handoff_workspace(workspace, source)
            )
            draft = {
                "schema": OPTIMIZER_PLAN_SCHEMA,
                "ledger_sha256": legacy["expected_ledger_sha256"],
                "comparison_plan": legacy["plan"],
            }
            blocked = deepcopy(draft)
            blocked["comparison_plan"]["policy"]["absolute_threshold"] = 100
            for policy, plan in zip(
                (draft, blocked),
                self.assert_transport(
                    "fapo-optimizer-release-plan",
                    "/v1/imports/fapo/optimizer-release-plan",
                    ((draft, 0), (blocked, 0)),
                ),
                strict=True,
            ):
                self.assertEqual(plan, prepare_fapo_optimizer_release(policy))
                payload = {
                    "schema": OPTIMIZER_REQUEST_SCHEMA,
                    "plan": plan["plan"],
                    "expected_plan_fingerprint": plan["plan_fingerprint"],
                }
                output = workspace / f"{plan['plan_fingerprint']}.json"
                process = subprocess.run(
                    [
                        "node",
                        str(CLI),
                        "engine",
                        "fapo-handoff",
                        "-",
                        "--workspace",
                        str(workspace),
                        "--out",
                        str(output),
                    ],
                    input=encode_artifact(payload),
                    capture_output=True,
                    timeout=15,
                    env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
                )
                expected = 0 if policy is draft else 3
                self.assertEqual(process.returncode, expected, process.stderr)
                self.assertEqual(process.stdout, b"")
                self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
                handoff = json.loads(output.read_bytes())
                self.assertEqual(handoff["schema"], OPTIMIZER_HANDOFF_SCHEMA)
                evidence.append(handoff["comparison"])
        accepted, failed = (routed_release(source, optimizer=item) for item in evidence)
        no_ledger = deepcopy(accepted)
        no_ledger["comparisons"]["assistant"].pop("ledger")
        changed_ledger = deepcopy(accepted)
        changed_ledger["comparisons"]["assistant"]["ledger"] += "\n"
        archives_only = {
            **accepted,
            "comparisons": routed_release(source)["comparisons"],
        }
        accepted_report, failed_report = self.assert_transport(
            "release-evidence-check",
            "/v1/release/evidence/check",
            (
                (accepted, 0),
                (failed, 3),
                (no_ledger, 2),
                (changed_ledger, 2),
                (archives_only, 2),
            ),
        )
        selection = accepted_report["comparisons"]["assistant"]
        self.assertEqual(selection["kind"], OPTIMIZER_KIND)
        self.assertEqual(
            selection["selection"],
            {"best_candidate_id": "c001b", "ledger_sha256": draft["ledger_sha256"]},
        )
        self.assertEqual(failed_report["decision"], "fail")
        self.assertNotIn(b"private-", encode_artifact(accepted_report))
        self.assertNotIn(b"/original/", encode_artifact(accepted_report))

    def test_optimizer_release_recalculates_ledger_claims_even_when_repinned(self):
        source = comparison()
        with TemporaryDirectory() as tmp:
            records = handoff_workspace(Path(tmp), source)
        legacy = routed_release(source)["comparisons"]["assistant"]
        for record, fields, error in (
            (1, {"accepted": False}, "invalid_fapo_final_test"),
            (-2, {"best_candidate_id": "c999"}, "invalid_fapo_final_test"),
            (
                -1,
                {
                    "test": {
                        **records[-1]["test"],
                        "best": {**records[-1]["test"]["best"], "score": 99},
                    }
                },
                "fapo_final_test_summary_mismatch",
            ),
        ):
            with self.subTest(error=error):
                edited = deepcopy(records)
                edited[record].update(fields)
                ledger = b"".join(encode_artifact(row) + b"\n" for row in edited)
                approved = prepare_fapo_optimizer_release(
                    {
                        "schema": OPTIMIZER_PLAN_SCHEMA,
                        "ledger_sha256": hashlib.sha256(ledger).hexdigest(),
                        "comparison_plan": legacy["plan"],
                    }
                )
                forged = {
                    **legacy,
                    "plan": approved["plan"],
                    "expected_plan_fingerprint": approved["plan_fingerprint"],
                    "ledger": ledger.decode(),
                }
                with self.assertRaisesRegex(ArtifactError, error):
                    check_release_evidence(routed_release(source, optimizer=forged))

    def test_complete_bundles_replay_and_omit_raw_data(self):
        source = comparison()
        report = compare_fapo_archives(source)
        self.assertEqual(report, compare_fapo_archives(source))
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(report["changed_variant_dimensions"], ["prompts"])
        self.assertEqual(report["summary"]["paired_rows"], 2)
        self.assertEqual(report["summary"]["improvement_count"], 1)
        self.assertEqual(report["summary"]["score_delta"], 13)
        self.assertNotIn(b"private-", encode_artifact(report))
        self.assertEqual(
            report["candidate"]["manifest_sha256"],
            source["candidate"]["expected_manifest_sha256"],
        )

    def test_changed_controls_and_bundle_tampering_do_not_get_decisions(self):
        for candidate, message in (
            (
                bundle("candidate", (90, 90), prompt="e", tenant="other"),
                "fapo_comparison_run_mismatch",
            ),
            (
                bundle("candidate", (90, 90), prompt="e", scorer="b"),
                "fapo_comparison_controls_mismatch",
            ),
            (bundle("candidate", (90, 90)), "fapo_comparison_variant_required"),
        ):
            with (
                self.subTest(message=message),
                self.assertRaisesRegex(ArtifactError, message),
            ):
                compare_fapo_archives({**comparison(), "candidate": candidate})
        for filename, message in (
            ("run_manifest.json", "fapo_manifest_pin_mismatch"),
            ("summary.md", "fapo_bundle_file_mismatch"),
        ):
            source = comparison()
            source["candidate"]["files"][filename] += "changed"
            with (
                self.subTest(file=filename),
                self.assertRaisesRegex(ArtifactError, message),
            ):
                compare_fapo_archives(source)

    def test_resealed_incomplete_or_misordered_rows_are_rejected(self):
        source = comparison()
        files = source["candidate"]["files"]
        manifest = json.loads(files["run_manifest.json"])
        with self.assertRaisesRegex(ArtifactError, "fapo_run_not_completed"):
            compare_fapo_archives(
                {
                    **source,
                    "candidate": seal(
                        {**manifest, "status": "degraded"}, deepcopy(files)
                    ),
                }
            )
        for lines in (
            files["results.jsonl"].splitlines()[:1],
            files["results.jsonl"].splitlines()[::-1],
        ):
            changed = {**files, "results.jsonl": "\n".join(lines) + "\n"}
            with self.assertRaisesRegex(
                ArtifactError, "fapo_archive_coverage_mismatch"
            ):
                compare_fapo_archives(
                    {**source, "candidate": seal(deepcopy(manifest), changed)}
                )

    def test_cli_and_authenticated_worker_replay_the_same_bytes(self):
        accepted = comparison()
        blocked = {**accepted, "candidate": bundle("candidate", (20, 91), prompt="e")}
        broken = deepcopy(accepted)
        broken["baseline"]["files"].pop("results.jsonl")
        receipts = self.assert_transport(
            "fapo-compare",
            "/v1/imports/fapo/compare",
            ((accepted, 0), (blocked, 3), (broken, 2)),
        )
        self.assertEqual([report["decision"] for report in receipts], ["pass", "fail"])

    def assert_transport(self, command, route, cases):
        class Quiet(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        receipts = []
        pin = os.environ.get("OPEN_EVALS_TEST_ENGINE_PIN")
        app = create_app(TOKEN, distribution_pin=Path(pin) if pin else None)
        with make_server("127.0.0.1", 0, app, handler_class=Quiet) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}{route}"
                for source, status in cases:
                    payload = encode_artifact(source)
                    process = subprocess.run(
                        ["node", str(CLI), "engine", command, "-"],
                        input=payload,
                        capture_output=True,
                        timeout=15,
                        env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
                    )
                    self.assertEqual(process.returncode, status, process.stderr)
                    request = Request(
                        url,
                        data=payload,
                        headers={
                            "Authorization": f"Bearer {TOKEN}",
                            "Content-Type": "application/json",
                        },
                    )
                    if status == 2:
                        with self.assertRaises(HTTPError) as err:
                            urlopen(request, timeout=10)
                        self.assertEqual(err.exception.code, 422)
                    else:
                        with urlopen(request, timeout=10) as response:
                            self.assertEqual(response.read(), process.stdout)
                        receipts.append(json.loads(process.stdout))
            finally:
                server.shutdown()
                thread.join(timeout=2)
        return receipts

    def test_release_replays_fapo_and_blocks_a_failed_or_missing_comparison(self):
        source = comparison()
        plans = self.assert_transport(
            "fapo-release-plan",
            "/v1/imports/fapo/release-plan",
            ((fapo_plan(source), 0),),
        )
        self.assertEqual(plans[0], prepare_fapo_release(fapo_plan(source)))
        accepted = routed_release(source)
        failed = routed_release(
            {**source, "candidate": bundle("candidate", (20, 91), prompt="e")}
        )
        missing = {**accepted, "comparisons": {}}
        tampered = deepcopy(accepted)
        tampered["comparisons"]["assistant"]["sources"]["candidate"][
            "results.jsonl"
        ] += "edited"
        receipts = self.assert_transport(
            "release-evidence-check",
            "/v1/release/evidence/check",
            ((accepted, 0), (failed, 3), (missing, 3), (tampered, 2)),
        )
        self.assertEqual(
            receipts, list(map(check_release_evidence, (accepted, failed, missing)))
        )
        self.assertEqual(receipts[0]["comparisons"]["assistant"]["kind"], "fapo")
        self.assertEqual(receipts[2]["missing_comparisons"], ["assistant"])
        self.assertNotIn(b"private-", encode_artifact(receipts))

    def test_release_requires_the_approved_target_plan_report_and_changes(self):
        source = comparison()
        with self.assertRaisesRegex(ArtifactError, "fapo_release_variant_not_approved"):
            check_release_evidence(routed_release(source, allowed=("model",)))
        value = routed_release(source)
        original = value["comparisons"]["assistant"]
        for changed, error in (
            ({"expected_plan_fingerprint": "0" * 64}, "fapo_release_plan_pin_mismatch"),
            ({"expected_record_fingerprint": "0" * 64}, "fapo_release_report_mismatch"),
            (
                {"record": {**original["record"], "decision": "fail"}},
                "fapo_release_report_mismatch",
            ),
            (
                {
                    "plan": {
                        **original["plan"],
                        "policy": {**source["policy"], "maximum_regression": 100},
                    }
                },
                "fapo_release_plan_pin_mismatch",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                check_release_evidence(
                    {**value, "comparisons": {"assistant": {**original, **changed}}}
                )
        # Reapproving the same plan digest under the wrong route still cannot change its target.
        other = routed_release(source, target="other")
        other["comparisons"]["other"] = original
        other.update(
            prepare_release_evidence(
                {
                    "schema": MIXED_REQUEST_SCHEMA,
                    "impact": other["impact"],
                    "comparison_plans": {
                        "other": {
                            "kind": "fapo",
                            "plan_fingerprint": original["expected_plan_fingerprint"],
                        }
                    },
                    "calibration_plans": {},
                }
            )
        )
        with self.assertRaisesRegex(ArtifactError, "fapo_release_target_mismatch"):
            check_release_evidence(other)

    def test_fapo_case_and_dataset_overlap_block_calibration(self):
        qualification = suite_result(*calibration_fixture(64))
        self.assertEqual(
            check_release_evidence(
                routed_release(
                    comparison(), suite=pairwise_suite(qualification, "assistant")
                )
            )["decision"],
            "pass",
        )
        for options, target in (
            ({"rows": ["case-0", "case-other"]}, "assistant"),
            ({"dataset": "4"}, "judge"),
        ):
            source = {
                **comparison(),
                "baseline": bundle("baseline", (82, 67), **options),
                "candidate": bundle("candidate", (84, 91), prompt="e", **options),
            }
            suite = pairwise_suite(qualification, target)
            with (
                self.subTest(target=target),
                self.assertRaisesRegex(
                    ArtifactError, "calibration_release_cohort_overlap"
                ),
            ):
                check_release_evidence(routed_release(source, suite=suite))
