"""Default-deny evidence visibility for eval judges.

A judge prompt used to receive every field a row happened to carry: input,
output, context, history, trace, metadata, *and* the expected output. Fields were optional only in the sense that a missing one
rendered blank -- optionality is not authorization. A groundedness judge handed
the answer key can score "matches the answer" instead of "is supported by the
evidence the target actually had", which silently inflates the gate.

This module makes evidence access an explicit, versioned, fingerprinted contract.
Nothing is visible unless a profile or an explicit ``allow`` grants it, and a
``deny`` always wins.

The policy applies to the canonical evidence envelope supplied by an adapter.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Literal

JudgeViewProfile = Literal[
    "blind_output",
    "rubric_only",
    "reference_aware",
    "context_aware",
    "trace_forensic",
    "environment_agentic",
    "human_review",
]


class JudgeViewError(ValueError):
    """A judge view names evidence that does not exist or may not be granted."""


# Canonical evidence paths mapped to the runtime template expression that
# renders them, plus the label the judge sees. Adding a path here is the only
# way to make new evidence reachable by any judge.
CANONICAL_EVIDENCE_PATHS: dict[str, tuple[str, str]] = {
    # What is being judged.
    "subject.input": ("Input", "{{ input }}"),
    "subject.output": ("Output", "{{ output }}"),
    "subject.history": ("Conversation history", "{{ history }}"),
    "subject.trace": ("Trace and tool evidence", "{{ trace }}"),
    # Tenant and task surroundings the target had access to.
    "environment.context": ("Context", "{{ context }}"),
    "environment.metadata": ("Metadata", "{{ metadata }}"),
    # The answer key. Never granted by default -- see module docstring.
    "reference.expected": ("Expected output", "{{ expected }}"),
    # Reserved for hidden verifier state. No profile grants these; they exist so
    # a deny is expressible and so Wave 1 evidence envelopes have a home.
    "judge_private.hidden_oracle": ("Hidden oracle", "{{ hidden_oracle }}"),
    "judge_private.calibration_anchor": (
        "Calibration anchor",
        "{{ calibration_anchor }}",
    ),
}

# The answer key. Only the self-documenting ``reference_aware`` profile or an
# explicit ``allow`` entry can reach these, so granting them always shows up in
# a contract diff as a deliberate act.
ANSWER_KEY_PATHS: frozenset[str] = frozenset(
    {
        "reference.expected",
    }
)

# Hidden verifier state. Unreachable by *any* model judge: no profile grants it
# and naming it in ``allow`` raises. Registered here so deny patterns are
# expressible and so the verifier path added with environment tasks has a
# canonical home rather than inventing new vocabulary.
VERIFIER_ONLY_PATHS: frozenset[str] = frozenset(
    {
        "judge_private.hidden_oracle",
        "judge_private.calibration_anchor",
    }
)

JUDGE_VIEW_PROFILES: dict[JudgeViewProfile, frozenset[str]] = {
    # Output alone. Useful for style and for measuring reference-free judging.
    "blind_output": frozenset({"subject.output"}),
    # The default. What a score judge needs to grade a response to a request.
    "rubric_only": frozenset({"subject.input", "subject.output"}),
    # Deliberately reference-aware grading. Grants the answer key on purpose.
    "reference_aware": frozenset(
        {
            "subject.input",
            "subject.output",
            "reference.expected",
        }
    ),
    # Grading against the tenant/task surroundings the target actually had.
    "context_aware": frozenset(
        {
            "subject.input",
            "subject.output",
            "environment.context",
            "environment.metadata",
        }
    ),
    # Grading how the target got there, not only what it said.
    "trace_forensic": frozenset(
        {
            "subject.input",
            "subject.output",
            "subject.history",
            "subject.trace",
        }
    ),
    # Agent judges that inspect artifacts through tools (Wave 1).
    "environment_agentic": frozenset(
        {
            "subject.input",
            "subject.output",
            "environment.context",
            "environment.metadata",
        }
    ),
    # Governed human review surface; broader than any model judge, still never
    # hidden verifier state.
    "human_review": frozenset(
        {
            "subject.input",
            "subject.output",
            "subject.history",
            "subject.trace",
            "environment.context",
            "environment.metadata",
        }
    ),
}


@dataclass(frozen=True)
class JudgeViewPolicy:
    """Exactly which evidence one evaluator revision may see.

    ``profile`` supplies a baseline grant, ``allow`` adds named paths on top of
    it, and ``deny`` removes paths regardless of how they were granted. The
    resolved set is fingerprinted onto every result so a stored score proves
    what its judge could see.
    """

    profile: JudgeViewProfile = "rubric_only"
    allow: tuple[str, ...] = field(default_factory=tuple)
    deny: tuple[str, ...] = field(default_factory=tuple)
    revision: int = 1

    def __post_init__(self) -> None:
        if self.profile not in JUDGE_VIEW_PROFILES:
            raise JudgeViewError(f"Unknown judge view profile {self.profile!r}")
        for path in self.allow:
            if path not in CANONICAL_EVIDENCE_PATHS:
                raise JudgeViewError(
                    f"Judge view allows unknown evidence path {path!r}"
                )
            if path in VERIFIER_ONLY_PATHS:
                raise JudgeViewError(
                    f"Evidence path {path!r} is hidden verifier state and can "
                    "never be granted to a judge"
                )
        for pattern in self.deny:
            if not _is_valid_deny_pattern(pattern):
                raise JudgeViewError(
                    f"Judge view denies unknown evidence path {pattern!r}"
                )

    def granted_paths(self) -> tuple[str, ...]:
        """Return the resolved evidence paths, deny always winning."""
        granted = set(JUDGE_VIEW_PROFILES[self.profile]) | set(self.allow)
        granted -= {path for path in granted if _matches_any(path, self.deny)}
        return tuple(sorted(granted))

    def fingerprint(self) -> str:
        """Stable digest of the resolved view, recorded on every result."""
        payload = json.dumps(
            {
                "profile": self.profile,
                "revision": self.revision,
                "granted": list(self.granted_paths()),
            },
            sort_keys=True,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]

    def render_evidence_block(self) -> str:
        """Render the judge's evidence section from granted paths only.

        Paths are emitted in canonical order rather than grant order so the same
        resolved view always produces byte-identical prompt text.
        """
        granted = self.granted_paths()
        if not granted:
            raise JudgeViewError(
                f"Judge view {self.profile!r} grants no evidence; a judge with "
                "nothing to inspect cannot produce a meaningful score"
            )
        ordered = [path for path in CANONICAL_EVIDENCE_PATHS if path in granted]
        sections = []
        for path in ordered:
            label, expression = CANONICAL_EVIDENCE_PATHS[path]
            sections.append(f"{label}:\n{expression}")
        return "\n\n".join(sections)


# Every template spelling that can expose an evidence path at runtime. The
# evidence block is not the only way in: a judge instruction file can inline
# ``{{ expected }}`` itself, and the provider substitutes variables
# anywhere in the rubric text. Denying a path therefore has to be checked
# against the compiled prompt, not just the block this module renders.
EVIDENCE_RUNTIME_VARIABLES: dict[str, tuple[str, ...]] = {
    "subject.input": ("input",),
    "subject.output": ("output",),
    "subject.history": ("history",),
    "subject.trace": ("trace",),
    "environment.context": ("context",),
    "environment.metadata": ("metadata",),
    "reference.expected": ("expected",),
    "judge_private.hidden_oracle": ("hidden_oracle",),
    "judge_private.calibration_anchor": ("calibration_anchor",),
}

_TEMPLATE_VARIABLE_RE = re.compile(r"{{\s*([A-Za-z_][\w.]*)\s*}}")


def denied_variables_in(text: str, policy: JudgeViewPolicy) -> tuple[str, ...]:
    """Return template variables in ``text`` that ``policy`` does not grant.

    Used to fail a judge whose instruction file reaches for evidence its view
    denies, rather than silently handing it the value anyway.
    """
    granted = set(policy.granted_paths())
    denied_variables: dict[str, str] = {}
    for path, variables in EVIDENCE_RUNTIME_VARIABLES.items():
        if path in granted:
            continue
        for variable in variables:
            denied_variables[variable] = path

    found: list[str] = []
    for match in _TEMPLATE_VARIABLE_RE.finditer(text):
        variable = match.group(1)
        if variable in denied_variables and variable not in found:
            found.append(variable)
    return tuple(found)


def _is_valid_deny_pattern(pattern: str) -> bool:
    if pattern in CANONICAL_EVIDENCE_PATHS:
        return True
    if pattern.endswith(".*"):
        prefix = pattern[:-1]
        return any(path.startswith(prefix) for path in CANONICAL_EVIDENCE_PATHS)
    return False


def _matches_any(path: str, patterns: tuple[str, ...]) -> bool:
    for pattern in patterns:
        if pattern == path:
            return True
        if pattern.endswith(".*") and path.startswith(pattern[:-1]):
            return True
    return False


# The default applied to any evaluator that does not declare a view. It is a
# real default-deny choice, not "everything": input and output only, so an
# undeclared judge cannot see context, traces, or the answer key.
DEFAULT_JUDGE_VIEW = JudgeViewPolicy(profile="rubric_only")


def resolve_judge_view(metadata: dict | None) -> JudgeViewPolicy:
    """Build a policy from contract metadata, defaulting to deny-most.

    Contracts declare views as plain JSON so file-backed contracts and YAML
    authoring share one representation::

        "judge_view": {
            "profile": "context_aware",
            "allow": ["subject.trace"],
            "deny": ["reference.expected"],
            "revision": 2
        }
    """
    raw = (metadata or {}).get("judge_view")
    if not raw:
        return DEFAULT_JUDGE_VIEW
    if not isinstance(raw, dict):
        raise JudgeViewError("judge_view metadata must be an object")
    return JudgeViewPolicy(
        profile=raw.get("profile", "rubric_only"),
        allow=tuple(raw.get("allow") or ()),
        deny=tuple(raw.get("deny") or ()),
        revision=int(raw.get("revision", 1)),
    )


def sees_answer_key(policy: JudgeViewPolicy) -> bool:
    """Whether this view can read reference output.

    Reported alongside results so blind and reference-aware judging can be
    compared, and so a reviewer can tell which scores had the answer available.
    """
    return bool(set(policy.granted_paths()) & ANSWER_KEY_PATHS)


__all__ = (
    "ANSWER_KEY_PATHS",
    "CANONICAL_EVIDENCE_PATHS",
    "DEFAULT_JUDGE_VIEW",
    "EVIDENCE_RUNTIME_VARIABLES",
    "JUDGE_VIEW_PROFILES",
    "VERIFIER_ONLY_PATHS",
    "JudgeViewError",
    "JudgeViewPolicy",
    "JudgeViewProfile",
    "denied_variables_in",
    "resolve_judge_view",
    "sees_answer_key",
)
