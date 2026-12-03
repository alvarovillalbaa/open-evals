"""Compare the portable release gate against a supplied Clous source checkout."""

from __future__ import annotations

import argparse
import ast
import copy
import importlib.util
import itertools
import io
import json
import os
import subprocess
import sys
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.paired import (
    PROTOCOL_SCHEMA,
    SUITE_PLAN_SCHEMA,
    execute_pair_protocol,
    prepare_pair_protocol,
    prepare_pair_suite,
)
from open_evals_engine.change_impact import PathSelector, capture_change_impact
from open_evals_engine.comparison.release import (
    compare_release_runs,
    verify_release_comparison,
    verify_release_sources,
)


def _source_function(path: Path, name: str, **bindings):
    function = next(
        item
        for item in ast.parse(path.read_bytes()).body
        if isinstance(item, ast.FunctionDef) and item.name == name
    )
    module = ast.Module(body=[function], type_ignores=[])
    environment = {
        "copy": copy,
        "SimpleNamespace": SimpleNamespace,
        "Any": object,
        "json": json,
        **bindings,
    }
    exec(compile(module, path.as_posix(), "exec"), environment)
    return environment[name]


def _module(source: Path, name: str, dependencies: dict):
    spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, dependencies):
        spec.loader.exec_module(module)
    return module


def _archive_helpers(root: Path):
    path = root / "services/ai/evals/execution/artifacts.py"
    canonical_json_bytes = _source_function(path, "canonical_json_bytes")
    return SimpleNamespace(
        canonical_json_bytes=canonical_json_bytes,
        write_private_json=_source_function(
            path,
            "write_private_json",
            Path=Path,
            NamedTemporaryFile=NamedTemporaryFile,
            os=os,
            canonical_json_bytes=canonical_json_bytes,
        ),
    )


def _clous_comparator(root: Path, *, use_open_evals: bool):
    directory = root / "services/ai/evals"
    engine = {}
    if use_open_evals:
        from open_evals_engine import comparison

        engine["clous_evals_core.comparison"] = comparison
    else:
        sys.path.insert(0, (root / "packages/clous-evals-core").as_posix())
    repository = SimpleNamespace(
        plan_metadata=_source_function(
            directory / "repository_execution.py", "plan_metadata"
        )
    )
    artifacts = _archive_helpers(root)
    source = directory / "comparison.py"
    comparator = _module(
        source,
        "services.ai.evals.comparison",
        {
            "services.ai.evals.repository_execution": repository,
            "services.ai.evals.execution.artifacts": artifacts,
            "services.ai.evals.run": SimpleNamespace(EvaluationExecutionService=None),
            **engine,
        },
    )
    return comparator, artifacts, sha256(source.read_bytes()).hexdigest()


def _command_proof(
    root,
    comparator,
    artifacts,
    fixture,
    wheel,
    wheel_sha256,
    calibrated=False,
    routed_projection=False,
    mixed_calibration=False,
    terminal_outbox=False,
):
    class ServiceError(Exception):
        pass

    class CommandError(Exception):
        pass

    class BaseCommand:
        def __init__(self):
            self.stdout = io.StringIO()

    member = SimpleNamespace(user=object(), workspace=object())
    authority = {
        "actor": member.user,
        "workspace": member.workspace,
        "workspace_member": member,
    }
    fixture["candidate_result"]["status"] = "soft_failed"
    fixture["candidate_result"]["rows"] = [{"output": "PRIVATE-OUTPUT"}]
    for arm in ("baseline", "candidate"):
        fixture[arm].plan_snapshot["private_fixture"] = "PRIVATE-PLAN"
    reads = []
    denied = set()

    def read(kind, evaluation_execution_id, **provided):
        assert provided == authority
        reads.append((kind, evaluation_execution_id))
        if evaluation_execution_id in denied:
            raise ServiceError("Fixture access denied")
        key = (
            evaluation_execution_id
            if kind == "get"
            else f"{evaluation_execution_id}_result"
        )
        return fixture[key]

    def find_member(**lookup):
        assert lookup == {"pk": "operator-membership", "status": "active"}
        return member

    manager = SimpleNamespace(
        select_related=lambda *args: SimpleNamespace(get=find_member)
    )
    portable_source = root / "services/ai/evals/portable_release.py"
    portable = _module(
        portable_source,
        "services.ai.evals.portable_release",
        {"services.ai.evals.execution.artifacts": artifacts},
    )
    command_source = root / "ai/management/commands/compare_ai_eval_runs.py"
    command_module = _module(
        command_source,
        "compare_ai_eval_runs_fixture",
        {
            "django.core.management.base": SimpleNamespace(
                BaseCommand=BaseCommand, CommandError=CommandError
            ),
            "organizations.models": SimpleNamespace(
                WorkspaceMember=SimpleNamespace(objects=manager, DoesNotExist=KeyError)
            ),
            "services.ai.evals.execution.artifacts": artifacts,
            "services.ai.evals.comparison": comparator,
            "services.ai.evals.portable_release": portable,
            "services.exceptions": SimpleNamespace(ServiceError=ServiceError),
        },
    )
    command = command_module.Command()
    parser = argparse.ArgumentParser()
    command.add_arguments(parser)
    issued = [
        "--workspace-member-id",
        "operator-membership",
        "--baseline-run-id",
        "baseline",
        "--candidate-run-id",
        "candidate",
    ]

    def run(flag, path, *extra):
        command.handle(**vars(parser.parse_args([*issued, flag, str(path), *extra])))

    def artifact_rejected(path, message, *extra):
        try:
            run("--open-evals-artifact-out", path, *extra)
        except CommandError as exc:
            assert message in str(exc), str(exc)
        else:
            raise AssertionError(f"Expected artifact command error: {message}")

    fake_service = SimpleNamespace(
        get=lambda **values: read("get", **values),
        result=lambda **values: read("result", **values),
    )
    proof = {
        "command_sha256": sha256(command_source.read_bytes()).hexdigest(),
        "matching_reports": True,
        "private_export": True,
        "refused_overwrite": True,
        "refused_inaccessible_run": True,
    }
    with (
        patch.object(comparator, "EvaluationExecutionService", fake_service),
        TemporaryDirectory() as directory,
    ):
        destination = Path(directory) / "pair.json"
        run("--open-evals-plan-out", destination)
        original = destination.read_bytes()
        assert destination.stat().st_mode & 0o077 == 0
        assert reads == [
            ("get", "baseline"),
            ("get", "candidate"),
            ("result", "baseline"),
            ("result", "candidate"),
        ]
        assert command.stdout.getvalue() == ""
        assert all(
            value not in original
            for value in (b"row-1", b"row-2", b"PRIVATE-PLAN", b"PRIVATE-OUTPUT")
        )
        archived = json.loads(original)
        assert (
            archived["baseline"]["executed_row_ids"]
            == archived["candidate"]["executed_row_ids"]
        )
        assert len(archived["baseline"]["executed_row_ids"]) == 2

        fresh = Path(directory) / "second-export.json"
        run("--open-evals-plan-out", fresh)
        second = json.loads(fresh.read_bytes())
        assert set(second["baseline"]["executed_row_ids"]).isdisjoint(
            archived["baseline"]["executed_row_ids"]
        )

        try:
            run("--open-evals-plan-out", destination)
        except CommandError as exc:
            assert "private Open Evals plan" in str(exc)
        else:
            raise AssertionError("The command overwrote an existing plan")
        assert destination.read_bytes() == original

        denied.add("candidate")
        inaccessible = Path(directory) / "unauthorized.json"
        try:
            run("--open-evals-plan-out", inaccessible)
        except CommandError as exc:
            assert "Fixture access denied" in str(exc)
        else:
            raise AssertionError("An unauthorized candidate produced a plan")
        assert not inaccessible.exists()
        denied.clear()

        report_path = Path(directory) / "legacy-report.json"
        try:
            run("--output-json", report_path)
        except CommandError as exc:
            assert "candidate_gate_failed" in str(exc)
        else:
            raise AssertionError("The legacy gate accepted a failing candidate")
        engine = subprocess.run(
            [
                sys.executable,
                "-P",
                "-B",
                "-m",
                "open_evals_engine",
                "release-compare",
                str(destination),
            ],
            capture_output=True,
            timeout=20,
            check=False,
        )
        assert engine.returncode == 3, engine.stderr
        record = json.loads(engine.stdout)
        legacy_failure = encode_artifact(json.loads(report_path.read_bytes()))
        assert encode_artifact(record["report"]) == legacy_failure
        assert verify_release_comparison(record)["decision"] == "fail"
        if wheel is None:
            return proof

        pinned = [
            "--open-evals-wheel",
            str(wheel),
            "--open-evals-wheel-sha256",
            wheel_sha256,
        ]
        output_before = command.stdout.getvalue()
        failed = Path(directory) / "failed-comparison.json"
        artifact_rejected(failed, "candidate_gate_failed", *pinned)
        failed_bytes = failed.read_bytes()
        failure = json.loads(failed_bytes)
        assert encode_artifact(failure["report"]) == legacy_failure
        assert verify_release_comparison(failure)["decision"] == "fail"
        assert failed.stat().st_mode & 0o077 == 0
        artifact_rejected(failed, "private Open Evals artifact", *pinned)
        assert failed.read_bytes() == failed_bytes

        fixture["candidate_result"]["status"] = "passed"
        passed = Path(directory) / "passed-comparison.json"
        run("--open-evals-artifact-out", passed, *pinned)
        success = json.loads(passed.read_bytes())
        assert verify_release_comparison(success)["decision"] == "pass"
        legacy_success = encode_artifact(comparator.compare_evidence(**fixture))
        assert encode_artifact(success["report"]) == legacy_success
        assert passed.stat().st_mode & 0o077 == 0
        for content in (failed_bytes, passed.read_bytes()):
            assert all(
                value not in content
                for value in (b"row-1", b"row-2", b"PRIVATE-PLAN", b"PRIVATE-OUTPUT")
            )
        assert command.stdout.getvalue() == output_before

        rejected = Path(directory) / "rejected-comparison.json"
        with patch.object(portable, "_run_engine") as launch:
            before = len(reads)
            artifact_rejected(
                rejected, "requires a local wheel and its SHA-256", *pinned[:2]
            )
            assert len(reads) == before
            artifact_rejected(
                rejected, "does not match the approved SHA-256", *pinned[:-1], "0" * 64
            )
            denied.add("candidate")
            artifact_rejected(rejected, "Fixture access denied", *pinned)
            denied.clear()
            launch.assert_not_called()
        assert not rejected.exists()

        def changed_plan(_wheel, operation, plan, _statuses):
            assert operation == "release-compare"
            return 0, compare_release_runs({**plan, "absolute_threshold": 0})

        with patch.object(portable, "_run_engine", side_effect=changed_plan):
            artifact_rejected(rejected, "does not match the authorized plan", *pinned)
        assert not rejected.exists()

        engine_run = portable._run_engine

        def changed_receipt(*args):
            status, response = engine_run(*args)
            if args[1] == "release-verify":
                response["fingerprint"] = "0" * 64
            return status, response

        with patch.object(portable, "_run_engine", side_effect=changed_receipt):
            artifact_rejected(rejected, "could not be verified", *pinned)
        assert not rejected.exists()
        proof["pinned_comparison"] = {
            "wheel_sha256": wheel_sha256,
            "service_sha256": sha256(portable_source.read_bytes()).hexdigest(),
            "passing_report_sha256": sha256(legacy_success).hexdigest(),
            "failing_report_sha256": sha256(legacy_failure).hexdigest(),
            "private_artifacts": True,
            "controls_rejected": [
                "missing_pin",
                "wheel_digest",
                "inaccessible_run",
                "changed_plan",
                "changed_receipt",
                "overwrite",
            ],
        }
        if calibrated:
            proof["calibrated_authorized_projections"] = _calibrated_proof(
                Path(directory),
                artifacts,
                run,
                artifact_rejected,
                pinned,
                fixture["candidate"].target_key,
            )
        if routed_projection:
            proof["routed_behavior_projection"] = _routed_projection_proof(
                portable._run_engine,
                wheel,
                success,
                failure,
                Path(directory) / "calibration-pass.json",
            )
        if mixed_calibration:
            proof["heldout_calibration"] = _heldout_calibration_proof(
                Path(directory), artifacts, run, artifact_rejected, pinned
            )
        if terminal_outbox:
            proof["terminal_outbox"] = _terminal_outbox_proof(Path(directory), failed, passed)
    return proof


def _calibrated_proof(directory, artifacts, run, rejected, pinned, target):
    evidence = "1" * 64
    instruments = {"baseline": "2" * 64, "candidate": "3" * 64}
    pair = prepare_pair_protocol(
        {
            "schema": PROTOCOL_SCHEMA,
            "check": "stability",
            "threshold": 5,
            "dataset_sha256": "4" * 64,
            "rows": {"fixture": evidence},
            "instruments": instruments,
            "runs": [{"baseline": "before", "candidate": "after"}],
        }
    )
    suite = prepare_pair_suite(
        {
            "schema": SUITE_PLAN_SCHEMA,
            "target": target,
            "protocols": {"quality": pair["fingerprint"]},
        }
    )
    flags = [*pinned, "--open-evals-calibration-plan-sha256", suite["fingerprint"]]
    cases = {}
    for state, value in (
        ("missing", None),
        ("inconclusive", None),
        ("pass", 81),
        ("fail", 100),
    ):
        source = None
        options = flags
        if state != "missing":
            source = {
                "plan": suite["plan"],
                "plan_fingerprint": suite["fingerprint"],
                "results": {},
            }
            if value is not None:
                measurements = {
                    side: {
                        "id": arm,
                        "source_sha256": sha256(f"{arm}:{score}".encode()).hexdigest(),
                        "instrument_sha256": instruments[side],
                        "rows": {
                            "fixture": {"evidence_sha256": evidence, "value": score}
                        },
                    }
                    for side, arm, score in (
                        ("baseline", "before", 80),
                        ("candidate", "after", value),
                    )
                }
                result = execute_pair_protocol(
                    {
                        "protocol": pair["protocol"],
                        "protocol_fingerprint": pair["fingerprint"],
                        "pairs": [measurements],
                    }
                )
                source["results"]["quality"] = {
                    "record": result,
                    "fingerprint": result["fingerprint"],
                }
            path = directory / f"calibration-{state}.json"
            artifacts.write_private_json(path, source)
            options = [*flags, "--open-evals-calibration-input", str(path)]
        destination = directory / f"calibrated-{state}.json"
        if state == "pass":
            run("--open-evals-artifact-out", destination, *options)
        else:
            rejected(destination, f"calibration_{state}", *options)
        raw = destination.read_bytes()
        assert destination.stat().st_mode & 0o077 == 0
        assert all(
            value not in raw
            for value in (b"row-1", b"row-2", b"PRIVATE-PLAN", b"PRIVATE-OUTPUT")
        )
        record = json.loads(raw)
        assert (
            record["comparison"]["decision"] == "pass"
            and record["calibration"]["decision"] == state
        )
        assert record["decision"] == ("pass" if state == "pass" else "fail")
        origins = {
            side: record["comparison"]["plan"][side]
            for side in ("baseline", "candidate")
        }
        assert verify_release_sources(
            {
                "record": record,
                "expected_plan_fingerprint": record["plan_fingerprint"],
                "sources": {**origins, "calibration": source},
            }
        )["verified"]
        cases[state] = record["decision"]

    bad = directory / "calibration-invalid.json"
    bad.write_text('{"results":{},"results":{}}', encoding="utf-8")
    destination = directory / "invalid-calibration-comparison.json"
    rejected(
        destination,
        "duplicate JSON keys",
        *flags,
        "--open-evals-calibration-input",
        str(bad),
    )
    assert not destination.exists()
    rejected(
        destination,
        "did not complete the comparison",
        *pinned,
        "--open-evals-calibration-plan-sha256",
        "f" * 64,
        "--open-evals-calibration-input",
        str(directory / "calibration-pass.json"),
    )
    assert not destination.exists()
    return {
        "target": target,
        "cases": cases,
        "replayed": True,
        "rejected_duplicate_keys": True,
        "rejected_changed_suite_pin": True,
    }


def _heldout_calibration_proof(directory, artifacts, run, rejected, pinned):
    from open_evals_engine.calibration.heldout import qualify_judge_threshold
    from open_evals_engine.calibration.paired import MIXED_SUITE_PLAN_SCHEMA

    source = json.loads((directory / "calibration-pass.json").read_bytes())
    fixture = Path(__file__).resolve().parents[3] / (
        "docs/results/2026/11-21/promptfoo-heldout-calibration/qualification.json"
    )
    failing = json.loads(fixture.read_bytes())
    passing_input = {
        key: copy.deepcopy(failing[key])
        for key in ("fit", "fit_fingerprint", "holdout_rows")
    }
    # Synthetic scores for the passing control, using the same sealed fit.
    for row in passing_input["holdout_rows"]:
        if row["id"] == "case-elena":
            row["prediction"]["score"] = 0.92
        if row["id"] == "case-hana":
            row["prediction"]["score"] = 0.1
    passing = qualify_judge_threshold(passing_input)
    suite = prepare_pair_suite(
        {
            "schema": MIXED_SUITE_PLAN_SCHEMA,
            "target": source["plan"]["target"],
            "checks": {
                "quality": {
                    "kind": "paired",
                    "plan_fingerprint": source["plan"]["protocols"]["quality"],
                },
                "references": {
                    "kind": "heldout",
                    "plan_fingerprint": failing["fit_fingerprint"],
                },
            },
        }
    )
    source.update(plan=suite["plan"], plan_fingerprint=suite["fingerprint"])
    cases = {}
    for state, evidence in (
        ("inconclusive", None),
        ("fail", failing),
        ("pass", passing),
    ):
        if evidence is not None:
            source["results"]["references"] = {
                "record": evidence,
                "fingerprint": evidence["fingerprint"],
            }
        path = directory / f"heldout-input-{state}.json"
        destination = directory / f"heldout-release-{state}.json"
        artifacts.write_private_json(path, source)
        flags = [
            *pinned,
            "--open-evals-calibration-plan-sha256",
            suite["fingerprint"],
            "--open-evals-calibration-input",
            str(path),
        ]
        if state == "pass":
            run("--open-evals-artifact-out", destination, *flags)
        else:
            rejected(destination, f"calibration_{state}", *flags)
        raw = destination.read_bytes()
        record = json.loads(raw)
        assert record["comparison"]["decision"] == "pass"
        assert record["calibration"]["decision"] == state
        assert record["decision"] == ("pass" if state == "pass" else "fail")
        assert b'"holdout_rows"' not in raw and b"case-elena" not in raw
        cases[state] = record["decision"]
    return {"cases": cases, "suitePlanFingerprint": suite["fingerprint"]}


def _routed_projection_proof(launch, wheel, passing, failing, calibration_path):
    calibration = json.loads(calibration_path.read_bytes())
    target = passing["plan"]["candidate"]["target"]
    behavior = "fixture-agent/instruction.md"
    judge = "fixture-judge/instruction.md"
    cases = {}
    for name, record, requires_calibration, available, expected in (
        ("behavior_only", passing, False, False, "pass"),
        ("behavior_regression", failing, False, False, "fail"),
        ("required_calibration_missing", passing, True, False, "fail"),
        ("required_calibration_replayed", passing, True, True, "pass"),
    ):
        impact = capture_change_impact(
            [behavior, judge] if requires_calibration else [behavior],
            behavior=PathSelector(paths=frozenset({behavior})),
            instrument=PathSelector(paths=frozenset({judge})),
            static=PathSelector(),
            model_targets_for_path=lambda path: [target] if path == behavior else [],
            calibration_targets_for_path=lambda path: [target] if path == judge else [],
        )
        expected_pin = sha256(encode_artifact(record["plan"])).hexdigest()
        wrapped = {
            "record": impact,
            "expected_request_fingerprint": impact["request_fingerprint"],
        }
        _, prepared = launch(
            wheel,
            "release-evidence-plan",
            {
                "impact": wrapped,
                "comparison_plans": {target: expected_pin},
                "calibration_plans": {target: calibration["plan_fingerprint"]}
                if requires_calibration
                else {},
            },
            (0,),
        )
        request = {
            **prepared,
            "impact": wrapped,
            "comparisons": {
                target: {"record": record, "expected_plan_fingerprint": expected_pin}
            },
            "calibrations": {target: calibration} if available else {},
        }
        expected_status = 0 if expected == "pass" else 3
        _, result = launch(wheel, "release-evidence-check", request, (expected_status,))
        assert (
            launch(wheel, "release-evidence-check", request, (expected_status,))[1]
            == result
        )
        assert result["decision"] == expected
        assert (
            result["comparisons"][target]["source_fingerprint"] == record["fingerprint"]
        )
        assert result["missing_calibrations"] == (
            [target] if requires_calibration and not available else []
        )
        cases[name] = {
            "comparisonDecision": record["decision"],
            "decision": result["decision"],
        }
    return {
        "target": target,
        "cases": cases,
        "originalOperatorArtifacts": True,
        "allReplayed": True,
    }


def _terminal_outbox_proof(directory: Path, failed: Path, passed: Path) -> dict:
    outbox = directory / "outbox"
    outbox.mkdir(mode=0o700)
    policy = {
        "scope": "fixture-clous-releases",
        "revision": "fixture-policy",
        "cooldown_seconds": 60,
        "escalate_after": 2,
        "routes": {"high": "release-review", "critical": "on-call"},
    }
    policy_file = directory / "policy.json"
    policy_file.write_bytes(encode_artifact(policy))
    policy_pin = sha256(policy_file.read_bytes()).hexdigest()

    def cli(command, *args, data=None, status=0):
        result = subprocess.run(
            [
                sys.executable,
                "-P",
                "-B",
                "-m",
                "open_evals_engine",
                command,
                *map(str, args),
            ],
            input=encode_artifact(data) if data is not None else None,
            capture_output=True,
            timeout=20,
        )
        assert result.returncode == status, result.stderr.decode("utf-8")
        return json.loads(result.stdout) if result.stdout else None

    cases = {}
    for sequence, path in enumerate((failed, passed), 1):
        record = json.loads(path.read_bytes())
        target = record["plan"]["candidate"]["target"]
        behavior = "fixture-agent/instruction.md"
        impact = capture_change_impact(
            [behavior],
            behavior=PathSelector(paths=frozenset({behavior})),
            instrument=PathSelector(),
            static=PathSelector(),
            model_targets_for_path=lambda path: [target] if path == behavior else [],
            calibration_targets_for_path=lambda _: [],
        )
        wrapped = {
            "record": impact,
            "expected_request_fingerprint": impact["request_fingerprint"],
        }
        comparison_pin = sha256(encode_artifact(record["plan"])).hexdigest()
        prepared = cli(
            "release-evidence-plan",
            "-",
            data={
                "impact": wrapped,
                "comparison_plans": {target: comparison_pin},
                "calibration_plans": {},
            },
        )
        terminal = directory / f"terminal-{sequence}.json"
        cli(
            "release-terminal-seal",
            "-",
            "--out",
            terminal,
            data={
                "release_id": f"clous-fixture-{sequence}",
                "observed_at_ms": 1_790_000_000_000 + sequence,
                "policy_fingerprint": policy_pin,
                "evidence": {
                    **prepared,
                    "impact": wrapped,
                    "calibrations": {},
                    "comparisons": {
                        target: {
                            "record": record,
                            "expected_plan_fingerprint": comparison_pin,
                        }
                    },
                },
            },
            status=3 if sequence == 1 else 0,
        )
        assert terminal.stat().st_mode & 0o077 == 0
        archive = json.loads(terminal.read_bytes())
        assert archive["report"]["decision"] == record["decision"]
        assert (
            archive["report"]["comparisons"][target]["source_fingerprint"]
            == record["fingerprint"]
        )
        commit = [
            terminal,
            "--expected-fingerprint",
            archive["fingerprint"],
            "--alert-outbox",
            outbox,
            "--alert-policy",
            policy_file,
        ]
        assert cli("release-terminal-commit", *commit, status=2) is None
        receipt = cli("release-terminal-commit", *commit, "--execute")
        assert receipt == cli("release-terminal-commit", *commit, "--execute")
        assert receipt["entry"]["sequence"] == sequence
        signals = receipt["entry"]["receipt"]["signals"]
        assert [signal["disposition"] for signal in signals] == (
            ["route"] if sequence == 1 else []
        )
        cases[record["decision"]] = {
            "sequence": sequence,
            "projectionFingerprint": record["fingerprint"],
            "terminalFingerprint": archive["fingerprint"],
            "entryFingerprint": receipt["entry"]["fingerprint"],
            "alertCount": len(signals),
        }
    return cases


def _fixture(root: Path) -> dict:
    path = root / "tests/unit/services/ai/evals/test_release_gate.py"
    pair = _source_function(path, "_pair")()
    for arm, behavior, result_checksum in (
        ("baseline", "a", "c"),
        ("candidate", "b", "d"),
    ):
        execution, result = pair[arm], pair[f"{arm}_result"]
        execution.configuration_checksum = behavior * 64
        execution.result_checksum = result_checksum * 64
        result["repository_execution"].update(
            behavior_checksum=execution.configuration_checksum,
            instrument_checksum="e" * 64,
        )
        result["executed_row_ids"].append("row-2")
        result["row_gate_summary"]["rows"].append(
            {"row_id": "row-2", "weighted_score": 80, "passed": False}
        )
    pair["candidate_result"]["row_gate_summary"]["rows"].reverse()
    return pair


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--clous-root", required=True, type=Path)
    parser.add_argument("--wheel", type=Path)
    parser.add_argument("--wheel-sha256")
    parser.add_argument("--use-open-evals-comparator", action="store_true")
    parser.add_argument("--calibrated", action="store_true")
    parser.add_argument("--routed-projection", action="store_true")
    parser.add_argument("--mixed-calibration", action="store_true")
    parser.add_argument("--terminal-outbox", action="store_true")
    arguments = parser.parse_args()
    if (arguments.wheel is None) != (arguments.wheel_sha256 is None):
        parser.error("--wheel and --wheel-sha256 must be supplied together")
    if arguments.calibrated and arguments.wheel is None:
        parser.error("--calibrated requires a pinned wheel")
    if arguments.routed_projection and not arguments.calibrated:
        parser.error(
            "--routed-projection requires --calibrated to supply the paired fixture"
        )
    if arguments.mixed_calibration and not arguments.calibrated:
        parser.error("--mixed-calibration requires --calibrated")
    if arguments.terminal_outbox and arguments.wheel is None:
        parser.error("--terminal-outbox requires a pinned wheel")
    root = arguments.clous_root
    comparator, artifacts, source_sha = _clous_comparator(
        root, use_open_evals=arguments.use_open_evals_comparator
    )
    compare_clous = comparator.compare_evidence
    fixture = _fixture(root)

    def portable(pair):
        plan = comparator._open_evals_plan(
            **pair, absolute_threshold=85, maximum_regression=2
        )
        return compare_release_runs(plan)["report"]

    stream = sha256()
    cases = 0
    for status, ci, scores, before, after, critical in itertools.product(
        ("passed", "soft_failed", "failed"),
        ("pass", "hard_fail"),
        ((90, 91), (90, 86), (90, 88), (80, 82), (87, 85), (87, 84.5)),
        (True, False),
        (True, False),
        (True, False),
    ):
        pair = copy.deepcopy(fixture)
        base, candidate = pair["baseline_result"], pair["candidate_result"]
        base["agent_gate"]["score"], candidate["agent_gate"]["score"] = scores
        base["row_gate_summary"]["rows"][0]["passed"] = before
        candidate["row_gate_summary"]["rows"][1].update(
            passed=after, critical_failures=["synthetic"] if critical else []
        )
        candidate["row_gate_summary"]["rows"][0]["passed"] = not after
        candidate["status"] = status
        candidate["ci_gate"]["final_decision"] = ci
        expected, actual = compare_clous(**pair), portable(pair)
        if encode_artifact(expected) != encode_artifact(actual):
            raise AssertionError((expected, actual))
        stream.update(encode_artifact(actual) + b"\n")
        cases += 1

    controls = {
        "same_behavior": lambda pair: setattr(
            pair["candidate"],
            "configuration_checksum",
            pair["baseline"].configuration_checksum,
        ),
        "workspace_pin": lambda pair: setattr(
            pair["candidate"], "workspace_id", "foreign"
        ),
        "dataset_pin": lambda pair: setattr(
            pair["candidate"], "dataset_revision_id", "changed"
        ),
        "evaluator_pin": lambda pair: setattr(
            pair["candidate"], "judge_registry_checksum", "changed"
        ),
        "instrument_bytes": lambda pair: pair["candidate_result"][
            "repository_execution"
        ].update(instrument_checksum="f" * 64),
        "missing_row": lambda pair: pair["candidate_result"]["executed_row_ids"].append(
            "missing"
        ),
        "duplicate_row": lambda pair: pair["candidate_result"][
            "executed_row_ids"
        ].__setitem__(0, "row-2"),
        "inconclusive": lambda pair: pair["candidate_result"]["row_gate_summary"][
            "rows"
        ][0].update(passed=None),
        "foreign_result_receipt": lambda pair: pair["candidate_result"].update(
            evaluation_run_id="foreign"
        ),
        "mismatched_behavior_receipt": lambda pair: pair["candidate_result"][
            "repository_execution"
        ].update(behavior_checksum="0" * 64),
        "incomplete_result": lambda pair: pair["candidate_result"].update(
            status="running"
        ),
        "incomplete_run": lambda pair: setattr(
            pair["candidate"].run, "status", "running"
        ),
        "invalid_score": lambda pair: pair["candidate_result"]["agent_gate"].update(
            score=float("nan")
        ),
    }
    for name, mutate in controls.items():
        pair = copy.deepcopy(fixture)
        mutate(pair)
        for operation, error in (
            (lambda pair: compare_clous(**pair), ValueError),
            (portable, (ArtifactError, comparator.EvaluationComparisonError)),
        ):
            try:
                operation(pair)
            except error:
                continue
            raise AssertionError(f"Gate accepted invalid evidence: {name}")
    print(
        json.dumps(
            {
                "reports_matched": cases,
                "controls_rejected": list(controls),
                "report_stream_sha256": stream.hexdigest(),
                "clous_comparator_sha256": source_sha,
                "flip_matrix_module": comparator.build_flip_matrix.__module__,
                "command_proof": _command_proof(
                    root,
                    comparator,
                    artifacts,
                    copy.deepcopy(fixture),
                    arguments.wheel,
                    arguments.wheel_sha256,
                    calibrated=arguments.calibrated,
                    routed_projection=arguments.routed_projection,
                    mixed_calibration=arguments.mixed_calibration,
                    terminal_outbox=arguments.terminal_outbox,
                ),
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
