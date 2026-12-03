"""Exercise the Clous calibration export against the portable engine."""

from __future__ import annotations

import argparse
import json
import stat
import subprocess
import sys
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID

from check_clous_release_parity import _archive_helpers, _module

from open_evals_engine.artifacts import encode_artifact
from open_evals_engine.calibration.paired import (
    PROTOCOL_SCHEMA,
    prepare_pair_protocol,
    verify_pair_record,
)

ARMS = ("baseline", "candidate")
RUNS = {arm: str(UUID(int=index)) for index, arm in enumerate(ARMS, 1)}
DATASET = "d" * 64
ROW = "private-fixture-row"
ALIAS = "case-a"


class CommandError(Exception):
    pass


class ServiceError(Exception):
    pass


def fixture(check: str) -> tuple:
    sealed = prepare_pair_protocol(
        {
            "schema": PROTOCOL_SCHEMA,
            "check": check,
            "threshold": 5 if check == "stability" else 95,
            "dataset_sha256": DATASET,
            "rows": {ALIAS: "e" * 64},
            "instruments": {"baseline": "a" * 64, "candidate": "b" * 64},
            "runs": [{arm: f"slot-{arm}" for arm in ARMS}],
        }
    )
    sources = {
        "evaluator": "quality",
        "rows": {ROW: ALIAS},
        "runs": {f"slot-{arm}": RUNS[arm] for arm in ARMS},
    }
    executions, results = {}, {}
    for index, arm in enumerate(ARMS):
        checksum = str(index + 1) * 64
        run_id = RUNS[arm]
        plan = {"mode": "calibration", "target_kind": "provided_output"}
        executions[run_id] = SimpleNamespace(
            pk=run_id,
            run=SimpleNamespace(status="succeeded"),
            result_attachment=SimpleNamespace(checksum=checksum, is_encrypted=True),
            result_checksum=checksum,
            plan_snapshot=plan,
            plan_fingerprint="f" * 64,
            dataset_revision=SimpleNamespace(
                pk="private-fixture-dataset", checksum=DATASET, sealed_at=object()
            ),
        )
        passed = index == 0
        results[run_id] = {
            "schema": "evaluation_run_result",
            "schema_version": 1,
            "evaluation_run_id": run_id,
            "plan_fingerprint": "f" * 64,
            "mode": plan["mode"],
            "status": "withheld",
            "provider": {"status": "completed"},
            "dataset_version": {"id": "private-fixture-dataset", "checksum": DATASET},
            "batch_progress": {
                "total_rows": 1,
                "observed_rows": 1,
                "stop_reason": None,
            },
            "executed_row_ids": [ROW],
            "unrun_row_ids": [],
            "rows": [
                {
                    "row_id": ROW,
                    "output": "PRIVATE-TARGET-OUTPUT",
                    "assertions": [
                        {
                            "name": "quality",
                            "metric_id": "llm_rubric",
                            "passed": passed,
                            "score": 80 + index * 10,
                            "outcome": "passed" if passed else "failed_task",
                            "reasoning": "PRIVATE-JUDGE-REASON",
                            "judge_prompt": {
                                "sha256": str(index + 3) * 64,
                                "source": "clous-runtime-input-v1",
                                "cached": False,
                                "response_id": "private-response-" + arm,
                                "case": {
                                    "sha256": "e" * 64,
                                    "instrument_sha256": sealed["protocol"][
                                        "instruments"
                                    ][arm],
                                },
                            },
                        }
                    ],
                }
            ],
        }
    return sealed, sources, executions, results


def verify_command(
    root: Path, *, include_export_fingerprints: bool = False
) -> dict[str, str]:
    member = SimpleNamespace(user=object(), workspace=object())
    authority = dict(
        actor=member.user, workspace=member.workspace, workspace_member=member
    )
    reads = []
    denied = set()

    def read(kind, evaluation_execution_id, **credentials):
        assert credentials == authority
        reads.append((kind, evaluation_execution_id))
        if evaluation_execution_id in denied:
            raise ServiceError("Fixture denied")
        return (executions if kind == "get" else results)[evaluation_execution_id]

    service = SimpleNamespace(
        get=lambda **values: read("get", **values),
        result=lambda **values: read("result", **values),
    )
    artifacts = _archive_helpers(root)
    export = _module(
        root / "services/ai/evals/calibration_export.py",
        "calibration_export_fixture",
        {
            "services.ai.evals.execution.artifacts": artifacts,
            "services.ai.evals.run": SimpleNamespace(
                EvaluationExecutionService=service
            ),
        },
    )

    def find_member(**lookup):
        assert lookup == {"pk": "operator", "status": "active"}
        return member

    command = _module(
        root / "ai/management/commands/export_ai_eval_calibration.py",
        "calibration_export_command_fixture",
        {
            "django.core.management.base": SimpleNamespace(
                BaseCommand=object, CommandError=CommandError
            ),
            "organizations.models": SimpleNamespace(
                WorkspaceMember=SimpleNamespace(
                    objects=SimpleNamespace(
                        select_related=lambda *fields: SimpleNamespace(get=find_member)
                    ),
                    DoesNotExist=KeyError,
                ),
            ),
            "services.ai.evals.calibration_export": export,
            "services.ai.evals.execution.artifacts": artifacts,
            "services.exceptions": SimpleNamespace(ServiceError=ServiceError),
        },
    ).Command()
    parser = argparse.ArgumentParser()
    command.add_arguments(parser)
    records = {}
    with TemporaryDirectory(prefix="open-evals-calibration-fixture-") as directory:
        work = Path(directory)
        plan_file, source_file = work / "plan.json", work / "sources.json"
        output = work / "collected.json"
        for check in ("stability", "labels"):
            sealed, sources, executions, results = fixture(check)
            plan_file.write_bytes(encode_artifact(sealed))
            source_file.write_bytes(encode_artifact(sources))
            options = vars(
                parser.parse_args(
                    [
                        "--workspace-member-id",
                        "operator",
                        "--protocol",
                        str(plan_file),
                        "--protocol-fingerprint",
                        sealed["fingerprint"],
                        "--sources",
                        str(source_file),
                        "--sources-fingerprint",
                        sha256(source_file.read_bytes()).hexdigest(),
                        "--out",
                        str(output),
                    ]
                )
            )
            reads.clear()
            command.handle(**options)
            assert reads == [
                (kind, RUNS[arm]) for arm in ARMS for kind in ("get", "result")
            ]
            assert stat.S_IMODE(output.stat().st_mode) == 0o600
            payload = output.read_bytes()
            assert all(
                private not in payload.decode()
                for private in (
                    "PRIVATE-",
                    "private-fixture",
                    "private-response-",
                    *RUNS.values(),
                )
            )
            run = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    "-P",
                    "-m",
                    "open_evals_engine",
                    "calibration-pair-run",
                    str(output),
                ],
                capture_output=True,
                check=False,
                timeout=10,
            )
            assert run.returncode == 3, run.stderr
            record = json.loads(run.stdout)
            assert record["decision"] == "fail"
            report = record["reports"][0]
            assert report[
                "aggregate_variance_pct" if check == "stability" else "agreement_pct"
            ] == (12.5 if check == "stability" else 0)
            assert verify_pair_record(
                {"record": record, "fingerprint": record["fingerprint"]}
            )["verified"]
            records[check] = record["fingerprint"]
            if include_export_fingerprints:
                records[f"{check}_export_sha256"] = sha256(payload).hexdigest()
            try:
                command.handle(**options)
            except CommandError:
                assert output.read_bytes() == payload
            else:
                raise AssertionError("Export overwrote an existing destination")
            output.unlink()

        def reject() -> None:
            try:
                command.handle(**options)
            except CommandError:
                assert not output.exists()
            else:
                raise AssertionError("Invalid calibration archive was exported")

        candidate_id = RUNS["candidate"]
        denied.add(candidate_id)
        reject()
        denied.clear()
        original = deepcopy(results[candidate_id])
        for change in ("case", "instrument", "cached", "duplicated", "rows", "run"):
            archive = results[candidate_id]
            receipt = archive["rows"][0]["assertions"][0]["judge_prompt"]
            if change == "case":
                receipt["case"]["sha256"] = "0" * 64
            elif change == "instrument":
                receipt["case"]["instrument_sha256"] = "0" * 64
            elif change == "cached":
                receipt["cached"] = True
            elif change == "duplicated":
                receipt["response_id"] = "private-response-baseline"
            elif change == "rows":
                archive["unrun_row_ids"] = ["additional-case"]
            else:
                archive["evaluation_run_id"] = RUNS["baseline"]
            reject()
            results[candidate_id] = deepcopy(original)
        executions[candidate_id].result_attachment.checksum = "0" * 64
        reject()
        prior_reads = len(reads)
        source_file.write_bytes(source_file.read_bytes() + b"\n")
        reject()
        assert len(reads) == prior_reads
        options["sources_fingerprint"] = sha256(source_file.read_bytes()).hexdigest()
        options["protocol_fingerprint"] = "0" * 64
        reject()
        assert len(reads) == prior_reads
    return records


def verify_archive_binding(root: Path) -> dict:
    """Exercise the service boundary on candidates with or without the legacy command."""
    member = SimpleNamespace(user=object(), workspace=object())
    reads = []

    def read(kind, evaluation_execution_id, **authority):
        assert authority == dict(
            actor=member.user, workspace=member.workspace, workspace_member=member
        )
        reads.append((kind, evaluation_execution_id))
        return (executions if kind == "get" else results)[evaluation_execution_id]

    export = _module(
        root / "services/ai/evals/calibration_export.py",
        "calibration_export_fixture",
        {
            "services.ai.evals.execution.artifacts": _archive_helpers(root),
            "services.ai.evals.run": SimpleNamespace(
                EvaluationExecutionService=SimpleNamespace(
                    get=lambda **values: read("get", **values),
                    result=lambda **values: read("result", **values),
                )
            ),
        },
    )

    def collect(pin):
        return export.export_clous_calibration_input(
            workspace_member=member,
            sealed=sealed,
            retained_fingerprint=pin,
            sources=sources,
        )

    accepted = {}
    for check in ("stability", "labels"):
        sealed, sources, executions, results = fixture(check)
        reads.clear()
        projected = collect(sealed["fingerprint"])
        payload = encode_artifact(projected)
        assert b"private-" not in payload and b"PRIVATE-" not in payload
        assert reads == [
            (kind, RUNS[arm]) for arm in ARMS for kind in ("get", "result")
        ]
        accepted[check] = sha256(payload).hexdigest()

    rejected = {}
    for defect in (
        "protocol",
        "reused_checksum",
        "dataset",
        "cached",
        "reused_response",
    ):
        sealed, sources, executions, results = fixture("stability")
        candidate = executions[RUNS["candidate"]]
        receipt = results[RUNS["candidate"]]["rows"][0]["assertions"][0]["judge_prompt"]
        pin = sealed["fingerprint"]
        if defect == "protocol":
            pin = "0" * 64
        elif defect == "reused_checksum":
            candidate.result_checksum = candidate.result_attachment.checksum = "1" * 64
        elif defect == "dataset":
            candidate.dataset_revision.checksum = "0" * 64
        elif defect == "cached":
            receipt["cached"] = True
        else:
            receipt["response_id"] = "private-response-baseline"
        reads.clear()
        try:
            collect(pin)
        except ValueError as exc:
            rejected[defect] = {"error": str(exc), "ledgerReads": len(reads)}
        else:
            raise AssertionError(f"Invalid archive accepted: {defect}")
        assert len(reads) == (0 if defect == "protocol" else 4)
    return {"accepted": accepted, "rejected": rejected}


def verify_pairwise_binding(
    root: Path, submission: dict, human_plan: dict, review: dict
) -> dict:
    row_ids = {row: f"private-{row}" for row in review["row_ids"]}
    sources = {
        "review": {"rows": row_ids},
        "pseudonym_key_hex": "1" * 64,
        "machine_receipts_sha256": sha256(
            encode_artifact(submission["receipts"])
        ).hexdigest(),
    }
    member = object()
    context = object()
    reads = []
    archived = {
        "human_plan": human_plan,
        "human_review_request": review,
        "human_reviews": submission["human_reviews"],
    }

    def load_review(**request):
        assert request == {
            "context": context,
            "sources": sources["review"],
            "pseudonym_key": bytes.fromhex(sources["pseudonym_key_hex"]),
        }
        reads.append(request)
        return archived

    def load_context(supplied):
        assert supplied is member
        return context

    export = _module(
        root / "services/ai/evals/calibration_export.py",
        "pairwise_archive_export_fixture",
        {
            "services.ai.evals.execution.artifacts": _archive_helpers(root),
            "services.ai.evals.run": SimpleNamespace(EvaluationExecutionService=None),
        },
    )
    with (
        patch.dict(
            sys.modules,
            {
                "evaluations.services.reference_archive": SimpleNamespace(
                    export_pairwise_archive=load_review
                ),
            },
        ),
        patch.object(export, "_review_context", load_context),
    ):
        assert export._bind_pairwise(member, submission, sources) == row_ids
        failures = []
        for invalid, expected, expected_reads in (
            (
                {**sources, "pseudonym_key_hex": "0"},
                "Invalid pairwise archive bindings",
                1,
            ),
            (
                {**sources, "machine_receipts_sha256": "0" * 64},
                "pairwise_machine_archive_fingerprint_mismatch",
                1,
            ),
            (sources, "pairwise_calibration_archive_input_mismatch", 2),
        ):
            modified = {**submission, "human_reviews": {}}
            try:
                export._bind_pairwise(member, modified, invalid)
            except ValueError as exc:
                assert str(exc) == expected
                failures.append(expected)
            else:
                raise AssertionError("Invalid pairwise calibration was accepted")
            assert len(reads) == expected_reads
    return {
        "bindingSha256": sha256(encode_artifact(row_ids)).hexdigest(),
        "boundRows": len(row_ids),
        "rejected": failures,
        "authorizedReads": len(reads),
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("--clous-root", required=True, type=Path)
    print(json.dumps(verify_command(cli.parse_args().clous_root), sort_keys=True))
