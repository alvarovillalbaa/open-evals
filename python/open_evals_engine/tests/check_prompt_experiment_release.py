"""Replay synthetic prompt experiments from the Node worker integration fixture."""

import json
import os
import sys
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from test_gym_episode import ENVIRONMENTS
from test_release_evidence import CLI, add_system_evidence, alert_input, mixed_fixture
from test_release_sources import digest, replace_pair_source
from test_release_terminal_api import TerminalReleaseWorkerTests

import open_evals_engine
from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.comparison.release_alert_review import review_release_alerts
from open_evals_engine.comparison.release_evidence import (
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.comparison.release_terminal import (
    commit_terminal_release,
    seal_terminal_release,
)
from open_evals_engine.comparison.system_replay import (
    QUALIFIED_EXPERIMENT,
    replay_system_comparison,
)
from open_evals_engine.gym_episode import GymEpisodeRunner

SYSTEM_VERIFIER = Path(os.environ.get("OPEN_EVALS_TEST_SYSTEM_VERIFIER", CLI))
OPTIONS = {
    "load_gym_runner": lambda: GymEpisodeRunner(ENVIRONMENTS),
    "system_verifier": SYSTEM_VERIFIER,
}
KIND = "prompt-experiment"
BUDGETS = {"cost": "cost_guardrail_exceeded", "latency": "latency_guardrail_exceeded"}


def rejects(action, reason):
    try:
        action()
    except ArtifactError as exc:
        assert str(exc) == reason, str(exc)
    else:
        raise AssertionError(f"Expected {reason}")


def check_graph_rejections(evidence, target, pin):
    source = evidence["comparisons"][target]
    sources = source["sources"]

    def replay(value, expected_target=target, expected_pin=pin):
        return replay_system_comparison(
            value,
            KIND,
            expected_target,
            expected_pin,
            executable=SYSTEM_VERIFIER,
            timeout=8,
        )

    omitted = {key: value for key, value in source.items() if key != "sources"}
    for missing in (omitted, {**source, "sources": sources[:-1]}):
        rejects(
            lambda: replay(missing),
            "release_evidence_experiment_graph_coverage_mismatch",
        )
    rejects(
        lambda: replay({**source, "sources": [*sources[:-1], sources[0]]}),
        "release_evidence_system_replay_mismatch",
    )
    rejects(
        lambda: replay(source, expected_target="other-prompt"),
        "release_evidence_comparison_target_mismatch",
    )
    rejects(
        lambda: replay(source, expected_pin="0" * 64),
        "release_evidence_comparison_plan_mismatch",
    )
    tampered = {**source["record"], "reasons": ["cost_guardrail_exceeded"]}
    tampered.pop("fingerprint")
    tampered_pin = digest(tampered)
    tampered["fingerprint"] = tampered_pin
    rejects(
        lambda: replay(
            {**source, "record": tampered, "expected_record_fingerprint": tampered_pin}
        ),
        "release_evidence_system_replay_mismatch",
    )

    overlapping = deepcopy(evidence)
    overlapping["calibrations"]["judge-a"] = replace_pair_source(
        overlapping["calibrations"]["judge-a"], sources[0]["artifactFingerprint"]
    )
    rejects(
        lambda: check_release_evidence(overlapping, **OPTIONS),
        "calibration_release_cohort_overlap",
    )


def check_worker(archive, committed):
    worker = TerminalReleaseWorkerTests()
    worker.setUp()
    try:
        evidence = archive["evidence"]
        checked = archive["report"]
        seal_request = {
            key: archive[key]
            for key in (
                "release_id",
                "observed_at_ms",
                "policy_fingerprint",
                "evidence",
            )
        }
        with worker.worker(
            gym_registry="test_gym_episode", system_verifier=SYSTEM_VERIFIER
        ) as request:
            assert (
                request("release/evidence/check", evidence, authorized=False)[0] == 401
            )
            assert request("release/evidence/check", evidence) == (200, checked)
            status, sealed = request("release/terminal/seal", seal_request)
            assert (status, sealed) == (200, archive)
            envelope = {
                "archive": sealed,
                "expected_fingerprint": sealed["fingerprint"],
            }
            assert request("release/terminal/commit", envelope) == (200, committed)
            assert request("release/terminal/commit", envelope) == (200, committed)
    finally:
        worker.doCleanups()


def check_case(target, fixture):
    case_id = fixture["id"]
    report = fixture["report"]
    plan_pin = report["cohort"]["plan"]["fingerprint"]
    draft, evidence = mixed_fixture(case_limit=0.25)
    add_system_evidence(
        draft, evidence, target, KIND, report, plan_pin, fixture.get("sources")
    )
    if "sources" not in fixture:
        evidence["comparisons"][target].pop("sources")
    checked = check_release_evidence(evidence, **OPTIONS)
    decision = "pass" if case_id in ("eligible", "legacy") else "fail"
    assert checked["decision"] == decision
    assert checked["comparisons"][target] == {
        "kind": KIND,
        "source_fingerprint": report["fingerprint"],
        "decision": decision,
    }
    if case_id == "eligible":
        check_graph_rejections(evidence, target, plan_pin)
    policy = alert_input(evidence, report=checked)["policy"]
    archive = seal_terminal_release(
        {
            "release_id": f"prompt-experiment-{case_id}",
            "observed_at_ms": 1_790_000_000_000,
            "policy_fingerprint": digest(policy),
            "evidence": evidence,
        },
        **OPTIONS,
    )
    with TemporaryDirectory(prefix="release-prompt-experiment-fixture-") as directory:
        root = Path(directory)
        result = commit_terminal_release(
            archive,
            expected_fingerprint=archive["fingerprint"],
            root=root,
            policy=policy,
            **OPTIONS,
        )
        signals = result["entry"]["receipt"]["signals"]
        trigger = None
        if decision == "pass":
            assert signals == []
        else:
            trigger = "comparison_failed"
            if case_id in BUDGETS:
                assert report["reasons"] == [BUDGETS[case_id]]
                trigger = "experiment_budget_exceeded"
            assert len(signals) == 1 and signals[0]["trigger"] == trigger
            assert signals[0]["metrics"] == {}
            review = review_release_alerts(
                {"after_sequence": 0, "limit": 1}, root=root, policy=policy
            )
            assert review["alerts"][0]["signal"] == signals[0]
    if case_id == "cost":
        check_worker(archive, result)
    return {
        "id": case_id,
        "comparison": report["fingerprint"],
        "decision": decision,
        "terminal": archive["fingerprint"],
        "trigger": trigger,
    }


def build_qualified_release(experiment):
    report = experiment["report"]
    target = report["cohort"]["plan"]["definitionId"]
    draft, evidence = mixed_fixture(case_limit=0.25)
    add_system_evidence(
        draft,
        evidence,
        target,
        QUALIFIED_EXPERIMENT,
        report,
        experiment["expectedLaunchFingerprint"],
        experiment["sources"],
    )
    evidence["comparisons"][target]["preparation"] = experiment["preparation"]
    return target, draft, evidence


def check_qualified_experiment(fixture):
    target, draft, evidence = build_qualified_release(fixture["pass"])
    accepted = check_release_evidence(evidence, **OPTIONS)
    assert accepted["decision"] == "pass"
    source = evidence["comparisons"][target]
    assert accepted["comparisons"][target] == {
        "kind": QUALIFIED_EXPERIMENT,
        "source_fingerprint": source["record"]["fingerprint"],
        "decision": "pass",
    }
    for key in ("preparation", "sources"):
        altered = deepcopy(evidence)
        altered["comparisons"][target].pop(key)
        rejects(
            lambda: check_release_evidence(altered, **OPTIONS), "invalid_release_fields"
        )

    substituted = deepcopy(evidence)
    substitute_pin = source["record"]["cohort"]["plan"]["fingerprint"]
    assert substitute_pin != source["expected_plan_fingerprint"]
    changed_draft = deepcopy(draft)
    changed_draft["comparison_plans"][target]["plan_fingerprint"] = substitute_pin
    substituted.update(prepare_release_evidence(changed_draft))
    substituted["comparisons"][target]["expected_plan_fingerprint"] = substitute_pin
    rejects(
        lambda: check_release_evidence(substituted, **OPTIONS),
        "release_evidence_system_replay_mismatch",
    )

    _, _, reused = build_qualified_release(fixture["reused"])
    rejects(
        lambda: check_release_evidence(reused, **OPTIONS),
        "release_evidence_system_replay_mismatch",
    )
    overlapping = deepcopy(evidence)
    heldout = fixture["pass"]["preparation"]["qualification"]["input"]["study"][
        "record"
    ]
    overlapping["calibrations"]["judge-a"] = replace_pair_source(
        overlapping["calibrations"]["judge-a"],
        heldout["sources"]["baseline"][0]["fingerprint"],
    )
    rejects(
        lambda: check_release_evidence(overlapping, **OPTIONS),
        "calibration_release_cohort_overlap",
    )

    _, _, blocked_evidence = build_qualified_release(fixture["cost"])
    blocked = check_release_evidence(blocked_evidence, **OPTIONS)
    assert blocked["decision"] == "fail"
    assert blocked["comparisons"][target]["decision"] == "fail"
    if "unmeasured" in fixture:
        _, _, incomplete_evidence = build_qualified_release(fixture["unmeasured"])
        incomplete = check_release_evidence(incomplete_evidence, **OPTIONS)
        assert incomplete["decision"] == "fail"
        assert incomplete["comparisons"][target]["decision"] == "fail"
    policy = alert_input(blocked_evidence, report=blocked)["policy"]
    archive = seal_terminal_release(
        {
            "release_id": "qualified-optimizer-release",
            "observed_at_ms": 1_790_000_000_000,
            "policy_fingerprint": digest(policy),
            "evidence": blocked_evidence,
        },
        **OPTIONS,
    )
    with TemporaryDirectory(prefix="qualified-prompt-release-") as directory:
        committed = commit_terminal_release(
            archive,
            expected_fingerprint=archive["fingerprint"],
            root=Path(directory),
            policy=policy,
            **OPTIONS,
        )
        (signal,) = committed["entry"]["receipt"]["signals"]
        assert signal["trigger"] == "experiment_budget_exceeded"
    check_worker(archive, committed)
    return {
        "qualifiedLaunch": source["expected_plan_fingerprint"],
        "passedRelease": accepted["fingerprint"],
        "blockedRelease": blocked["fingerprint"],
        "terminal": archive["fingerprint"],
        "trigger": signal["trigger"],
    }


if __name__ == "__main__":
    if expected_engine := os.environ.get("OPEN_EVALS_TEST_RELEASE_ENGINE"):
        expected_origin = (
            Path(expected_engine).resolve() / "open_evals_engine/__init__.py"
        )
        assert Path(open_evals_engine.__file__).resolve() == expected_origin
    fixture = json.load(sys.stdin)
    result = (
        check_qualified_experiment(fixture["qualified"])
        if "qualified" in fixture
        else [check_case(fixture["target"], case) for case in fixture["cases"]]
    )
    print(json.dumps(result))
