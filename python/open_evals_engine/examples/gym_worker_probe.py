"""Synthetic environment and policy for the self-hosted gym probe."""

from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path

from open_evals_engine.gym_episode import (
    AgentBinding,
    AgentDecision,
    EnvironmentBinding,
    Observation,
    Transition,
)

FINGERPRINT = sha256(Path(__file__).read_bytes()).hexdigest()


class ParcelRoute:
    def __init__(self, destination: str):
        self.destination = destination
        self.phase = "waiting"
        self.parcel = 0

    def reset(self, seed: int) -> dict:
        self.phase = "waiting"
        self.parcel = seed
        return self.observation()

    def observation(self) -> dict:
        return {"phase": self.phase, "parcel": self.parcel}

    def step(self, action: object) -> Transition:
        if self.phase == "waiting" and action == "collect":
            self.phase = "collected"
            return Transition(self.observation(), 0, False, False)
        if self.phase == "collected" and action == "deliver":
            self.phase = "delivered"
            return Transition(self.observation(), 2, True, False)
        raise ValueError("Invalid parcel action")

    def assertion_state(self) -> dict:
        return {"destination": self.destination, "delivered": self.phase == "delivered"}


@contextmanager
def open_route(task: dict):
    if task != {"destination": "dock-2"}:
        raise ValueError("Invalid parcel task")
    yield ParcelRoute(task["destination"])


@contextmanager
def open_policy():
    def act(observation: Observation) -> AgentDecision:
        action = {"waiting": "collect", "collected": "deliver"}[
            observation.value["phase"]
        ]
        return AgentDecision(
            "fixture",
            "parcel-policy",
            f"parcel-decision-{observation.step}",
            action,
            {"input_tokens": 4, "output_tokens": 1},
        )

    yield act


def route_oracle(_task: dict, _seed: int) -> list[str]:
    return ["collect", "deliver"]


ENVIRONMENTS = {
    "worker-probe/parcel-route": EnvironmentBinding(
        FINGERPRINT, open_route, oracle_actions=route_oracle
    ),
}
AGENTS = {
    "worker-probe/parcel-policy": AgentBinding(
        FINGERPRINT, "fixture", "parcel-policy", open_policy
    ),
}
