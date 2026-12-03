"""Build review drafts from scored eval rows and authored regression cases."""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
from hashlib import sha256
from pathlib import Path
from typing import Any

from .artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    _normalize_numbers,
    encode_artifact,
    parse_artifact,
    read_matrix_case,
    validate_json,
    verify_record,
)
from .contracts import EvalCase
from .promptfoo import VERIFY_BYTES, _matched_rows, verify_promptfoo
from .system_verifier import SYSTEM_REPLAY_TIMEOUT, verify_system_archive

REQUEST_SCHEMA = "open-evals-dataset-candidates-request-v1"
RECORD_SCHEMA = "open-evals-dataset-candidates-v1"
RANKED_REQUEST_SCHEMA = "open-evals-dataset-candidates-request-v2"
RANKED_RECORD_SCHEMA = "open-evals-dataset-candidates-v2"
REQUEST_BYTES = VERIFY_BYTES + 4096
SYSTEM_SOURCE_COMMANDS = frozenset(
    {
        "dataset-candidates",
        "dataset-revision-prepare",
        "dataset-revision-verify",
        "dataset-revision-workspace",
    }
)
_MAX_ROWS = 1000
_MAX_COHORT_MEMBERS = 16
_PERCENT_SCALE = 10_000
_PROMPTFOO_CASE_FIELDS = ("input", "expected", "context", "history")
_BUG_FIELDS = {
    "bug_id",
    "case_id",
    "target_slug",
    "dataset_name",
    "input",
    "output",
    "failed_output",
    "expected",
    "context",
    "history",
    "trace",
    "metadata",
}


@dataclass(frozen=True)
class DatasetCandidate:
    pair: EvalCase
    source_reason: str
    score: float | None = None


def validate_candidate_options(
    dataset_kind: str, selection: str, min_score: float, limit: int | None
) -> None:
    if dataset_kind not in ("golden", "adversarial"):
        raise ValueError("dataset_kind must be golden or adversarial")
    if selection not in ("passed", "failed", "both"):
        raise ValueError("selection must be passed, failed, or both")
    if not 0 <= min_score <= 100 or not math.isfinite(min_score):
        raise ValueError("min_score must be between 0 and 100")
    if limit is not None and (type(limit) is not int or not 1 <= limit <= _MAX_ROWS):
        raise ValueError("limit must be an integer between 1 and 1000")


def _by_row_id(rows: Iterable[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    indexed = {}
    for row in rows:
        if not isinstance(row, dict) or not row.get("row_id"):
            raise ValueError("Evaluation evidence is missing a row identity")
        key = str(row["row_id"])
        if key in indexed:
            raise ValueError("Evaluation evidence contains duplicate row identities")
        indexed[key] = row
    return indexed


def select_evaluation_candidates(
    pairs: list[EvalCase],
    *,
    result_rows: Iterable[dict[str, Any]],
    gate_rows: Iterable[dict[str, Any]],
    selection: str,
    min_score: float,
    max_candidates: int,
    source_metadata: dict[str, Any],
    rank_by: str | None = None,
) -> list[DatasetCandidate]:
    results, gates = _by_row_id(result_rows), _by_row_id(gate_rows)
    expected_ids = {str(pair.metadata["row_id"]) for pair in pairs}
    if not results.keys() <= expected_ids or not gates.keys() <= results.keys():
        raise ValueError(
            "EvaluationExecution result does not match its sealed dataset rows"
        )

    candidates = []
    for pair in pairs:
        row_id = str(pair.metadata["row_id"])
        gate = gates.get(row_id)
        if (
            gate is None
            or gate.get("inconclusive_evaluators")
            or not isinstance(gate.get("passed"), bool)
        ):
            continue
        if "evaluator_decisions" in gate and not gate["evaluator_decisions"]:
            continue
        passed, score = gate["passed"], gate.get("weighted_score")
        if (selection == "passed" and not passed) or (selection == "failed" and passed):
            continue
        metadata = {**pair.metadata, **source_metadata}
        floor_score = score
        if rank_by is not None:
            metric = next(
                (
                    item
                    for item in gate["evaluator_decisions"]
                    if item["evaluator_name"] == rank_by
                ),
                None,
            )
            if (
                metric is None
                or type(metric["score"]) not in (int, float)
                or (selection == "failed" and metric["passed"])
            ):
                continue
            floor_score = metric["score"]
            metadata["candidate_ranking"] = {
                "evaluator": rank_by,
                "score": _normalize_numbers(floor_score),
                "passed": metric["passed"],
            }
        if passed and floor_score is not None and float(floor_score) < float(min_score):
            continue
        row = results[row_id]
        output = row.get("output")
        if output in (None, ""):
            continue
        candidates.append(
            DatasetCandidate(
                replace(
                    pair,
                    output=output,
                    input=row.get("input", pair.input),
                    context=row.get("context", pair.context),
                    history=row.get("history", pair.history),
                    trace=row.get("trace", pair.trace),
                    metadata=metadata,
                ),
                "passed_eval" if passed else "failed_eval",
                float(score) if score is not None else None,
            )
        )
        if len(candidates) >= max_candidates:
            break
    return candidates


def group_bug_candidates(
    cases: list[dict[str, Any]], *, slug: str, dataset_name: str | None
) -> dict[str, list[DatasetCandidate]]:
    groups: dict[str, list[DatasetCandidate]] = {}
    for index, case in enumerate(cases):
        name = str(case.get("dataset_name") or dataset_name or f"{slug}_bugs")
        if dataset_name and name != dataset_name:
            continue
        metadata = {
            **(case["metadata"] if isinstance(case.get("metadata"), dict) else {}),
            "id": case.get("bug_id") or case.get("case_id") or f"bug-{index + 1}",
            "case_id": case.get("case_id") or case.get("bug_id"),
            "source_reason": "bug",
            "dataset_kind": "adversarial",
            "source_kind": "bug_case",
            "target_slug": slug,
        }
        pair = EvalCase(
            input=case.get("input"),
            output=case.get("failed_output", case.get("output")),
            expected=case.get("expected"),
            context=case.get("context"),
            history=case.get("history") or [],
            trace=case.get("trace") or [],
            metadata=metadata,
        )
        groups.setdefault(name, []).append(DatasetCandidate(pair, "bug"))
    return groups


def candidate_row(
    pair: EvalCase,
    *,
    slug: str,
    dataset_name: str,
    dataset_kind: str,
    source_reason: str,
    score: float | None,
    fingerprint: Callable[[Any], str] = _fingerprint,
) -> dict[str, Any]:
    """Project a review draft while keeping failed output out of reference answers."""
    existing = pair.metadata or {}
    use_output = dataset_kind == "golden" and source_reason == "passed_eval"
    needs_reference = dataset_kind == "golden" and pair.expected in (None, "")
    metadata = {
        **existing,
        "id": existing.get("id") or existing.get("case_id") or fingerprint(pair.input),
        "target_slug": slug,
        "dataset_name": dataset_name,
        "dataset_kind": dataset_kind,
        "source_reason": source_reason,
        "provenance": "candidate",
        "weighted_score": score,
        "requires_expected": needs_reference and not use_output,
    }
    row = {"input": pair.input, "metadata": metadata}
    if dataset_kind != "golden":
        row["output"] = pair.output
    for key, value in (
        ("expected", pair.output if needs_reference and use_output else pair.expected),
        ("context", pair.context),
        ("history", pair.history),
        ("trace", pair.trace),
    ):
        if value not in (None, "", [], {}):
            row[key] = value
    return row


def project_candidate_groups(
    groups: dict[str, list[DatasetCandidate]],
    *,
    slug: str,
    dataset_kind: str,
    limit: int | None,
    fingerprint: Callable[[Any], str] = _fingerprint,
) -> list[dict[str, Any]]:
    results = []
    for name, group in groups.items():
        rows, seen = [], set()
        examined = group[:limit]
        for candidate in examined:
            pair = candidate.pair
            metadata = pair.metadata or {}
            expected = pair.expected if pair.expected not in (None, "") else pair.output
            key = (
                str(
                    metadata.get("row_id")
                    or metadata.get("id")
                    or metadata.get("case_id")
                    or ""
                ),
                fingerprint(pair.input),
                fingerprint(expected),
            )
            if key not in seen:
                seen.add(key)
                rows.append(
                    candidate_row(
                        pair,
                        slug=slug,
                        dataset_name=name,
                        dataset_kind=dataset_kind,
                        source_reason=candidate.source_reason,
                        score=candidate.score,
                        fingerprint=fingerprint,
                    )
                )
        results.append(
            {
                "dataset_name": name,
                "candidate_count": len(group),
                "row_count": len(rows),
                "skipped_duplicates": len(examined) - len(rows),
                "rows": rows,
            }
        )
    return results


def _bug_source(source: Any) -> tuple[list[dict[str, Any]], str]:
    fields = {"kind", "format", "text", "sha256"}
    item = _fields(source, fields, fields)
    if item["format"] not in ("json", "jsonl") or not isinstance(item["text"], str):
        raise ArtifactError("invalid_bug_case_source")
    raw = item["text"].encode("utf-8")
    if len(raw) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    digest = sha256(raw).hexdigest()
    if digest != item["sha256"]:
        raise ArtifactError("bug_case_source_pin_mismatch")
    if item["format"] == "jsonl":
        lines = [line for line in raw.splitlines() if line.strip()]
        if len(lines) > _MAX_ROWS:
            raise ArtifactError("bug_case_count_outside_limits")
        cases = [parse_artifact(line, PLAN_BYTES) for line in lines]
    else:
        cases = parse_artifact(raw, PLAN_BYTES)
        if isinstance(cases, dict):
            cases = cases.get("bugs") or cases.get("items") or [cases]
    if not isinstance(cases, list) or not 1 <= len(cases) <= _MAX_ROWS:
        raise ArtifactError("bug_case_count_outside_limits")
    for case in cases:
        _fields(case, {"input"}, _BUG_FIELDS)
        for key in ("bug_id", "case_id", "target_slug", "dataset_name"):
            if key in case:
                _identifier(case[key])
        if "metadata" in case and not isinstance(case["metadata"], dict):
            raise ArtifactError("invalid_bug_case_metadata")
        for key in ("history", "trace"):
            if key in case and (
                not isinstance(case[key], list)
                or any(not isinstance(row, dict) for row in case[key])
            ):
                raise ArtifactError("invalid_bug_case_evidence")
    validate_json(cases)
    return cases, digest


def _run_source(
    source: Any,
    *,
    dataset_name: str | None,
    selection: str,
    min_score: float,
    rank_by: str | None,
) -> tuple[dict[str, list[DatasetCandidate]], str]:
    fields = {"kind", "record", "expected_fingerprint"}
    item = _fields(source, fields, fields)
    record = item["record"]
    if (
        not isinstance(record, dict)
        or not isinstance(item["expected_fingerprint"], str)
        or record.get("fingerprint") != item["expected_fingerprint"]
    ):
        raise ArtifactError("candidate_run_pin_mismatch")
    verified = verify_record(record)
    plan = record["plan"]
    rows = plan["rows"]
    pairs = [read_matrix_case(row) for row in rows]
    return {
        dataset_name or plan["dataset"]: select_evaluation_candidates(
            pairs,
            result_rows=rows,
            gate_rows=_scored_gates(record, rank_by),
            selection=selection,
            min_score=min_score,
            max_candidates=_MAX_ROWS,
            source_metadata={"source_run_fingerprint": verified["fingerprint"]},
            rank_by=rank_by,
        )
    }, verified["fingerprint"]


def _scored_gates(record: dict[str, Any], rank_by: str | None) -> list[dict[str, Any]]:
    if rank_by is not None and rank_by not in {
        spec["name"] for spec in record["plan"]["evaluators"]
    }:
        raise ArtifactError("candidate_ranking_unknown_evaluator")
    unusable = {row["row_id"] for row in record["unusable_metrics"]}
    return [
        gate
        for gate in record["gates"]["rows"]["rows"]
        if gate["row_id"] not in unusable
    ]


def _promptfoo_candidate_case(row_id: str, row: dict[str, Any]) -> EvalCase:
    authored = (row.get("testCase") or {}).get("vars") or {}
    observed = row.get("vars") or {}
    case = {}
    for name in _PROMPTFOO_CASE_FIELDS:
        if (
            name in authored
            and name in observed
            and encode_artifact(authored[name]) != encode_artifact(observed[name])
        ):
            raise ArtifactError("candidate_promptfoo_case_conflict")
        if name in authored:
            case[name] = authored[name]
        elif name in observed:
            case[name] = observed[name]
    if case.get("input") in (None, "", [], {}):
        raise ArtifactError("candidate_promptfoo_input_required")
    history = case.get("history", [])
    if not isinstance(history, list) or any(
        not isinstance(turn, dict) for turn in history
    ):
        raise ArtifactError("candidate_promptfoo_invalid_history")
    return EvalCase(**case, metadata={"id": row_id, "row_id": row_id})


def _promptfoo_source(
    source: Any,
    *,
    dataset_name: str | None,
    selection: str,
    min_score: float,
    rank_by: str | None,
) -> tuple[dict[str, list[DatasetCandidate]], str]:
    replay_fields = {"report", "export", "expected_plan_fingerprint"}
    fields = replay_fields | {"kind", "expected_fingerprint"}
    item = _fields(source, fields, fields)
    report = item["report"]
    if (
        not isinstance(report, dict)
        or not isinstance(item["expected_fingerprint"], str)
        or report.get("fingerprint") != item["expected_fingerprint"]
    ):
        raise ArtifactError("candidate_run_pin_mismatch")
    verified = verify_promptfoo({key: item[key] for key in replay_fields})
    plan = report["plan"]
    manifest = {row["row_id"]: row["evaluators"] for row in plan["rows"]}
    rows = _matched_rows(plan, item["export"], manifest)
    gates = {gate["row_id"]: gate for gate in _scored_gates(report, rank_by)}
    pairs, results = [], []
    for row_id in manifest:
        if row_id not in gates:
            continue
        row = rows[row_id]
        response = row.get("response")
        output = response.get("output") if isinstance(response, dict) else None
        if output in (None, ""):
            continue
        pairs.append(_promptfoo_candidate_case(row_id, row))
        results.append({"row_id": row_id, "output": output})
    return {
        dataset_name or plan["dataset"]: select_evaluation_candidates(
            pairs,
            result_rows=results,
            gate_rows=[gates[row["row_id"]] for row in results],
            selection=selection,
            min_score=min_score,
            max_candidates=_MAX_ROWS,
            source_metadata={
                "source_kind": "promptfoo_import",
                "source_run_fingerprint": verified["fingerprint"],
            },
            rank_by=rank_by,
        )
    }, verified["fingerprint"]


def _system_source(
    source: Any,
    *,
    system_verifier: Path | None,
    slug: str,
    dataset_name: str | None,
    selection: str,
    min_score: float,
    rank_by: str,
) -> tuple[dict[str, list[DatasetCandidate]], dict[str, Any]]:
    if system_verifier is None:
        raise ArtifactError("candidate_system_verifier_required")
    request = encode_artifact(
        {"source": source, "target_slug": slug, "evaluator": rank_by}
    )
    if len(request) > REQUEST_BYTES:
        raise ArtifactError("artifact_too_large")
    try:
        projected = parse_artifact(
            verify_system_archive(
                system_verifier,
                SYSTEM_REPLAY_TIMEOUT,
                "dataset-candidate-rows",
                request,
            ),
            RECORD_BYTES,
        )
    except ArtifactError as exc:
        raise ArtifactError("candidate_system_replay_mismatch") from exc
    path = projected.get("output_path", [])
    if path != source.get("output_path", []):
        raise ArtifactError("candidate_system_replay_mismatch")
    members = {
        "binding_fingerprint": projected["binding_fingerprint"],
        "output_id": projected["output_id"],
        **({"output_path": path} if path else {}),
        "member_fingerprints": projected["member_fingerprints"],
    }
    output_scope = (
        {"system_output_id": members["output_id"], "system_output_path": path}
        if path
        else {}
    )
    rows = projected["rows"]
    pairs = [
        EvalCase(
            input=row["input"],
            metadata={
                "id": row["row_id"],
                "row_id": row["row_id"],
                "source_kind": "system",
                "source_run_fingerprint": row["source_fingerprint"],
                "system_binding_fingerprint": members["binding_fingerprint"],
                **output_scope,
            },
        )
        for row in rows
    ]
    candidates = select_evaluation_candidates(
        pairs,
        result_rows=rows,
        gate_rows=[
            {
                "row_id": row["row_id"],
                "passed": row["passed"],
                "weighted_score": row["score"],
                "evaluator_decisions": [
                    {
                        "evaluator_name": rank_by,
                        "score": row["score"],
                        "passed": row["evaluator_passed"],
                    }
                ],
            }
            for row in rows
        ],
        selection=selection,
        min_score=min_score,
        max_candidates=_MAX_ROWS,
        source_metadata={},
        rank_by=rank_by,
    )
    info = {"kind": "system", **members}
    return {dataset_name or slug: candidates}, {
        **info,
        "fingerprint": _fingerprint(info),
    }


def _cohort_instrument(
    record: dict[str, Any], archive_kind: str, evaluator: str
) -> str:
    plan = record["plan"]
    if record.get("unexecuted_row_ids"):
        raise ArtifactError("candidate_cohort_requires_complete_members")
    instrument = {key: value for key, value in plan.items() if key != "rows"}
    all_evaluators = [spec["name"] for spec in plan["evaluators"]]
    if archive_kind == "promptfoo":
        instrument.pop("source_sha256")
        scopes = {tuple(sorted(row["evaluators"])) for row in plan["rows"]}
    else:
        scopes = {
            tuple(
                sorted(
                    set(
                        row.get("metadata", {}).get("evaluator_names") or all_evaluators
                    )
                )
            )
            for row in plan["rows"]
        }
    if len(scopes) != 1:
        raise ArtifactError("candidate_cohort_heterogeneous_evaluator_scope")
    [scope] = scopes
    if evaluator not in scope:
        raise ArtifactError("candidate_cohort_ranking_evaluator_not_applied")
    return _fingerprint(
        {"archive_kind": archive_kind, "plan": instrument, "row_evaluators": scope}
    )


def _cohort_source(
    source: Any,
    *,
    dataset_name: str | None,
    selection: str,
    min_score: float,
    rank_by: str,
) -> tuple[dict[str, list[DatasetCandidate]], dict[str, Any]]:
    fields = {"kind", "members"}
    members = _fields(source, fields, fields)["members"]
    if not isinstance(members, list) or not 2 <= len(members) <= _MAX_COHORT_MEMBERS:
        raise ArtifactError("candidate_cohort_size_outside_limits")
    archive_kind = members[0].get("kind") if isinstance(members[0], dict) else None
    if archive_kind not in ("run", "promptfoo") or any(
        not isinstance(member, dict) or member.get("kind") != archive_kind
        for member in members
    ):
        raise ArtifactError("candidate_cohort_requires_same_archive_kind")

    archive_field = "record" if archive_kind == "run" else "report"
    read_member = _run_source if archive_kind == "run" else _promptfoo_source
    instruments: set[str] = set()
    fingerprints: set[str] = set()
    row_ids: set[str] = set()
    groups: dict[str, list[DatasetCandidate]] = {}
    for member in members:
        eligible, fingerprint = read_member(
            member,
            dataset_name=dataset_name,
            selection=selection,
            min_score=min_score,
            rank_by=rank_by,
        )
        if fingerprint in fingerprints:
            raise ArtifactError("candidate_cohort_duplicate_member")
        fingerprints.add(fingerprint)
        record = member[archive_field]
        instruments.add(_cohort_instrument(record, archive_kind, rank_by))
        if len(instruments) != 1:
            raise ArtifactError("candidate_cohort_instrument_mismatch")
        member_ids = {row["row_id"] for row in record["plan"]["rows"]}
        if not row_ids.isdisjoint(member_ids):
            raise ArtifactError("candidate_cohort_overlapping_rows")
        row_ids.update(member_ids)
        [(name, rows)] = eligible.items()
        groups.setdefault(name, []).extend(rows)

    [instrument] = instruments
    binding = {
        "archive_kind": archive_kind,
        "instrument_fingerprint": instrument,
        "member_fingerprints": sorted(fingerprints),
    }
    return groups, {
        "kind": "cohort",
        **binding,
        "fingerprint": _fingerprint(
            {"schema": "open-evals-dataset-candidate-cohort-v1", **binding}
        ),
    }


def _read_ranking(value: Any, dataset_kind: str, selection: str) -> dict[str, Any]:
    fields = {"evaluator", "fraction_basis_points"}
    ranking = _fields(value, fields, fields)
    fraction = ranking["fraction_basis_points"]
    if type(fraction) is not int or not 1 <= fraction <= _PERCENT_SCALE:
        raise ArtifactError("candidate_ranking_fraction_outside_limits")
    golden = dataset_kind == "golden"
    if (golden and selection != "passed") or (not golden and selection == "passed"):
        raise ArtifactError("candidate_ranking_incompatible_selection")
    return {
        "evaluator": _identifier(ranking["evaluator"]),
        "fraction_basis_points": fraction,
        "order": "highest_score" if golden else "lowest_score",
    }


def build_dataset_candidate_artifact(
    value: Any, *, system_verifier: Path | None = None
) -> dict[str, Any]:
    required = {
        "schema",
        "target_slug",
        "dataset_kind",
        "source",
        "selection",
        "min_score",
        "limit",
    }
    schema = value.get("schema") if isinstance(value, dict) else None
    if schema == RANKED_REQUEST_SCHEMA:
        required.add("ranking")
    request = _fields(value, required, required | {"dataset_name"})
    if schema not in (REQUEST_SCHEMA, RANKED_REQUEST_SCHEMA):
        raise ArtifactError("unsupported_candidate_request")
    slug = _identifier(request["target_slug"])
    name = request.get("dataset_name")
    if name is not None:
        _identifier(name)
    kind, selection, minimum, limit = (
        request["dataset_kind"],
        request["selection"],
        request["min_score"],
        request["limit"],
    )
    try:
        if type(minimum) not in (float, int):
            raise ValueError("min_score must be a number")
        validate_candidate_options(kind, selection, minimum, limit)
        ranking = (
            _read_ranking(request["ranking"], kind, selection)
            if schema == RANKED_REQUEST_SCHEMA
            else None
        )
        rank_by = ranking["evaluator"] if ranking else None
        source = request["source"]
        if not isinstance(source, dict):
            raise ArtifactError("invalid_candidate_source")
        source_kind = source.get("kind")
        if source_kind == "cohort":
            if rank_by is None:
                raise ArtifactError("candidate_cohort_requires_ranked_request")
            validate_json(request)
            if len(encode_artifact(request)) > REQUEST_BYTES:
                raise ArtifactError("artifact_too_large")
            groups, source_info = _cohort_source(
                source,
                dataset_name=name,
                selection=selection,
                min_score=minimum,
                rank_by=rank_by,
            )
        elif source_kind == "system":
            if rank_by is None:
                raise ArtifactError("candidate_system_requires_ranked_request")
            groups, source_info = _system_source(
                source,
                system_verifier=system_verifier,
                slug=slug,
                dataset_name=name,
                selection=selection,
                min_score=minimum,
                rank_by=rank_by,
            )
        elif source_kind == "run":
            groups, digest = _run_source(
                source,
                dataset_name=name,
                selection=selection,
                min_score=minimum,
                rank_by=rank_by,
            )
        elif source_kind == "promptfoo":
            groups, digest = _promptfoo_source(
                source,
                dataset_name=name,
                selection=selection,
                min_score=minimum,
                rank_by=rank_by,
            )
        elif source_kind == "bugs":
            if ranking:
                raise ArtifactError("candidate_ranking_requires_scored_archive")
            if selection != "both":
                raise ArtifactError("bug_cases_require_selection_both")
            cases, digest = _bug_source(source)
            if any(case.get("target_slug", slug) != slug for case in cases):
                raise ArtifactError("bug_case_target_mismatch")
            groups = group_bug_candidates(cases, slug=slug, dataset_name=name)
        else:
            raise ArtifactError("invalid_candidate_source")
        if source_kind not in ("cohort", "system"):
            source_info = {"kind": source_kind, "fingerprint": digest}
    except ArtifactError:
        raise
    except UnicodeError as exc:
        raise ArtifactError("invalid_candidate_text") from exc
    except ValueError as exc:
        raise ArtifactError("invalid_candidate_options_or_evidence") from exc
    output_limit = limit
    if ranking:
        [population] = groups.values()
        direction = -1 if kind == "golden" else 1
        population.sort(
            key=lambda item: (
                direction * item.pair.metadata["candidate_ranking"]["score"],
                item.pair.row_id,
            )
        )
        quota = (
            len(population) * ranking["fraction_basis_points"] + _PERCENT_SCALE - 1
        ) // _PERCENT_SCALE
        ranking["quota_before_limit"] = quota
        output_limit = min(quota, limit or _MAX_ROWS)
    body = {
        "schema": RANKED_RECORD_SCHEMA if ranking else RECORD_SCHEMA,
        "status": "candidate",
        "target_slug": slug,
        "dataset_kind": kind,
        "source": source_info,
        "selection": {
            "filter": selection,
            "min_score": minimum,
            "limit": limit,
            **({"ranking": ranking} if ranking else {}),
        },
        "results": project_candidate_groups(
            groups, slug=slug, dataset_kind=kind, limit=output_limit
        ),
    }
    result = {**body, "fingerprint": _fingerprint(body)}
    if len(encode_artifact(result)) > RECORD_BYTES:
        raise ArtifactError("candidate_report_too_large")
    return result
