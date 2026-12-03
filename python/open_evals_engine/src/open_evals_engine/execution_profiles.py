"""Select evaluator execution requirements without choosing a runtime."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Mapping

ExecutionProfileName = Literal[
    "deterministic_trusted_inprocess",
    "model_judge_no_tools",
    "agent_judge_readonly_sandbox",
    "custom_code_fail_closed_sandbox",
    "environment_task_isolated_job",
]


class ExecutionProfileError(RuntimeError):
    """An evaluator has no supported execution profile."""


@dataclass(frozen=True)
class SandboxRequirements:
    filesystem: Literal["read_only", "ephemeral"]
    network: Literal["deny"] = "deny"
    approvals: Literal["never"] = "never"


@dataclass(frozen=True)
class ExecutionProfileSpec:
    """Requirements the caller must fulfill before executing an evaluator."""

    name: ExecutionProfileName
    summary: str
    sandbox: SandboxRequirements | None = None
    requires_ephemeral_job: bool = False

    @property
    def requires_isolation(self) -> bool:
        return self.sandbox is not None


_WRITABLE_SCRATCH = SandboxRequirements(filesystem="ephemeral")
EXECUTION_PROFILE_SPECS: dict[ExecutionProfileName, ExecutionProfileSpec] = {
    "deterministic_trusted_inprocess": ExecutionProfileSpec(
        name="deterministic_trusted_inprocess",
        summary=(
            "Registry-owned deterministic metrics. Trusted first-party code "
            "over already-materialized evidence; no isolation needed."
        ),
    ),
    "model_judge_no_tools": ExecutionProfileSpec(
        name="model_judge_no_tools",
        summary=(
            "LLM judge with a rubric and no tools. Reaches a provider but "
            "executes nothing locally; governed by the judge view and the "
            "provider data policy."
        ),
    ),
    "agent_judge_readonly_sandbox": ExecutionProfileSpec(
        name="agent_judge_readonly_sandbox",
        summary=(
            "Agent judge that inspects artifacts through tools. Read-only "
            "filesystem, no network, no approvals."
        ),
        sandbox=SandboxRequirements(filesystem="read_only"),
        requires_ephemeral_job=True,
    ),
    "custom_code_fail_closed_sandbox": ExecutionProfileSpec(
        name="custom_code_fail_closed_sandbox",
        summary=(
            "Caller-supplied Python or JavaScript assertion. Never executes "
            "without isolation."
        ),
        sandbox=_WRITABLE_SCRATCH,
    ),
    "environment_task_isolated_job": ExecutionProfileSpec(
        name="environment_task_isolated_job",
        summary=(
            "Stateful environment task with a hidden verifier. Runs as an "
            "ephemeral job in its own container."
        ),
        sandbox=_WRITABLE_SCRATCH,
        requires_ephemeral_job=True,
    ),
}

DEFAULT_PROFILE_FOR_METRIC_FAMILY: dict[str, ExecutionProfileName] = {
    "deterministic_structural": "deterministic_trusted_inprocess",
    "lexical": "deterministic_trusted_inprocess",
    "semantic": "deterministic_trusted_inprocess",
    "retrieval": "deterministic_trusted_inprocess",
    "trace": "deterministic_trusted_inprocess",
    "composite": "deterministic_trusted_inprocess",
    "generation_quality": "model_judge_no_tools",
    "model_judge": "model_judge_no_tools",
    "agent_judge": "agent_judge_readonly_sandbox",
}


def resolve_execution_profile(
    metric_family: str, metadata: Mapping[str, object] | None = None
) -> ExecutionProfileSpec:
    """Resolve a profile and require isolation for supplied assertion source."""
    metadata = metadata or {}
    if metadata.get("source"):
        return EXECUTION_PROFILE_SPECS["custom_code_fail_closed_sandbox"]

    declared = metadata.get("execution_profile")
    if declared:
        profile = EXECUTION_PROFILE_SPECS.get(str(declared))
        if profile is None:
            raise ExecutionProfileError(
                f"Unknown execution profile {declared!r}; expected one of "
                f"{sorted(EXECUTION_PROFILE_SPECS)}"
            )
        return profile

    name = DEFAULT_PROFILE_FOR_METRIC_FAMILY.get(metric_family)
    if name is None:
        raise ExecutionProfileError(
            f"Metric family {metric_family!r} has no default execution profile; "
            "declare one before using it"
        )
    return EXECUTION_PROFILE_SPECS[name]
