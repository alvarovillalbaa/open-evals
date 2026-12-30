"""Replay a declarative transformation against two sealed benchmark revisions."""

from __future__ import annotations

from hashlib import sha256
import json
from typing import Any

from .artifacts import (
    PLAN_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    parse_artifact,
    validate_json,
)
from .benchmark_adaptation import VERIFY_BYTES as ADAPTATION_BYTES
from .benchmark_adaptation import _verify_adaptation
from .dataset_materializer import _canonical_json_bytes

RECIPE_SCHEMA = "open-evals-benchmark-row-recipe-v1"
REPLAY_BYTES = ADAPTATION_BYTES + 2 * PLAN_BYTES
_DEFAULT_ROW = {
    "input": None,
    "output": None,
    "expected": None,
    "context": None,
    "history": [],
    "trace": [],
    "metadata": {},
}


def _parent_row(row_id: Any, parents: dict[str, dict]) -> dict:
    if not isinstance(row_id, str) or row_id not in parents:
        raise ArtifactError("benchmark_derivation_parent_outside_lineage")
    return parents[row_id]


def _reference(value: Any, parents: dict[str, dict], used: set[str]) -> Any:
    ref = _fields(value, {"row_id", "path"}, {"row_id", "path"})
    row_id, path = ref["row_id"], ref["path"]
    data: Any = _parent_row(row_id, parents)
    if not isinstance(path, list) or len(path) > 16:
        raise ArtifactError("invalid_benchmark_derivation_path")
    for part in path:
        if isinstance(data, dict) and isinstance(part, str) and part in data:
            data = data[part]
        elif isinstance(data, list) and type(part) is int and 0 <= part < len(data):
            data = data[part]
        else:
            raise ArtifactError("benchmark_derivation_path_unavailable")
    used.add(row_id)
    return data


def _check_field(
    expression: Any, expected: Any, parents: dict[str, dict], used: set[str]
) -> None:
    """Check the derived value without expanding repeated references in memory."""
    if not isinstance(expression, dict) or len(expression) != 1:
        raise ArtifactError("invalid_benchmark_derivation_expression")
    operator, value = next(iter(expression.items()))
    mismatch = "benchmark_derivation_payload_mismatch"
    if operator == "object":
        if (
            not isinstance(value, dict)
            or not isinstance(expected, dict)
            or value.keys() != expected.keys()
        ):
            raise ArtifactError(mismatch)
        for key, child in value.items():
            _check_field(child, expected[key], parents, used)
    elif operator == "array":
        if (
            not isinstance(value, list)
            or not isinstance(expected, list)
            or len(value) != len(expected)
        ):
            raise ArtifactError(mismatch)
        for child, item in zip(value, expected, strict=True):
            _check_field(child, item, parents, used)
    else:
        if operator == "ref":
            value = _reference(value, parents, used)
        elif operator != "literal":
            raise ArtifactError("invalid_benchmark_derivation_expression")
        if _canonical_json_bytes(value) != _canonical_json_bytes(expected):
            raise ArtifactError(mismatch)


def _check_row(spec: Any, expected: dict, parents: dict[str, dict]) -> set[str]:
    specification = _fields(spec, {"fields"}, {"base", "fields"})
    fields = _fields(specification["fields"], set(), set(_DEFAULT_ROW))
    base_id = specification.get("base")
    base = _DEFAULT_ROW if base_id is None else _parent_row(base_id, parents)
    inherited = base.keys() - fields.keys()
    used = {base_id} if base_id is not None and inherited else set()
    for key in inherited:
        if _canonical_json_bytes(base[key]) != _canonical_json_bytes(expected[key]):
            raise ArtifactError("benchmark_derivation_payload_mismatch")
    for key, expression in fields.items():
        _check_field(expression, expected[key], parents, used)
    if parents and not used:
        raise ArtifactError("benchmark_derivation_child_missing_parent")
    return used


def replay_benchmark_derivation(value: Any) -> dict[str, Any]:
    fields = {"proof", "recipe_text"}
    request = _fields(value, fields, fields)
    text = request["recipe_text"]
    if not isinstance(text, str):
        raise ArtifactError("invalid_benchmark_derivation_recipe")
    try:
        raw = text.encode("utf-8")
        recipe = _fields(
            parse_artifact(raw, PLAN_BYTES),
            {"schema", "outputs"},
            {"schema", "outputs"},
        )
        validate_json(recipe)
    except UnicodeError as exc:
        raise ArtifactError("invalid_benchmark_derivation_recipe") from exc
    if recipe["schema"] != RECIPE_SCHEMA:
        raise ArtifactError("unsupported_benchmark_derivation_recipe")
    adaptation, parent, child = _verify_adaptation(request["proof"])
    digest = sha256(raw).hexdigest()
    if digest != adaptation["transformation"]["sha256"]:
        raise ArtifactError("benchmark_derivation_recipe_pin_mismatch")
    output_ids = {
        row_id
        for entry in adaptation["lineage"]
        if entry["kind"] != "retained"
        for row_id in entry["child_rows"]
    }
    outputs = _fields(recipe["outputs"], output_ids, output_ids)
    for entry in adaptation["lineage"]:
        if entry["kind"] == "retained" or not entry["child_rows"]:
            continue
        parents = {
            row_id: json.loads(parent[row_id]) for row_id in entry["parent_rows"]
        }
        used: set[str] = set()
        for child_id in entry["child_rows"]:
            used.update(
                _check_row(outputs[child_id], json.loads(child[child_id]), parents)
            )
        if used != parents.keys():
            raise ArtifactError("benchmark_derivation_unused_lineage_parent")
    body = {
        "verified": True,
        "scope": "reviewed_revision_derivation",
        "adaptation_fingerprint": adaptation["fingerprint"],
        "recipe_sha256": digest,
        "child_rows_checksum": adaptation["child"]["rows_checksum"],
        "retained_rows": adaptation["counts"]["retained"],
        "derived_rows": len(output_ids),
        "comparability": adaptation["comparability"],
    }
    return {**body, "fingerprint": _fingerprint(body)}
