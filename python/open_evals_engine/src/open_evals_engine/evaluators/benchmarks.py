"""Deterministic scorers for documented external benchmark protocols."""

from __future__ import annotations

import re

from open_evals_engine.evaluators.trajectory import AssertionOutcome

# The archived GSM8K grader takes the first marked answer and removes commas.
_GSM8K_ANSWER = re.compile(r"#### (-?[0-9.,]+)")


def gsm8k_marked_answer(text: object) -> str | None:
    if not isinstance(text, str):
        return None
    match = _GSM8K_ANSWER.search(text)
    return match.group(1).replace(",", "") if match else None


def require_gsm8k_reference(reference: object) -> str:
    expected = gsm8k_marked_answer(reference)
    if expected is None or not re.search(r"[0-9]", expected):
        raise ValueError("invalid_gsm8k_reference")
    return expected


def gsm8k_exact_match(output: object, *, reference: object) -> AssertionOutcome:
    expected = require_gsm8k_reference(reference)
    observed = gsm8k_marked_answer(output)
    if observed is None:
        return AssertionOutcome.of(False, "gsm8k_answer_marker_missing")
    passed = observed == expected
    return AssertionOutcome.of(
        passed, "gsm8k_answer_matched" if passed else "gsm8k_answer_mismatch"
    )
