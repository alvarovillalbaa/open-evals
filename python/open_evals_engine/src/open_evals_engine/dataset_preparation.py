"""Prepare pinned fixture datasets for downstream evaluation without running targets."""

from __future__ import annotations

from dataclasses import replace
from typing import Any, cast

from open_evals_engine.artifacts import (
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
)
from open_evals_engine.contracts import DatasetKind, EvalDatasetContract
from open_evals_engine.datasets import (
    DatasetFormatError,
    _cases_from_rows,
    assign_row_metadata,
    pairs_for_target_scope,
    prepare_golden_pairs_for_run,
)
from open_evals_engine.pinned_run_inputs import PinnedRunInputError, select_pinned_rows
from open_evals_engine.tabular_datasets import (
    MAX_ROWS as _MAX_ROWS,
    read_csv_rows,
    read_json_columns,
    read_pinned_source_bytes,
    read_workbook_rows,
)
from open_evals_engine.workspace_dataset import (
    workspace_dataset_draft,
    workspace_destination,
)
from open_evals_engine.yaml_datasets import read_yaml_rows

REQUEST_SCHEMA = "open-evals-dataset-preparation-request-v1"
RECORD_SCHEMA = "open-evals-dataset-preparation-v1"
VERIFY_BYTES = PLAN_BYTES + 1024
PINNED_ROWS_BYTES = VERIFY_BYTES + 256 * 1024
WORKSPACE_BYTES = VERIFY_BYTES + 8192
IMPROVEMENT_COHORT_BYTES = 4 * PLAN_BYTES
FIXTURE_CLASSIFICATION_SCHEMA = "open-evals-fixture-data-classification-v1"
GROUPED_FIXTURE_CLASSIFICATION_SCHEMA = "open-evals-fixture-data-classification-v2"
_IMPROVEMENT_CLASSIFICATION_SCHEMA = "open-evals-improvement-data-classification-v1"
_GROUPED_IMPROVEMENT_SCHEMA = "open-evals-improvement-data-classification-v2"
_CLASSIFICATION_AXES = {
    "generationMode": (
        "live_generated",
        "replayed_output",
        "synthetic_output",
        "imported_observation",
    ),
    "sourceProvenance": ("curated", "synthetic", "public_benchmark"),
    "qualityRole": (
        "train",
        "development",
        "validation",
        "holdout",
        "canary",
        "adversarial",
        "calibration",
        "bug_regression",
    ),
    "evidenceRole": ("evaluated_subject",),
    "sensitivity": ("public", "internal"),
}
_IMPROVEMENT_SPLITS = ("train", "validation", "holdout")
# Match the JavaScript optimizer's input deduplication.
_JS_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
    "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_KINDS = (
    "golden",
    "synthetic_seed",
    "adversarial",
    "regression_bug",
    "calibration",
    "benchmark",
)
_SCOPES = (
    None,
    "single_message",
    "message_response_pair",
    "agent_loop",
    "trace",
    "conversation",
    "single_agent",
    "multi_agent",
)


def read_fixture_rows(text: str, source_format: str, kind: str) -> list[dict[str, Any]]:
    if source_format == "jsonl":
        rows = []
        for line in text.split("\n"):
            if not line.strip():
                continue
            if len(rows) == _MAX_ROWS:
                raise ArtifactError("dataset_row_count_outside_limits")
            rows.append(parse_artifact(line.encode("utf-8"), PLAN_BYTES))
    else:
        rows = parse_artifact(text.encode("utf-8"), PLAN_BYTES)
    return _validate_fixture_rows(rows, kind)


def _validate_fixture_rows(rows: Any, kind: str) -> list[dict[str, Any]]:
    if not isinstance(rows, list) or not 1 <= len(rows) <= _MAX_ROWS:
        raise ArtifactError("dataset_row_count_outside_limits")
    classified_origins = set()
    for row in rows:
        if not isinstance(row, dict):
            raise ArtifactError("invalid_dataset_row")
        try:
            validate_json(row)
        except UnicodeError as exc:
            raise ArtifactError("invalid_dataset_row_encoding") from exc
        for field in ("history", "trace"):
            value = row.get(field)
            if value is not None and (
                not isinstance(value, list)
                or any(not isinstance(item, dict) for item in value)
            ):
                raise ArtifactError("invalid_dataset_row_evidence")
        if row.get("metadata") is not None and not isinstance(row["metadata"], dict):
            raise ArtifactError("invalid_dataset_row_metadata")
        metadata = row.get("metadata") or {}
        if (
            metadata.get("source_kind", "static")
            not in ("static", "synthetic", "bug_case", "red_team")
            or metadata.get("dataset_kind", kind) != kind
        ):
            raise ArtifactError("dataset_row_provenance_outside_fixture_policy")
        if "data_classification" in metadata:
            keys = {"schema", "datasetId", *_CLASSIFICATION_AXES}
            classification = _fields(
                metadata["data_classification"], keys, keys | {"groupId"}
            )
            schema = classification["schema"]
            grouped = schema == GROUPED_FIXTURE_CLASSIFICATION_SCHEMA
            if (
                (not grouped and schema != FIXTURE_CLASSIFICATION_SCHEMA)
                or grouped != ("groupId" in classification)
                or any(
                    classification[key] not in values
                    for key, values in _CLASSIFICATION_AXES.items()
                )
            ):
                raise ArtifactError("invalid_fixture_data_classification")
            if grouped:
                _identifier(classification["groupId"])
            dataset_id = _identifier(classification["datasetId"])
            row_id = _identifier(row.get("id"))
            if any(
                key in metadata and metadata[key] != row_id
                for key in ("id", "row_id", "case_id", "source_row_id")
            ):
                raise ArtifactError("classified_fixture_source_id_mismatch")
            origin = (dataset_id, row_id)
            if origin in classified_origins:
                raise ArtifactError("duplicate_classified_fixture_source_row")
            classified_origins.add(origin)
    return rows


def _prepare_source(
    value: Any, kind: str
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    source_format = value.get("format") if isinstance(value, dict) else None
    if source_format not in ("json", "jsonl", "csv", "xlsx", "yaml"):
        raise ArtifactError("invalid_dataset_preparation_source")
    is_workbook = source_format == "xlsx"
    required = {"format", "sha256"} | ({"base64", "sheet"} if is_workbook else {"text"})
    optional = {"json_columns"} if source_format in ("csv", "xlsx") else set()
    if source_format == "csv":
        optional.add("delimiter")
    source = _fields(value, required, required | optional)
    data = read_pinned_source_bytes(source, binary=is_workbook)
    receipt = {"format": source_format, "sha256": source["sha256"]}
    if source_format in ("json", "jsonl"):
        return read_fixture_rows(data.decode("utf-8-sig"), source_format, kind), receipt
    if source_format == "yaml":
        rows = read_yaml_rows(data.decode("utf-8-sig"))
        return _validate_fixture_rows(rows, kind), receipt

    columns = read_json_columns(source.get("json_columns", []))
    if is_workbook:
        sheet = source["sheet"]
        if not isinstance(sheet, str) or not sheet.strip() or len(sheet) > 31:
            raise ArtifactError("invalid_dataset_xlsx_sheet")
        receipt.update(sheet=sheet, json_columns=columns)
        rows = read_workbook_rows(data, sheet, columns)
    else:
        delimiter = source.get("delimiter", ",")
        if delimiter not in (",", ";", "\t"):
            raise ArtifactError("invalid_dataset_csv_delimiter")
        receipt.update(delimiter=delimiter, json_columns=columns)
        rows = read_csv_rows(data.decode("utf-8-sig"), delimiter, columns)
    return _validate_fixture_rows(rows, kind), receipt


def prepare_dataset(value: Any) -> dict[str, Any]:
    fields = {"schema", "dataset", "source", "target_scope", "include_golden_output"}
    request = _fields(value, fields, fields)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_dataset_preparation_request")
    dataset = _fields(request["dataset"], {"name", "kind"}, {"name", "kind"})
    name = _identifier(dataset["name"])
    kind = dataset["kind"]
    scope = request["target_scope"]
    include_expected = request["include_golden_output"]
    if kind not in _KINDS or scope not in _SCOPES or type(include_expected) is not bool:
        raise ArtifactError("invalid_dataset_preparation_options")
    if include_expected and kind != "golden":
        raise ArtifactError("golden_reference_requires_golden_dataset")
    rows, source_receipt = _prepare_source(request["source"], kind)
    contract = EvalDatasetContract(name=name, dataset_kind=cast(DatasetKind, kind))
    try:
        pairs = _cases_from_rows(contract, rows)
    except DatasetFormatError as exc:
        raise ArtifactError("invalid_dataset_row") from exc
    if kind == "golden":
        pairs = prepare_golden_pairs_for_run(
            pairs, include_golden_output=include_expected
        )
    pairs = assign_row_metadata(pairs)
    if scope == "agent_loop":
        if sum(max(1, len(pair.trace)) for pair in pairs) > _MAX_ROWS:
            raise ArtifactError("dataset_row_count_outside_limits")
        pairs = [
            replace(pair, metadata={**pair.metadata, "source_row_id": pair.row_id})
            for pair in pairs
        ]
    pairs = assign_row_metadata(pairs_for_target_scope(pairs, target_scope=scope))
    if not pairs:
        raise ArtifactError("dataset_scope_produced_no_rows")

    prepared = []
    remaining = RECORD_BYTES - 4096
    for pair in pairs:
        row = pair.to_vars()
        row["row_id"] = row["metadata"].pop("row_id")
        read_matrix_case(row)
        remaining -= len(encode_artifact(row)) + 1
        if remaining < 0:
            raise ArtifactError("prepared_dataset_too_large")
        prepared.append(row)
    body = {
        "schema": RECORD_SCHEMA,
        "dataset": {"name": name, "kind": kind},
        "source": source_receipt,
        "target_scope": scope,
        "include_golden_output": include_expected,
        "row_count": len(prepared),
        "rows_fingerprint": _fingerprint(prepared),
        "rows": prepared,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def _replay_prepared_dataset(value: Any) -> dict[str, Any]:
    fields = {"request", "expected_fingerprint"}
    verify = _fields(value, fields, fields)
    record = prepare_dataset(verify["request"])
    if verify["expected_fingerprint"] != record["fingerprint"]:
        raise ArtifactError("prepared_dataset_fingerprint_mismatch")
    return record


def verify_prepared_dataset(value: Any) -> dict[str, Any]:
    record = _replay_prepared_dataset(value)
    return {
        "verified": True,
        "fingerprint": record["fingerprint"],
        "rows_fingerprint": record["rows_fingerprint"],
    }


def _select_prepared_dataset_rows(
    value: Any,
) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]]]:
    fields = {"schema", "source", "row_ids", "row_limit"}
    request = _fields(value, fields, fields)
    ids, limit = request["row_ids"], request["row_limit"]
    if (
        request["schema"] != "open-evals-pinned-dataset-selection-request-v1"
        or not isinstance(ids, list)
        or len(ids) > _MAX_ROWS
        or (
            limit is not None
            and (type(limit) is not int or not 1 <= limit <= _MAX_ROWS)
        )
    ):
        raise ArtifactError("invalid_pinned_dataset_selection")
    names = [_identifier(row_id) for row_id in ids]
    if len(set(names)) != len(names):
        raise ArtifactError("invalid_pinned_dataset_selection")
    record = _replay_prepared_dataset(request["source"])
    original = {row["row_id"]: row for row in record["rows"]}
    pairs = [read_matrix_case(row) for row in record["rows"]]
    try:
        selected = select_pinned_rows(pairs, row_ids=names, row_limit=limit)
    except PinnedRunInputError as exc:
        raise ArtifactError(str(exc)) from exc
    row_ids = [pair.row_id for pair in selected]
    rows = [original[row_id] for row_id in row_ids]
    body = {
        "schema": "open-evals-pinned-dataset-selection-v1",
        "source_fingerprint": record["fingerprint"],
        "row_ids": row_ids,
        "rows_fingerprint": _fingerprint(rows),
        "row_count": len(rows),
    }
    return {**body, "fingerprint": _fingerprint(body)}, record["dataset"], rows


def project_pinned_dataset_rows(value: Any) -> dict[str, Any]:
    """Replay a prepared source and return the exact ordered subset fingerprint."""
    selection, _, _ = _select_prepared_dataset_rows(value)
    return selection


def prepare_improvement_cohorts(value: Any) -> dict[str, Any]:
    """Build optimizer data from replayed fixture bytes and authored source IDs."""
    request = _fields(value, {"preparations"}, {"preparations"})
    if len(encode_artifact(request)) > IMPROVEMENT_COHORT_BYTES:
        raise ArtifactError("artifact_too_large")
    proofs = request["preparations"]
    if not isinstance(proofs, list) or not 1 <= len(proofs) <= 8:
        raise ArtifactError("invalid_improvement_dataset_preparations")
    datasets: dict[str, list[dict[str, Any]]] = {
        split: [] for split in _IMPROVEMENT_SPLITS
    }
    rows = {}
    inputs = set()
    sources = []
    group_splits: dict[str, str] = {}
    grouped_rows = 0
    for proof in proofs:
        if len(encode_artifact(proof)) > VERIFY_BYTES:
            raise ArtifactError("artifact_too_large")
        record = _replay_prepared_dataset(proof)
        if record["target_scope"] is not None:
            raise ArtifactError("improvement_dataset_requires_unprojected_rows")
        revision = record["source"]["sha256"]
        sources.append(
            {"sourceSha256": revision, "preparationFingerprint": record["fingerprint"]}
        )
        for row in record["rows"]:
            metadata = row["metadata"]
            classification = metadata.get("data_classification")
            if classification is None:
                raise ArtifactError("improvement_dataset_requires_classified_rows")
            split = classification["qualityRole"]
            if split not in datasets:
                raise ArtifactError("invalid_improvement_dataset_quality_role")
            dataset_id = classification["datasetId"]
            source_id = metadata["id"]
            row_id = "row-" + _fingerprint([dataset_id, source_id])
            if row_id in rows:
                raise ArtifactError("duplicate_classified_fixture_source_row")
            raw = row["input"]
            expected = _normalize_numbers(row["expected"])
            critical = metadata.get("critical")
            if (
                not isinstance(raw, str)
                or not (text := raw.strip(_JS_WHITESPACE))
                or len(raw.encode("utf-16-le")) // 2 > 8000
                or row["context"] is not None
                or row["history"]
                or row["trace"]
                or not isinstance(expected, dict)
                or not expected
                or any(
                    item is not None and type(item) not in (str, bool, int)
                    for item in expected.values()
                )
                or type(critical) is not bool
            ):
                raise ArtifactError("invalid_improvement_dataset_row")
            if text in inputs:
                raise ArtifactError("duplicate_improvement_dataset_input")
            inputs.add(text)
            datasets[split].append(
                {"id": row_id, "input": raw, "expected": expected, "critical": critical}
            )
            rows[row_id] = {
                "source": {
                    "datasetId": dataset_id,
                    "rowId": source_id,
                    "revisionSha256": revision,
                },
                **{key: classification[key] for key in _CLASSIFICATION_AXES},
            }
            if "groupId" in classification:
                group_id = classification["groupId"]
                if group_splits.setdefault(group_id, split) != split:
                    raise ArtifactError("improvement_dataset_group_crosses_splits")
                rows[row_id]["groupId"] = group_id
                grouped_rows += 1
    if any(not cohort for cohort in datasets.values()):
        raise ArtifactError("improvement_dataset_requires_all_splits")
    if grouped_rows and grouped_rows != len(rows):
        raise ArtifactError("improvement_dataset_requires_complete_groups")
    plan_fields = {
        "datasets": datasets,
        "dataClassification": {
            "schema": (
                _GROUPED_IMPROVEMENT_SCHEMA
                if grouped_rows
                else _IMPROVEMENT_CLASSIFICATION_SCHEMA
            ),
            "rows": rows,
        },
    }
    if len(encode_artifact(plan_fields)) > 512 * 1024:
        raise ArtifactError("improvement_dataset_plan_fields_too_large")
    body = {
        "schema": "open-evals-improvement-cohort-export-v1",
        "planFields": plan_fields,
        "sources": sources,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def prepare_fixture_workspace(value: Any) -> dict[str, Any]:
    """Replay the source and project its prepared rows into a workspace draft."""
    request = _fields(
        value, {"verification", "destination"}, {"verification", "destination"}
    )
    workspace_id, destination = workspace_destination(
        request["destination"], "invalid_fixture_workspace_destination"
    )
    record = _replay_prepared_dataset(request["verification"])
    if record["row_count"] > 100:
        raise ArtifactError("fixture_workspace_row_limit")
    is_golden_source = record["dataset"]["kind"] == "golden"
    # Workspace evaluators require a uniform review cohort.
    all_golden = is_golden_source and all(
        row["expected"] is not None for row in record["rows"]
    )
    retain_trace_fixture = all_golden or not is_golden_source
    rows = []
    source = record["source"]
    link = {
        "format": source["format"],
        "source_sha256": source["sha256"],
        "rows_fingerprint": record["rows_fingerprint"],
        "preparation_fingerprint": record["fingerprint"],
    }
    for row in record["rows"]:
        metadata = row["metadata"]
        if "fixture_preparation" in metadata:
            raise ArtifactError("fixture_workspace_reserved_provenance")
        expected = row["expected"]
        rows.append(
            {
                "rowKey": row["row_id"],
                "input": row["input"],
                "context": row["context"],
                "history": row["history"],
                "metadata": {**metadata, "fixture_preparation": link},
                "reviewStatus": "golden" if all_golden else "synthetic",
                **({"traceFixture": row["trace"]} if retain_trace_fixture else {}),
                **({"expectedOutput": expected} if expected is not None else {}),
            }
        )
    return {
        "schema": "open-evals-fixture-workspace-draft-v1",
        "workspaceId": workspace_id,
        "preparationFingerprint": record["fingerprint"],
        "draft": workspace_dataset_draft(
            destination, rows, "fixture_workspace_draft_too_large"
        ),
    }
