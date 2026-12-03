import json
import os
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.heldout import (
    fit_judge_threshold,
    qualify_judge_threshold,
)
from open_evals_engine.calibration.judge_repeatability_projection import (
    project_judge_repeatability,
    replay_judge_repeatability,
)
from open_evals_engine.calibration.paired import (
    CalibrationCohortExclusions,
    MIXED_SUITE_PLAN_SCHEMA,
    check_pair_suite,
    prepare_pair_suite,
)
from open_evals_engine.change_impact import REQUEST_SCHEMA, project_change_impact
from open_evals_engine.comparison.release import (
    CALIBRATED_SOURCE_PLAN_SCHEMA,
    compare_release_sources,
    verify_release_sources,
)
from open_evals_engine.comparison.release_alert_outbox import (
    commit_release_alerts,
    read_release_alerts,
)
from open_evals_engine.comparison.release_alerts import plan_release_alerts
from open_evals_engine.comparison.release_evidence import (
    MIXED_REQUEST_SCHEMA,
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.gym_episode import GymEpisodeRunner, encode_episode
from open_evals_engine.gym_study import gym_study_plan_fingerprint, run_gym_study
from open_evals_engine.local_server import make_local_server
from open_evals_engine.suites import execute_source_suite, execute_suite
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE, TOKEN, QuietHandler
from test_gym_episode import AGENTS, ENVIRONMENTS, reward_study_plan
from test_heldout_calibration import fixture as heldout_fixture
from test_heldout_calibration import qualification
from test_judge_score_calibration import (
    projected_repeatability_fixture,
    repeatability_fixture,
)
from test_release_sources import (
    attach_judge_archive_calibration,
    calibrated_request,
    digest,
    native_request,
    openai_request,
    replace_pair_source,
    verify_request,
)
from test_suites import source_suite_fixture, suite_fixture

CLI = PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"
COUNCIL = (
    PACKAGE.parents[1] / "docs/results/2026/11-21/system-release-comparison/council"
)


def fixture(*, unmapped=False):
    comparison = native_request(critical_regression=False)
    second = deepcopy(comparison)
    second["plan"]["target"] = "another-target"
    comparisons = {
        item["plan"]["target"]: verify_request(item, compare_release_sources(item))
        for item in (comparison, second)
    }
    calibration = calibrated_request()["sources"]["calibration"]
    calibrations = {}
    for target in ("judge-a", "judge-b"):
        suite = prepare_pair_suite({**calibration["plan"], "target": target})
        calibrations[target] = {
            "plan": suite["plan"],
            "plan_fingerprint": suite["fingerprint"],
            "results": calibration["results"],
        }
    changed = ["app/main.py", "judges/rubric.md", ".github/workflows/check.yml"]
    if unmapped:
        changed.append("judges/unassigned.md")
    record = project_change_impact(
        {
            "schema": REQUEST_SCHEMA,
            "changed_paths": changed,
            "policy": {
                "behavior": {"paths": [], "prefixes": ["app/"]},
                "instrument": {"paths": [], "prefixes": ["judges/"]},
                "static": {"paths": [], "prefixes": [".github/workflows/"]},
                "model_routes": [
                    {
                        "match": {"paths": ["app/main.py"], "prefixes": []},
                        "targets": sorted(comparisons),
                    }
                ],
                "calibration_routes": [
                    {
                        "match": {"paths": ["judges/rubric.md"], "prefixes": []},
                        "targets": sorted(calibrations),
                    }
                ],
            },
        }
    )
    draft = {
        "impact": {
            "record": record,
            "expected_request_fingerprint": record["request_fingerprint"],
        },
        "comparison_plans": {
            target: item["expected_plan_fingerprint"]
            for target, item in comparisons.items()
        },
        "calibration_plans": {
            target: item["plan_fingerprint"] for target, item in calibrations.items()
        },
    }
    request = {
        **prepare_release_evidence(draft),
        "impact": draft["impact"],
        "comparisons": comparisons,
        "calibrations": calibrations,
    }
    return draft, request


def repeatability_release_cases(*, trial_count, flip_limit=60, refused=False):
    _, calibration = repeatability_fixture(
        trial_count=trial_count, flip_limit=flip_limit, refused=refused
    )
    comparison = native_request(critical_regression=False)
    attach_judge_archive_calibration(comparison, calibration)
    return comparison, routed_repeatability(comparison["sources"]["calibration"])


def routed_repeatability(calibration):
    draft, routed = fixture()
    suite = calibration.copy()
    sealed = prepare_pair_suite({**suite["plan"], "target": "judge-a"})
    suite.update(plan=sealed["plan"], plan_fingerprint=sealed["fingerprint"])
    draft["calibration_plans"]["judge-a"] = suite["plan_fingerprint"]
    routed["calibrations"]["judge-a"] = suite
    routed.update(prepare_release_evidence(draft))
    return routed


def projected_repeatability_release_case(portable):
    comparison = native_request(critical_regression=False)
    sealed = prepare_pair_suite(
        {
            "schema": MIXED_SUITE_PLAN_SCHEMA,
            "target": comparison["plan"]["target"],
            "checks": {
                "rubric": {
                    "kind": "judge-scores",
                    "plan_fingerprint": portable["expected_projection_fingerprint"],
                }
            },
        }
    )
    record = replay_judge_repeatability(portable)
    comparison["sources"]["calibration"] = {
        "plan": sealed["plan"],
        "plan_fingerprint": sealed["fingerprint"],
        "results": {
            "rubric": {
                **portable,
                "record": record,
                "fingerprint": record["fingerprint"],
            }
        },
    }
    comparison["plan"].update(
        schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
        calibration_plan_fingerprint=sealed["fingerprint"],
    )
    return comparison


def alert_input(
    evidence,
    release_id="release-1",
    observed_at_ms=1_790_000_000_000,
    history=(),
    report=None,
):
    if report is None:
        report = check_release_evidence(evidence)
    return {
        "policy": {
            "scope": "release-stream-1",
            "revision": "policy-1",
            "cooldown_seconds": 600,
            "escalate_after": 3,
            "routes": {"high": "release-review", "critical": "on-call"},
        },
        "release_id": release_id,
        "observed_at_ms": observed_at_ms,
        "evidence": evidence,
        "expected_report_fingerprint": report["fingerprint"],
        "history": [
            {"record": item, "expected_fingerprint": item["fingerprint"]}
            for item in history
        ],
    }


class ReleaseAlertTests(unittest.TestCase):
    def test_verified_critical_regression_outputs_only_aggregates(self):
        draft, evidence = fixture()
        regression = native_request(critical_regression=True)
        regression = verify_request(regression, compare_release_sources(regression))
        draft["comparison_plans"]["confirmations"] = regression[
            "expected_plan_fingerprint"
        ]
        evidence.update(prepare_release_evidence(draft))
        evidence["comparisons"]["confirmations"] = regression
        request = alert_input(evidence)
        result = plan_release_alerts(request)
        self.assertEqual(result["release_decision"], "fail")
        (signal,) = result["signals"]
        self.assertEqual(signal["trigger"], "critical_regression")
        self.assertEqual((signal["severity"], signal["route"]), ("critical", "on-call"))
        self.assertEqual(signal["metrics"]["critical_regressions"], 1)
        self.assertNotIn(b"confirmation-1", encode_artifact(result))
        self.assertNotIn(b"confirmations", encode_artifact(result))
        self.assertNotIn(b"send_message", encode_artifact(result))
        edited = deepcopy(request)
        edited["evidence"]["comparisons"]["confirmations"]["record"]["comparison"][
            "report"
        ]["critical_regressions"] = 0
        with self.assertRaises(ArtifactError):
            plan_release_alerts(edited)

    def test_history_contends_with_retries_cooldown_escalation_and_recovery(self):
        _, missing = fixture()
        del missing["comparisons"]["confirmations"]
        t0 = 1_790_000_000_000
        first_input = alert_input(missing, "first", t0)
        first = plan_release_alerts(first_input)
        self.assertEqual(
            first, plan_release_alerts(alert_input(missing, "first", t0, [first]))
        )
        self.assertEqual(first["signals"][0]["trigger"], "comparison_missing")
        self.assertEqual(first["signals"][0]["route"], "release-review")
        second = plan_release_alerts(alert_input(missing, "second", t0 + 1000, [first]))
        self.assertEqual(second["signals"][0]["disposition"], "cooldown")
        self.assertIsNone(second["signals"][0]["route"])
        third = plan_release_alerts(
            alert_input(missing, "third", t0 + 2000, [first, second])
        )
        self.assertEqual(third["signals"][0]["route"], "on-call")
        self.assertEqual(third["signals"][0]["consecutive_observations"], 3)
        self.assertNotEqual(
            first["signals"][0]["idempotency_key"],
            third["signals"][0]["idempotency_key"],
        )
        history = [first, second, third]
        _, passing = fixture()
        recovered = plan_release_alerts(
            alert_input(passing, "recovered", t0 + 3000, history)
        )
        self.assertEqual(recovered["signals"], [])
        next_observation = plan_release_alerts(
            alert_input(
                missing,
                "new-failure",
                t0 + 602_000,
                [*history, recovered],
            )
        )
        self.assertEqual(next_observation["signals"][0]["consecutive_observations"], 1)
        self.assertEqual(next_observation["signals"][0]["route"], "release-review")
        edited = alert_input(missing, "new-failure", t0 + 3000, history)
        edited["history"][0]["record"] = {**first, "release_id": "another-id"}
        with self.assertRaisesRegex(ArtifactError, "history_pin_mismatch"):
            plan_release_alerts(edited)
        with self.assertRaisesRegex(ArtifactError, "identity_reused"):
            plan_release_alerts(alert_input(passing, "first", t0, history))
        with self.assertRaisesRegex(ArtifactError, "history_not_ordered"):
            plan_release_alerts(
                alert_input(missing, "new-failure", t0 + 3000, [second, first])
            )
        with self.assertRaisesRegex(ArtifactError, "history_gap"):
            plan_release_alerts(
                alert_input(missing, "new-failure", t0 + 3000, [first, third])
            )
        different_scope = alert_input(missing, "new-failure", t0 + 3000, history)
        different_scope["policy"]["scope"] = "other"
        with self.assertRaisesRegex(ArtifactError, "history_pin_mismatch"):
            plan_release_alerts(different_scope)

    def test_cli_and_authenticated_http_return_the_same_aggregate_receipt(self):
        _, evidence = fixture()
        evidence["calibrations"] = {}
        request = alert_input(evidence)
        planned = plan_release_alerts(request)
        self.assertEqual(
            {item["trigger"] for item in planned["signals"]}, {"calibration_missing"}
        )
        raw = encode_artifact(request)
        cli = subprocess.run(
            ["node", str(CLI), "engine", "release-alerts-plan", "-"],
            env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
            input=raw,
            capture_output=True,
            check=True,
            timeout=15,
        )
        self.assertEqual(cli.stdout, encode_artifact(planned) + b"\n")
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/v1/release/alerts/plan"
                auth = {
                    "Authorization": "Bearer " + TOKEN,
                    "Content-Type": "application/json",
                }
                with urlopen(
                    Request(url, data=raw, headers=auth), timeout=15
                ) as response:
                    self.assertEqual(response.read(), cli.stdout)
                edited = encode_artifact(
                    {**request, "expected_report_fingerprint": "0" * 64}
                )
                for body, headers, status in ((raw, {}, 401), (edited, auth, 422)):
                    with self.assertRaises(HTTPError) as denied:
                        urlopen(Request(url, data=body, headers=headers), timeout=15)
                    self.assertEqual(denied.exception.code, status)
            finally:
                server.shutdown()
                thread.join(timeout=2)


class ReleaseAlertOutboxTests(unittest.TestCase):
    def setUp(self):
        _, evidence = fixture()
        del evidence["comparisons"]["confirmations"]
        self.terminal = alert_input(evidence)
        self.policy = self.terminal.pop("policy")
        self.terminal.pop("history")

    def test_concurrent_terminal_callbacks_commit_once_and_resume_from_disk(self):
        headers = {
            "Authorization": "Bearer " + TOKEN,
            "Content-Type": "application/json",
        }
        with TemporaryDirectory(prefix="open-evals-release-alert-outbox-") as directory:
            root = Path(directory) / "outbox"
            root.mkdir(mode=0o700)
            policy = Path(directory) / "policy.json"
            policy.write_bytes(encode_artifact(self.policy))
            query = {"after_sequence": 0, "limit": 2}

            @contextmanager
            def worker(*, configured=True):
                app = create_app(
                    TOKEN,
                    max_active_jobs=2,
                    **(
                        {"alert_outbox": root, "alert_policy": policy}
                        if configured
                        else {}
                    ),
                )
                with make_local_server(0, app, 2) as server:
                    thread = Thread(
                        target=server.serve_forever, kwargs={"poll_interval": 0.02}
                    )
                    thread.start()

                    def call(action, payload, auth=headers):
                        url = f"http://127.0.0.1:{server.server_port}/v1/release/alerts/{action}"
                        with urlopen(
                            Request(url, data=encode_artifact(payload), headers=auth),
                            timeout=12,
                        ) as response:
                            return json.load(response)

                    try:
                        yield call
                    finally:
                        server.shutdown()
                        thread.join(timeout=5)

            with worker(configured=False) as call:
                with self.assertRaises(HTTPError) as disabled:
                    call("commit", self.terminal)
                self.assertEqual(disabled.exception.code, 404)

            with worker() as call:
                with self.assertRaises(HTTPError) as unauthenticated:
                    call("commit", self.terminal, {})
                self.assertEqual(unauthenticated.exception.code, 401)
                with self.assertRaises(HTTPError) as unverified:
                    call(
                        "commit",
                        {**self.terminal, "expected_report_fingerprint": "0" * 64},
                    )
                self.assertEqual(unverified.exception.code, 422)
                self.assertEqual(call("read", query)["observations"], [])
                self.assertEqual(list(root.iterdir()), [])
                with ThreadPoolExecutor(2) as callers:
                    jobs = [
                        callers.submit(call, "commit", self.terminal) for _ in range(2)
                    ]
                    first, duplicate = [job.result(timeout=15) for job in jobs]
                self.assertEqual(first, duplicate)
                self.assertEqual(first["sequence"], 1)
                self.assertEqual(call("read", query)["observations"], [first])
                with self.assertRaises(HTTPError) as conflict:
                    call(
                        "commit",
                        {
                            **self.terminal,
                            "observed_at_ms": self.terminal["observed_at_ms"] + 1,
                        },
                    )
                self.assertEqual(conflict.exception.code, 422)

            with worker() as restarted:
                self.assertEqual(restarted("read", query)["observations"], [first])
                t0 = self.terminal["observed_at_ms"]
                second = restarted(
                    "commit",
                    {
                        **self.terminal,
                        "release_id": "release-2",
                        "observed_at_ms": t0 + 1000,
                    },
                )
                third = restarted(
                    "commit",
                    {
                        **self.terminal,
                        "release_id": "release-3",
                        "observed_at_ms": t0 + 2000,
                    },
                )
                self.assertEqual(
                    second["receipt"]["signals"][0]["disposition"], "cooldown"
                )
                self.assertEqual(third["receipt"]["signals"][0]["route"], "on-call")
                first_page = restarted("read", query)
                self.assertTrue(first_page["has_more"])
                self.assertEqual(first_page["observations"], [first, second])
                tail_query = {
                    **query,
                    "after_sequence": first_page["next_sequence"],
                    "expected_policy_fingerprint": first_page["policy_fingerprint"],
                }
                tail = restarted("read", tail_query)
                self.assertEqual(tail["observations"], [third])
                self.assertEqual(tail["next_sequence"], 3)
                cli = subprocess.run(
                    [
                        "node",
                        str(CLI),
                        "engine",
                        "release-alerts-read",
                        "-",
                        "--alert-outbox",
                        str(root),
                        "--alert-policy",
                        str(policy),
                    ],
                    input=encode_artifact(tail_query),
                    timeout=12,
                    capture_output=True,
                    check=True,
                    env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
                )
                self.assertEqual(cli.stdout, encode_artifact(tail) + b"\n")
                policy.write_bytes(
                    encode_artifact({**self.policy, "revision": "changed"})
                )
                with self.assertRaises(HTTPError) as unpinned_policy:
                    restarted("read", query)
                self.assertEqual(unpinned_policy.exception.code, 422)

    def test_stale_or_corrupt_journal_does_not_publish_another_observation(self):
        with TemporaryDirectory(
            prefix="open-evals-release-alert-recovery-"
        ) as directory:
            root = Path(directory)
            args = {"root": root, "policy": self.policy}
            original = commit_release_alerts(self.terminal, **args)
            (journal,) = root.iterdir()
            (journal / ".pending-crashed").write_bytes(b"partial")
            self.assertEqual(commit_release_alerts(self.terminal, **args), original)
            with self.assertRaisesRegex(ArtifactError, "observation_not_after_history"):
                commit_release_alerts(
                    {
                        **self.terminal,
                        "release_id": "old",
                        "observed_at_ms": self.terminal["observed_at_ms"] - 1,
                    },
                    **args,
                )
            with self.assertRaisesRegex(ArtifactError, "cursor_ahead"):
                read_release_alerts(
                    {
                        "after_sequence": 2,
                        "limit": 1,
                        "expected_policy_fingerprint": original["receipt"][
                            "policy_fingerprint"
                        ],
                    },
                    **args,
                )
            with self.assertRaisesRegex(ArtifactError, "cursor_policy_mismatch"):
                read_release_alerts({"after_sequence": 1, "limit": 1}, **args)
            (entry,) = journal.glob("*.json")
            entry.write_bytes(encode_artifact({**original, "sequence": 3}))
            with self.assertRaisesRegex(
                ArtifactError, "invalid_release_alert_outbox_entry"
            ):
                read_release_alerts({"after_sequence": 0, "limit": 1}, **args)

    def test_cooldown_remembers_a_routed_alert_beyond_the_recent_history(self):
        with TemporaryDirectory(prefix="open-evals-alert-cooldown-") as directory:
            args = {"root": Path(directory), "policy": self.policy}
            t0 = self.terminal["observed_at_ms"]
            for index in range(35):
                result = commit_release_alerts(
                    {
                        **self.terminal,
                        "release_id": f"release-{index}",
                        "observed_at_ms": t0 + index * 1000,
                    },
                    **args,
                )
            self.assertEqual(result["sequence"], 35)
            self.assertEqual(result["receipt"]["signals"][0]["disposition"], "cooldown")
            self.assertEqual(result["receipt"]["signals"][0]["severity"], "critical")


def mixed_fixture(*, case_limit=0.2, kind="gym-study"):
    draft, inputs = fixture()
    draft["schema"] = MIXED_REQUEST_SCHEMA
    draft["comparison_plans"] = {
        target: {"kind": "engine", "plan_fingerprint": pin}
        for target, pin in draft["comparison_plans"].items()
    }
    plan = reward_study_plan()
    plan["reward_policy"]["maximum_case_drop"] = case_limit
    pin = gym_study_plan_fingerprint(plan)["plan_fingerprint"]
    study = run_gym_study(
        {"plan": plan, "expected_plan_fingerprint": pin},
        GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS),
    )
    record = study if kind == "gym-study" else study["comparison"]
    draft["comparison_plans"]["another-target"] = {
        "kind": kind,
        "plan_fingerprint": record["plan_fingerprint"],
    }
    inputs.update(prepare_release_evidence(draft))
    inputs["comparisons"]["another-target"] = {
        "record": record,
        "expected_plan_fingerprint": record["plan_fingerprint"],
        "expected_record_fingerprint": record["fingerprint"],
        **({"sources": study["sources"]} if kind == "gym" else {}),
    }
    return draft, inputs


def add_system_evidence(draft, inputs, target, kind, record, plan_pin, sources):
    impact = draft["impact"]["record"]["request"]
    impact["policy"]["model_routes"][0]["targets"].append(target)
    routed = project_change_impact(impact)
    draft["impact"] = {
        "record": routed,
        "expected_request_fingerprint": routed["request_fingerprint"],
    }
    draft["comparison_plans"][target] = {"kind": kind, "plan_fingerprint": plan_pin}
    inputs.update(prepare_release_evidence(draft), impact=draft["impact"])
    inputs["comparisons"][target] = {
        "record": record,
        "expected_plan_fingerprint": plan_pin,
        "expected_record_fingerprint": record["fingerprint"],
        "sources": sources,
    }


def suite_release_fixture(archive=None):
    if archive is not None:
        archive["plan"]["suite_id"] = "another-target"
        record = execute_source_suite(archive)
        sources = {"sources": archive["sources"]}
    else:
        plan = suite_fixture()
        plan["suite_id"] = "another-target"
        plan["agents"][0]["datasets"][1]["rows"][0]["output"] = "approved"
        record = execute_suite(plan)
        sources = {}
    draft, inputs = fixture()
    draft["schema"] = MIXED_REQUEST_SCHEMA
    draft["comparison_plans"] = {
        target: {"kind": "engine", "plan_fingerprint": pin}
        for target, pin in draft["comparison_plans"].items()
    }
    pin = record["plan_fingerprint"]
    draft["comparison_plans"]["another-target"] = {
        "kind": "engine-suite",
        "plan_fingerprint": pin,
    }
    inputs.update(prepare_release_evidence(draft))
    inputs["comparisons"]["another-target"] = {
        "record": record,
        "expected_plan_fingerprint": pin,
        "expected_record_fingerprint": record["fingerprint"],
        **sources,
    }
    return draft, inputs


class ReleaseEvidenceTests(unittest.TestCase):
    def test_mixed_release_requires_the_calibrated_scenario_study(self):
        saved = (
            PACKAGE.parents[1]
            / "docs/results/2026/11-26/scenario-trajectory-study/verify-input.json"
        )
        evidence = json.loads(saved.read_bytes())
        study = evidence["record"]
        target = study["plan"]["baseline"]["campaignId"]
        approval = {
            "kind": "scenario-study",
            "plan_fingerprint": evidence["expectedPlanFingerprint"],
        }
        path = {"paths": ["campaigns/intake.json"], "prefixes": []}
        instrument = {"paths": ["rubric.md"], "prefixes": []}
        empty = {"paths": [], "prefixes": []}

        def approved(campaign, calibration=None):
            impact_record = project_change_impact(
                {
                    "schema": REQUEST_SCHEMA,
                    "changed_paths": path["paths"]
                    + (instrument["paths"] if calibration else []),
                    "policy": {
                        "behavior": path,
                        "instrument": instrument,
                        "static": empty,
                        "model_routes": [{"match": path, "targets": [campaign]}],
                        "calibration_routes": [
                            {"match": instrument, "targets": ["judge-a"]}
                        ]
                        if calibration
                        else [],
                    },
                }
            )
            impact = {
                "record": impact_record,
                "expected_request_fingerprint": impact_record["request_fingerprint"],
            }
            draft = {
                "schema": MIXED_REQUEST_SCHEMA,
                "impact": impact,
                "comparison_plans": {campaign: approval},
                "calibration_plans": {"judge-a": calibration["plan_fingerprint"]}
                if calibration
                else {},
            }
            return {
                **prepare_release_evidence(draft),
                "impact": impact,
                "comparisons": {},
                "calibrations": {"judge-a": calibration} if calibration else {},
            }

        inputs = approved(target)
        missing = check_release_evidence(inputs, system_verifier=CLI)
        self.assertEqual(missing["decision"], "fail")
        self.assertEqual(missing["missing_comparisons"], [target])
        source = {
            "record": study,
            "expected_plan_fingerprint": evidence["expectedPlanFingerprint"],
            "expected_record_fingerprint": evidence["expectedRecordFingerprint"],
            "calibration": evidence["calibration"],
        }
        inputs["comparisons"][target] = source
        report = check_release_evidence(inputs, system_verifier=CLI)
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(report["missing_comparisons"], [])
        self.assertEqual(
            report["comparisons"][target],
            {
                "kind": "scenario-study",
                "source_fingerprint": study["fingerprint"],
                "decision": "fail",
            },
        )

        stripped = {key: value for key, value in source.items() if key != "calibration"}
        comparison = study["comparison"]
        unrelated = approved("unrelated-campaign")
        unrelated["comparisons"]["unrelated-campaign"] = source
        for invalid in (
            {**inputs, "comparisons": {target: stripped}},
            {
                **inputs,
                "comparisons": {
                    target: {
                        **source,
                        "record": comparison,
                        "expected_record_fingerprint": comparison["fingerprint"],
                    }
                },
            },
            unrelated,
        ):
            with self.assertRaisesRegex(ArtifactError, "system_replay_mismatch"):
                check_release_evidence(invalid, system_verifier=CLI)

        _, paired = fixture()
        reused = replace_pair_source(
            paired["calibrations"]["judge-a"],
            study["sources"]["candidate"]["fingerprint"],
        )
        self.assertEqual(check_pair_suite(reused)["decision"], "pass")
        overlap = approved(target, reused)
        overlap["comparisons"][target] = source
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(overlap, system_verifier=CLI)

        payload = encode_episode(inputs, max_depth=50, sort_keys=False)
        cli = subprocess.run(
            [
                str(CLI),
                "engine",
                "release-evidence-check",
                "-",
                "--system-verifier",
                str(CLI),
            ],
            input=payload,
            capture_output=True,
            timeout=35,
        )
        self.assertEqual(cli.returncode, 3, cli.stderr)
        self.assertEqual(cli.stdout, encode_artifact(report) + b"\n")
        app = create_app(TOKEN, system_verifier=CLI)
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                request = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/release/evidence/check",
                    data=payload,
                    headers={
                        "Authorization": "Bearer " + TOKEN,
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(request, timeout=35) as response:
                    self.assertEqual(response.read(), cli.stdout)
            finally:
                server.shutdown()
                thread.join(timeout=2)

    def test_native_and_imported_suites_participate_in_the_same_gate(self):
        for imported in (False, True):
            with self.subTest(imported=imported):
                draft, inputs = suite_release_fixture(
                    source_suite_fixture() if imported else None
                )
                target = "another-target"
                evidence = inputs["comparisons"][target]
                record = evidence["record"]
                self.assertEqual(
                    record["decision"], "hard_fail" if imported else "pass"
                )
                report = check_release_evidence(inputs)
                decision = "fail" if imported else "pass"
                self.assertEqual(report["decision"], decision)
                self.assertEqual(
                    report["comparisons"][target],
                    {
                        "kind": "engine-suite",
                        "decision": decision,
                        "source_fingerprint": record["fingerprint"],
                    },
                )
                self.assertEqual(
                    report["comparisons"]["confirmations"]["decision"], "pass"
                )

                absent = deepcopy(inputs)
                del absent["comparisons"][target]
                self.assertEqual(
                    check_release_evidence(absent)["missing_comparisons"], [target]
                )

                edited = deepcopy(inputs)
                edited["comparisons"][target]["record"]["decision"] = (
                    "pass" if imported else "hard_fail"
                )
                with self.assertRaisesRegex(
                    ArtifactError, "suite_record_replay_mismatch"
                ):
                    check_release_evidence(edited)

                changed = deepcopy(inputs)
                changed["comparisons"][target]["expected_record_fingerprint"] = "0" * 64
                with self.assertRaisesRegex(
                    ArtifactError, "engine_suite_record_pin_mismatch"
                ):
                    check_release_evidence(changed)

                for pin in (
                    record["fingerprint"],
                    record["agents"][0]["datasets"][0]["source_fingerprint"],
                    *(
                        item["report"]["plan"]["source_sha256"]
                        for item in evidence.get("sources", {}).values()
                    ),
                ):
                    overlap = deepcopy(inputs)
                    overlap["calibrations"]["judge-a"] = replace_pair_source(
                        overlap["calibrations"]["judge-a"], pin
                    )
                    with self.assertRaisesRegex(
                        ArtifactError, "calibration_release_cohort_overlap"
                    ):
                        check_release_evidence(overlap)

                if imported:
                    absent = deepcopy(inputs)
                    absent["comparisons"][target]["sources"].clear()
                    with self.assertRaisesRegex(ArtifactError, "missing_suite_source"):
                        check_release_evidence(absent)

                wrong_target = "confirmations"
                del inputs["comparisons"][target]
                draft["comparison_plans"][target] = {
                    "kind": "engine",
                    "plan_fingerprint": inputs["comparisons"][wrong_target][
                        "expected_plan_fingerprint"
                    ],
                }
                draft["comparison_plans"][wrong_target] = {
                    "kind": "engine-suite",
                    "plan_fingerprint": record["plan_fingerprint"],
                }
                inputs.update(prepare_release_evidence(draft))
                inputs["comparisons"][wrong_target] = evidence
                with self.assertRaisesRegex(
                    ArtifactError, "comparison_target_mismatch"
                ):
                    check_release_evidence(inputs)

    def test_mixed_suite_replays_an_original_openai_evals_archive(self):
        archive = source_suite_fixture()
        source = openai_request(critical_regression=True)["sources"]["candidate"]
        report = source["report"]
        agent = archive["plan"]["agents"][0]
        agent["id"] = report["plan"]["eval_set"]
        agent["datasets"][0]["plan"]["eval_set"] = agent["id"]
        agent["datasets"][1] = {
            "kind": "openai-evals",
            "fingerprint": report["fingerprint"],
            "plan_fingerprint": report["plan_fingerprint"],
            "instrument_sha256": report["source"]["instrument_sha256"],
        }
        archive["sources"] = {report["fingerprint"]: source}
        _, inputs = suite_release_fixture(archive)
        self.assertEqual(check_release_evidence(inputs)["decision"], "fail")
        edited = deepcopy(inputs)
        original = edited["comparisons"]["another-target"]["sources"][
            report["fingerprint"]
        ]
        original["archive"]["output_items"][0]["sample"]["output"] = []
        with self.assertRaisesRegex(ArtifactError, "source_fingerprint_mismatch"):
            check_release_evidence(edited)

    def test_suite_rejects_same_target_calibration_on_an_evaluation_case(self):
        draft, inputs = suite_release_fixture()
        target = "judge-a"
        plan = deepcopy(inputs["comparisons"]["another-target"]["record"]["plan"])
        plan["suite_id"] = target
        plan["agents"][0]["datasets"][0]["rows"][0]["row_id"] = "r1"
        suite = execute_suite(plan)
        pin = suite["plan_fingerprint"]
        change = deepcopy(draft["impact"]["record"]["request"])
        change["policy"]["model_routes"][0]["targets"] = ["confirmations", target]
        impact = project_change_impact(change)
        draft["impact"] = {
            "record": impact,
            "expected_request_fingerprint": impact["request_fingerprint"],
        }
        del draft["comparison_plans"]["another-target"]
        draft["comparison_plans"][target] = {
            "kind": "engine-suite",
            "plan_fingerprint": pin,
        }
        del inputs["comparisons"]["another-target"]
        inputs["comparisons"][target] = {
            "record": suite,
            "expected_plan_fingerprint": pin,
            "expected_record_fingerprint": suite["fingerprint"],
        }
        inputs.update(prepare_release_evidence(draft), impact=draft["impact"])
        self.assertEqual(
            check_pair_suite(inputs["calibrations"][target])["decision"], "pass"
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(inputs)

    def test_mixed_release_replays_archived_system_with_cli_and_authenticated_worker(
        self,
    ):
        draft, inputs = mixed_fixture(case_limit=0.25)
        record = json.loads((COUNCIL / "comparison.json").read_bytes())
        sources = json.loads((COUNCIL / "request.json").read_bytes())["sources"]
        plan_pin = (COUNCIL / "approved-plan.sha256").read_text().strip()
        target = record["plan"]["systemId"]
        add_system_evidence(draft, inputs, target, "system", record, plan_pin, sources)
        runner = GymEpisodeRunner(ENVIRONMENTS)
        with self.assertRaisesRegex(ArtifactError, "system_verifier_required"):
            check_release_evidence(inputs, load_gym_runner=lambda: runner)
        report = check_release_evidence(
            inputs, load_gym_runner=lambda: runner, system_verifier=CLI
        )
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(
            report["comparisons"][target],
            {
                "source_fingerprint": record["fingerprint"],
                "kind": "system",
                "decision": "fail",
            },
        )
        self.assertEqual(report["comparisons"]["another-target"]["decision"], "pass")
        self.assertEqual(report["comparisons"]["confirmations"]["decision"], "pass")
        self.assertTrue(
            all(row["decision"] == "pass" for row in report["calibrations"].values())
        )

        modified = deepcopy(inputs)
        modified["comparisons"][target]["record"]["report"]["requiredRegressions"] = []
        with self.assertRaisesRegex(ArtifactError, "system_replay_mismatch"):
            check_release_evidence(
                modified, load_gym_runner=lambda: runner, system_verifier=CLI
            )
        modified["comparisons"][target]["expected_record_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "system_record_pin_mismatch"):
            check_release_evidence(
                modified, load_gym_runner=lambda: runner, system_verifier=CLI
            )
        wrong_draft, wrong_target = mixed_fixture(case_limit=0.25)
        add_system_evidence(
            wrong_draft,
            wrong_target,
            "unrelated-system",
            "system",
            record,
            plan_pin,
            sources,
        )
        with self.assertRaisesRegex(ArtifactError, "comparison_target_mismatch"):
            check_release_evidence(
                wrong_target, load_gym_runner=lambda: runner, system_verifier=CLI
            )
        modified = deepcopy(inputs)
        modified["calibrations"]["judge-a"] = replace_pair_source(
            modified["calibrations"]["judge-a"], sources["candidate"][0]["fingerprint"]
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(
                modified, load_gym_runner=lambda: runner, system_verifier=CLI
            )

        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": os.pathsep.join(
                (str(PACKAGE / "src"), str(Path(__file__).parent))
            ),
        }
        payload = encode_episode(inputs, max_depth=50)
        cli = subprocess.run(
            [
                str(CLI),
                "engine",
                "release-evidence-check",
                "-",
                "--gym-registry",
                "test_gym_episode",
                "--system-verifier",
                str(CLI),
            ],
            input=payload,
            env=env,
            capture_output=True,
            timeout=35,
        )
        self.assertEqual(cli.returncode, 3, cli.stderr)
        self.assertEqual(cli.stdout, encode_artifact(report) + b"\n")
        with patch.dict(os.environ, env):
            app = create_app(
                TOKEN, gym_registry="test_gym_episode", system_verifier=CLI
            )
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/v1/release/evidence/check"
                req = Request(
                    url,
                    data=payload,
                    headers={
                        "Authorization": "Bearer " + TOKEN,
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(req, timeout=35) as response:
                    self.assertEqual(response.read(), cli.stdout)
                notice = alert_input(inputs, report=report)
                alerts = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/release/alerts/plan",
                    data=encode_episode(notice, max_depth=52),
                    headers=req.headers,
                )
                with urlopen(alerts, timeout=35) as response:
                    planned = json.load(response)
                (signal,) = planned["signals"]
                self.assertEqual(signal["trigger"], "comparison_failed")
                self.assertEqual(signal["route"], "release-review")
                self.assertEqual(
                    planned["report_ref"]["report_fingerprint"], report["fingerprint"]
                )
            finally:
                server.shutdown()
                thread.join(timeout=2)

    def test_mixed_release_replays_a_passing_system_suite(self):
        draft, inputs = mixed_fixture(case_limit=0.25)
        sources = json.loads((COUNCIL / "request.json").read_bytes())["sources"]
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }

        def system(command, value):
            result = subprocess.run(
                [str(CLI), "system", command, "-"],
                input=encode_episode(value, max_depth=50),
                env=env,
                capture_output=True,
                timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

        comparison = {
            "schema": "open-evals-system-suite-comparison-plan-v1",
            "maximumHarborRegressionRate": 0,
        }
        archives = {}
        for arm, cases in sources.items():
            artifact = next(
                item for item in cases if item["request"]["caseId"] == "improvement"
            )
            fingerprint = artifact["fingerprint"]
            plan = {
                "schema": "open-evals-system-suite-plan-v1",
                "suite_id": "expense-" + arm,
                "policy": {
                    "overall_threshold": 0,
                    "ci_threshold": 0,
                    "criticality_thresholds": {},
                },
                "agents": [
                    {
                        "id": artifact["reference"]["systemId"],
                        "binding_fingerprint": artifact["reference"][
                            "bindingFingerprint"
                        ],
                        "risk_profile": "low_medium_risk_default",
                        "eval_set_threshold": 0,
                        "dataset_pass_rate_threshold": 0,
                        "datasets": [
                            {
                                "id": "expense",
                                "threshold": 0,
                                "cases": [
                                    {
                                        "case_id": "improvement",
                                        "input_hash": artifact["run"]["inputHash"],
                                        "artifact_fingerprint": fingerprint,
                                    }
                                ],
                            }
                        ],
                    }
                ],
            }
            comparison[arm] = {
                "plan": plan,
                "expectedPlanFingerprint": system("suite-plan", plan)[
                    "planFingerprint"
                ],
            }
            archives[arm] = {fingerprint: artifact}
        pin = system("suite-comparison-plan", comparison)["comparisonFingerprint"]
        record = system(
            "suite-comparison-compare",
            {
                "plan": comparison,
                "expectedComparisonFingerprint": pin,
                "sources": archives,
            },
        )
        add_system_evidence(
            draft, inputs, "expense-suite", "system-suite", record, pin, archives
        )
        runner = GymEpisodeRunner(ENVIRONMENTS)
        with patch.dict(os.environ, env):
            report = check_release_evidence(
                inputs, load_gym_runner=lambda: runner, system_verifier=CLI
            )
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(
            report["comparisons"]["expense-suite"],
            {
                "kind": "system-suite",
                "source_fingerprint": record["fingerprint"],
                "decision": "pass",
            },
        )
        draft["comparison_plans"]["confirmations"] = draft["comparison_plans"][
            "expense-suite"
        ]
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_release_evidence_system_plan"
        ):
            prepare_release_evidence(draft)

    def test_mixed_release_replays_gym_comparisons_and_studies(self):
        runner = GymEpisodeRunner(ENVIRONMENTS)
        for kind in ("gym", "gym-study"):
            for limit, decision in ((0.2, "fail"), (0.25, "pass")):
                with self.subTest(kind=kind, limit=limit):
                    _, inputs = mixed_fixture(case_limit=limit, kind=kind)
                    report = check_release_evidence(
                        inputs, load_gym_runner=lambda: runner
                    )
                    self.assertEqual(
                        report["schema"], "open-evals-release-evidence-report-v2"
                    )
                    self.assertEqual(
                        report["comparisons"]["confirmations"]["kind"], "engine"
                    )
                    self.assertEqual(
                        report["comparisons"]["confirmations"]["decision"], "pass"
                    )
                    self.assertEqual(
                        report["comparisons"]["another-target"],
                        {
                            "kind": kind,
                            "decision": decision,
                            "source_fingerprint": inputs["comparisons"][
                                "another-target"
                            ]["expected_record_fingerprint"],
                        },
                    )
                    self.assertEqual(report["decision"], decision)
                    self.assertEqual(
                        report,
                        check_release_evidence(
                            deepcopy(inputs), load_gym_runner=lambda: runner
                        ),
                    )
                    self.assertTrue(
                        all(
                            item["decision"] == "pass"
                            for item in report["calibrations"].values()
                        )
                    )
                    self.assertEqual(
                        report["static_validation_paths"],
                        [".github/workflows/check.yml"],
                    )

    def test_mixed_release_requires_original_gym_evidence_and_distinct_approvals(self):
        draft, inputs = mixed_fixture()
        runner = GymEpisodeRunner(ENVIRONMENTS)
        target = "another-target"
        with self.assertRaisesRegex(ArtifactError, "gym_registry_required"):
            check_release_evidence(inputs)
        without = {
            **inputs,
            "comparisons": {"confirmations": inputs["comparisons"]["confirmations"]},
        }
        missing = check_release_evidence(without)
        self.assertEqual(missing["missing_comparisons"], [target])
        self.assertEqual(missing["decision"], "fail")
        self.assertEqual(
            check_release_evidence(
                without, load_gym_runner=lambda: self.fail("no gym evidence")
            ),
            missing,
        )
        for key, reason in (
            ("expected_plan_fingerprint", "comparison_plan_mismatch"),
            ("expected_record_fingerprint", "gym_record_pin_mismatch"),
        ):
            with self.subTest(key=key), self.assertRaisesRegex(ArtifactError, reason):
                altered = deepcopy(inputs)
                altered["comparisons"][target][key] = "0" * 64
                check_release_evidence(altered, load_gym_runner=lambda: runner)
        altered = deepcopy(inputs)
        altered["comparisons"][target]["record"]["comparison"]["report"]["reward"][
            "mean_delta"
        ] = 0.1
        with self.assertRaisesRegex(ArtifactError, "gym_study_replay_mismatch"):
            check_release_evidence(altered, load_gym_runner=lambda: runner)
        gym = inputs["comparisons"][target]["record"]
        reused_pin = gym["sources"]["candidate"][0]["fingerprint"]
        inputs["calibrations"]["judge-a"] = replace_pair_source(
            inputs["calibrations"]["judge-a"], reused_pin
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(inputs, load_gym_runner=lambda: runner)
        draft["comparison_plans"]["confirmations"] = draft["comparison_plans"][target]
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_release_evidence_gym_plan"
        ):
            prepare_release_evidence(draft)

    def test_mixed_release_cli_and_worker_replay_with_only_the_gym_environment_registry(
        self,
    ):
        draft, inputs = mixed_fixture()
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": os.pathsep.join(
                (str(PACKAGE / "src"), str(Path(__file__).parent))
            ),
        }
        with patch.dict(os.environ, env):
            app = create_app(TOKEN, gym_registry="test_gym_episode")
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                for action, value, exit_code, flags in (
                    ("plan", draft, 0, []),
                    ("check", inputs, 3, ["--gym-registry", "test_gym_episode"]),
                ):
                    payload = encode_episode(value, max_depth=44)
                    cli = subprocess.run(
                        [
                            "node",
                            "apps/cli/bin/open-evals.mjs",
                            "engine",
                            f"release-evidence-{action}",
                            "-",
                            *flags,
                        ],
                        cwd=PACKAGE.parents[1],
                        input=payload,
                        env=env,
                        capture_output=True,
                        timeout=20,
                    )
                    self.assertEqual(cli.returncode, exit_code, cli.stderr)
                    url = f"http://127.0.0.1:{server.server_port}/v1/release/evidence/{action}"
                    req = Request(
                        url,
                        data=payload,
                        headers={
                            "Authorization": "Bearer " + TOKEN,
                            "Content-Type": "application/json",
                        },
                    )
                    with urlopen(req, timeout=20) as response:
                        self.assertEqual(response.read(), cli.stdout)
                req = Request(
                    url, data=payload, headers={"Content-Type": "application/json"}
                )
                with self.assertRaises(HTTPError) as denied:
                    urlopen(req, timeout=20)
                self.assertEqual(denied.exception.code, 401)
                denied.exception.close()
            finally:
                server.shutdown()
                thread.join(timeout=2)

    def test_release_requires_both_paired_calibration_and_reviewed_holdout(self):
        draft, inputs = fixture()
        calibration = inputs["calibrations"]["judge-a"]
        paired_id, paired_pin = next(iter(calibration["plan"]["protocols"].items()))
        plan, holdout = heldout_fixture()
        fit = fit_judge_threshold(plan)
        failing = qualify_judge_threshold(qualification(fit, holdout))
        holdout[0]["prediction"]["score"] = 0.95
        holdout[2]["prediction"]["score"] = 0.1
        passing = qualify_judge_threshold(qualification(fit, holdout))
        suite = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "judge-a",
                "checks": {
                    paired_id: {"kind": "paired", "plan_fingerprint": paired_pin},
                    "human-holdout": {
                        "kind": "heldout",
                        "plan_fingerprint": fit["fingerprint"],
                    },
                },
            }
        )
        calibration.update(
            plan=suite["plan"],
            plan_fingerprint=suite["fingerprint"],
            results=calibration["results"].copy(),
        )
        draft["calibration_plans"]["judge-a"] = suite["fingerprint"]
        inputs.update(prepare_release_evidence(draft))
        for record, expected in (
            (None, "inconclusive"),
            (failing, "fail"),
            (passing, "pass"),
        ):
            if record is not None:
                calibration["results"]["human-holdout"] = {
                    "record": record,
                    "fingerprint": record["fingerprint"],
                }
            report = check_pair_suite(calibration)
            self.assertEqual(report["decision"], expected)
            self.assertEqual(report["checks"][paired_id]["decision"], "pass")
            self.assertEqual(
                check_release_evidence(inputs)["decision"],
                "pass" if expected == "pass" else "fail",
            )

        labeled_holdout = calibration["results"]["human-holdout"]
        for changed, message in (
            ({**labeled_holdout, "record": fit}, "requires_holdout_qualification"),
            (
                {**labeled_holdout, "record": {**passing, "fit_fingerprint": "0" * 64}},
                "fit_pin_mismatch",
            ),
            (
                {**labeled_holdout, "fingerprint": "0" * 64},
                "holdout_record_pin_mismatch",
            ),
            (
                {**labeled_holdout, "record": {**passing, "decision": "fail"}},
                "qualification_replay_mismatch",
            ),
        ):
            calibration["results"]["human-holdout"] = changed
            with self.assertRaisesRegex(ArtifactError, message):
                check_release_evidence(inputs)

    def test_numeric_repeatability_for_release_requires_ten_trials(self):
        comparison, routed = repeatability_release_cases(trial_count=9)
        suite = comparison["sources"]["calibration"]
        self.assertEqual(check_pair_suite(suite)["decision"], "pass")
        for check, evidence in (
            (compare_release_sources, comparison),
            (check_release_evidence, routed),
        ):
            with self.assertRaisesRegex(
                ArtifactError, "judge_score_repeatability_release_requires_ten_trials"
            ):
                check(evidence)

        for controls, decision in (
            ({}, "pass"),
            ({"flip_limit": 0}, "fail"),
            ({"refused": True}, "inconclusive"),
        ):
            with self.subTest(decision=decision):
                comparison, routed = repeatability_release_cases(
                    trial_count=10, **controls
                )
                expected = "pass" if decision == "pass" else "fail"
                record = compare_release_sources(comparison)
                self.assertEqual(record["decision"], expected)
                self.assertEqual(record["comparison"]["decision"], "pass")
                self.assertEqual(record["calibration"]["decision"], decision)
                verification = verify_request(comparison, record)
                self.assertTrue(verify_release_sources(verification)["verified"])
                route = check_release_evidence(routed)
                self.assertEqual(route["decision"], expected)
                self.assertEqual(route["calibrations"]["judge-a"]["decision"], decision)

    def test_projected_repeatability_requires_the_retained_pin_and_preserves_cohort(
        self,
    ):
        private = projected_repeatability_fixture(trial_count=10, flip_limit=60)
        exported = project_judge_repeatability(private)
        portable = {
            "projection": exported["projection"],
            "expected_projection_fingerprint": exported["fingerprint"],
        }
        comparison = projected_repeatability_release_case(portable)
        suite = comparison["sources"]["calibration"]
        report = compare_release_sources(comparison)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(
            check_release_evidence(routed_repeatability(suite))["decision"], "pass"
        )
        self.assertNotIn(b"private context", encode_artifact(comparison))
        for excluded in (
            CalibrationCohortExclusions(
                frozenset({portable["projection"]["row_ids"][0]}), frozenset()
            ),
            CalibrationCohortExclusions(
                frozenset(),
                frozenset({private["request"]["trials"][0]["expected_fingerprint"]}),
            ),
            CalibrationCohortExclusions(
                frozenset(),
                frozenset(),
                frozenset(portable["projection"]["evidence_fingerprints"]),
            ),
        ):
            with self.assertRaisesRegex(
                ArtifactError, "calibration_release_cohort_overlap"
            ):
                check_pair_suite(suite, for_release=True, excluded=excluded)

        suite["results"]["rubric"]["expected_projection_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "calibration_suite_judge_score_projection_pin_mismatch"
        ):
            compare_release_sources(comparison)

        private = projected_repeatability_fixture(trial_count=9, flip_limit=60)
        exported = project_judge_repeatability(private)
        short = projected_repeatability_release_case(
            {
                "projection": exported["projection"],
                "expected_projection_fingerprint": exported["fingerprint"],
            },
        )
        self.assertEqual(
            check_pair_suite(short["sources"]["calibration"])["decision"], "pass"
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_repeatability_release_requires_ten_trials"
        ):
            compare_release_sources(short)

    def test_projected_behavior_receipt_replays_and_preserves_calibration_requirements(
        self,
    ):
        draft, inputs = fixture()
        target = "confirmations"
        record = inputs["comparisons"][target]["record"]["comparison"]
        fingerprint = digest(record["plan"])
        draft["comparison_plans"][target] = fingerprint
        inputs.update(prepare_release_evidence(draft))
        projected = {"record": record, "expected_plan_fingerprint": fingerprint}
        inputs["comparisons"][target] = projected
        report = check_release_evidence(inputs)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(
            report["comparisons"][target]["source_fingerprint"], record["fingerprint"]
        )
        blocked = check_release_evidence({**inputs, "calibrations": {}})
        self.assertEqual(blocked["decision"], "fail")
        self.assertEqual(blocked["missing_calibrations"], ["judge-a", "judge-b"])

        edited = deepcopy(inputs)
        edited["comparisons"][target]["record"]["report"]["candidate_score"] = 0
        with self.assertRaisesRegex(
            ArtifactError, "release_comparison_replay_mismatch"
        ):
            check_release_evidence(edited)
        wrong = "0" * 64
        draft["comparison_plans"][target] = wrong
        inputs.update(prepare_release_evidence(draft))
        projected["expected_plan_fingerprint"] = wrong
        with self.assertRaisesRegex(ArtifactError, "comparison_plan_mismatch"):
            check_release_evidence(inputs)

    def test_each_selected_model_and_calibration_is_required(self):
        draft, inputs = fixture()
        report = check_release_evidence(inputs)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(
            report["static_validation_paths"], [".github/workflows/check.yml"]
        )
        self.assertEqual(len(report["comparisons"]), 2)
        self.assertEqual(len(report["calibrations"]), 2)
        self.assertEqual(check_release_evidence(deepcopy(inputs)), report)
        del inputs["calibrations"]["judge-a"]
        del inputs["comparisons"]["confirmations"]
        refused = check_release_evidence(inputs)
        self.assertEqual(refused["decision"], "fail")
        self.assertEqual(refused["missing_calibrations"], ["judge-a"])
        self.assertEqual(refused["missing_comparisons"], ["confirmations"])
        with self.assertRaisesRegex(ArtifactError, "routes_do_not_match_pins"):
            prepare_release_evidence({**draft, "calibration_plans": {}})

    def test_routed_release_rejects_archive_reuse_across_model_and_judge_targets(self):
        for projected in (False, True):
            with self.subTest(projected=projected):
                draft, inputs = fixture()
                target = "confirmations"
                comparison = inputs["comparisons"][target]["record"]["comparison"]
                if projected:
                    fingerprint = digest(comparison["plan"])
                    draft["comparison_plans"][target] = fingerprint
                    inputs.update(prepare_release_evidence(draft))
                    inputs["comparisons"][target] = {
                        "record": comparison,
                        "expected_plan_fingerprint": fingerprint,
                    }
                self.assertEqual(check_release_evidence(inputs)["decision"], "pass")
                calibration = replace_pair_source(
                    inputs["calibrations"]["judge-a"],
                    comparison["plan"]["candidate"]["result_checksum"],
                )
                self.assertEqual(check_pair_suite(calibration)["decision"], "pass")
                inputs["calibrations"]["judge-a"] = calibration
                with self.assertRaisesRegex(
                    ArtifactError, "calibration_release_cohort_overlap"
                ):
                    check_release_evidence(inputs)

    def test_blocked_routing_and_inconclusive_calibration_cannot_pass(self):
        _, inputs = fixture(unmapped=True)
        report = check_release_evidence(inputs)
        self.assertEqual(report["impact_decision"], "fail")
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(report["missing_calibrations"], [])
        _, inputs = fixture()
        inputs["calibrations"]["judge-a"]["results"] = {}
        report = check_release_evidence(inputs)
        self.assertEqual(report["calibrations"]["judge-a"]["decision"], "inconclusive")
        self.assertEqual(report["decision"], "fail")

    def test_approval_cannot_be_reused_for_another_route_or_target(self):
        draft, inputs = fixture()
        another = fixture(unmapped=True)[0]["impact"]
        with self.assertRaisesRegex(ArtifactError, "impact_pin_mismatch"):
            check_release_evidence({**inputs, "impact": another})
        with self.assertRaisesRegex(ArtifactError, "plan_pin_mismatch"):
            check_release_evidence({**inputs, "plan_fingerprint": "0" * 64})
        with self.assertRaisesRegex(
            ArtifactError, "unexpected_release_evidence_target"
        ):
            check_release_evidence({**inputs, "calibrations": {"unapproved": {}}})
        wrong = inputs["calibrations"]["judge-b"]
        with self.assertRaisesRegex(ArtifactError, "calibration_plan_mismatch"):
            check_release_evidence({**inputs, "calibrations": {"judge-a": wrong}})
        draft["calibration_plans"]["judge-a"] = wrong["plan_fingerprint"]
        with self.assertRaisesRegex(ArtifactError, "calibration_target_mismatch"):
            check_release_evidence(
                {
                    **inputs,
                    **prepare_release_evidence(draft),
                    "calibrations": {"judge-a": wrong},
                }
            )

    def test_cli_and_authenticated_worker_agree_on_a_blocked_release(self):
        draft, inputs = fixture()
        inputs["calibrations"] = {}
        target = "confirmations"
        projection = inputs["comparisons"][target]["record"]["comparison"]
        expected = digest(projection["plan"])
        draft["comparison_plans"][target] = expected
        inputs.update(prepare_release_evidence(draft))
        inputs["comparisons"][target] = {
            "record": projection,
            "expected_plan_fingerprint": expected,
        }
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                for action, value, exit_code in (
                    ("plan", draft, 0),
                    ("check", inputs, 3),
                ):
                    payload = encode_artifact(value)
                    result = subprocess.run(
                        [
                            "node",
                            "apps/cli/bin/open-evals.mjs",
                            "engine",
                            f"release-evidence-{action}",
                            "-",
                        ],
                        cwd=PACKAGE.parents[1],
                        env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
                        input=payload,
                        capture_output=True,
                        timeout=20,
                    )
                    self.assertEqual(result.returncode, exit_code, result.stderr)
                    request = Request(
                        f"http://127.0.0.1:{server.server_port}/v1/release/evidence/{action}",
                        data=payload,
                        headers={
                            "Authorization": "Bearer " + TOKEN,
                            "Content-Type": "application/json",
                        },
                    )
                    with urlopen(request, timeout=20) as response:
                        self.assertEqual(response.read(), result.stdout)
                    if action == "check":
                        self.assertEqual(
                            json.loads(result.stdout)["missing_calibrations"],
                            ["judge-a", "judge-b"],
                        )
            finally:
                server.shutdown()
                thread.join(timeout=2)
