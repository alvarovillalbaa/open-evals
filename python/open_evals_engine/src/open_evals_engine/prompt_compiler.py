"""Compile evaluation rubrics with caller-owned assets and an explicit judge view."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from open_evals_engine.contracts import CASE_VARIABLES
from open_evals_engine.evidence import (
    JudgeViewError,
    JudgeViewPolicy,
    denied_variables_in,
)
from open_evals_engine.judge_capture import JUDGE_EVIDENCE_HEADER

VARIABLE_RE = re.compile(r"{{([^{}]+)}}")
COMPOSABLE_PREFIXES = ("block.", "blocks.", "composable.", "include.")
RUNTIME_ROOTS = frozenset(CASE_VARIABLES)
REQUIRED_SCORE_ANCHORS = (
    "0 invalid",
    "40 bad",
    "60 medium bad",
    "75 neutral",
    "85 medium good",
    "90 good",
    "100 perfect",
)


@dataclass(frozen=True)
class CompiledEvalPrompt:
    path: str
    content: str
    runtime_variables: tuple[str, ...] = field(default_factory=tuple)
    composability_variables: tuple[str, ...] = field(default_factory=tuple)
    unresolved_composability_variables: tuple[str, ...] = field(default_factory=tuple)


def extract_variables(text: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    runtime: set[str] = set()
    composable: set[str] = set()
    for match in VARIABLE_RE.finditer(text):
        variable = match.group(1).strip()
        if variable.split(".", 1)[0].split("|", 1)[0].strip() in RUNTIME_ROOTS:
            runtime.add(variable)
        elif variable.startswith(COMPOSABLE_PREFIXES):
            composable.add(variable)
    return tuple(sorted(runtime)), tuple(sorted(composable))


def _compose(
    path: str, content: str, blocks: Mapping[str, str], maximum_bytes: int | None = None
) -> str:
    unresolved: set[str] = set()
    remaining = (
        None if maximum_bytes is None else maximum_bytes - len(content.encode("utf-8"))
    )
    if remaining is not None and remaining < 0:
        raise ValueError("Rubric exceeds the text limit")

    def replace(match: re.Match[str]) -> str:
        nonlocal remaining
        variable = match.group(1).strip()
        if not variable.startswith(COMPOSABLE_PREFIXES):
            return match.group(0)
        key = variable.split(".", 1)[1]
        if key not in blocks:
            unresolved.add(variable)
            return match.group(0)
        replacement = blocks[key]
        if remaining is not None:
            remaining -= max(
                0,
                len(replacement.encode("utf-8")) - len(match.group(0).encode("utf-8")),
            )
            if remaining < 0:
                raise ValueError("Composed rubric exceeds the text limit")
        return replacement

    resolved = VARIABLE_RE.sub(replace, content)
    if unresolved:
        raise ValueError(
            f"Rubric {path} has unresolved composable blocks: {sorted(unresolved)}"
        )
    return resolved


def _missing_anchors(normalized: str) -> list[str]:
    return [anchor for anchor in REQUIRED_SCORE_ANCHORS if anchor not in normalized]


def _append_score_blocks(content: str, blocks: Mapping[str, str]) -> str:
    additions = []
    for key in ("score_rubric", "score_few_shots"):
        block = blocks.get(key, "").strip()
        if block and block not in content:
            additions.append(block)
    return (
        "\n\n".join([content.rstrip(), *additions]).rstrip() + "\n"
        if additions
        else content
    )


def _compiled(path: str, content: str) -> CompiledEvalPrompt:
    runtime, composables = extract_variables(content)
    return CompiledEvalPrompt(path, content, runtime, composables)


def compile_eval_prompt(
    name: str,
    content: str,
    *,
    blocks: Mapping[str, str],
    score_blocks: Mapping[str, str] | None = None,
    maximum_bytes: int | None = None,
) -> CompiledEvalPrompt:
    content = _compose(name, content, blocks, maximum_bytes)
    if score_blocks and _missing_anchors(" ".join(content.lower().split())):
        content = _append_score_blocks(content, score_blocks)
    if maximum_bytes is not None and len(content.encode("utf-8")) > maximum_bytes:
        raise ValueError("Composed rubric exceeds the text limit")
    return _compiled(name, content)


def compile_judge_messages(
    prompt: CompiledEvalPrompt, judge_view: JudgeViewPolicy
) -> list[dict[str, str]]:
    leaked = denied_variables_in(prompt.content, judge_view)
    if leaked:
        raise JudgeViewError(
            f"Judge prompt {prompt.path} references {list(leaked)}, which "
            f"the {judge_view.profile!r} view does not grant. Either widen "
            "the evaluator's judge_view or remove the variable from the instruction."
        )
    return [
        {"role": "system", "content": prompt.content},
        {
            "role": "user",
            "content": JUDGE_EVIDENCE_HEADER + judge_view.render_evidence_block(),
        },
    ]


class EvalPromptCompiler:
    """Compile a trusted local rubric and its blocks from caller-owned paths."""

    def __init__(self, base_dir: str | Path, *, eval_root: str | Path):
        self.base_dir = Path(base_dir)
        self.eval_root = self.base_dir / eval_root

    @staticmethod
    def _read_blocks(directory: Path) -> dict[str, str]:
        return {
            path.stem: path.read_text(encoding="utf-8")
            for path in (directory / "blocks").glob("*.md")
        }

    def _load_default_composables(self, prompt: Path) -> dict[str, str]:
        blocks: dict[str, str] = {}
        for directory in (prompt.parent, prompt.parent.parent, self.eval_root):
            blocks.update(self._read_blocks(directory))
        return blocks

    def compile(
        self,
        prompt_path: str | Path,
        *,
        composables: dict[str, str] | None = None,
        blocks: dict[str, str] | None = None,
        include_score_rubric: bool = False,
    ) -> CompiledEvalPrompt:
        path = self.base_dir / prompt_path
        raw = path.read_text(encoding="utf-8")
        resolved = dict(composables or self._load_default_composables(path))
        resolved.update(
            {
                name: (self.base_dir / location).read_text(encoding="utf-8")
                for name, location in (blocks or {}).items()
            }
        )
        content = _compose(str(path), raw, resolved)
        if include_score_rubric and _missing_anchors(" ".join(content.lower().split())):
            content = _append_score_blocks(content, self._read_blocks(self.eval_root))
        return _compiled(str(path), content)

    def compile_messages(
        self,
        prompt_path: str | Path,
        *,
        judge_view: JudgeViewPolicy,
        composables: dict[str, str] | None = None,
        blocks: dict[str, str] | None = None,
        include_score_rubric: bool = False,
    ) -> list[dict[str, str]]:
        prompt = self.compile(
            prompt_path,
            composables=composables,
            blocks=blocks,
            include_score_rubric=include_score_rubric,
        )
        return compile_judge_messages(prompt, judge_view)


def validate_score_judge_prompt(
    content: str, *, allow_structured_output: bool = False
) -> list[str]:
    normalized = " ".join(content.lower().split())
    missing = _missing_anchors(normalized)
    if allow_structured_output:
        if "confidence_score" not in normalized:
            missing.append("structured confidence output contract")
        if "json" not in normalized:
            missing.append("structured json output contract")
    elif "return only the numeric score" not in normalized:
        missing.append("numeric output contract")
    return missing
