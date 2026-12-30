"""Gym episode lifecycle, grading, replay and CLI/WSGI integration."""

from __future__ import annotations

import io
import os
import subprocess
import sys
import unittest
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.gym_episode import (
    AGENT_PLAN_SCHEMA,
    AGENT_RECORD_SCHEMA,
    GYM_RECORD_BYTES,
    PLAN_SCHEMA,
    AgentBinding,
    AgentDecision,
    EnvironmentBinding,
    GymEpisodeRunner,
    Transition,
    encode_episode,
    inspect_gym_episode,
    parse_artifact,
)
from open_evals_engine.gym_release import (
    GYM_RELEASE_BYTES,
    compare_gym_release,
    gym_release_plan_fingerprint,
    verify_gym_release,
)
from open_evals_engine.gym_release import (
    REWARD_PLAN_SCHEMA as REWARD_RELEASE_PLAN_SCHEMA,
)
from open_evals_engine.gym_study import (
    STUDY_DEPTH,
    collect_gym_study,
    gym_study_plan_fingerprint,
    run_gym_study,
    schedule_gym_study,
    verify_gym_study,
)
from open_evals_engine.gym_study import REWARD_PLAN_SCHEMA as REWARD_STUDY_PLAN_SCHEMA
from open_evals_engine.worker_api import create_app

FIXTURE_ID = "fixture/move-counter"
PIN = "b" * 64
AGENT_ID = "fixture/counter-policy"
AGENT_PIN = "c" * 64
CANDIDATE_ID = "fixture/candidate"
CANDIDATE_PIN = "d" * 64
REWARD_CANDIDATE_ID = "fixture/reward-candidate"
REWARD_CANDIDATE_PIN = "e" * 64
TOKEN = "test-token-only-not-a-real-credential"
PACKAGE = Path(__file__).resolve().parents[1]


class Counter:
    def __init__(self, task):
        self.task = task

    def reset(self, seed):
        self.value = seed
        return {"value": self.value}

    def step(self, action):
        if type(action) is not int:
            raise ValueError("Needs an integer move")
        self.value += action
        done = self.value == self.task["goal"]
        cutoff = self.value > self.task["goal"]
        return Transition({"value": self.value}, 1.0 if done else -0.25, done, cutoff)

    def assertion_state(self):
        return {"value": self.value, "private_reached": self.value == self.task["goal"]}


@contextmanager
def open_counter(task):
    yield Counter(task)


def counter_oracle(task, seed):
    return [task["goal"] - seed]


ENVIRONMENTS = {
    FIXTURE_ID: EnvironmentBinding(PIN, open_counter, oracle_actions=counter_oracle)
}


def agent_decision(observation, action=1):
    return AgentDecision(
        "fixture",
        "counter",
        f"decision-{observation.step}",
        action,
        {"input_tokens": 4, "output_tokens": 1},
    )


@contextmanager
def open_agent():
    yield agent_decision


@contextmanager
def open_candidate():
    def choose(observation):
        move = 3 if observation.value["value"] == 7 else 2
        return agent_decision(observation, move)

    yield choose


@contextmanager
def open_reward_candidate():
    def choose(observation):
        if observation.step == 0:
            return agent_decision(
                observation, 2 if observation.value["value"] == 7 else 0
            )
        return agent_decision(observation)

    yield choose


AGENTS = {
    AGENT_ID: AgentBinding(AGENT_PIN, "fixture", "counter", open_agent),
    CANDIDATE_ID: AgentBinding(CANDIDATE_PIN, "fixture", "counter", open_candidate),
    REWARD_CANDIDATE_ID: AgentBinding(
        REWARD_CANDIDATE_PIN, "fixture", "counter", open_reward_candidate
    ),
}


def task_plan():
    return {
        "schema": PLAN_SCHEMA,
        "episode_id": "move-forward",
        "row_id": "moves-1",
        "fixture": {"id": FIXTURE_ID, "fingerprint": PIN},
        "task": {"goal": 9},
        "seed": 7,
        "max_steps": 3,
        "gate": {
            "expected_end": "terminated",
            "min_reward": 0.75,
            "state_equals": [{"path": ["private_reached"], "value": True}],
        },
    }


def agent_plan():
    plan = task_plan()
    plan["schema"] = AGENT_PLAN_SCHEMA
    plan["agent"] = {
        "id": AGENT_ID,
        "fingerprint": AGENT_PIN,
        "provider": "fixture",
        "model": "counter",
    }
    plan["gate"]["max_agent_tokens"] = 10
    return plan


def release_request():
    baseline_agent = agent_plan()["agent"]
    candidate_agent = {
        **baseline_agent,
        "id": CANDIDATE_ID,
        "fingerprint": CANDIDATE_PIN,
    }
    runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
    details = None
    for _ in range(29):
        details = {"deeper": details}
    sources = {"baseline": [], "candidate": []}
    for row, seed, goal in (("regression", 8, 9), ("improvement", 7, 10)):
        plan = {
            **agent_plan(),
            "row_id": row,
            "seed": seed,
            "task": {"goal": goal, "private": details},
        }
        for arm, agent in (
            ("baseline", baseline_agent),
            ("candidate", candidate_agent),
        ):
            sources[arm].append(
                runner.run_agent({**plan, "agent": agent, "episode_id": f"{arm}:{row}"})
            )
    return {
        "plan": {
            "schema": "open-evals-gym-release-plan-v1",
            "baseline_agent": baseline_agent,
            "candidate_agent": candidate_agent,
            "absolute_threshold": 50,
            "maximum_regression": 0,
            "cases": [
                {
                    "row_id": before["plan"]["row_id"],
                    "baseline_fingerprint": before["fingerprint"],
                    "candidate_fingerprint": after["fingerprint"],
                }
                for before, after in zip(
                    sources["baseline"], sources["candidate"], strict=True
                )
            ],
        },
        "sources": sources,
    }


def study_plan():
    baseline = agent_plan()
    case = {
        key: baseline[key]
        for key in ("row_id", "fixture", "task", "seed", "max_steps", "gate")
    }
    return {
        "schema": "open-evals-gym-study-plan-v1",
        "baseline_agent": baseline["agent"],
        "candidate_agent": {
            **baseline["agent"],
            "id": CANDIDATE_ID,
            "fingerprint": CANDIDATE_PIN,
        },
        "absolute_threshold": 50,
        "maximum_regression": 0,
        "cases": [
            {**case, "row_id": "regression", "seed": 8, "task": {"goal": 9}},
            {**case, "row_id": "improvement", "seed": 7, "task": {"goal": 10}},
        ],
    }


def reward_study_plan():
    plan = study_plan()
    plan.update(
        schema=REWARD_STUDY_PLAN_SCHEMA,
        absolute_threshold=100,
        reward_policy={"maximum_case_drop": 0.2, "maximum_mean_drop": 0},
    )
    plan["candidate_agent"].update(
        id=REWARD_CANDIDATE_ID, fingerprint=REWARD_CANDIDATE_PIN
    )
    plan["cases"][1]["task"] = {"goal": 9}
    return plan


class GymEpisodeTests(unittest.TestCase):
    def test_fixture_controls_require_an_unsolved_reset_and_a_passing_oracle(self):
        plan = task_plan()
        control = self.runner.qualify_fixture(plan)
        self.assertEqual(control, self.runner.qualify_fixture(agent_plan()))
        self.assertEqual(control["decision"], "pass")
        self.assertEqual(
            control["no_op"], {"reward_passed": False, "state_passed": False}
        )
        self.assertEqual(control["oracle"]["decision"], "pass")
        self.assertNotIn(b"private_reached", encode_episode(control))
        self.assertNotIn(b'"actions"', encode_episode(control))

        solved = {**plan, "seed": 9, "gate": {**plan["gate"], "min_reward": 0}}
        immaterial = self.runner.qualify_fixture(solved)
        self.assertEqual(immaterial["oracle"]["decision"], "pass")
        self.assertEqual(
            immaterial["no_op"], {"reward_passed": True, "state_passed": True}
        )
        self.assertEqual(immaterial["decision"], "fail")

        wrong = GymEpisodeRunner(
            {
                FIXTURE_ID: EnvironmentBinding(
                    PIN, open_counter, oracle_actions=lambda *_: [3]
                ),
            }
        )
        self.assertEqual(wrong.qualify_fixture(plan)["oracle"]["decision"], "fail")
        with self.assertRaisesRegex(ArtifactError, "gym_fixture_oracle_unavailable"):
            GymEpisodeRunner(
                {FIXTURE_ID: EnvironmentBinding(PIN, open_counter)}
            ).qualify_fixture(plan)

    def test_fixture_control_rejects_drift_in_private_reset_state(self):
        opened = []

        class DriftingCounter(Counter):
            def assertion_state(self):
                return {**super().assertion_state(), "external_generation": len(opened)}

        @contextmanager
        def drift(task):
            opened.append(task)
            yield DriftingCounter(task)

        runner = GymEpisodeRunner(
            {
                FIXTURE_ID: EnvironmentBinding(
                    PIN, drift, oracle_actions=counter_oracle
                ),
            }
        )
        with self.assertRaisesRegex(ArtifactError, "gym_fixture_reset_mismatch"):
            runner.qualify_fixture(task_plan())

    def test_controlled_gym_study_schedules_pinned_jobs_and_replays_controls(self):
        plan = reward_study_plan()
        plan["reward_policy"]["maximum_case_drop"] = 0.3
        original = {
            case["row_id"]: self.runner.qualify_fixture(
                {
                    **case,
                    "schema": AGENT_PLAN_SCHEMA,
                    "episode_id": f"qualify/{case['row_id']}",
                    "agent": plan["baseline_agent"],
                }
            )
            for case in plan["cases"]
        }
        plan["fixture_controls"] = {
            row: {key: result[key] for key in ("fingerprint", "reset_fingerprint")}
            for row, result in original.items()
        }
        pin = gym_study_plan_fingerprint(plan)["plan_fingerprint"]
        request = {"plan": plan, "expected_plan_fingerprint": pin}
        worker = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        schedule = schedule_gym_study({**request, "retained": []}, self.runner)
        self.assertEqual(schedule["fixture_controls"], original)
        self.assertEqual(len(schedule["pending"]), 4)
        jobs = [job["plan"] for job in schedule["pending"]]
        for job in jobs:
            self.assertEqual(
                job["fixture_reset_fingerprint"],
                original[job["row_id"]]["reset_fingerprint"],
            )
            self.assertNotIn("oracle", job)
        collected = [worker.run_agent(job) for job in jobs]
        receipts = [
            {"record": item, "expected_fingerprint": item["fingerprint"]}
            for item in collected
        ]
        record = collect_gym_study({**request, "retained": receipts}, self.runner)
        self.assertEqual(record, run_gym_study(request, worker))
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["fixture_controls"], original)
        self.assertTrue(
            verify_gym_study(
                {"record": record, "expected_plan_fingerprint": pin}, self.runner
            )["verified"]
        )

        tampered = deepcopy(record)
        tampered["fixture_controls"]["regression"]["no_op"]["reward_passed"] = True
        del tampered["fingerprint"]
        tampered["fingerprint"] = sha256(
            encode_episode(tampered, max_depth=STUDY_DEPTH)
        ).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "gym_study_replay_mismatch"):
            verify_gym_study(
                {"record": tampered, "expected_plan_fingerprint": pin}, self.runner
            )

        for key in ("fingerprint", "reset_fingerprint"):
            stale = deepcopy(plan)
            stale["fixture_controls"]["improvement"][key] = "0" * 64
            bad = {
                "plan": stale,
                "expected_plan_fingerprint": gym_study_plan_fingerprint(stale)[
                    "plan_fingerprint"
                ],
            }
            with patch.object(worker, "run_agent") as dispatch:
                with self.assertRaisesRegex(
                    ArtifactError, "gym_study_fixture_control_pin_mismatch"
                ):
                    run_gym_study(bad, worker)
                dispatch.assert_not_called()
        with self.assertRaisesRegex(ArtifactError, "gym_fixture_reset_mismatch"):
            worker.run_agent({**jobs[0], "fixture_reset_fingerprint": "0" * 64})

    def test_wide_evidence_requires_an_explicit_plan_and_fixture_limit(self):
        class LongCounter(Counter):
            def reset(self, seed):
                return {**super().reset(seed), "context": "r" * 12000}

            def step(self, action):
                result = super().step(action)
                return Transition(
                    {**result.observation, "context": "o" * 12000},
                    result.reward,
                    result.terminated,
                    result.truncated,
                )

            def assertion_state(self):
                return {**super().assertion_state(), "context": "a" * 14000}

        opened = []

        @contextmanager
        def open_large(task):
            opened.append(True)
            yield LongCounter(task)

        plan = task_plan()
        config = {
            FIXTURE_ID: EnvironmentBinding(
                PIN, open_large, max_evidence_value_bytes=16000
            )
        }
        runner = GymEpisodeRunner(config)
        with self.assertRaisesRegex(ArtifactError, "artifact_too_large"):
            runner.run_actions({"plan": plan, "actions": [1, 1]})
        expanded = {**plan, "max_evidence_value_bytes": 16000}
        record = runner.run_actions({"plan": expanded, "actions": [1, 1]})
        self.assertEqual(len(record["steps"][0]["observation"]["context"]), 12000)
        self.assertEqual(len(record["final_state"]["context"]), 14000)
        self.assertTrue(runner.verify(record)["verified"])
        self.assertEqual(
            inspect_gym_episode(
                {"record": record, "expected_fingerprint": record["fingerprint"]}
            )["decision"],
            "pass",
        )
        previous = len(opened)
        with self.assertRaisesRegex(
            ArtifactError, "fixture_evidence_value_limit_mismatch"
        ):
            runner.run_actions(
                {
                    "plan": {**expanded, "max_evidence_value_bytes": 16001},
                    "actions": [1, 1],
                }
            )
        self.assertEqual(len(opened), previous)

    def setUp(self):
        self.runner = GymEpisodeRunner(ENVIRONMENTS)

    def test_policy_observes_public_state_and_copy_survives_policy_mutation(self):
        observed = []

        def policy(observation):
            observed.append(deepcopy(observation))
            observation.value["value"] = 99
            return 1

        record = self.runner.run_task(task_plan(), policy)
        self.assertEqual(
            [item.value for item in observed], [{"value": 7}, {"value": 8}]
        )
        self.assertEqual([item.previous_reward for item in observed], [None, -0.25])
        self.assertEqual(record["opening"], {"value": 7})
        self.assertEqual(record["steps"][0]["observation"], {"value": 8})
        self.assertEqual(record["total_reward"], 0.75)
        self.assertEqual(record["end"], "terminated")
        self.assertEqual(record["decision"], "pass")
        wire = encode_episode(record)
        self.assertIn(b'"reward":1.0', wire)
        self.assertTrue(
            self.runner.verify(parse_artifact(wire, GYM_RECORD_BYTES))["verified"]
        )

    def test_failures_and_ending_reasons_stay_distinct(self):
        truncated = self.runner.run_actions({"plan": task_plan(), "actions": [3]})
        limited = self.runner.run_actions({"plan": task_plan(), "actions": [0, 0, 0]})
        self.assertEqual(truncated["end"], "environment_truncated")
        self.assertEqual(limited["end"], "step_limit")
        self.assertEqual({item["decision"] for item in (truncated, limited)}, {"fail"})
        self.assertTrue(self.runner.verify(truncated)["verified"])

        wrong_type = task_plan()
        wrong_type["gate"]["state_equals"][0]["value"] = 1
        record = self.runner.run_actions({"plan": wrong_type, "actions": [1, 1]})
        self.assertFalse(record["checks"]["state_equals"][0]["passed"])
        self.assertEqual(record["decision"], "fail")
        for actions, code in (
            ([1], "gym_actions_exhausted"),
            ([1, 1, 0], "gym_actions_after_end"),
        ):
            with self.assertRaisesRegex(ArtifactError, code):
                self.runner.run_actions({"plan": task_plan(), "actions": actions})

    def test_bad_pin_is_rejected_before_setup_and_teardown_runs_after_errors(self):
        lifecycle = []

        @contextmanager
        def tracked(task):
            lifecycle.append("setup")
            try:
                yield Counter(task)
            finally:
                lifecycle.append("cleanup")

        runner = GymEpisodeRunner({FIXTURE_ID: EnvironmentBinding(PIN, tracked)})
        wrong_pin = task_plan()
        wrong_pin["fixture"]["fingerprint"] = "a" * 64
        with self.assertRaisesRegex(ArtifactError, "gym_fixture_pin_mismatch"):
            runner.run_task(wrong_pin, lambda _observation: 1)
        self.assertEqual(lifecycle, [])
        with self.assertRaisesRegex(ArtifactError, "gym_action_rejected"):
            runner.run_task(task_plan(), lambda _observation: True)
        self.assertEqual(lifecycle, ["setup", "cleanup"])

        def bad_policy(_observation):
            raise RuntimeError("policy interrupted")

        with self.assertRaisesRegex(RuntimeError, "policy interrupted"):
            runner.run_task(task_plan(), bad_policy)
        self.assertEqual(lifecycle, ["setup", "cleanup", "setup", "cleanup"])
        runner.run_task(task_plan(), lambda _observation: 1)
        self.assertEqual(lifecycle, ["setup", "cleanup"] * 3)

    def test_replay_recomputes_even_when_tampered_record_is_rehashed(self):
        record = self.runner.run_actions({"plan": task_plan(), "actions": [1, 1]})
        for change in (
            lambda edited: edited["steps"][1].update(reward=1),
            lambda edited: edited["steps"][1]["observation"].update(value=99),
            lambda edited: edited["final_state"].update(private_reached=False),
            lambda edited: edited["checks"].update(reward=False),
        ):
            edited = deepcopy(record)
            change(edited)
            del edited["fingerprint"]
            edited["fingerprint"] = sha256(encode_episode(edited)).hexdigest()
            with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
                self.runner.verify(edited)

    def test_inspection_checks_the_pinned_record_without_fixture_replay(self):
        record = self.runner.run_actions({"plan": task_plan(), "actions": [1, 1]})
        expected = record["fingerprint"]
        self.assertEqual(
            inspect_gym_episode({"record": record, "expected_fingerprint": expected}),
            {
                "scope": "archived_evidence",
                "fingerprint": expected,
                "plan_fingerprint": record["plan_fingerprint"],
                "decision": "pass",
                "end": "terminated",
                "steps": 2,
                "total_reward": 0.75,
            },
        )
        edited = deepcopy(record)
        edited["steps"][0]["observation"]["value"] = 99
        with self.assertRaisesRegex(ArtifactError, "gym_episode_evidence_mismatch"):
            inspect_gym_episode({"record": edited, "expected_fingerprint": expected})
        del edited["fingerprint"]
        edited["fingerprint"] = sha256(encode_episode(edited)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "gym_episode_pin_mismatch"):
            inspect_gym_episode({"record": edited, "expected_fingerprint": expected})

    def test_inspection_rejects_impossible_evidence_even_with_a_matching_pin(self):
        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        original = runner.run_agent(agent_plan())
        self.assertEqual(
            inspect_gym_episode(
                {"record": original, "expected_fingerprint": original["fingerprint"]}
            )["total_agent_tokens"],
            10,
        )
        for change, error in (
            (
                lambda edited: edited.update(decision="fail"),
                "gym_episode_evidence_mismatch",
            ),
            (
                lambda edited: edited.update(total_agent_tokens=1),
                "gym_episode_evidence_mismatch",
            ),
            (
                lambda edited: edited["steps"][0].update(terminated=True),
                "gym_actions_after_end",
            ),
            (lambda edited: edited["steps"].pop(), "gym_actions_exhausted"),
            (
                lambda edited: edited["steps"][1]["agent_receipt"].update(
                    request_id="decision-0"
                ),
                "invalid_gym_agent_receipt",
            ),
        ):
            with self.subTest(error=error):
                record = deepcopy(original)
                del record["fingerprint"]
                change(record)
                fingerprint = sha256(encode_episode(record)).hexdigest()
                record["fingerprint"] = fingerprint
                with self.assertRaisesRegex(ArtifactError, error):
                    inspect_gym_episode(
                        {"record": record, "expected_fingerprint": fingerprint}
                    )

    def test_registered_agent_is_pinned_retains_receipts_and_replays_without_agent(
        self,
    ):
        observed = []

        @contextmanager
        def tracked():
            observed.append("setup")

            def choose(observation):
                observed.append(
                    (
                        observation.step,
                        dict(observation.value),
                        observation.previous_reward,
                    )
                )
                observation.value["value"] = 100
                return agent_decision(observation)

            try:
                yield choose
            finally:
                observed.append("cleanup")

        runner = GymEpisodeRunner(
            ENVIRONMENTS,
            agents={AGENT_ID: AgentBinding(AGENT_PIN, "fixture", "counter", tracked)},
        )
        plan = agent_plan()
        wrong_pin = deepcopy(plan)
        wrong_pin["agent"]["fingerprint"] = "d" * 64
        with self.assertRaisesRegex(ArtifactError, "gym_agent_pin_mismatch"):
            runner.run_agent(wrong_pin)
        self.assertEqual(observed, [])
        record = runner.run_agent(plan)
        self.assertEqual(
            observed,
            ["setup", (0, {"value": 7}, None), (1, {"value": 8}, -0.25), "cleanup"],
        )
        self.assertEqual(record["schema"], AGENT_RECORD_SCHEMA)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["total_agent_tokens"], 10)
        self.assertEqual(
            [step["agent_receipt"]["request_id"] for step in record["steps"]],
            ["decision-0", "decision-1"],
        )
        self.assertTrue(self.runner.verify(record)["verified"])
        tight_plan = agent_plan()
        tight_plan["gate"]["max_agent_tokens"] = 9
        limited = runner.run_agent(tight_plan)
        self.assertFalse(limited["checks"]["agent_tokens"])
        self.assertEqual(self.runner.verify(limited)["decision"], "fail")
        edited = deepcopy(record)
        edited["steps"][0]["agent_receipt"]["usage"]["input_tokens"] += 1
        del edited["fingerprint"]
        edited["fingerprint"] = sha256(encode_episode(edited)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
            self.runner.verify(edited)

    def test_agent_budget_stops_at_the_settled_turn_boundary(self):
        calls = []
        unmetered_step = None

        @contextmanager
        def policy():
            calls.append("open")

            def choose(observation):
                calls.append(observation.step)
                decision = agent_decision(observation)
                if observation.step == unmetered_step:
                    return AgentDecision(
                        decision.provider,
                        decision.model,
                        decision.request_id,
                        decision.action,
                    )
                return decision

            yield choose

        binding = AgentBinding(AGENT_PIN, "fixture", "counter", policy)
        runner = GymEpisodeRunner(ENVIRONMENTS, agents={AGENT_ID: binding})
        for cap, unmetered_step, end, used, expected_calls, verdict in (
            (0, None, "token_budget_exhausted", 0, [], "fail"),
            (5, None, "token_budget_exhausted", 5, ["open", 0], "fail"),
            (9, None, "token_budget_exhausted", 10, ["open", 0, 1], "fail"),
            (10, None, "terminated", 10, ["open", 0, 1], "pass"),
            (
                20,
                0,
                "token_usage_unavailable",
                None,
                ["open", 0],
                "infrastructure_error",
            ),
            (
                20,
                1,
                "token_usage_unavailable",
                None,
                ["open", 0, 1],
                "infrastructure_error",
            ),
        ):
            with self.subTest(cap=cap, unmetered_step=unmetered_step):
                calls.clear()
                plan = {**agent_plan(), "stop_policy": {"max_agent_tokens": cap}}
                record = runner.run_agent(plan)
                self.assertEqual(calls, expected_calls)
                self.assertEqual(record["end"], end)
                self.assertEqual(record["decision"], verdict)
                self.assertEqual(record["total_agent_tokens"], used)
                inspected = inspect_gym_episode(
                    {"record": record, "expected_fingerprint": record["fingerprint"]}
                )
                self.assertEqual(inspected["end"], end)
                self.assertEqual(self.runner.verify(record)["decision"], verdict)
        unmetered_step = None
        final = {**agent_plan(), "max_steps": 1, "stop_policy": {"max_agent_tokens": 5}}
        self.assertEqual(runner.run_agent(final)["end"], "step_limit")
        calls.clear()
        for stop in (
            {},
            {"max_agent_tokens": True},
            {"max_agent_tokens": -1},
            {"max_agent_tokens": 2**53},
        ):
            with self.assertRaises(ArtifactError):
                runner.run_agent({**agent_plan(), "stop_policy": stop})
        self.assertEqual(calls, [])
        original = runner.run_agent(agent_plan())
        forged = {k: v for k, v in original.items() if k != "fingerprint"}
        forged["plan"]["stop_policy"] = {"max_agent_tokens": 5}
        forged["fingerprint"] = sha256(encode_episode(forged)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "gym_actions_after_end"):
            inspect_gym_episode(
                {"record": forged, "expected_fingerprint": forged["fingerprint"]}
            )
        with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
            self.runner.verify(forged)

    def test_agent_failed_attempts_keep_completed_steps_and_are_graded_separately(self):
        for mode, end, decision, reason in (
            ("invalid_action", "action_rejected", "fail", "action_rejected"),
            ("outage", "agent_unavailable", "infrastructure_error", "invocation_error"),
            (
                "first_turn_outage",
                "agent_unavailable",
                "infrastructure_error",
                "invocation_error",
            ),
            (
                "duplicate",
                "agent_unavailable",
                "infrastructure_error",
                "invalid_receipt",
            ),
            ("missing_usage", "terminated", "fail", None),
        ):

            def choose(observation, mode=mode):
                if mode == "first_turn_outage":
                    raise RuntimeError("private failure details")
                if observation.step == 0:
                    return agent_decision(observation)
                if mode == "outage":
                    raise RuntimeError("private failure details")
                if mode == "invalid_action":
                    return agent_decision(observation, True)
                request = "decision-0" if mode == "duplicate" else "decision-1"
                return AgentDecision("fixture", "counter", request, 1)

            @contextmanager
            def open_fixture_policy():
                yield choose

            runner = GymEpisodeRunner(
                ENVIRONMENTS,
                agents={
                    AGENT_ID: AgentBinding(
                        AGENT_PIN, "fixture", "counter", open_fixture_policy
                    ),
                },
            )
            record = runner.run_agent(agent_plan())
            self.assertEqual((record["end"], record["decision"]), (end, decision))
            completed = 0 if mode == "first_turn_outage" else 1 if reason else 2
            self.assertEqual(len(record["steps"]), completed)
            if reason:
                failure = record["agent_failure"]
                self.assertEqual(
                    (failure["step"], failure["reason"]), (completed, reason)
                )
                if reason == "action_rejected":
                    self.assertEqual(
                        failure["agent_receipt"]["request_id"], "decision-1"
                    )
                    self.assertEqual(record["total_agent_tokens"], 10)
            else:
                self.assertIsNone(record["total_agent_tokens"])
                self.assertFalse(record["checks"]["agent_tokens"])
            self.assertNotIn(b"private failure details", encode_episode(record))
            self.assertEqual(self.runner.verify(record)["decision"], decision)
            inspected = inspect_gym_episode(
                {"record": record, "expected_fingerprint": record["fingerprint"]}
            )
            self.assertEqual((inspected["end"], inspected["decision"]), (end, decision))
            self.assertEqual(
                inspected["total_agent_tokens"], record["total_agent_tokens"]
            )

    def test_release_compares_equal_pass_rates_and_verifies_exact_original_episodes(
        self,
    ):
        request = release_request()
        plan = request["plan"]
        pin = gym_release_plan_fingerprint(plan)["plan_fingerprint"]
        compared = compare_gym_release(request, self.runner)
        self.assertEqual(compared["decision"], "fail")
        self.assertEqual(compared["plan_fingerprint"], pin)
        report = compared["report"]
        self.assertEqual(
            (
                report["baseline_pass_rate"],
                report["candidate_pass_rate"],
                report["delta"],
            ),
            (50, 50, 0),
        )
        self.assertEqual(report["reasons"], ["required_check_regression"])
        self.assertEqual(
            report["cases"][0]["required_regressions"],
            [
                {"check": "end"},
                {"check": "reward"},
                {"check": "state_equals", "assertion_index": 0},
            ],
        )
        self.assertEqual(report["cases"][1]["required_regressions"], [])
        self.assertNotIn(b'"private_reached"', encode_episode(compared))
        self.assertNotIn(b'"decision-0"', encode_episode(compared))
        request["sources"]["candidate"].reverse()
        envelope = {
            "record": compared,
            "sources": request["sources"],
            "expected_plan_fingerprint": pin,
        }
        self.assertEqual(
            verify_gym_release(envelope, self.runner),
            {
                "verified": True,
                "fingerprint": compared["fingerprint"],
                "plan_fingerprint": pin,
                "decision": "fail",
            },
        )
        with self.assertRaisesRegex(ArtifactError, "gym_release_plan_pin_mismatch"):
            verify_gym_release(
                {**envelope, "expected_plan_fingerprint": "0" * 64}, self.runner
            )
        with self.assertRaisesRegex(ArtifactError, "gym_release_replay_mismatch"):
            verify_gym_release(
                {**envelope, "record": {**compared, "decision": "pass"}}, self.runner
            )

        for index, expected in [
            (
                0,
                [
                    "absolute_threshold_failed",
                    "maximum_regression_exceeded",
                    "required_check_regression",
                ],
            ),
            (1, []),
        ]:
            subset = release_request()
            subset["plan"]["cases"] = subset["plan"]["cases"][index : index + 1]
            subset["sources"] = {
                arm: [records[index]] for arm, records in subset["sources"].items()
            }
            self.assertEqual(
                compare_gym_release(subset, self.runner)["report"]["reasons"], expected
            )

    def test_release_refuses_incomparable_unscored_and_altered_evidence(self):
        request = release_request()
        candidate = request["sources"]["candidate"][0]
        candidate_plan = candidate["plan"]
        agent = candidate_plan["agent"]
        runner = GymEpisodeRunner(
            ENVIRONMENTS,
            agents={
                agent["id"]: AgentBinding(
                    agent["fingerprint"], "fixture", "counter", open_candidate
                ),
            },
        )
        changed_seed = runner.run_agent({**candidate_plan, "seed": 6})
        changed_gate = runner.run_agent(
            {
                **candidate_plan,
                "gate": {**candidate_plan["gate"], "min_reward": 0},
            }
        )

        @contextmanager
        def outage():
            def choose(_observation):
                raise RuntimeError("Synthetic provider outage")

            yield choose

        failing_runner = GymEpisodeRunner(
            ENVIRONMENTS,
            agents={
                agent["id"]: AgentBinding(
                    agent["fingerprint"], "fixture", "counter", outage
                ),
            },
        )
        incomplete = failing_runner.run_agent(candidate_plan)
        edited = {**candidate, "total_reward": 1}
        del edited["fingerprint"]
        edited["fingerprint"] = sha256(encode_episode(edited)).hexdigest()
        for replacement, error in [
            (changed_seed, "gym_release_case_instrument_mismatch"),
            (changed_gate, "gym_release_case_instrument_mismatch"),
            (incomplete, "gym_release_episode_incomplete"),
            (edited, "gym_record_replay_mismatch"),
        ]:
            with self.subTest(error=error):
                test = deepcopy(request)
                test["sources"]["candidate"][0] = replacement
                test["plan"]["cases"][0]["candidate_fingerprint"] = replacement[
                    "fingerprint"
                ]
                with self.assertRaisesRegex(ArtifactError, error):
                    compare_gym_release(test, self.runner)
        request["sources"]["candidate"][0] = changed_seed
        with self.assertRaisesRegex(ArtifactError, "gym_release_episode_pin_mismatch"):
            compare_gym_release(request, self.runner)
        request["sources"]["candidate"].pop(0)
        with self.assertRaisesRegex(ArtifactError, "gym_release_coverage_mismatch"):
            compare_gym_release(request, self.runner)

    def test_reward_regression_blocks_a_paired_study_at_equal_pass_rates_and_mean(self):
        worker = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        plan = reward_study_plan()
        pin = gym_study_plan_fingerprint(plan)["plan_fingerprint"]
        request = {"plan": plan, "expected_plan_fingerprint": pin}
        study = run_gym_study(request, worker)
        comparison = study["comparison"]
        report = comparison["report"]
        self.assertEqual(study["schema"], "open-evals-gym-study-record-v2")
        self.assertEqual(comparison["schema"], "open-evals-gym-release-comparison-v2")
        self.assertEqual(study["decision"], "fail")
        self.assertEqual(report["candidate_pass_rate"], 100)
        self.assertEqual(report["baseline_pass_rate"], 100)
        self.assertEqual(report["reasons"], ["maximum_case_reward_drop_exceeded"])
        self.assertEqual(
            report["reward"],
            {
                "baseline_mean": 0.875,
                "candidate_mean": 0.875,
                "mean_delta": 0.0,
                "case_regressions": [{"row_id": "regression", "reward_delta": -0.25}],
            },
        )
        self.assertTrue(
            verify_gym_study(
                {"record": study, "expected_plan_fingerprint": pin}, self.runner
            )["verified"]
        )
        retained = [
            {"record": record, "expected_fingerprint": record["fingerprint"]}
            for arm in ("candidate", "baseline")
            for record in reversed(study["sources"][arm])
        ]
        settled = {**request, "retained": retained}
        self.assertFalse(schedule_gym_study(settled, self.runner)["pending"])
        self.assertEqual(collect_gym_study(settled, self.runner), study)
        legacy = {
            key: value
            for key, value in comparison["plan"].items()
            if key != "reward_policy"
        }
        legacy["schema"] = "open-evals-gym-release-plan-v1"
        self.assertEqual(
            compare_gym_release(
                {"plan": legacy, "sources": study["sources"]}, self.runner
            )["decision"],
            "pass",
        )

    def test_reward_mean_limit_and_replay_reject_edited_sources_or_limits(self):
        plan = reward_study_plan()
        pin = gym_study_plan_fingerprint(plan)["plan_fingerprint"]
        study = run_gym_study(
            {"plan": plan, "expected_plan_fingerprint": pin},
            GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS),
        )
        comparison_plan = deepcopy(study["comparison"]["plan"])
        self.assertEqual(comparison_plan["schema"], REWARD_RELEASE_PLAN_SCHEMA)
        comparison_plan["reward_policy"]["maximum_case_drop"] = 0.25
        self.assertEqual(
            compare_gym_release(
                {"plan": comparison_plan, "sources": study["sources"]}, self.runner
            )["decision"],
            "pass",
        )
        comparison_plan["cases"] = comparison_plan["cases"][:1]
        sources = {arm: values[:1] for arm, values in study["sources"].items()}
        result = compare_gym_release(
            {"plan": comparison_plan, "sources": sources}, self.runner
        )
        self.assertEqual(
            result["report"]["reasons"], ["maximum_mean_reward_drop_exceeded"]
        )
        self.assertEqual(result["report"]["reward"]["mean_delta"], -0.25)
        self.assertEqual(result["report"]["reward"]["case_regressions"], [])
        verification = {
            "record": result,
            "sources": sources,
            "expected_plan_fingerprint": result["plan_fingerprint"],
        }
        self.assertTrue(verify_gym_release(verification, self.runner)["verified"])
        edited = deepcopy(result)
        edited["report"]["reward"]["mean_delta"] = 0
        edited.pop("fingerprint")
        edited["fingerprint"] = sha256(encode_episode(edited)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "gym_release_replay_mismatch"):
            verify_gym_release({**verification, "record": edited}, self.runner)
        comparison_plan["reward_policy"]["maximum_mean_drop"] = 0.25
        self.assertEqual(
            compare_gym_release(
                {"plan": comparison_plan, "sources": sources}, self.runner
            )["decision"],
            "pass",
        )
        for bad in (-0.01, True, 10**15):
            with (
                self.subTest(bad=bad),
                self.assertRaisesRegex(ArtifactError, "invalid_gym_reward_limit"),
            ):
                invalid = {
                    **plan,
                    "reward_policy": {
                        **plan["reward_policy"],
                        "maximum_mean_drop": bad,
                    },
                }
                gym_study_plan_fingerprint(invalid)

    def test_study_freezes_policy_pairs_and_keeps_unavailable_evidence(self):
        plan = study_plan()
        pin = gym_study_plan_fingerprint(plan)["plan_fingerprint"]
        request = {"plan": plan, "expected_plan_fingerprint": pin}
        opens = []

        def track(name, open_policy):
            @contextmanager
            def tracked():
                opens.append(name)
                with open_policy() as policy:
                    yield policy

            return AgentBinding(AGENTS[name].fingerprint, "fixture", "counter", tracked)

        agents = {name: track(name, binding.open) for name, binding in AGENTS.items()}
        runner = GymEpisodeRunner(ENVIRONMENTS, agents=agents)
        bad = deepcopy(plan)
        bad["cases"][-1]["fixture"]["fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "gym_study_plan_pin_mismatch"):
            run_gym_study({**request, "plan": bad}, runner)
        with self.assertRaisesRegex(ArtifactError, "gym_fixture_pin_mismatch"):
            run_gym_study(
                {
                    "plan": bad,
                    "expected_plan_fingerprint": gym_study_plan_fingerprint(bad)[
                        "plan_fingerprint"
                    ],
                },
                runner,
            )
        self.assertEqual(opens, [])

        record = run_gym_study(request, runner)
        self.assertEqual(opens, [AGENT_ID, CANDIDATE_ID, CANDIDATE_ID, AGENT_ID])
        self.assertEqual(record["decision"], "fail")
        self.assertEqual(
            record["comparison"]["report"]["reasons"], ["required_check_regression"]
        )
        verify = {"record": record, "expected_plan_fingerprint": pin}
        self.assertEqual(
            verify_gym_study(verify, self.runner)["fingerprint"], record["fingerprint"]
        )
        edited = deepcopy(record)
        edited["sources"]["candidate"].reverse()
        with self.assertRaisesRegex(ArtifactError, "gym_study_episode_plan_mismatch"):
            verify_gym_study({**verify, "record": edited}, self.runner)

        @contextmanager
        def open_unavailable():
            def fail(_observation):
                raise RuntimeError("Unavailable test policy")

            yield fail

        agents[CANDIDATE_ID] = track(CANDIDATE_ID, open_unavailable)
        incomplete = run_gym_study(
            request, GymEpisodeRunner(ENVIRONMENTS, agents=agents)
        )
        self.assertEqual(incomplete["decision"], "inconclusive")
        self.assertIsNone(incomplete["comparison"])
        self.assertEqual(
            incomplete["unavailable_episodes"],
            [
                {"row_id": row, "arm": "candidate"}
                for row in ("regression", "improvement")
            ],
        )
        self.assertEqual(
            verify_gym_study({**verify, "record": incomplete}, self.runner)["decision"],
            "inconclusive",
        )

    def test_study_resume_reuses_pinned_episodes_and_collects_in_canonical_order(self):
        plan = study_plan()
        request = {
            "plan": plan,
            "expected_plan_fingerprint": gym_study_plan_fingerprint(plan)[
                "plan_fingerprint"
            ],
            "retained": [],
        }
        pending = schedule_gym_study(request, self.runner)["pending"]
        self.assertEqual(
            [job["arm"] for job in pending],
            ["baseline", "candidate", "candidate", "baseline"],
        )
        self.assertEqual(len({job["plan"]["episode_id"] for job in pending}), 4)
        worker = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)

        def independently_run(job):
            record = worker.run_agent(job["plan"])
            return {"record": record, "expected_fingerprint": record["fingerprint"]}

        first = independently_run(pending[0])
        partial = {**request, "retained": [first]}
        resumed = schedule_gym_study(partial, self.runner)
        self.assertEqual(resumed["pending"], pending[1:])
        self.assertEqual(
            resumed["completed"][0]["fingerprint"], first["expected_fingerprint"]
        )
        with self.assertRaisesRegex(
            ArtifactError, "gym_study_episode_coverage_mismatch"
        ):
            collect_gym_study(partial, self.runner)
        with self.assertRaisesRegex(
            ArtifactError, "unknown_or_duplicate_gym_study_episode"
        ):
            schedule_gym_study({**request, "retained": [first, first]}, self.runner)
        with self.assertRaisesRegex(ArtifactError, "gym_study_episode_pin_mismatch"):
            schedule_gym_study(
                {**request, "retained": [{**first, "expected_fingerprint": "0" * 64}]},
                self.runner,
            )
        altered = deepcopy(first)
        altered["record"]["steps"][0]["reward"] = 100
        with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
            schedule_gym_study({**request, "retained": [altered]}, self.runner)
        old_seed = independently_run(
            {**pending[0], "plan": {**pending[0]["plan"], "seed": 7}}
        )
        with self.assertRaisesRegex(ArtifactError, "gym_study_episode_plan_mismatch"):
            schedule_gym_study({**request, "retained": [old_seed]}, self.runner)

        settled = {
            **request,
            "retained": [first, *map(independently_run, reversed(resumed["pending"]))],
        }
        result = collect_gym_study(settled, self.runner)
        original = run_gym_study(
            {key: value for key, value in request.items() if key != "retained"}, worker
        )
        self.assertEqual(
            encode_episode(result, max_depth=STUDY_DEPTH),
            encode_episode(original, max_depth=STUDY_DEPTH),
        )
        self.assertFalse(schedule_gym_study(settled, self.runner)["pending"])

    def test_study_resume_reuses_budget_stops_and_compares_the_same_limits(self):
        plan = study_plan()
        for case in plan["cases"]:
            case["stop_policy"] = {"max_agent_tokens": 5}
        pin = gym_study_plan_fingerprint(plan)["plan_fingerprint"]
        request = {"plan": plan, "expected_plan_fingerprint": pin}
        scheduled = schedule_gym_study({**request, "retained": []}, self.runner)
        worker = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        retained = []
        for job in scheduled["pending"]:
            self.assertEqual(job["plan"]["stop_policy"], {"max_agent_tokens": 5})
            record = worker.run_agent(job["plan"])
            retained.append(
                {"record": record, "expected_fingerprint": record["fingerprint"]}
            )
        stopped = next(
            item
            for item in retained
            if item["record"]["end"] == "token_budget_exhausted"
        )
        resumed = schedule_gym_study({**request, "retained": [stopped]}, self.runner)
        self.assertEqual(len(resumed["pending"]), 3)
        collected = collect_gym_study({**request, "retained": retained}, self.runner)
        self.assertEqual(collected, run_gym_study(request, worker))
        self.assertTrue(
            verify_gym_study(
                {"record": collected, "expected_plan_fingerprint": pin}, self.runner
            )["verified"]
        )

    def test_cli_and_worker_reuse_the_deployer_selected_registry(self):
        config = {
            "PYTHONPATH": os.pathsep.join(
                (str(PACKAGE / "src"), str(PACKAGE / "tests"))
            )
        }
        args = [sys.executable, "-P", "-B", "-m", "open_evals_engine"]
        body = encode_episode({"plan": task_plan(), "actions": [1, 1]})
        result = subprocess.run(
            [*args, "gym-run", "-", "--gym-registry", "test_gym_episode"],
            input=body,
            capture_output=True,
            env=config,
            timeout=5,
            check=True,
        )
        replay = subprocess.run(
            [*args, "gym-verify", "-", "--gym-registry", "test_gym_episode"],
            input=result.stdout,
            capture_output=True,
            env=config,
            timeout=5,
            check=True,
        )
        self.assertTrue(parse_artifact(replay.stdout, 1000)["verified"])
        record = parse_artifact(result.stdout, GYM_RECORD_BYTES)
        inspect_body = encode_episode(
            {"record": record, "expected_fingerprint": record["fingerprint"]}
        )
        inspection = subprocess.run(
            [*args, "gym-inspect", "-"],
            input=inspect_body,
            capture_output=True,
            env={"PYTHONPATH": str(PACKAGE / "src")},
            timeout=5,
            check=True,
        )
        self.assertEqual(
            parse_artifact(inspection.stdout, 1000)["scope"], "archived_evidence"
        )

        with patch.dict(os.environ, config):
            app = create_app(TOKEN, gym_registry="test_gym_episode")
            agent_app = create_app(
                TOKEN,
                gym_registry="test_gym_episode",
                gym_agent_registry="test_gym_episode",
            )
            defaults = create_app(TOKEN)

        def post(app, path, raw, token=TOKEN):
            response = []
            env = {
                "PATH_INFO": path,
                "REQUEST_METHOD": "POST",
                "CONTENT_TYPE": "application/json",
                "CONTENT_LENGTH": str(len(raw)),
                "HTTP_AUTHORIZATION": f"Bearer {token}",
                "wsgi.input": io.BytesIO(raw),
            }
            payload = b"".join(
                app(env, lambda status, _headers: response.append(status))
            )
            return response[0], payload

        run_path = "/v1/gym/episodes"
        qualification_path = "/v1/gym/fixtures/qualify"
        self.assertEqual(
            post(defaults, qualification_path, encode_episode(task_plan()))[0],
            "404 Not Found",
        )
        for expected in (0, 3):
            qualification_plan = task_plan()
            if expected == 3:
                qualification_plan["seed"] = 9
                qualification_plan["gate"]["min_reward"] = 0
            qualification_wire = encode_episode(qualification_plan)
            qualification = subprocess.run(
                [
                    *args,
                    "gym-fixture-qualify",
                    "-",
                    "--gym-registry",
                    "test_gym_episode",
                ],
                input=qualification_wire,
                capture_output=True,
                env=config,
                timeout=10,
            )
            self.assertEqual(qualification.returncode, expected, qualification.stderr)
            self.assertEqual(
                post(app, qualification_path, qualification_wire),
                ("200 OK", qualification.stdout),
            )
        self.assertEqual(
            post(app, qualification_path, qualification_wire, "wrong-token")[0],
            "401 Unauthorized",
        )
        self.assertEqual(post(defaults, run_path, body)[0], "404 Not Found")
        inspect_path = f"{run_path}/inspect"
        self.assertEqual(
            post(defaults, inspect_path, inspect_body), ("200 OK", inspection.stdout)
        )
        self.assertEqual(
            post(defaults, inspect_path, inspect_body, "wrong-token")[0],
            "401 Unauthorized",
        )
        wrong_pin = encode_episode({"record": record, "expected_fingerprint": "0" * 64})
        self.assertEqual(
            post(defaults, inspect_path, wrong_pin)[0], "422 Unprocessable Content"
        )
        self.assertEqual(
            post(app, run_path, body, "wrong-token")[0], "401 Unauthorized"
        )
        self.assertEqual(post(app, run_path, body), ("200 OK", result.stdout))
        self.assertEqual(
            post(app, f"{run_path}/verify", result.stdout), ("200 OK", replay.stdout)
        )
        altered = encode_episode(
            {"plan": task_plan(), "actions": [1, 1], "module": "untrusted"}
        )
        self.assertEqual(post(app, run_path, altered)[0], "422 Unprocessable Content")
        failing = encode_episode({"plan": task_plan(), "actions": [3]})
        status, failed_record = post(app, run_path, failing)
        self.assertEqual(status, "200 OK")
        self.assertEqual(
            parse_artifact(failed_record, GYM_RECORD_BYTES)["decision"], "fail"
        )
        agent_path = "/v1/gym/agent-episodes"
        agent_request = encode_episode(agent_plan())
        agent_result = subprocess.run(
            [
                *args,
                "gym-run-agent",
                "-",
                "--gym-registry",
                "test_gym_episode",
                "--gym-agent-registry",
                "test_gym_episode",
            ],
            input=agent_request,
            capture_output=True,
            env=config,
            timeout=5,
            check=True,
        )
        self.assertEqual(post(app, agent_path, agent_request)[0], "404 Not Found")
        self.assertEqual(
            post(agent_app, agent_path, agent_request, "wrong-token")[0],
            "401 Unauthorized",
        )
        self.assertEqual(
            post(agent_app, agent_path, agent_request), ("200 OK", agent_result.stdout)
        )
        self.assertEqual(
            post(app, f"{run_path}/verify", agent_result.stdout)[0], "200 OK"
        )
        budget_request = encode_episode(
            {**agent_plan(), "stop_policy": {"max_agent_tokens": 5}}
        )
        stopped = subprocess.run(
            [
                *args,
                "gym-run-agent",
                "-",
                "--gym-registry",
                "test_gym_episode",
                "--gym-agent-registry",
                "test_gym_episode",
            ],
            input=budget_request,
            capture_output=True,
            env=config,
            timeout=5,
            check=False,
        )
        self.assertEqual(stopped.returncode, 3, stopped.stderr)
        self.assertEqual(
            post(agent_app, agent_path, budget_request), ("200 OK", stopped.stdout)
        )
        budget_record = parse_artifact(stopped.stdout, GYM_RECORD_BYTES)
        self.assertEqual(budget_record["end"], "token_budget_exhausted")
        self.assertEqual(post(app, f"{run_path}/verify", stopped.stdout)[0], "200 OK")
        wrong = agent_plan()
        wrong["agent"]["module"] = "unregistered-module"
        self.assertEqual(
            post(agent_app, agent_path, encode_episode(wrong))[0],
            "422 Unprocessable Content",
        )

        pair = release_request()
        wire = encode_episode(pair, max_depth=36)
        release = subprocess.run(
            [*args, "gym-release-compare", "-", "--gym-registry", "test_gym_episode"],
            input=wire,
            capture_output=True,
            env=config,
            timeout=10,
            check=False,
        )
        self.assertEqual(release.returncode, 3, release.stderr)
        self.assertEqual(
            post(app, "/v1/gym/releases/compare", wire), ("200 OK", release.stdout)
        )
        self.assertEqual(
            post(defaults, "/v1/gym/releases/compare", wire)[0], "404 Not Found"
        )
        self.assertEqual(
            post(app, "/v1/gym/releases/compare", wire, "wrong-token")[0],
            "401 Unauthorized",
        )
        seal = subprocess.run(
            [*args, "gym-release-plan", "-"],
            input=encode_episode(pair["plan"]),
            capture_output=True,
            env=config,
            timeout=10,
            check=True,
        )
        record = parse_artifact(release.stdout, GYM_RELEASE_BYTES)
        verify_wire = encode_episode(
            {
                "record": record,
                "sources": pair["sources"],
                "expected_plan_fingerprint": parse_artifact(seal.stdout, 1000)[
                    "plan_fingerprint"
                ],
            },
            max_depth=36,
        )
        verify = subprocess.run(
            [*args, "gym-release-verify", "-", "--gym-registry", "test_gym_episode"],
            input=verify_wire,
            capture_output=True,
            env=config,
            timeout=10,
            check=True,
        )
        self.assertEqual(
            post(app, "/v1/gym/releases/verify", verify_wire), ("200 OK", verify.stdout)
        )

        plan = reward_study_plan()
        planned = subprocess.run(
            [*args, "gym-study-plan", "-"],
            input=encode_episode(plan),
            capture_output=True,
            env=config,
            timeout=10,
            check=True,
        )
        self.assertEqual(
            post(app, "/v1/gym/studies/plan", encode_episode(plan)),
            ("200 OK", planned.stdout),
        )
        request = {
            "plan": plan,
            "expected_plan_fingerprint": parse_artifact(planned.stdout, 1000)[
                "plan_fingerprint"
            ],
        }
        study_wire = encode_episode(request)
        registry = ["--gym-registry", "test_gym_episode"]
        collected = subprocess.run(
            [
                *args,
                "gym-study-run",
                "-",
                *registry,
                "--gym-agent-registry",
                "test_gym_episode",
            ],
            input=study_wire,
            capture_output=True,
            env=config,
            timeout=10,
            check=False,
        )
        self.assertEqual(collected.returncode, 3, collected.stderr)
        self.assertEqual(
            post(app, "/v1/gym/studies/run", study_wire)[0], "404 Not Found"
        )
        self.assertEqual(
            post(agent_app, "/v1/gym/studies/run", study_wire),
            ("200 OK", collected.stdout),
        )
        verification = encode_episode(
            {
                "record": parse_artifact(collected.stdout, GYM_RELEASE_BYTES),
                "expected_plan_fingerprint": request["expected_plan_fingerprint"],
            },
            max_depth=STUDY_DEPTH,
        )
        replayed = subprocess.run(
            [*args, "gym-study-verify", "-", *registry],
            input=verification,
            capture_output=True,
            env=config,
            timeout=10,
            check=True,
        )
        self.assertEqual(
            post(app, "/v1/gym/studies/verify", verification),
            ("200 OK", replayed.stdout),
        )

        study_record = parse_artifact(collected.stdout, GYM_RELEASE_BYTES)
        self.assertEqual(
            study_record["comparison"]["report"]["reasons"],
            ["maximum_case_reward_drop_exceeded"],
        )
        retained = [
            {"record": episode, "expected_fingerprint": episode["fingerprint"]}
            for arm in ("candidate", "baseline")
            for episode in reversed(study_record["sources"][arm])
        ]
        partial = encode_episode(
            {**request, "retained": retained[:1]}, max_depth=STUDY_DEPTH
        )
        scheduled = subprocess.run(
            [*args, "gym-study-schedule", "-", *registry],
            input=partial,
            capture_output=True,
            env=config,
            timeout=10,
            check=True,
        )
        self.assertEqual(
            post(app, "/v1/gym/studies/schedule", partial), ("200 OK", scheduled.stdout)
        )
        self.assertEqual(
            len(parse_artifact(scheduled.stdout, GYM_RELEASE_BYTES)["pending"]), 3
        )
        self.assertEqual(
            post(app, "/v1/gym/studies/collect", partial)[0],
            "422 Unprocessable Content",
        )
        all_wire = encode_episode(
            {**request, "retained": retained}, max_depth=STUDY_DEPTH
        )
        assembled = subprocess.run(
            [*args, "gym-study-collect", "-", *registry],
            input=all_wire,
            capture_output=True,
            env=config,
            timeout=10,
            check=False,
        )
        self.assertEqual(assembled.returncode, 3, assembled.stderr)
        self.assertEqual(assembled.stdout, collected.stdout)
        self.assertEqual(
            post(app, "/v1/gym/studies/collect", all_wire), ("200 OK", assembled.stdout)
        )
