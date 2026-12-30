"""What a judge is allowed to see, and proof of what it saw."""

from __future__ import annotations

from open_evals_engine.evidence.judge_view import (
    ANSWER_KEY_PATHS,
    CANONICAL_EVIDENCE_PATHS,
    DEFAULT_JUDGE_VIEW,
    EVIDENCE_RUNTIME_VARIABLES,
    JUDGE_VIEW_PROFILES,
    VERIFIER_ONLY_PATHS,
    JudgeViewError,
    JudgeViewPolicy,
    JudgeViewProfile,
    denied_variables_in,
    resolve_judge_view,
    sees_answer_key,
)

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
