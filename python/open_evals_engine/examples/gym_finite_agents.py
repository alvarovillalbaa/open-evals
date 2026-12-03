"""Run a registered policy against the finite-state switch task."""

import sys
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path

from gym_finite_registry import FINGERPRINT as FIXTURE_PIN
from gym_finite_registry import FIXTURE_ID

from open_evals_engine.gym_episode import (
    AGENT_PLAN_SCHEMA,
    AgentBinding,
    AgentDecision,
    Observation,
    encode_episode,
)

AGENT_ID = "example/finite-policy"
AGENT_PIN = sha256(Path(__file__).read_bytes()).hexdigest()
PROVIDER = "local"
MODEL = "finite-state-policy"


@contextmanager
def open_agent():
    def choose(observation: Observation) -> AgentDecision:
        action = 0 if observation.value["state"] == "off" else 1
        return AgentDecision(
            PROVIDER,
            MODEL,
            f"finite-policy-{observation.step}",
            action,
            {"input_tokens": 0, "output_tokens": 0},
        )

    yield choose


AGENTS = {AGENT_ID: AgentBinding(AGENT_PIN, PROVIDER, MODEL, open_agent)}


if __name__ == "__main__":
    plan = {
        "schema": AGENT_PLAN_SCHEMA,
        "episode_id": "switch-goal",
        "row_id": "switch-01",
        "fixture": {"id": FIXTURE_ID, "fingerprint": FIXTURE_PIN},
        "agent": {
            "id": AGENT_ID,
            "fingerprint": AGENT_PIN,
            "provider": PROVIDER,
            "model": MODEL,
        },
        "task": {"task": "switch", "time_limit": 4},
        "seed": 17,
        "max_steps": 4,
        "gate": {
            "expected_end": "terminated",
            "min_reward": 1,
            "state_equals": [{"path": ["state"], "value": "goal"}],
            "max_agent_tokens": 0,
        },
    }
    sys.stdout.buffer.write(encode_episode(plan) + b"\n")
