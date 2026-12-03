"""Compare portable snapshot mapping with the exact Clous source functions."""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
from copy import deepcopy
from pathlib import Path

from django.core.exceptions import ValidationError
from django.core.serializers.json import DjangoJSONEncoder

from open_evals_engine.artifacts import ArtifactError, read_matrix_case
from open_evals_engine.contracts import EvalCase
from open_evals_engine.production_snapshot import seal_production_snapshot


def load_functions(path: Path, names: set[str], scope: dict) -> None:
    tree = ast.parse(path.read_bytes(), str(path))
    definitions = [
        node
        for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name in names
    ]
    assert {node.name for node in definitions} == names
    exec(
        compile(ast.Module(body=definitions, type_ignores=[]), str(path), "exec"), scope
    )


def draft(size: int) -> dict:
    sources = []
    rows = []
    for index in range(size):
        receipt = {"id": f"invocation-{index}", "checksum": f"{index:064x}"}
        sources.append(receipt)
        rows.append(
            {
                "row_id": f"case-{index}",
                "input": "Reviewed input",
                "output": ("Reviewed output" if index % 2 == 0 else 0),
                "context": {"weight": 0.5, "label": "revisado"},
                "history": [{"role": "user", "content": "Question"}],
                "trace": [{"name": "lookup_status"}],
                "metadata": {
                    "source_invocation_id": receipt["id"],
                    "source_invocation_checksum": receipt["checksum"],
                    "row_checksum": "generated",
                    "dataset_role": "real_world_snapshot",
                },
            }
        )
    return {
        "window_id": "fixture-window",
        "review_sha256": "e" * 64,
        "sources": sources,
        "rows": rows,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clous-root", required=True, type=Path)
    args = parser.parse_args()
    source = args.clous_root / "evaluations/services/production.py"
    canonical = args.clous_root / "core/models/base.py"
    scope = {
        "json": json,
        "hashlib": hashlib,
        "DjangoJSONEncoder": DjangoJSONEncoder,
        "ValidationError": ValidationError,
        "EvalCase": EvalCase,
    }
    load_functions(canonical, {"canonical_sha256"}, scope)
    load_functions(source, {"validate_mapping", "reviewed_content_checksum"}, scope)
    mapping, content = scope["validate_mapping"], scope["reviewed_content_checksum"]
    cases = 0
    for size in (1, 2, 25, 100):
        fixture = draft(size)
        for reverse in (False, True):
            if reverse:
                fixture["rows"].reverse()
                fixture["sources"].reverse()
            matrix = [read_matrix_case(row) for row in fixture["rows"]]
            sealed = seal_production_snapshot(fixture)
            assert sealed["mapping_sha256"] == mapping(matrix, fixture["sources"])
            assert {row["row_id"]: row["content_sha256"] for row in sealed["rows"]} == {
                case.row_id: content(case) for case in matrix
            }
            cases += 1

    rejected = 0
    for defect in ("missing", "duplicate_id", "extra", "wrong_receipt", "empty"):
        fixture = deepcopy(draft(2))
        rows = fixture["rows"]
        if defect == "missing":
            rows.pop()
        elif defect == "duplicate_id":
            rows[1]["row_id"] = rows[0]["row_id"]
        elif defect == "extra":
            rows.append(draft(3)["rows"][-1])
        elif defect == "wrong_receipt":
            rows[0]["metadata"]["source_invocation_checksum"] = "f" * 64
        else:
            rows[0]["output"] = ""
        try:
            mapping([read_matrix_case(row) for row in rows], fixture["sources"])
        except ValidationError:
            pass
        else:
            raise AssertionError(defect)
        try:
            seal_production_snapshot(fixture)
        except ArtifactError as error:
            assert str(error) == "snapshot_sources_do_not_match", defect
        else:
            raise AssertionError(defect)
        rejected += 1
    print(
        json.dumps(
            {
                "matching_cohorts": cases,
                "matching_content_digests": 2 * sum((1, 2, 25, 100)),
                "matching_rejections": rejected,
                "clous_source_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                "clous_canonical_sha256": hashlib.sha256(
                    canonical.read_bytes()
                ).hexdigest(),
            },
            indent=2,
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
