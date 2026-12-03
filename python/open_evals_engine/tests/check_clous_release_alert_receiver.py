"""Replay approved terminal evidence through the Clous receiver with isolated I/O."""

from __future__ import annotations

import argparse
import json
import sys
from contextlib import ExitStack, contextmanager
from hashlib import sha256
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace as NS
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.change_impact import PathSelector, capture_change_impact
from open_evals_engine.comparison.release import compare_release_runs
from open_evals_engine.comparison.release_alert_delivery import deliver_release_alerts
from open_evals_engine.comparison.release_alert_outbox import (
    read_projected_release_report,
)
from open_evals_engine.comparison.release_evidence import prepare_release_evidence
from open_evals_engine.comparison.release_terminal import (
    commit_terminal_release,
    seal_terminal_release,
)


def digest(value):
    return sha256(encode_artifact(value)).hexdigest()


def require_failure(error, operation):
    try:
        operation()
    except error:
        return
    raise AssertionError(f"Expected {error.__name__}")


def main(
    root: Path,
    scratch: Path,
    *,
    check_command: bool = False,
    check_scheduled_window: bool = False,
) -> dict:
    sys.path[:0] = [str(root), str(root / "packages/clous-evals-core")]
    import django
    from django.db.backends.base.base import BaseDatabaseWrapper

    with patch.object(
        BaseDatabaseWrapper,
        "connect",
        side_effect=AssertionError("database connection"),
    ):
        django.setup()
        return verify(
            root,
            scratch,
            check_command=check_command,
            check_scheduled_window=check_scheduled_window,
        )


def verify(
    root: Path,
    scratch: Path,
    *,
    check_command: bool = False,
    check_scheduled_window: bool = False,
) -> dict:
    from django.core.management import CommandError, call_command
    from django.urls import resolve
    from rest_framework.test import APIRequestFactory, force_authenticate

    from check_clous_release_parity import _fixture
    from communications.services import commands
    from execution.models import Run
    from services.ai.evals import comparison, release_alert_receiver as clous
    from services.ai.evals.run import service as runs
    from services.access import authority
    from services.auth import request_context
    from services.exceptions import ServiceConflictError
    from services.notifications import service as notifications

    workspace_id, member_id, run_id, actor_id, baseline_id, execution_id, foreign_id = (
        UUID(int=index) for index in range(1, 8)
    )
    workspace = NS(pk=workspace_id, id=workspace_id, company_id=UUID(int=8))
    workspace.company = NS(id=workspace.company_id, pk=workspace.company_id)
    actor = NS(pk=actor_id, id=actor_id, is_authenticated=True)
    member = NS(
        pk=member_id,
        workspace=workspace,
        workspace_id=workspace_id,
        user=actor,
        user_id=actor_id,
    )
    policy = {
        "scope": "fixture-clous",
        "revision": "fixture-1",
        "cooldown_seconds": 60,
        "escalate_after": 2,
        "routes": {"high": "release-review", "critical": "on-call"},
    }
    policy_pin = digest(policy)
    pair = _fixture(root)
    for side, identifier in (("baseline", baseline_id), ("candidate", execution_id)):
        pair[side].pk = identifier
        result = pair[f"{side}_result"]
        result["evaluation_run_id"] = str(identifier)
        result["repository_execution"]["evaluation_execution_id"] = str(identifier)
    pair["candidate_result"]["status"] = "soft_failed"
    projection = compare_release_runs(
        comparison._open_evals_plan(**pair, absolute_threshold=85, maximum_regression=2)
    )
    target = pair["candidate"].target_key
    opaque_target = digest([policy["scope"], target])
    path = "fixture/behavior.md"
    impact = capture_change_impact(
        [path],
        behavior=PathSelector(paths=frozenset({path})),
        instrument=PathSelector(),
        static=PathSelector(),
        model_targets_for_path=lambda _: [target],
        calibration_targets_for_path=lambda _: [],
    )
    wrapped = {
        "record": impact,
        "expected_request_fingerprint": impact["request_fingerprint"],
    }
    comparison_pin = digest(projection["plan"])
    prepared = prepare_release_evidence(
        {
            "impact": wrapped,
            "comparison_plans": {target: comparison_pin},
            "calibration_plans": {},
        }
    )
    archive = seal_terminal_release(
        {
            "release_id": "clous-fixture-1",
            "observed_at_ms": 1_790_000_000_000,
            "policy_fingerprint": policy_pin,
            "evidence": {
                **prepared,
                "impact": wrapped,
                "calibrations": {},
                "comparisons": {
                    target: {
                        "record": projection,
                        "expected_plan_fingerprint": comparison_pin,
                    }
                },
            },
        }
    )
    assert archive["report"]["decision"] == "fail"
    outbox, state = scratch / "outbox", scratch / "state"
    outbox.mkdir(mode=0o700)
    state.mkdir(mode=0o700)
    entry = commit_terminal_release(
        archive, expected_fingerprint=archive["fingerprint"], root=outbox, policy=policy
    )["entry"]
    (signal,) = entry["receipt"]["signals"]
    refs = entry["receipt"]["report_ref"]
    assert signal["target_ref"] == opaque_target
    execution = NS(
        pk=execution_id,
        result_checksum=projection["plan"]["candidate"]["result_checksum"],
        report_checksum="b" * 64,
        target_key=target,
        report_attachment_id=UUID(int=9),
        report_attachment=object(),
        run=NS(
            pk=run_id,
            kind=Run.Kind.EVALUATION,
            status=Run.Status.SUCCEEDED,
            workspace_id=workspace_id,
        ),
    )

    def lookup_report(plan_fingerprint, report_fingerprint, target_ref):
        bound = read_projected_release_report(
            root=outbox,
            policy_fingerprint=policy_pin,
            plan_fingerprint=plan_fingerprint,
            report_fingerprint=report_fingerprint,
            target_ref=target_ref,
        )
        if bound is None:
            return None
        return clous.ClousReleaseAlertReport(
            UUID(bound["run_id"]), bound["result_checksum"]
        )

    assert lookup_report(
        refs["plan_fingerprint"], refs["report_fingerprint"], opaque_target
    ) == (clous.ClousReleaseAlertReport(execution_id, execution.result_checksum))
    namespace, routes = clous.make_clous_release_alert_receiver(
        scope=policy["scope"],
        policy_fingerprint=policy_pin,
        workspace_id=workspace_id,
        route_members={"release-review": member_id, "on-call": member_id},
        lookup_report=lookup_report,
        report_origin="https://reports.fixture.test",
        encode_intent=encode_artifact,
    )
    stored, queued, durable_exits, seen = {}, [], [], []
    callback_failures = []
    gets, accesses, locks = [], [], []
    fixture_report = b"# Aggregate Clous fixture report\n"

    @contextmanager
    def atomic(*, durable=False):
        yield
        if durable:
            durable_exits.append(True)

    def active_member(**filters):
        assert filters == {
            "pk": member_id,
            "workspace_id": workspace_id,
            "status": "active",
        }
        return member

    def get_scoped(*, workspace, evaluation_execution_id):
        gets.append((workspace.pk, evaluation_execution_id))
        if workspace.pk != workspace_id or evaluation_execution_id != execution_id:
            raise runs.EvaluationExecutionNotFound("Fixture report not found")
        return execution

    def permit(**fields):
        accesses.append(
            (fields["user"].pk, fields["workspace_id"], fields["tool_name"])
        )
        return (fields["workspace_id"] == str(workspace_id), {})

    def find_delivery(*, workspace, idempotency_key):
        assert workspace.pk == workspace_id
        return NS(
            select_related=lambda _: NS(first=lambda: stored.get(idempotency_key))
        )

    def save_notification(**fields):
        assert fields["workspace"] == workspace
        assert fields["recipient_member"] is member
        assert fields["target_object_id"] == run_id
        return NS(
            **fields,
            pk=UUID(int=10),
            recipient_member_id=member_id,
            recipient_person_id=None,
            deliveries=NS(all=lambda: list(stored.values())),
        )

    def save_delivery(**fields):
        delivery = NS(**fields, pk=UUID(int=100 + len(stored)))
        stored[fields["idempotency_key"]] = delivery
        return delivery

    def lock(*, pk):
        assert pk == workspace_id
        locks.append(pk)

    def lose_ack(intent):
        seen.append(intent)
        try:
            routes[intent["route"]](intent)
        except Exception as exc:
            callback_failures.append(exc)
            raise
        raise TimeoutError("Fixture lost the acknowledgment")

    def deliver(callbacks):
        return deliver_release_alerts(
            root=outbox,
            state_root=state,
            policy=policy,
            expected_policy_fingerprint=policy_pin,
            receiver_id=namespace,
            routes=callbacks,
        )

    def verify_delivery_command(*, after_lost_ack: bool = False) -> dict:
        from open_evals_engine import __file__ as engine_file
        from open_evals_engine.distribution import pin_engine_source

        lock = digest(pin_engine_source(Path(engine_file).parents[2]))
        policy_path, config_path = scratch / "policy.json", scratch / "config.json"
        policy_path.write_bytes(encode_artifact(policy))
        config = {
            "schema": "clous-release-alert-delivery-config-v1",
            "workspace_id": str(workspace_id),
            "policy_fingerprint": policy_pin,
            "route_members": {
                "release-review": str(member_id),
                "on-call": str(member_id),
            },
            "report_origin": "https://reports.fixture.test",
            "report_bindings": [],
        }

        def command(*, execute=True, pin=None, source_lock=lock):
            config_path.write_bytes(encode_artifact(config))
            output = StringIO()
            call_command(
                "deliver_ai_eval_release_alerts",
                "--alert-outbox",
                str(outbox),
                "--alert-policy",
                str(policy_path),
                "--state",
                str(state),
                "--approved-config",
                str(config_path),
                "--approved-config-sha256",
                pin or digest(config),
                "--engine-source-lock-sha256",
                source_lock,
                *(["--execute"] if execute else []),
                stdout=output,
            )
            return json.loads(output.getvalue())

        initial_deliveries = len(stored)
        if after_lost_ack:
            for invalid in (
                lambda: command(execute=False),
                lambda: command(pin="0" * 64),
                lambda: command(source_lock="0" * 64),
            ):
                require_failure(CommandError, invalid)
            assert len(stored) == initial_deliveries
            assert command()["newly_confirmed"] == 1
            assert command()["newly_confirmed"] == 0
            assert len(stored) == initial_deliveries
            return {
                "recoveredLostAcknowledgment": True,
                "rejectedMissingApprovalAndChangedPins": True,
            }

        blocked_impact = capture_change_impact(
            [path],
            behavior=PathSelector(paths=frozenset({path})),
            instrument=PathSelector(),
            static=PathSelector(),
            model_targets_for_path=lambda _: [],
            calibration_targets_for_path=lambda _: [],
        )
        blocked_wrap = {
            "record": blocked_impact,
            "expected_request_fingerprint": blocked_impact["request_fingerprint"],
        }
        blocked_plan = prepare_release_evidence(
            {
                "impact": blocked_wrap,
                "comparison_plans": {},
                "calibration_plans": {},
            }
        )
        cases = (
            (
                "comparison_missing",
                opaque_target,
                {**archive["evidence"], "comparisons": {}},
            ),
            (
                "impact_blocked",
                None,
                {
                    **blocked_plan,
                    "impact": blocked_wrap,
                    "calibrations": {},
                    "comparisons": {},
                },
            ),
        )
        for offset, (trigger, target_ref, evidence) in enumerate(cases, start=1):
            terminal = seal_terminal_release(
                {
                    "release_id": f"clous-fixture-{trigger}",
                    "observed_at_ms": archive["observed_at_ms"] + offset,
                    "policy_fingerprint": policy_pin,
                    "evidence": evidence,
                }
            )
            entry = commit_terminal_release(
                terminal,
                expected_fingerprint=terminal["fingerprint"],
                root=outbox,
                policy=policy,
            )["entry"]
            (signal,) = entry["receipt"]["signals"]
            assert (signal["trigger"], signal["target_ref"]) == (trigger, target_ref)
            before = len(stored)
            require_failure(CommandError, command)
            binding = {
                **entry["receipt"]["report_ref"],
                "target_ref": target_ref,
                "execution_id": str(execution_id),
                "result_checksum": execution.result_checksum,
            }
            config["report_bindings"] = [{**binding, "target_ref": "0" * 64}]
            require_failure(CommandError, command)
            config["report_bindings"] = [binding, binding]
            require_failure(CommandError, command)
            assert len(stored) == before
            config["report_bindings"] = [binding]
            recovered = command()
            assert (recovered["newly_confirmed"], recovered["next_sequence"]) == (
                1,
                offset + 1,
            )
            assert command()["newly_confirmed"] == 0
            assert len(stored) == before + 2
        checks = {
            "explicitReportBindingResumedPendingAlert": True,
            "releaseWideReportBindingResumedPendingAlert": True,
            "rejectedWrongAndDuplicateBindings": True,
        }
        if check_scheduled_window:
            from open_evals_engine.comparison.release_evidence import (
                MIXED_REQUEST_SCHEMA,
            )
            from open_evals_engine.comparison.suite_window import (
                KIND,
                PLAN_SCHEMA,
                SNAPSHOT_SCHEMA,
                observe_suite_window,
                prepare_suite_window,
            )

            opened = archive["observed_at_ms"]
            window = prepare_suite_window(
                {
                    "schema": PLAN_SCHEMA,
                    "suite_id": target,
                    "suite_plan_fingerprint": digest({"fixture": "approved suite"}),
                    "opens_at_ms": opened,
                    "due_at_ms": opened + 3000,
                }
            )
            window_pin = window["plan_fingerprint"]
            snapshot = {
                "schema": SNAPSHOT_SCHEMA,
                "window_fingerprint": window_pin,
                "closed_at_ms": opened + 3001,
                "completion": None,
            }
            observation = observe_suite_window(
                {
                    "plan": window["plan"],
                    "expected_plan_fingerprint": window_pin,
                    "snapshot": snapshot,
                    "expected_snapshot_fingerprint": digest(snapshot),
                }
            )
            planned = prepare_release_evidence(
                {
                    "schema": MIXED_REQUEST_SCHEMA,
                    "impact": wrapped,
                    "calibration_plans": {},
                    "comparison_plans": {
                        target: {"kind": KIND, "plan_fingerprint": window_pin}
                    },
                }
            )
            terminal = seal_terminal_release(
                {
                    "release_id": window["release_id"],
                    "observed_at_ms": snapshot["closed_at_ms"],
                    "policy_fingerprint": policy_pin,
                    "evidence": {
                        **planned,
                        "impact": wrapped,
                        "calibrations": {},
                        "comparisons": {
                            target: {
                                "record": observation,
                                "expected_plan_fingerprint": window_pin,
                                "expected_record_fingerprint": observation[
                                    "fingerprint"
                                ],
                                "snapshot": snapshot,
                            },
                        },
                    },
                }
            )
            committed = commit_terminal_release(
                terminal,
                expected_fingerprint=terminal["fingerprint"],
                root=outbox,
                policy=policy,
            )["entry"]
            (signal,) = committed["receipt"]["signals"]
            assert (
                signal["trigger"] == "scheduled_suite_missed"
                and signal["metrics"] == {}
            )
            config["report_bindings"] = [
                {
                    **committed["receipt"]["report_ref"],
                    "target_ref": opaque_target,
                    "execution_id": str(execution_id),
                    "result_checksum": execution.result_checksum,
                }
            ]
            previous_deliveries = set(stored)
            assert command()["newly_confirmed"] == 1
            assert command()["newly_confirmed"] == 0
            scheduled_body = next(
                item.notification.body
                for key, item in stored.items()
                if key not in previous_deliveries and item.channel == "in_app"
            )
            assert scheduled_body.startswith(
                "The scheduled suite did not finish before its deadline.\n"
            )
            checks["scheduledSuiteAlertDeliveredWithApprovedReport"] = True
        return checks

    command_checks = {}
    with ExitStack() as stack:

        def replace(owner, name, value):
            stack.enter_context(patch.object(owner, name, value))

        replace(clous, "transaction", NS(atomic=atomic))
        replace(commands, "transaction", NS(atomic=atomic))
        replace(
            clous.WorkspaceMember.objects,
            "select_related",
            lambda *_: NS(get=active_member),
        )
        replace(runs, "get_scoped", get_scoped)
        replace(runs, "read_attachment", lambda _: fixture_report)
        from services.ai.evals.run.support import UnifiedAccessChecker

        replace(UnifiedAccessChecker, "check_access", permit)
        replace(
            notifications,
            "get_notification_channel_preferences",
            lambda _: NS(enabled_channels=("email", "push"), configured=True),
        )
        replace(notifications, "_readiness", lambda **_: {"email": True, "push": True})
        replace(notifications.ConfigService, "get_user_language", lambda *_: "en")
        replace(
            notifications,
            "create_notification",
            commands.create_notification.__wrapped__,
        )
        from organizations.models import Workspace

        replace(Workspace.objects, "select_for_update", lambda: NS(get=lock))
        replace(commands.NotificationDelivery.objects, "filter", find_delivery)
        replace(commands.NotificationDelivery.objects, "write_validated", save_delivery)
        replace(commands.Notification.objects, "write_validated", save_notification)
        replace(
            commands.ContentType.objects,
            "get_for_model",
            lambda *_args, **_kw: object(),
        )
        replace(
            commands,
            "_queue_notification_delivery_intent",
            lambda _, **kw: queued.append(kw["idempotency_key"]),
        )

        require_failure(ArtifactError, lambda: deliver(dict.fromkeys(routes, lose_ack)))
        if callback_failures:
            raise callback_failures[0]
        assert len(durable_exits) == 1 and len(queued) == 1
        if check_command:
            command_checks.update(verify_delivery_command(after_lost_ack=True))
        else:
            assert deliver(routes)["newly_confirmed"] == 1
            assert deliver(routes)["newly_confirmed"] == 0
        assert len(locks) == len(durable_exits) == 2
        assert sorted(delivery.channel for delivery in stored.values()) == [
            "email",
            "in_app",
        ]
        intent = seen[0]
        assert queued == [intent["idempotency_key"]]
        in_app = next(item for item in stored.values() if item.channel == "in_app")
        body = in_app.notification.body
        assert digest(intent) in body and "row-2" not in body
        require_failure(
            ServiceConflictError,
            lambda: routes[intent["route"]](
                {**intent, "observed_at_ms": intent["observed_at_ms"] + 1}
            ),
        )
        require_failure(
            ValueError, lambda: routes[intent["route"]]({**intent, "scope": "foreign"})
        )
        require_failure(
            ValueError,
            lambda: routes[intent["route"]](
                {**intent, "report_ref": {**refs, "report_fingerprint": "0" * 64}}
            ),
        )
        with patch.object(execution, "result_checksum", "0" * 64):
            require_failure(ValueError, lambda: routes[intent["route"]](intent))
        with patch.object(
            UnifiedAccessChecker,
            "check_access",
            return_value=(False, {"error": "Denied"}),
        ):
            require_failure(
                runs.EvaluationExecutionAccessError,
                lambda: routes[intent["route"]](intent),
            )
        assert len(stored) == 2 and len(queued) == 1

        report_url = next(
            line.removeprefix("Candidate report: ")
            for line in body.splitlines()
            if line.startswith("Candidate report: ")
        )
        parsed = urlsplit(report_url)
        assert parsed.netloc == "reports.fixture.test"
        assert parse_qs(parsed.query) == {"workspace_id": [str(workspace_id)]}
        view = resolve(parsed.path)
        assert view.view_name == "ai:evaluation-run-report-detail"
        request_factory = APIRequestFactory()
        anonymous = request_factory.get(parsed.path)
        assert view.func(anonymous, **view.kwargs).status_code in {401, 403}
        replace(
            request_context,
            "resolve_active_membership",
            lambda *, user, workspace_id, **_: member
            if user is actor and workspace_id == str(workspace.pk)
            else None,
        )
        replace(authority, "permissions_for_member", lambda _: frozenset())
        authorized = request_factory.get(parsed.path + "?" + parsed.query)
        force_authenticate(authorized, user=actor)
        response = view.func(authorized, **view.kwargs)
        assert response.status_code == 200 and response.content == fixture_report
        foreign = request_factory.get(parsed.path, {"workspace_id": str(foreign_id)})
        force_authenticate(foreign, user=actor)
        assert view.func(foreign, **view.kwargs).status_code == 403
        assert accesses and all(
            item == (actor_id, str(workspace_id), "evaluation_run:view")
            for item in accesses
        )
        if check_command:
            command_checks.update(verify_delivery_command())

    return {
        "clousReceiverSha256": sha256(Path(clous.__file__).read_bytes()).hexdigest(),
        "terminalFingerprint": archive["fingerprint"],
        "outboxEntryFingerprint": entry["fingerprint"],
        "payloadFingerprint": digest(intent),
        "canonicalDeliveries": len(stored),
        "externalDeliveryIntents": len(queued),
        "recipientScopedReportReads": len(gets),
        "rejectedChangedPayloadAndForeignBindings": True,
        "rejectedRevokedRecipientPermission": True,
        "resolvedCandidateFromPrivateJournalIndex": True,
        "reportLinkAnonymousStatus": "denied",
        "reportLinkForeignWorkspaceStatus": 403,
        "reportLinkAuthorizedStatus": 200,
        **({"djangoDeliveryCommand": command_checks} if check_command else {}),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--clous-root", type=Path, required=True)
    parser.add_argument("--check-command", action="store_true")
    parser.add_argument("--check-scheduled-window", action="store_true")
    args = parser.parse_args()
    if args.check_scheduled_window and not args.check_command:
        parser.error("--check-scheduled-window requires --check-command")
    with TemporaryDirectory(prefix="clous-release-alert-fixture-") as directory:
        print(
            json.dumps(
                main(
                    args.clous_root,
                    Path(directory),
                    check_command=args.check_command,
                    check_scheduled_window=args.check_scheduled_window,
                ),
                sort_keys=True,
            )
        )
