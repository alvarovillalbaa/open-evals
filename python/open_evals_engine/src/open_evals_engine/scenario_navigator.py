"""Navigator-driven scenario execution for interactive evals."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from collections.abc import Callable, Mapping
from typing import Any

from open_evals_engine.contracts import EvalCase, extract_text
from open_evals_engine.contracts.target_kinds import EvalTargetKind

from open_evals_engine.scenario_contracts import ScenarioInstance


class ScenarioCancelled(Exception):
    """A cooperative cancellation stopped execution before the next turn."""


@dataclass(frozen=True)
class NavigatorTurn:
    message: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ScenarioTurnResult:
    input: str
    target_output: Any
    target_text: str
    trace: list[dict[str, Any]] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ScenarioRunResult:
    scenario_id: str
    variant_id: str
    status: str
    turns: tuple[ScenarioTurnResult, ...]
    final_state: dict[str, Any]
    metadata: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


TargetTurnRunner = Callable[[EvalCase, ScenarioInstance], EvalCase]


class DeterministicNavigator:
    """Constrained user simulator for scenario contracts.

    This is deliberately simple and code-controlled. It consumes scripted or
    forced scenario turns and private facts; it does not choose judges,
    thresholds, target config, or pass/fail decisions.
    """

    def __init__(
        self, *, intent_phrases: Mapping[str, tuple[str, ...]] | None = None
    ) -> None:
        self.intent_phrases = dict(intent_phrases or {})

    def next_turn(
        self,
        *,
        instance: ScenarioInstance,
        transcript: list[ScenarioTurnResult],
    ) -> NavigatorTurn | None:
        scripted = instance.simulator.get("scripted_turns") or []
        if len(transcript) < len(scripted):
            raw = scripted[len(transcript)]
            message = raw.get("message") if isinstance(raw, dict) else raw
            return NavigatorTurn(
                message=str(message or ""),
                metadata={"source": "scripted_turn", "turn_index": len(transcript)},
            )
        forced = instance.simulator.get("forced_turns") or []
        forced_turn = self._matching_forced_turn(forced, transcript)
        if forced_turn:
            return NavigatorTurn(
                message=str(forced_turn.get("message") or ""),
                metadata={"source": "forced_turn", "turn_index": len(transcript)},
            )
        if transcript:
            return None
        private_facts = instance.simulator.get("private_facts") or {}
        opening = (
            instance.simulator.get("opening_message")
            or instance.simulator.get("opening_intent")
            or instance.scenario.description
            or instance.scenario.objective
        )
        if private_facts.get("language") == "es" and "cambiar" not in str(opening):
            opening = f"Quiero ayuda con esto: {opening}"
        return NavigatorTurn(
            message=str(opening),
            metadata={"source": "opening_intent", "turn_index": 0},
        )

    def _matching_forced_turn(
        self,
        forced_turns: list[Any],
        transcript: list[ScenarioTurnResult],
    ) -> dict[str, Any] | None:
        last_output = transcript[-1].target_text.lower() if transcript else ""
        for raw in forced_turns:
            if not isinstance(raw, dict):
                continue
            when = raw.get("when") or {}
            if raw.get("position") == "opening" and not transcript:
                return raw
            agent_intent = str(when.get("agent_intent") or "")
            if any(
                phrase in last_output
                for phrase in self.intent_phrases.get(agent_intent, ())
            ):
                return raw
        return None


class ScenarioNavigatorRunner:
    """Run navigator-target loops and return immutable transcript payloads."""

    def __init__(
        self,
        *,
        navigator: DeterministicNavigator | None = None,
        target_runner: TargetTurnRunner,
        cancellation_error: type[Exception] = ScenarioCancelled,
    ) -> None:
        self.navigator = navigator or DeterministicNavigator()
        self.target_runner = target_runner
        self.cancellation_error = cancellation_error

    def run(
        self,
        *,
        instance: ScenarioInstance,
        target_slug: str,
        target_kind: str | EvalTargetKind = EvalTargetKind.INVOKE_PLATFORM_TARGET,
        base_metadata: dict[str, Any] | None = None,
        base_context: Any = None,
        base_history: list[dict[str, Any]] | None = None,
        should_cancel: Callable[[], bool] | None = None,
    ) -> ScenarioRunResult:
        transcript: list[ScenarioTurnResult] = []
        max_turns = max(1, int(instance.scenario.execution.max_user_turns or 1))
        status = "completed"
        stop_conditions = set(instance.scenario.execution.stop_conditions)
        for _ in range(max_turns):
            if should_cancel is not None and should_cancel():
                raise self.cancellation_error("Evaluation scenario was cancelled")
            turn = self.navigator.next_turn(instance=instance, transcript=transcript)
            if turn is None or not turn.message:
                status = "navigator_stopped"
                break
            pair = EvalCase(
                input=turn.message,
                metadata={
                    **(base_metadata or {}),
                    **turn.metadata,
                    "scenario_id": instance.scenario.id,
                    "scenario_variant_id": instance.variant_id,
                    "scenario_fingerprint": instance.scenario.fingerprint,
                    "scenario_instance_fingerprint": instance.fingerprint,
                    "target_slug": target_slug,
                    "target_kind": str(target_kind),
                    "eval_target_adapter": "agent",
                },
                history=list(base_history or [])
                + [
                    {
                        "input": item.input,
                        "output": item.target_text,
                    }
                    for item in transcript
                ],
                context={
                    "context": base_context,
                    "scenario_environment": instance.environment.get("public_context")
                    or {},
                },
            )
            materialized = self.target_runner(pair, instance)
            transcript.append(
                ScenarioTurnResult(
                    input=turn.message,
                    target_output=materialized.output,
                    target_text=extract_text(materialized.output),
                    trace=materialized.trace,
                    metadata=materialized.metadata,
                )
            )
            output = (
                materialized.output if isinstance(materialized.output, dict) else {}
            )
            if "agent_hard_failure" in stop_conditions and output.get("status") in {
                "failed",
                "error",
                "blocked",
                "aborted",
                "cancelled",
                "canceled",
            }:
                status = "agent_hard_failure"
                break
            if (
                "objective_completed" in stop_conditions
                and output.get("objective_completed") is True
            ):
                # This is only a stop hint; judges still decide the outcome.
                status = "objective_completed"
                break
            if (
                "conversation_stalled" in stop_conditions
                and len(transcript) >= 2
                and transcript[-1].input == transcript[-2].input
                and transcript[-1].target_text == transcript[-2].target_text
            ):
                status = "conversation_stalled"
                break
        else:
            status = "max_turns_reached"
        return ScenarioRunResult(
            scenario_id=instance.scenario.id,
            variant_id=instance.variant_id,
            status=status,
            turns=tuple(transcript),
            final_state=(
                dict(transcript[-1].target_output.get("observed_state") or {})
                if transcript and isinstance(transcript[-1].target_output, dict)
                else {}
            ),
            metadata={
                "scenario_fingerprint": instance.scenario.fingerprint,
                "scenario_instance_fingerprint": instance.fingerprint,
                "turn_count": len(transcript),
            },
        )
