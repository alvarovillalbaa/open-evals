"""Resolve an admitted evaluation's contracts and exact input rows."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import replace
from typing import Any

from .contracts import EvalCase, EvalDatasetContract, EvalSetContract
from .datasets import (
    assign_row_metadata,
    load_dataset_bytes,
    pairs_for_target_scope,
    prepare_golden_pairs_for_run,
)


class PinnedRunInputError(ValueError):
    """The resolved contracts or cases disagree with their admitted pins."""


def resolve_pinned_run_contracts(
    eval_set: EvalSetContract | None,
    plan: dict[str, Any],
    *,
    load_dataset_identity: Callable[[], tuple[str, str]],
) -> tuple[EvalSetContract, EvalDatasetContract]:
    """Keep registry order and bind the one dataset identity from the host ledger."""
    if eval_set is None:
        raise PinnedRunInputError("Pinned eval target is not registered")
    if eval_set.name != plan["eval_set_name"]:
        raise PinnedRunInputError("Pinned eval-set identity does not match")
    names = tuple(str(value) for value in plan["evaluator_names"])
    selected = set(names)
    if not names or len(names) != len(selected):
        raise PinnedRunInputError("Pinned evaluators must be non-empty and unique")
    if unknown := sorted(selected - {item.name for item in eval_set.evaluators}):
        raise PinnedRunInputError(f"Pinned evaluators are not registered: {unknown}")
    eval_set = replace(
        eval_set,
        evaluators=tuple(item for item in eval_set.evaluators if item.name in selected),
    )
    if len(plan["datasets"]) != 1:
        raise PinnedRunInputError(
            "Canonical runs require exactly one pinned DatasetRevision"
        )
    key, kind = load_dataset_identity()
    dataset = resolve_pinned_dataset(
        eval_set, plan["datasets"][0], key=key, kind=kind, evaluator_names=names
    )
    return eval_set, dataset


def resolve_pinned_dataset(
    eval_set: EvalSetContract,
    ref: dict[str, Any],
    *,
    key: str,
    kind: str,
    evaluator_names: tuple[str, ...],
) -> EvalDatasetContract:
    """Resolve the dataset contract used by admission and by the worker."""
    dataset = next(
        (item for item in eval_set.datasets if item.name == ref["name"]), None
    )
    if (
        dataset is None
        and kind == "real_world_snapshot"
        and ref.get("source_kind") == "production_snapshot"
    ):
        dataset = EvalDatasetContract(
            name=key,
            dataset_kind="real_world_snapshot",
            source_kind="production_snapshot",
            evaluator_names=evaluator_names,
            required=True,
            metadata={"production_snapshot": True},
        )
    if dataset is None:
        raise PinnedRunInputError("Pinned dataset is not in the eval-set contract")
    if key != ref["name"]:
        raise PinnedRunInputError("DatasetRevision identity does not match the plan")
    return dataset


def select_pinned_rows(
    pairs: Sequence[EvalCase],
    *,
    row_ids: Sequence[str],
    row_limit: int | None,
) -> list[EvalCase]:
    """Select an admitted list in its recorded order, or take the first rows."""
    if row_ids:
        by_row_id = {str(pair.metadata["row_id"]): pair for pair in pairs}
        if missing := [row_id for row_id in row_ids if row_id not in by_row_id]:
            raise PinnedRunInputError(
                f"Pinned sampling rows are missing from DatasetRevision: {missing}"
            )
        selected = [by_row_id[row_id] for row_id in row_ids]
    else:
        selected = list(pairs[: int(row_limit) if row_limit is not None else None])
    if row_limit is not None and len(selected) != int(row_limit):
        raise PinnedRunInputError("Pinned row_limit does not match selected rows")
    if not selected:
        raise PinnedRunInputError("Pinned dataset selection produced no rows")
    return selected


def prepare_pinned_dataset_rows(
    dataset: EvalDatasetContract,
    *,
    data: bytes,
    filename: str,
    expected_row_count: int,
    plan: dict[str, Any],
    row_limit: int | None,
) -> list[EvalCase]:
    """Replay the host's admitted rows from the already verified attachment bytes."""
    pairs = load_dataset_bytes(dataset, data=data, filename=filename)
    if len(pairs) != expected_row_count:
        raise PinnedRunInputError("Dataset row count does not match its sealed version")
    if dataset.dataset_kind == "golden":
        pairs = prepare_golden_pairs_for_run(
            pairs, include_golden_output=bool(plan["include_golden_output"])
        )
    sampling = plan.get("sampling") or {}
    scoped = pairs_for_target_scope(
        assign_row_metadata(pairs), target_scope=sampling.get("target_scope")
    )
    row_ids = tuple(str(value) for value in sampling.get("row_ids") or ())
    return select_pinned_rows(scoped, row_ids=row_ids, row_limit=row_limit)
