"""Admit whole-graph experiments through the ordinary release evidence gate."""

import json
import os
import subprocess
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from check_prompt_experiment_release import (
    OPTIONS,
    SYSTEM_VERIFIER,
    build_qualified_release,
    check_worker,
)
from open_evals_engine.artifacts import ArtifactError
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
from test_release_evidence import alert_input
from test_release_sources import digest, replace_pair_source

FIXTURE = (
    Path(__file__).resolve().parents[3]
    / "docs/results/2026/11-25/prompt-campaign-graph-ab/replay.json"
)
STRUCTURAL_FIXTURES = (
    Path(__file__).resolve().parents[3]
    / "docs/results/2026/11-25/qualified-structural-graph-ab"
)
METERED_FIXTURES = (
    Path(__file__).resolve().parents[3] / "docs/results/2026/11-25/metered-graph-ab"
)


def graph_experiment_variants(experiment):
    report = experiment["report"]
    cohort = report["cohort"]
    candidate = {
        exposure["requestId"]
        for exposure in cohort["exposures"]
        if exposure["arm"] == "candidate"
    }
    expensive = [
        {**outcome, "costMicrousd": outcome["costMicrousd"] + 1}
        if outcome["requestId"] in candidate
        else outcome
        for outcome in report["outcomes"]
    ]
    variants = []
    for outcomes, sources in ((expensive, experiment["sources"]), ([], [])):
        child = subprocess.run(
            [str(SYSTEM_VERIFIER), "system", "experiment-analyze", "-"],
            input=json.dumps(
                {
                    "cohort": cohort,
                    "cohortFingerprint": cohort["fingerprint"],
                    "analyzedAt": report["analyzedAt"],
                    "outcomes": outcomes,
                }
            ),
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        if child.returncode != 3:
            raise AssertionError(child.stderr)
        blocked = json.loads(child.stdout)
        variants.append(
            {
                **experiment,
                "report": blocked,
                "reportFingerprint": blocked["fingerprint"],
                "sources": sources,
            }
        )
    return variants


class CampaignExperimentReleaseTests(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.experiment = json.loads(FIXTURE.read_text(encoding="utf-8"))
        cls.target, cls.draft, cls.inputs = build_qualified_release(cls.experiment)

    def test_release_requires_the_qualified_launch_and_verified_graph_sources(self):
        target, evidence = self.target, self.inputs
        source = evidence["comparisons"][target]
        passed = check_release_evidence(evidence, **OPTIONS)
        self.assertEqual(passed["decision"], "pass")
        self.assertEqual(
            passed["comparisons"][target],
            {
                "kind": QUALIFIED_EXPERIMENT,
                "source_fingerprint": source["record"]["fingerprint"],
                "decision": "pass",
            },
        )
        for key in ("preparation", "sources"):
            incomplete = deepcopy(evidence)
            del incomplete["comparisons"][target][key]
            with self.assertRaisesRegex(ArtifactError, "invalid_release_fields"):
                check_release_evidence(incomplete, **OPTIONS)

        plain_pin = source["record"]["cohort"]["plan"]["fingerprint"]
        for kind in ("prompt-experiment", QUALIFIED_EXPERIMENT):
            with self.subTest(kind=kind):
                altered = deepcopy(evidence)
                draft = deepcopy(self.draft)
                draft["comparison_plans"][target] = {
                    "kind": kind,
                    "plan_fingerprint": plain_pin,
                }
                altered.update(prepare_release_evidence(draft))
                payload = altered["comparisons"][target]
                payload["expected_plan_fingerprint"] = plain_pin
                if kind == "prompt-experiment":
                    del payload["preparation"]
                    del payload["sources"]
                expected = (
                    "qualification_required"
                    if kind == "prompt-experiment"
                    else "system_replay_mismatch"
                )
                with self.assertRaisesRegex(ArtifactError, expected):
                    check_release_evidence(altered, **OPTIONS)

        wrong_source = deepcopy(evidence)
        wrong_source["comparisons"][target]["sources"][-1] = source["sources"][0]
        with self.assertRaisesRegex(ArtifactError, "system_replay_mismatch"):
            check_release_evidence(wrong_source, **OPTIONS)

    def test_campaign_and_holdout_evidence_are_excluded_from_release_calibration(self):
        source = self.inputs["comparisons"][self.target]
        qualification = source["preparation"]["qualification"]
        campaign = qualification["campaign"]
        initial = campaign["diagnostic"]["sources"][0]["artifact"]["fingerprint"]
        round_record = campaign["record"]["rounds"][0]
        intervention = next(iter(round_record["execution"]["studies"].values()))[
            "record"
        ]
        measured = intervention["sources"]["candidate"][0]["fingerprint"]
        holdout = qualification["record"]["study"]["sources"]["baseline"][0][
            "fingerprint"
        ]
        initial_case_id = campaign["diagnostic"]["plan"]["diagnosticCases"][0]["caseId"]
        holdout_case_id = qualification["record"]["study"]["study"]["cases"][0][
            "caseId"
        ]
        experiment_case_id = source["record"]["outcomes"][0]["requestId"]
        _, exclusions = replay_system_comparison(
            source,
            QUALIFIED_EXPERIMENT,
            self.target,
            source["expected_plan_fingerprint"],
            executable=SYSTEM_VERIFIER,
            timeout=20,
        )
        self.assertTrue(
            {initial_case_id, holdout_case_id, experiment_case_id}
            <= exclusions.case_ids
        )
        for pin in (
            initial,
            measured,
            holdout,
            round_record["review"]["generator"]["fingerprint"],
        ):
            with self.subTest(pin=pin):
                altered = deepcopy(self.inputs)
                altered["calibrations"]["judge-a"] = replace_pair_source(
                    altered["calibrations"]["judge-a"], pin
                )
                with self.assertRaisesRegex(
                    ArtifactError, "calibration_release_cohort_overlap"
                ):
                    check_release_evidence(altered, **OPTIONS)

    def test_terminal_release_preserves_budget_failure_and_validates_the_archive(self):
        expensive, unmeasured = graph_experiment_variants(self.experiment)
        _, _, blocked = build_qualified_release(expensive)
        report = check_release_evidence(blocked, **OPTIONS)
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(expensive["report"]["reasons"], ["cost_guardrail_exceeded"])
        _, _, incomplete = build_qualified_release(unmeasured)
        self.assertEqual(
            check_release_evidence(incomplete, **OPTIONS)["decision"], "fail"
        )
        policy = alert_input(blocked, report=report)["policy"]
        archive = seal_terminal_release(
            {
                "release_id": "qualified-campaign-graph-release",
                "observed_at_ms": 1_795_618_800_000,
                "policy_fingerprint": digest(policy),
                "evidence": blocked,
            },
            **OPTIONS,
        )
        with TemporaryDirectory(prefix="campaign-graph-release-fixture-") as directory:
            committed = commit_terminal_release(
                archive,
                expected_fingerprint=archive["fingerprint"],
                root=Path(directory),
                policy=policy,
                **OPTIONS,
            )
        (signal,) = committed["entry"]["receipt"]["signals"]
        self.assertEqual(signal["trigger"], "experiment_budget_exceeded")
        check_worker(archive, committed)
        if output := os.environ.get("OPEN_EVALS_TEST_CAMPAIGN_RELEASE_EVIDENCE"):
            with Path(output).open("x", encoding="utf-8") as handle:
                json.dump(
                    {"passing": self.inputs, "blockedArchive": archive},
                    handle,
                    ensure_ascii=False,
                )
                handle.write("\n")


class StructuralExperimentReleaseTests(TestCase):
    @classmethod
    def setUpClass(cls):
        eligible = json.loads((STRUCTURAL_FIXTURES / "replay.json").read_bytes())
        veto = json.loads((STRUCTURAL_FIXTURES / "veto.json").read_bytes())
        cls.target, cls.draft, cls.inputs = build_qualified_release(eligible)
        _, _, cls.veto_inputs = build_qualified_release(veto)

    def test_release_requires_structural_lineage_and_exact_binding_sources(self):
        target, evidence = self.target, self.inputs
        source = evidence["comparisons"][target]
        self.assertEqual(
            check_release_evidence(evidence, **OPTIONS)["decision"], "pass"
        )
        self.assertEqual(
            check_release_evidence(self.veto_inputs, **OPTIONS)["decision"], "fail"
        )

        draft = deepcopy(self.draft)
        plain_pin = source["record"]["cohort"]["plan"]["fingerprint"]
        draft["comparison_plans"][target] = {
            "kind": "prompt-experiment",
            "plan_fingerprint": plain_pin,
        }
        plain = {**deepcopy(evidence), **prepare_release_evidence(draft)}
        plain_source = plain["comparisons"][target]
        plain_source["expected_plan_fingerprint"] = plain_pin
        del plain_source["preparation"], plain_source["sources"]
        with self.assertRaisesRegex(ArtifactError, "qualification_required"):
            check_release_evidence(plain, **OPTIONS)

        changed = deepcopy(evidence)
        changed["comparisons"][target]["preparation"]["qualification"]["workOrder"][
            "expectedRecordFingerprint"
        ] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "system_replay_mismatch"):
            check_release_evidence(changed, **OPTIONS)
        changed = deepcopy(evidence)
        changed["comparisons"][target]["sources"][-1] = source["sources"][0]
        with self.assertRaisesRegex(ArtifactError, "system_replay_mismatch"):
            check_release_evidence(changed, **OPTIONS)

    def test_calibration_excludes_structural_measurement_and_holdout(self):
        source = self.inputs["comparisons"][self.target]
        qualification = source["preparation"]["qualification"]
        work_order = qualification["workOrder"]
        _, exclusions = replay_system_comparison(
            source,
            QUALIFIED_EXPERIMENT,
            self.target,
            source["expected_plan_fingerprint"],
            executable=SYSTEM_VERIFIER,
            timeout=20,
        )
        cases = work_order["draft"]["diagnostic"]["plan"]
        self.assertTrue(
            {
                case["caseId"]
                for key in ("diagnosticCases", "protectedHoldout")
                for case in cases[key]
            }
            | {
                exposure["requestId"]
                for exposure in source["record"]["cohort"]["exposures"]
            }
            <= exclusions.case_ids
        )
        measurement = work_order["record"]["study"]["sources"]["candidate"][0][
            "fingerprint"
        ]
        trial = qualification["record"]["study"]["repeatability"]["right-label"][
            "fingerprint"
        ]
        self.assertTrue({measurement, trial} <= exclusions.source_fingerprints)
        altered = deepcopy(self.inputs)
        altered["calibrations"]["judge-a"] = replace_pair_source(
            altered["calibrations"]["judge-a"], measurement
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(altered, **OPTIONS)

    def test_release_replays_exact_graph_resources_before_approving(self):
        for name, expected in (("replay", "pass"), ("budget", "fail")):
            with self.subTest(name=name):
                experiment = json.loads(
                    (METERED_FIXTURES / f"{name}.json").read_bytes()
                )
                target, _, evidence = build_qualified_release(experiment)
                report = check_release_evidence(evidence, **OPTIONS)
                self.assertEqual(report["decision"], expected)
                self.assertEqual(report["comparisons"][target]["decision"], expected)
