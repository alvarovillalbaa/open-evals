"""Prepare blinded output views and replay review decisions against pinned sources."""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from decimal import Decimal
from hashlib import sha256
from typing import Any

from ..artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    parse_artifact,
    read_matrix_case,
    validate_json,
    verify_record,
)
from .consensus import consensus
from .heldout import (
    _bounded,
    _pin,
    _proportion,
    _read_review_receipts,
    _reference_resolution,
)

REQUEST_SCHEMA = "open-evals-human-review-request-v1"
CAPTURE_REQUEST_SCHEMA = "open-evals-human-review-captured-request-v1"
ARCHIVED_REQUEST_SCHEMA = "open-evals-human-review-archived-request-v1"
CAPTURE_SCHEMA = "open-evals-human-review-capture-v1"
PLAN_SCHEMA = "open-evals-human-review-plan-v1"
VIEW_SCHEMA = "open-evals-human-review-view-v1"
REPORT_SCHEMA = "open-evals-human-review-report-v1"
HUMAN_REVIEW_INPUT_BYTES = 2 * RECORD_BYTES + 4096
HUMAN_REVIEW_CAPTURE_INPUT_BYTES = 20 * 1024 * 1024
_PAIRWISE = ("pairwise", "pick_best")
_SINGLE = (
    "critique_single",
    "strategy_explanation",
    "rubric_scoring",
    "tournament_rank",
    "edit_to_perfection",
    "scratch_then_compare",
    "safety_check",
)
_MAX_ROWS = 128
_MAX_TEXT = 100_000
_PLAN_FIELDS = {
    "schema",
    "review_id",
    "kind",
    "agreement_tolerance",
    "sources",
    "items",
}
_VIEW_FIELDS = {"schema", "id", "instructions", "outputs"}


class ReviewSourceError(ValueError):
    """Authorized source rows could not be projected into a blind view."""


def validate_review_dataset_rows(
    manifest: dict[str, Any],
    *,
    row_count: int,
    rows_checksum: str,
    attachment_checksum: str,
    read_rows: Callable[[], bytes],
) -> list[str]:
    """Compare a sealed manifest's row IDs with the verified dataset attachment."""
    row_ids = manifest.get("row_ids")
    if (
        manifest.get("schema") != "eval_dataset_manifest"
        or manifest.get("schema_version") != 1
        or manifest.get("normalized_rows_checksum") != rows_checksum
        or attachment_checksum != rows_checksum
        or manifest.get("row_count") != row_count
        or not isinstance(row_ids, list)
        or len(row_ids) != row_count
        or any(not isinstance(key, str) or not key.strip() for key in row_ids)
    ):
        raise ReviewSourceError("inconsistent_row_manifest")
    try:
        rows = [
            json.loads(line)
            for line in read_rows().decode("utf-8").splitlines()
            if line.strip()
        ]
    except (UnicodeError, ValueError) as exc:
        raise ReviewSourceError("invalid_dataset_jsonl") from exc
    if any(
        not isinstance(row, dict)
        or not isinstance(row.get("metadata"), dict)
        or not isinstance(row["metadata"].get("row_id"), str)
        for row in rows
    ):
        raise ReviewSourceError("dataset_row_id_missing")
    if row_ids != [row["metadata"]["row_id"] for row in rows]:
        raise ReviewSourceError("manifest_row_id_mismatch")
    return row_ids


def validate_review_item_selection(
    source_hashes: Sequence[str],
    *,
    dataset_row_ids: Iterable[str],
    row_limit: int | None,
    planned_row_ids: object,
    hash_row_id: Callable[[str], str],
) -> list[str]:
    """Resolve stored item hashes to unique dataset rows in the pinned order."""
    if not source_hashes or row_limit != len(source_hashes):
        raise ReviewSourceError("review_item_count_mismatch")
    counts: Counter[str] = Counter()
    by_hash: dict[str, str] = {}
    for row_id in dataset_row_ids:
        key = hash_row_id(row_id)
        counts[key] += 1
        by_hash[key] = row_id
    if any(counts[key] != 1 for key in source_hashes):
        raise ReviewSourceError("review_item_row_not_unique")
    selected = [by_hash[key] for key in source_hashes]
    if selected != planned_row_ids:
        raise ReviewSourceError("review_item_order_mismatch")
    return selected


def review_source_row_ids(payload: dict[str, Any]) -> list[str]:
    rows = payload.get("rows")
    if not isinstance(rows, list) or any(
        not isinstance(row, dict)
        or not isinstance(row.get("row_id"), str)
        or not row["row_id"].strip()
        for row in rows
    ):
        raise ReviewSourceError("row_identity_missing")
    identifiers = [row["row_id"] for row in rows]
    if len(identifiers) != len(set(identifiers)):
        raise ReviewSourceError("row_identity_duplicate")
    return identifiers


def select_review_outputs(
    payloads: Iterable[dict[str, Any]], row_ids: list[str]
) -> dict[str, list[dict[str, str]]]:
    """Project only the requested outputs from sources approved by the caller."""
    matrix: dict[str, list[dict[str, str]]] = {}
    for index, payload in enumerate(payloads):
        rows = payload.get("rows", [])
        if not isinstance(rows, list):
            raise ReviewSourceError("source_rows_missing")
        by_id = {str(row.get("row_id")): row for row in rows if isinstance(row, dict)}
        if len(by_id) != len(rows) or any(key not in by_id for key in row_ids):
            raise ReviewSourceError("selected_row_not_unique")
        for row_id in row_ids:
            row = by_id[row_id]
            output = row.get("output")
            assertions = row.get("assertions")
            if (
                isinstance(output, dict)
                and isinstance(output.get("output"), str)
                and isinstance(assertions, list)
                and any(
                    isinstance(assertion, dict)
                    and isinstance(receipt := assertion.get("judge_prompt"), dict)
                    and isinstance(receipt.get("reference"), dict)
                    for assertion in assertions
                )
            ):
                output = output["output"]
            text = (
                output
                if isinstance(output, str)
                else json.dumps(output, ensure_ascii=False, sort_keys=True)
            )
            if output is None or len(text) > _MAX_TEXT:
                raise ReviewSourceError("selected_output_unavailable")
            matrix.setdefault(row_id, []).append(
                {"label": chr(65 + index), "text": text}
            )
    return matrix


def _labels(kind: Any) -> tuple[str, ...]:
    if kind in _PAIRWISE:
        return ("A", "B")
    if kind in _SINGLE:
        return ("A",)
    raise ArtifactError("unsupported_human_review_kind")


def _review_row_ids(value: Any) -> list[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_ROWS:
        raise ArtifactError("invalid_human_review_plan_options")
    row_ids = [_identifier(row) for row in value]
    if len(set(row_ids)) != len(row_ids):
        raise ArtifactError("duplicate_human_review_row")
    return row_ids


def seal_review_capture(
    raw: bytes,
    *,
    expected_result_sha256: str,
    fixture_sha256: str,
    row_ids: list[str],
    output_field: str | None = None,
) -> dict[str, Any]:
    """Project a caller-authorized result into a pinned, output-only capture."""
    if len(raw) > HUMAN_REVIEW_CAPTURE_INPUT_BYTES:
        raise ArtifactError("artifact_too_large")
    result_pin = _pin(expected_result_sha256)
    fixture_pin = _pin(fixture_sha256)
    selection = _review_row_ids(row_ids)
    if output_field is not None:
        _identifier(output_field)
    if sha256(raw).hexdigest() != result_pin:
        raise ArtifactError("human_review_capture_result_pin_mismatch")
    result = parse_artifact(raw, HUMAN_REVIEW_CAPTURE_INPUT_BYTES)
    if not isinstance(result, dict):
        raise ArtifactError("invalid_human_review_capture_result")
    try:
        available = set(review_source_row_ids(result))
        executed = result.get("executed_row_ids")
        if (
            not isinstance(executed, list)
            or any(not isinstance(row, str) or row not in available for row in executed)
            or len(set(executed)) != len(executed)
        ):
            raise ArtifactError("invalid_human_review_capture_execution")
        if not set(selection) <= set(executed):
            raise ArtifactError("human_review_source_row_not_executed")
    except ReviewSourceError as exc:
        raise ArtifactError("human_review_capture_outputs_unavailable") from exc
    rows = {row["row_id"]: row for row in result["rows"]}
    outputs = []
    for row_id in selection:
        value = rows[row_id].get("output")
        if output_field is not None:
            if not isinstance(value, dict) or output_field not in value:
                raise ArtifactError("human_review_capture_output_field_missing")
            value = value[output_field]
        elif not isinstance(value, str):
            raise ArtifactError("human_review_capture_requires_output_field")
        if value is None:
            raise ArtifactError("invalid_human_review_capture_output")
        try:
            validate_json(value)
            text = (
                value
                if isinstance(value, str)
                else encode_artifact(value).decode("utf-8")
            )
        except UnicodeError as exc:
            raise ArtifactError("invalid_human_review_capture_output") from exc
        if len(text) > _MAX_TEXT:
            raise ArtifactError("invalid_human_review_capture_output")
        outputs.append({"row_id": row_id, "output": text})
    capture = {
        "schema": CAPTURE_SCHEMA,
        "result_sha256": result_pin,
        "fixture_sha256": fixture_pin,
        "output_field": output_field,
        "rows": outputs,
    }
    encoded = _bounded(capture, RECORD_BYTES)
    artifact = {**capture, "fingerprint": sha256(encoded).hexdigest()}
    _bounded(artifact, RECORD_BYTES)
    return artifact


def _captured_rows(
    raw: Any, row_ids: list[str]
) -> tuple[str, list[dict[str, Any]], str, str]:
    fields = {"capture", "expected_fingerprint"}
    source = _fields(raw, fields, fields)
    body_fields = {"schema", "result_sha256", "fixture_sha256", "output_field", "rows"}
    capture = _fields(
        source["capture"], body_fields | {"fingerprint"}, body_fields | {"fingerprint"}
    )
    _bounded(capture, RECORD_BYTES)
    pin = _pin(source["expected_fingerprint"])
    if (
        capture["schema"] != CAPTURE_SCHEMA
        or capture["fingerprint"] != pin
        or _fingerprint({key: capture[key] for key in body_fields}) != pin
    ):
        raise ArtifactError("human_review_capture_pin_mismatch")
    if capture["output_field"] is not None:
        _identifier(capture["output_field"])
    rows = capture["rows"]
    if not isinstance(rows, list) or len(rows) != len(row_ids):
        raise ArtifactError("human_review_capture_selection_mismatch")
    for row, row_id in zip(rows, row_ids, strict=True):
        _fields(row, {"row_id", "output"}, {"row_id", "output"})
        if row["row_id"] != row_id:
            raise ArtifactError("human_review_capture_selection_mismatch")
        if not isinstance(row["output"], str) or len(row["output"]) > _MAX_TEXT:
            raise ArtifactError("invalid_human_review_capture_output")
    return pin, rows, _pin(capture["fixture_sha256"]), _pin(capture["result_sha256"])


def _source_rows(
    raw: Any, row_ids: list[str]
) -> tuple[str, list[dict[str, Any]], str, str]:
    source = _fields(
        raw, {"record", "expected_fingerprint"}, {"record", "expected_fingerprint"}
    )
    pin = _pin(source["expected_fingerprint"])
    record = source["record"]
    if not isinstance(record, dict) or record.get("fingerprint") != pin:
        raise ArtifactError("human_review_source_pin_mismatch")
    verify_record(record)
    plan = record["plan"]
    rows = {row["row_id"]: row for row in plan["rows"]}
    executed = set(record.get("executed_row_ids", rows))
    if any(row_id not in executed for row_id in row_ids):
        raise ArtifactError("human_review_source_row_not_executed")
    selected = [rows[row_id] for row_id in row_ids]
    cases = [read_matrix_case(row) for row in selected]
    fixture = _fingerprint(
        {
            "dataset": plan["dataset"],
            "dataset_kind": plan["dataset_kind"],
            "rows": [
                {
                    "row_id": case.row_id,
                    "input": case.input,
                    "context": case.context,
                    "history": case.history,
                    "expected": case.expected,
                }
                for case in cases
            ],
        }
    )
    return pin, selected, fixture, pin


def prepare_human_review(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and value.get("schema") == ARCHIVED_REQUEST_SCHEMA:
        return _prepare_archived_review(value)
    fields = {
        "schema",
        "review_id",
        "kind",
        "row_ids",
        "instructions",
        "agreement_tolerance",
        "blind_seed",
        "sources",
    }
    request = _fields(value, fields, fields)
    schema = request["schema"]
    if schema not in (REQUEST_SCHEMA, CAPTURE_REQUEST_SCHEMA):
        raise ArtifactError("unsupported_human_review_request")
    _bounded(request, HUMAN_REVIEW_INPUT_BYTES)
    review_id = _identifier(request["review_id"])
    kind = request["kind"]
    labels = _labels(kind)
    seed = _pin(request["blind_seed"])
    tolerance = _proportion(request["agreement_tolerance"])
    instructions, rows, sources = (
        request[key] for key in ("instructions", "row_ids", "sources")
    )
    if (
        not isinstance(instructions, str)
        or not instructions.strip()
        or len(instructions) > 8192
        or not isinstance(sources, list)
        or len(sources) != len(labels)
    ):
        raise ArtifactError("invalid_human_review_plan_options")
    row_ids = _review_row_ids(rows)
    read_source = _captured_rows if schema == CAPTURE_REQUEST_SCHEMA else _source_rows
    source_data = [read_source(source, row_ids) for source in sources]
    pins = [pin for pin, _, _, _ in source_data]
    if (
        len(set(pins)) != len(pins)
        or len({fixture for _, _, fixture, _ in source_data}) != 1
        or len({result for _, _, _, result in source_data}) != len(pins)
    ):
        raise ArtifactError("human_review_sources_incomparable")
    try:
        outputs = select_review_outputs(
            ({"rows": rows} for _, rows, _, _ in source_data), row_ids
        )
    except ReviewSourceError as exc:
        raise ArtifactError("human_review_outputs_unavailable") from exc
    opaque = {row_id: _fingerprint([seed, review_id, row_id]) for row_id in row_ids}
    alternate = (
        set(sorted(row_ids, key=opaque.__getitem__)[1::2])
        if len(labels) == 2
        else set()
    )
    items = []
    for row_id in row_ids:
        order = (1, 0) if row_id in alternate else tuple(range(len(labels)))
        view = {
            "schema": VIEW_SCHEMA,
            "id": opaque[row_id],
            "instructions": instructions,
            "outputs": [
                {"label": label, "text": outputs[row_id][index]["text"]}
                for label, index in zip(labels, order, strict=True)
            ],
        }
        items.append(
            {
                "row_id": row_id,
                "view": {**view, "evidence_sha256": _fingerprint(view)},
                "source_by_label": {
                    label: pins[index]
                    for label, index in zip(labels, order, strict=True)
                },
            }
        )
    plan = {
        "schema": PLAN_SCHEMA,
        "review_id": review_id,
        "kind": kind,
        "agreement_tolerance": tolerance,
        "sources": pins,
        "items": items,
    }
    result = {**plan, "fingerprint": _fingerprint(plan)}
    _bounded(result, RECORD_BYTES)
    return result


def _prepare_archived_review(value: Any) -> dict[str, Any]:
    fields = {"schema", "review_id", "kind", "agreement_tolerance", "sources", "items"}
    request = _fields(value, fields, fields)
    _bounded(request, HUMAN_REVIEW_INPUT_BYTES)
    review_id = _identifier(request["review_id"])
    if request["kind"] not in _PAIRWISE:
        raise ArtifactError("pairwise_human_review_required")
    snapshots = request["items"]
    if not isinstance(snapshots, list) or not 1 <= len(snapshots) <= _MAX_ROWS:
        raise ArtifactError("invalid_human_review_items")
    items = []
    item_fields = {"row_id", "instructions", "outputs", "source_by_label"}
    for raw in snapshots:
        item = _fields(raw, item_fields, item_fields)
        row_id = _identifier(item["row_id"])
        view = {
            "schema": VIEW_SCHEMA,
            "id": _fingerprint([ARCHIVED_REQUEST_SCHEMA, review_id, row_id]),
            "instructions": item["instructions"],
            "outputs": item["outputs"],
        }
        items.append(
            {
                "row_id": row_id,
                "view": {**view, "evidence_sha256": _fingerprint(view)},
                "source_by_label": item["source_by_label"],
            }
        )
    plan = {
        **{
            key: request[key]
            for key in ("review_id", "kind", "agreement_tolerance", "sources")
        },
        "schema": PLAN_SCHEMA,
        "items": items,
    }
    pin = _fingerprint(plan)
    return _read_plan({**plan, "fingerprint": pin}, pin)


def _read_plan(value: Any, expected: Any) -> dict[str, Any]:
    fields = _PLAN_FIELDS | {"fingerprint"}
    plan = _fields(value, fields, fields)
    _bounded(plan, RECORD_BYTES)
    body = {key: plan[key] for key in _PLAN_FIELDS}
    if (
        plan["schema"] != PLAN_SCHEMA
        or _pin(expected) != plan["fingerprint"]
        or expected != _fingerprint(body)
    ):
        raise ArtifactError("human_review_plan_pin_mismatch")
    _identifier(plan["review_id"])
    _proportion(plan["agreement_tolerance"])
    labels = _labels(plan["kind"])
    sources = plan["sources"]
    if (
        not isinstance(sources, list)
        or len(sources) != len(labels)
        or len({_pin(pin) for pin in sources}) != len(sources)
    ):
        raise ArtifactError("invalid_human_review_sources")
    if not isinstance(plan["items"], list) or not 1 <= len(plan["items"]) <= _MAX_ROWS:
        raise ArtifactError("invalid_human_review_items")
    row_ids, view_ids = set(), set()
    for item in plan["items"]:
        item_fields = {"row_id", "view", "source_by_label"}
        _fields(item, item_fields, item_fields)
        row_id = _identifier(item["row_id"])
        view = _fields(
            item["view"],
            _VIEW_FIELDS | {"evidence_sha256"},
            _VIEW_FIELDS | {"evidence_sha256"},
        )
        view_id = _pin(view["id"])
        outputs = view["outputs"]
        if (
            row_id in row_ids
            or view_id in view_ids
            or view["schema"] != VIEW_SCHEMA
            or not isinstance(view["instructions"], str)
            or not view["instructions"].strip()
            or len(view["instructions"]) > 8192
            or not isinstance(outputs, list)
            or len(outputs) != len(labels)
            or view["evidence_sha256"]
            != _fingerprint({key: view[key] for key in _VIEW_FIELDS})
        ):
            raise ArtifactError("invalid_human_review_view")
        row_ids.add(row_id)
        view_ids.add(view_id)
        assignment = _fields(item["source_by_label"], set(labels), set(labels))
        if {_pin(pin) for pin in assignment.values()} != set(sources):
            raise ArtifactError("invalid_human_review_assignment")
        for label, output in zip(labels, outputs, strict=True):
            _fields(output, {"label", "text"}, {"label", "text"})
            if (
                output["label"] != label
                or not isinstance(output["text"], str)
                or len(output["text"]) > _MAX_TEXT
            ):
                raise ArtifactError("invalid_human_review_output")
    return plan


def review_blind_view(value: Any) -> dict[str, Any]:
    fields = {"plan", "expected_plan_fingerprint", "row_id"}
    request = _fields(value, fields, fields)
    plan = _read_plan(request["plan"], request["expected_plan_fingerprint"])
    row_id = _identifier(request["row_id"])
    for item in plan["items"]:
        if item["row_id"] == row_id:
            return item["view"]
    raise ArtifactError("unknown_human_review_row")


def resolve_blind_review(value: Any) -> dict[str, Any]:
    fields = {"plan", "expected_plan_fingerprint", "reviews"}
    request = _fields(value, fields, fields)
    _bounded(request, HUMAN_REVIEW_INPUT_BYTES)
    plan = _read_plan(request["plan"], request["expected_plan_fingerprint"])
    return _resolve_review_plan(plan, request["reviews"])


def _resolve_review_plan(plan: dict[str, Any], submitted: Any) -> dict[str, Any]:
    pairwise = plan["kind"] in _PAIRWISE
    labels = ("A", "B", "tie") if pairwise else ("pass", "fail")
    view_ids = {item["view"]["id"] for item in plan["items"]}
    reviews = _fields(submitted, set(), view_ids)
    used_receipts: set[str] = set()
    counts: Counter[str] = Counter()
    results = []
    for item in plan["items"]:
        view = item["view"]
        receipts = reviews.get(view["id"], [])
        judgments = _read_review_receipts(
            {**view, "reviews": receipts},
            used_receipts,
            allowed_labels=labels,
        )
        resolved = _reference_resolution(
            consensus(
                sorted(judgments, key=lambda judgment: judgment.pk),
                Decimal(str(plan["agreement_tolerance"])),
            )
        )
        if resolved is None:
            counts["pending"] += 1
        else:
            label = resolved["outcome_key"]
            winner = item["source_by_label"].get(label) if pairwise else None
            if winner is not None:
                resolved["source_fingerprint"] = winner
            counts[winner or label] += 1
        results.append(
            {
                "id": view["id"],
                "row_id": item["row_id"],
                "evidence_sha256": view["evidence_sha256"],
                "receipts_fingerprint": _fingerprint(
                    sorted(receipts, key=lambda receipt: receipt["id"])
                ),
                "resolution": resolved,
            }
        )
    body = {
        "schema": REPORT_SCHEMA,
        "plan_fingerprint": plan["fingerprint"],
        "review_id": plan["review_id"],
        "kind": plan["kind"],
        "status": "pending" if counts["pending"] else "resolved",
        "counts": dict(counts),
        "items": results,
    }
    return {**body, "fingerprint": _fingerprint(body)}
