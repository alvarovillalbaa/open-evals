"""Interfaces for connecting providers and deployment infrastructure.

Adapters exchange canonical objects with the engine. Examples include Promptfoo
evaluators, Harbor environments, platform target runners and cloud job backends.
"""

from __future__ import annotations

from typing import Any, Protocol, runtime_checkable


@runtime_checkable
class SubjectRunner(Protocol):
    """Produces the output under evaluation."""

    def run(
        self, subject_spec: Any, input_envelope: Any, execution_context: Any
    ) -> Any: ...


@runtime_checkable
class Evaluator(Protocol):
    """Scores one evidence view. Receives only what the judge view granted."""

    def evaluate(self, evaluator_spec: Any, evidence_view: Any) -> Any: ...


@runtime_checkable
class DatasetStore(Protocol):
    """Reads a sealed dataset revision."""

    def load_revision(self, revision_id: str) -> Any: ...


@runtime_checkable
class EnvironmentRunner(Protocol):
    """Runs a stateful task in a resettable environment and returns its trial."""

    def run_task(self, environment_spec: Any, subject_spec: Any) -> Any: ...


@runtime_checkable
class ArtifactStore(Protocol):
    """Persists evidence with its classification and lineage."""

    def write(self, artifact: Any, classification: Any, lineage: Any) -> Any: ...


@runtime_checkable
class RunnerBackend(Protocol):
    """An ephemeral compute placement with a full lifecycle."""

    def submit(self, job: Any) -> Any: ...
    def status(self, handle: Any) -> Any: ...
    def cancel(self, handle: Any) -> None: ...
    def logs(self, handle: Any) -> Any: ...
    def cleanup(self, handle: Any) -> None: ...


@runtime_checkable
class AlertSink(Protocol):
    """Delivers a result-driven alert. Aggregate only; never row evidence."""

    def emit(self, alert: Any) -> Any: ...


__all__ = (
    "AlertSink",
    "ArtifactStore",
    "DatasetStore",
    "EnvironmentRunner",
    "Evaluator",
    "RunnerBackend",
    "SubjectRunner",
)
