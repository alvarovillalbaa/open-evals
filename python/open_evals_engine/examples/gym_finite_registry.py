"""Operator registry for the optional rl-environments finite-task fixture."""

import sys
from contextlib import contextmanager
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.gym_episode import (
    PLAN_SCHEMA,
    EnvironmentBinding,
    Transition,
    encode_episode,
)
from rl_environments import finite_tasks

FIXTURE_ID = "rl-environments/finite-task-v1"
FINGERPRINT = sha256(
    encode_episode(
        {
            label: sha256(path.read_bytes()).hexdigest()
            for label, path in (
                ("adapter", Path(__file__)),
                ("finite_tasks", Path(finite_tasks.__file__)),
            )
        }
    )
).hexdigest()


class FiniteTaskAdapter:
    def __init__(self, task: str, time_limit: int):
        self._environment = finite_tasks.FiniteTaskEnv(task, time_limit)

    def reset(self, seed: int):
        return asdict(self._environment.reset(seed))

    def step(self, action):
        result = self._environment.step(action)
        return Transition(
            asdict(result.observation),
            result.reward,
            result.terminated,
            result.truncated,
        )

    def assertion_state(self):
        final = self._environment.snapshot()
        return {"state": final.state, "elapsed": final.elapsed, "ended": final.ended}


@contextmanager
def open_finite_task(task):
    if (
        task.keys() != {"task", "time_limit"}
        or task["task"] not in ("chain", "switch")
        or type(task["time_limit"]) is not int
        or not 1 <= task["time_limit"] <= 64
    ):
        raise ArtifactError("invalid_finite_task")
    yield FiniteTaskAdapter(task["task"], task["time_limit"])


ENVIRONMENTS = {FIXTURE_ID: EnvironmentBinding(FINGERPRINT, open_finite_task)}


if __name__ == "__main__":
    request = {
        "plan": {
            "schema": PLAN_SCHEMA,
            "episode_id": "reach-goal",
            "row_id": "chain-01",
            "fixture": {"id": FIXTURE_ID, "fingerprint": FINGERPRINT},
            "task": {"task": "chain", "time_limit": 4},
            "seed": 17,
            "max_steps": 4,
            "gate": {
                "expected_end": "terminated",
                "min_reward": 1,
                "state_equals": [{"path": ["state"], "value": "goal"}],
            },
        },
        "actions": [1, 1],
    }
    sys.stdout.buffer.write(encode_episode(request) + b"\n")
