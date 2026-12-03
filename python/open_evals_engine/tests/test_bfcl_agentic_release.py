"""Compare registered BFCL agents using the native release check."""

import unittest
from contextlib import contextmanager, nullcontext
from copy import deepcopy
from dataclasses import replace
from unittest.mock import patch

from open_evals_engine.artifacts import ArtifactError, execute_plan, verify_record
from open_evals_engine.bfcl_agentic_gym import (
    BfclAgenticGymEnvironment,
    bfcl_agentic_gym_matrix,
    prepare_bfcl_agentic_gym_plan,
)
from open_evals_engine.bfcl_gym import BfclTool
from open_evals_engine.calibration.paired import prepare_pair_suite
from open_evals_engine.change_impact import REQUEST_SCHEMA, project_change_impact
from open_evals_engine.comparison.release import (
    BFCL_AGENTIC_GYM_SOURCE,
    CALIBRATED_SOURCE_PLAN_SCHEMA,
    SOURCE_PLAN_SCHEMA,
    compare_release_sources,
    verify_release_sources,
)
from open_evals_engine.comparison.release_evidence import (
    MIXED_REQUEST_SCHEMA,
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.gym_episode import (
    AgentBinding,
    EnvironmentBinding,
    GymEpisodeRunner,
)
from test_bfcl_agentic_gym import (
    AGENT,
    AGENTS,
    ENVIRONMENTS,
    FIXTURE,
    INPUTS,
    POLICY_CALLS,
    _open_policy,
    build_source,
    matrix_request,
    plan_request,
)
from test_release_sources import (
    calibrated_request,
    digest,
    replace_pair_source,
    verify_request,
)

_TARGET = "memory-agent"


def pair_request(*, regress=False, changed_budget=False, replay_environments=False):
    source = build_source("memory")
    candidate = {
        **AGENT,
        "id": "fixture/candidate",
        "fingerprint": digest({"candidate": True, "regress": regress}),
    }

    @contextmanager
    def open_candidate():
        with _open_policy() as policy:

            def choose(observation):
                decision = policy(observation)
                if regress and "final_message" in decision.action:
                    return replace(decision, action={"final_message": "Unavailable"})
                return decision

            yield choose

    runner = GymEpisodeRunner(
        ENVIRONMENTS,
        agents={
            **AGENTS,
            candidate["id"]: AgentBinding(
                candidate["fingerprint"],
                candidate["provider"],
                candidate["model"],
                open_candidate,
            ),
        },
    )
    sources, result_fingerprints = {}, {}
    for side, agent in (("baseline", AGENT), ("candidate", candidate)):
        records = []
        for row in source["rows"]:
            request = {
                **plan_request(source, row["row_id"]),
                "episode_id": f"{side}-{row['row_id']}",
                "agent": agent,
            }
            if side == "candidate" and changed_budget:
                request["max_steps"] += 1
            records.append(runner.run_agent(prepare_bfcl_agentic_gym_plan(request)))
        binding = {**matrix_request(source, records), "agent": agent}
        report = execute_plan(
            bfcl_agentic_gym_matrix(binding, GymEpisodeRunner(ENVIRONMENTS))
        )
        result_fingerprints[side] = report["fingerprint"]
        sources[side] = binding if replay_environments else report
    return {
        "plan": {
            "schema": SOURCE_PLAN_SCHEMA,
            "target": _TARGET,
            "instrument_commit": "memory-fixture-v1",
            "instrument_checksum": source["fingerprint"],
            "absolute_threshold": 50,
            "maximum_regression": 0,
            **{
                side: {
                    "kind": BFCL_AGENTIC_GYM_SOURCE
                    if replay_environments
                    else "engine",
                    "run_id": f"memory-{side}",
                    "behavior_checksum": agent["fingerprint"],
                    "result_fingerprint": result_fingerprints[side],
                }
                for side, agent in (("baseline", AGENT), ("candidate", candidate))
            },
        },
        "sources": sources,
    }


def release_request(pair, comparison):
    path = "agents/memory.py"
    selection = {"paths": [path], "prefixes": []}
    empty = {"paths": [], "prefixes": []}
    impact = project_change_impact(
        {
            "schema": REQUEST_SCHEMA,
            "changed_paths": [path],
            "policy": {
                "behavior": selection,
                "instrument": empty,
                "static": empty,
                "model_routes": [{"match": selection, "targets": [_TARGET]}],
                "calibration_routes": [],
            },
        }
    )
    draft = {
        "schema": MIXED_REQUEST_SCHEMA,
        "impact": {
            "record": impact,
            "expected_request_fingerprint": impact["request_fingerprint"],
        },
        "comparison_plans": {
            _TARGET: {
                "kind": "engine",
                "plan_fingerprint": comparison["plan_fingerprint"],
            }
        },
        "calibration_plans": {},
    }
    return {
        **prepare_release_evidence(draft),
        "impact": draft["impact"],
        "comparisons": {_TARGET: verify_request(pair, comparison)},
        "calibrations": {},
    }


class BfclAgenticReleaseTests(unittest.TestCase):
    def test_distinct_observations_match_the_same_instrument_and_block_regressions(
        self,
    ):
        for regress, expected in ((False, "pass"), (True, "fail")):
            with self.subTest(regress=regress):
                pair = pair_request(regress=regress)
                before, after = (
                    pair["sources"][side] for side in ("baseline", "candidate")
                )
                left, right = before["plan"]["rows"][0], after["plan"]["rows"][0]
                self.assertEqual(left["metadata"], right["metadata"])
                self.assertNotEqual(
                    left["observation_provenance"], right["observation_provenance"]
                )
                self.assertNotEqual(before["sample_manifest"], after["sample_manifest"])
                comparison = compare_release_sources(pair)
                report = comparison["comparison"]["report"]
                self.assertEqual(report["paired_rows"], 2)
                self.assertEqual(report["baseline_score"], 50)
                self.assertEqual(report["candidate_score"], 0 if regress else 50)
                self.assertEqual(report["regression_count"], int(regress))
                self.assertEqual(comparison["decision"], expected)
                self.assertTrue(
                    verify_release_sources(verify_request(pair, comparison))["verified"]
                )
                gate = check_release_evidence(release_request(pair, comparison))
                self.assertEqual(gate["decision"], expected)
                self.assertEqual(gate["comparisons"][_TARGET]["decision"], expected)

    def test_original_episodes_replay_at_comparison_and_release(self):
        runner = GymEpisodeRunner(ENVIRONMENTS)
        for regress, expected in ((False, "pass"), (True, "fail")):
            with self.subTest(regress=regress):
                pair = pair_request(regress=regress, replay_environments=True)
                calls = list(POLICY_CALLS)
                with patch.object(runner, "verify", wraps=runner.verify) as replay:
                    comparison = compare_release_sources(
                        pair, load_gym_runner=lambda: runner
                    )
                    self.assertEqual(comparison["decision"], expected)
                    self.assertTrue(
                        verify_release_sources(
                            verify_request(pair, comparison),
                            load_gym_runner=lambda: runner,
                        )["verified"]
                    )
                    release = check_release_evidence(
                        release_request(pair, comparison),
                        load_gym_runner=lambda: runner,
                    )
                    self.assertEqual(release["decision"], expected)
                    self.assertEqual(replay.call_count, 12)
                self.assertEqual(POLICY_CALLS, calls)

    def test_original_gym_sources_fail_closed(self):
        pair = pair_request(replay_environments=True)
        runner = GymEpisodeRunner(ENVIRONMENTS)
        with self.assertRaisesRegex(
            ArtifactError, "release_source_gym_registry_required"
        ):
            compare_release_sources(pair)

        changed = deepcopy(pair)
        changed["plan"]["candidate"]["behavior_checksum"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "release_source_gym_behavior_pin_mismatch"
        ):
            compare_release_sources(changed, load_gym_runner=lambda: runner)
        changed = deepcopy(pair)
        changed["sources"]["candidate"]["threshold"] = 0
        with self.assertRaisesRegex(
            ArtifactError, "release_source_result_pin_mismatch"
        ):
            compare_release_sources(changed, load_gym_runner=lambda: runner)

        comparison = compare_release_sources(pair, load_gym_runner=lambda: runner)
        request = release_request(pair, comparison)
        with self.assertRaisesRegex(
            ArtifactError, "release_source_gym_registry_required"
        ):
            check_release_evidence(request)

        def changed_fixture(task):
            return nullcontext(
                BfclAgenticGymEnvironment(
                    INPUTS[task["bfcl_source_fingerprint"]],
                    task,
                    lambda seed, material: {
                        "lookup_memory": BfclTool(
                            {"name": "lookup_memory"}, lambda *_: "Changed"
                        )
                    },
                )
            )

        drifted = GymEpisodeRunner(
            {FIXTURE["id"]: EnvironmentBinding(FIXTURE["fingerprint"], changed_fixture)}
        )
        with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
            check_release_evidence(request, load_gym_runner=lambda: drifted)

    def test_original_episode_pins_are_disjoint_from_calibration_sources(self):
        pair = pair_request(replay_environments=True)
        calibration = calibrated_request()["sources"]["calibration"]
        suite = prepare_pair_suite({**calibration["plan"], "target": _TARGET})
        pair["plan"].update(
            schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
            calibration_plan_fingerprint=suite["fingerprint"],
        )
        calibration.update(plan=suite["plan"], plan_fingerprint=suite["fingerprint"])
        pair["sources"]["calibration"] = calibration
        runner = GymEpisodeRunner(ENVIRONMENTS)
        good = compare_release_sources(pair, load_gym_runner=lambda: runner)
        self.assertEqual(good["calibration"]["decision"], "pass")

        observation = pair["sources"]["baseline"]["cases"][0]["observed"]
        pair["sources"]["calibration"] = replace_pair_source(
            calibration, observation["expected_fingerprint"]
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(pair, load_gym_runner=lambda: runner)

    def test_step_limits_are_part_of_the_instrument_even_for_equal_answers(self):
        pair = pair_request(changed_budget=True)
        self.assertEqual(
            pair["sources"]["baseline"]["results"],
            pair["sources"]["candidate"]["results"],
        )
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_sources(pair)

    def test_observation_provenance_is_sealed_and_requires_an_object(self):
        record = pair_request()["sources"]["baseline"]
        changed = deepcopy(record)
        changed["plan"]["rows"][0]["observation_provenance"][
            "bfcl_agentic_observations_sha256"
        ] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_record(changed)
        changed["plan"]["rows"][0]["observation_provenance"] = []
        with self.assertRaisesRegex(ArtifactError, "invalid_case_properties"):
            execute_plan(changed["plan"])
