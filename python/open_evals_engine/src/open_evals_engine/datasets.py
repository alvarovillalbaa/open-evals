"""Dataset parsing and Promptfoo test construction for AI evals.

Rows use exactly the case vocabulary in ``open_evals_engine.contracts.CASE_VARIABLES``
plus an optional stable ``id``. There is no column-alias layer: an unknown key is
a malformed dataset, never something to guess around.
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import replace
from pathlib import Path
from typing import Any

from open_evals_engine.contracts import CASE_VARIABLES, EvalCase, EvalDatasetContract

ROW_KEYS = frozenset({"id", *CASE_VARIABLES})


class DatasetFormatError(ValueError):
    """A dataset file does not follow the canonical case contract."""


def load_dataset_file(
    dataset: EvalDatasetContract,
    *,
    base_dir: str | Path | None = None,
) -> list[EvalCase]:
    if not dataset.source_path:
        return []
    path = Path(dataset.source_path)
    if not path.is_absolute() and base_dir is not None:
        path = Path(base_dir) / path
    if not path.exists():
        raise FileNotFoundError(f"Eval dataset not found: {path}")

    return load_dataset_bytes(
        dataset,
        data=path.read_bytes(),
        filename=path.name,
    )


def load_dataset_bytes(
    dataset: EvalDatasetContract,
    *,
    data: bytes,
    filename: str,
) -> list[EvalCase]:
    """Parse one governed JSONL/JSON dataset attachment."""

    suffix = Path(filename).suffix.lower()
    text = data.decode("utf-8-sig")
    if suffix == ".jsonl":
        rows = [json.loads(line) for line in text.splitlines() if line.strip()]
    elif suffix == ".json":
        payload = json.loads(text)
        if not isinstance(payload, list):
            raise DatasetFormatError(f"{filename}: a JSON dataset must be an array")
        rows = payload
    else:
        raise DatasetFormatError(
            f"{filename}: eval datasets must be .jsonl or .json, not {suffix or 'none'}"
        )
    return _cases_from_rows(dataset, rows)


def _cases_from_rows(
    dataset: EvalDatasetContract,
    rows: Iterable[Any],
) -> list[EvalCase]:
    """Normalize parsed rows through the one canonical case contract."""

    dataset_kind = dataset.dataset_kind
    cases: list[EvalCase] = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise DatasetFormatError(f"{dataset.name} row {index}: not an object")
        unknown = sorted(set(row) - ROW_KEYS)
        if unknown:
            raise DatasetFormatError(
                f"{dataset.name} row {index}: unknown key(s) {unknown}; allowed "
                f"keys are {sorted(ROW_KEYS)}"
            )
        metadata = row.get("metadata") or {}
        if not isinstance(metadata, dict):
            raise DatasetFormatError(
                f"{dataset.name} row {index}: metadata must be an object"
            )
        if row.get("id") not in (None, "") and not metadata.get("id"):
            metadata = {**metadata, "id": row["id"]}
        output = row.get("output")
        expected = row.get("expected")
        if dataset_kind == "golden":
            # A golden row's recorded output *is* its reference; the target
            # produces a fresh output at run time.
            expected = expected if expected is not None else output
            output = None
        cases.append(
            EvalCase(
                input=row.get("input"),
                output=output,
                expected=expected,
                context=row.get("context"),
                history=list(row.get("history") or []),
                trace=list(row.get("trace") or []),
                metadata={
                    **dataset.metadata,
                    "dataset_kind": dataset_kind,
                    "source_kind": dataset.source_kind,
                    "dataset_name": dataset.name,
                    "evaluator_names": list(dataset.evaluator_names),
                    "dataset_required": dataset.required,
                    **metadata,
                },
            )
        )
    return cases


def build_promptfoo_tests_content(
    pairs: Iterable[EvalCase],
) -> list[dict[str, Any]]:
    """Build Promptfoo test cases whose vars are exactly the case variables."""
    content: list[dict[str, Any]] = []
    for index, pair in enumerate(assign_row_metadata(pairs)):
        vars_payload = pair.to_vars()
        metadata = dict(vars_payload["metadata"])
        metadata.setdefault("row_index", index)
        metadata.setdefault("row_id", metadata.get("id") or f"row-{index + 1}")
        vars_payload["metadata"] = metadata
        vars_payload["row_id"] = metadata["row_id"]
        content.append(
            {
                "description": str(metadata["row_id"]),
                "vars": {
                    key: value
                    for key, value in vars_payload.items()
                    if value not in (None, "", [], {})
                },
                "metadata": {
                    "row_id": metadata["row_id"],
                    "row_index": metadata["row_index"],
                },
            }
        )
    return content


def build_promptfoo_tests(pairs: Iterable[EvalCase]) -> list[dict[str, Any]]:
    return build_promptfoo_tests_content(pairs)


def assign_row_metadata(pairs: Iterable[EvalCase]) -> list[EvalCase]:
    """Return pairs with stable row_index and row_id metadata."""
    prepared: list[EvalCase] = []
    seen: set[str] = set()
    for index, pair in enumerate(pairs):
        metadata = dict(pair.metadata or {})
        metadata["row_index"] = index
        base_row_id = str(
            metadata.get("row_id")
            or metadata.get("id")
            or metadata.get("case_id")
            or f"row-{index + 1}"
        )
        row_id = base_row_id
        suffix = 2
        while row_id in seen:
            row_id = f"{base_row_id}-{suffix}"
            suffix += 1
        seen.add(row_id)
        metadata["row_id"] = row_id
        prepared.append(replace(pair, metadata=metadata))
    return prepared


def merge_golden_pairs(
    pairs: Iterable[EvalCase],
    golden_pairs: Iterable[EvalCase],
    *,
    link_key: str = "id",
) -> list[EvalCase]:
    """Attach golden references to eval cases using metadata links or input text."""
    golden_by_key: dict[str, EvalCase] = {}
    for golden in golden_pairs:
        for key in _pair_link_values(golden, link_key=link_key):
            golden_by_key.setdefault(key, golden)

    merged: list[EvalCase] = []
    for pair in pairs:
        match = None
        for key in _pair_link_values(pair, link_key=link_key):
            match = golden_by_key.get(key)
            if match:
                break
        if not match:
            merged.append(pair)
            continue
        expected = match.expected if match.expected not in (None, "") else match.output
        metadata = {
            **pair.metadata,
            "golden_dataset_linked": True,
            "golden_metadata": match.metadata,
        }
        if match.trace:
            metadata["golden_trace"] = match.trace
        if match.history:
            metadata["golden_history"] = match.history
        merged.append(
            replace(
                pair,
                expected=expected,
                context=pair.context
                if pair.context not in (None, "")
                else match.context,
                metadata=metadata,
            )
        )
    return merged


# Golden-row provenance lifecycle. Only ``approved`` rows are authoritative
# expected outputs; ``candidate`` is the conservative default when provenance
# has not yet been reviewed.
GOLDEN_PROVENANCE_STATES = (
    "candidate",
    "human_reviewed",
    "approved",
    "deprecated",
)


def golden_provenance(pair: EvalCase) -> str:
    """Return a golden row's provenance state (default ``candidate``)."""
    metadata = pair.metadata or {}
    value = (
        str(metadata.get("provenance") or metadata.get("golden_status") or "candidate")
        .strip()
        .lower()
    )
    return value if value in GOLDEN_PROVENANCE_STATES else "candidate"


def prepare_golden_pairs_for_run(
    golden_pairs: Iterable[EvalCase],
    *,
    include_golden_output: bool,
) -> list[EvalCase]:
    """Use golden dataset rows as either input-only rows or reference rows.

    The input is always used. When ``include_golden_output`` is set, the row's
    expected output is only treated as authoritative if its provenance is
    ``approved``. Non-approved rows fall back to input-only so an unreviewed
    "golden" answer never becomes a reference.
    """
    prepared: list[EvalCase] = []
    for pair in golden_pairs:
        expected = _reference_output(pair)
        provenance = golden_provenance(pair)
        use_expected = include_golden_output and provenance == "approved"
        metadata = {
            **pair.metadata,
            "golden_dataset_row": True,
            "golden_provenance": provenance,
            "expected_included": use_expected,
        }
        if include_golden_output and not use_expected:
            metadata["expected_withheld_reason"] = "provenance_not_approved"
        prepared.append(
            replace(
                pair,
                output=None if not use_expected else pair.output,
                expected=expected if use_expected else None,
                metadata=metadata,
            )
        )
    return prepared


def _reference_output(pair: EvalCase) -> Any:
    for value in (pair.expected, pair.output):
        if value not in (None, ""):
            return value
    return None


def _pair_link_values(pair: EvalCase, *, link_key: str) -> list[str]:
    metadata = pair.metadata or {}
    values: list[str] = []
    candidate_keys = (
        link_key,
        "golden_id",
        "golden_dataset_id",
        "row_id",
        "case_id",
        "id",
    )
    for key in candidate_keys:
        value = metadata.get(key)
        if value not in (None, ""):
            values.append(f"{key}:{value}")
    normalized_input = _normalize_for_link(pair.input)
    if normalized_input:
        values.append(f"input:{normalized_input}")
    return values


def _normalize_for_link(value: Any) -> str:
    if value in (None, ""):
        return ""
    if isinstance(value, str):
        text = value
    else:
        text = json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
    return " ".join(text.lower().strip().split())


def pairs_for_target_scope(
    pairs: Iterable[EvalCase],
    *,
    target_scope: str | None,
) -> list[EvalCase]:
    """Materialize evidence rows for a smart-sequence target scope."""
    if not target_scope:
        return list(pairs)
    scoped: list[EvalCase] = []
    for pair in pairs:
        if target_scope in {"single_message", "message_response_pair"}:
            scoped.append(
                replace(
                    pair,
                    history=[],
                    trace=[],
                    metadata={**pair.metadata, "eval_unit": "message_response_pair"},
                )
            )
            continue
        if target_scope == "agent_loop":
            loop_pairs = _agent_loop_pairs(pair)
            if loop_pairs:
                scoped.extend(loop_pairs)
            else:
                scoped.append(
                    replace(
                        pair,
                        history=[],
                        trace=[],
                        metadata={**pair.metadata, "eval_unit": "agent_loop"},
                    )
                )
            continue
        if target_scope == "trace":
            if not pair.trace:
                continue
            scoped.append(
                replace(
                    pair,
                    metadata={**pair.metadata, "eval_unit": "agent_session_trace"},
                )
            )
            continue
        if target_scope == "conversation":
            if not pair.history:
                continue
            scoped.append(
                replace(pair, metadata={**pair.metadata, "eval_unit": "conversation"})
            )
            continue
        if target_scope == "single_agent":
            scoped.append(
                replace(pair, metadata={**pair.metadata, "eval_unit": "agent_call"})
            )
            continue
        if target_scope == "multi_agent":
            if not _looks_multi_agent(pair):
                continue
            scoped.append(
                replace(pair, metadata={**pair.metadata, "eval_unit": "workflow_trace"})
            )
            continue
        scoped.append(pair)
    return scoped


def _looks_multi_agent(pair: EvalCase) -> bool:
    agent_names = set()
    for trace in pair.trace:
        content = trace.get("content") if isinstance(trace, dict) else {}
        if isinstance(content, dict):
            for key in ("agent", "agent_name", "target_agent", "handoff_agent"):
                value = content.get(key)
                if value:
                    agent_names.add(str(value))
        subtype = trace.get("subtype") if isinstance(trace, dict) else None
        if subtype and "handoff" in str(subtype).lower():
            return True
    return len(agent_names) > 1


def _agent_loop_pairs(pair: EvalCase) -> list[EvalCase]:
    traces = pair.trace
    loop_pairs: list[EvalCase] = []
    for index, trace in enumerate(traces):
        if not isinstance(trace, dict):
            continue
        loop_pairs.append(
            replace(
                pair,
                history=[],
                trace=[trace],
                metadata={
                    **pair.metadata,
                    "eval_unit": "agent_loop",
                    "loop_index": index,
                    "loop_type": trace.get("subtype") or trace.get("type"),
                },
            )
        )
    return loop_pairs
