"""Seal reviewed, provided-output production samples and replay local telemetry."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from hashlib import sha256
from heapq import nsmallest
from typing import Any

from open_evals_engine.artifacts import (
    BATCHED_PLAN_SCHEMA,
    PLAN_BYTES,
    RECORD_BYTES,
    SPAN_PLAN_SCHEMA,
    ArtifactError,
    _execute_matrix,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    read_matrix_case,
    read_matrix_plan,
    validate_json,
)
from open_evals_engine.contracts import EvalCase, MetricSpec
from open_evals_engine.contracts.sampling import sample_rank, seeded_sample
from open_evals_engine.production_evidence import (
    SourceMappingError,
    production_source_mapping,
    reviewed_case_metadata,
    reviewed_case_payload,
)

SNAPSHOT_REQUEST_BYTES = 2 * PLAN_BYTES
SNAPSHOT_VERIFY_BYTES = RECORD_BYTES + PLAN_BYTES
SNAPSHOT_CANDIDATES_BYTES = 2 * RECORD_BYTES
MANIFEST_SCHEMA = "open-evals-production-snapshot-manifest-v1"
SAMPLED_MANIFEST_SCHEMA = "open-evals-production-snapshot-manifest-v2"
SAMPLE_PLAN_SCHEMA = "open-evals-production-sample-plan-v1"
SAMPLE_DRAW_SCHEMA = "open-evals-production-sample-draw-v1"
MAX_SAMPLE_POPULATION = 4096
RECORD_SCHEMA = "open-evals-production-snapshot-run-v1"
PREFLIGHT_SCHEMA = "open-evals-production-snapshot-preflight-v1"
CANDIDATES_SCHEMA = "open-evals-production-review-candidates-v1"
CANDIDATES_WITH_FAILURES_SCHEMA = "open-evals-production-review-candidates-v2"
FAILURE_COHORT_SCHEMA = "open-evals-production-failure-cohort-v1"
_SHA256 = re.compile(r"[a-f0-9]{64}")
_MANIFEST_FIELDS = {
    "schema",
    "window_id",
    "review_sha256",
    "mapping_sha256",
    "rows",
    "fingerprint",
}
_FAILURE_DRAFT_FIELDS = {"window_id", "review_sha256", "eval_set", "invocations"}
_FAILURE_CLASSES = {"model", "tool", "data", "harness"}
_SAMPLE_POLICY_FIELDS = {"window_id", "sample_size", "seed_sha256"}
_SAMPLE_DRAW_FIELDS = {"plan", "expected_plan_fingerprint", "population", "seed"}
_SAMPLE_PLAN_FIELDS = _SAMPLE_POLICY_FIELDS | {
    "schema",
    "population_size",
    "population_sha256",
    "fingerprint",
}


def _exact(value: Any, fields: set[str]) -> dict[str, Any]:
    return _fields(value, fields, fields)


def _sha(value: Any) -> str:
    if not isinstance(value, str) or not _SHA256.fullmatch(value):
        raise ArtifactError("invalid_snapshot_fingerprint")
    return value


def _bounded(value: Any, maximum: int) -> None:
    try:
        validate_json(value)
        if len(encode_artifact(value)) > maximum:
            raise ArtifactError("artifact_too_large")
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc


def _cohort(value: Any) -> list:
    if not isinstance(value, list) or not 1 <= len(value) <= 100:
        raise ArtifactError("invalid_snapshot_cohort_size")
    return value


def _source_receipt(value: Any) -> dict[str, str]:
    source = _exact(value, {"id", "checksum"})
    return {"id": _identifier(source["id"]), "checksum": _sha(source["checksum"])}


def _sample_population(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SAMPLE_POPULATION:
        raise ArtifactError("invalid_snapshot_sample_population_size")
    sources = sorted((_source_receipt(row) for row in value), key=lambda row: row["id"])
    if any(
        len({row[key] for row in sources}) != len(sources) for key in ("id", "checksum")
    ):
        raise ArtifactError("duplicate_snapshot_sample_receipt")
    return sources


def _sample_plan(policy: dict, population_size: int, population_sha256: str) -> dict:
    size = policy["sample_size"]
    if type(size) is not int or not 1 <= size <= min(100, population_size):
        raise ArtifactError("invalid_snapshot_sample_size")
    identity = {
        "schema": SAMPLE_PLAN_SCHEMA,
        "window_id": _identifier(policy["window_id"]),
        "seed_sha256": _sha(policy["seed_sha256"]),
        "population_sha256": population_sha256,
        "population_size": population_size,
        "sample_size": size,
    }
    return {**identity, "fingerprint": _fingerprint(identity)}


def plan_production_sample(value: Any) -> dict:
    """Commit to an eligible population, sample quota, and seed digest."""
    _bounded(value, PLAN_BYTES)
    policy = _exact(value, _SAMPLE_POLICY_FIELDS | {"population"})
    sources = _sample_population(policy["population"])
    return _sample_plan(policy, len(sources), _fingerprint(sources))


def _bind_sample_plan(plan: dict, rebuilt: dict, expected: Any) -> None:
    if rebuilt["fingerprint"] != _sha(expected) or encode_artifact(
        plan
    ) != encode_artifact(rebuilt):
        raise ArtifactError("snapshot_sample_plan_pin_mismatch")


def _rank_seed(plan: dict, seed: Any) -> str:
    seed = _sha(seed)
    if sha256(seed.encode("ascii")).hexdigest() != plan["seed_sha256"]:
        raise ArtifactError("snapshot_sample_seed_mismatch")
    return f"{plan['fingerprint']}:{seed}"


def _sample_draw(plan: dict, sources: list[dict[str, str]]) -> dict:
    identity = {
        "schema": SAMPLE_DRAW_SCHEMA,
        "window_id": plan["window_id"],
        "plan_fingerprint": plan["fingerprint"],
        "sources": sources,
    }
    return {**identity, "fingerprint": _fingerprint(identity)}


def draw_production_sample(value: Any) -> dict:
    """Replay the draw from the original population and the committed seed."""
    _bounded(value, PLAN_BYTES)
    request = _exact(value, _SAMPLE_DRAW_FIELDS)
    sources = _sample_population(request["population"])
    plan = _exact(request["plan"], _SAMPLE_PLAN_FIELDS)
    rebuilt = _sample_plan(plan, len(sources), _fingerprint(sources))
    _bind_sample_plan(plan, rebuilt, request["expected_plan_fingerprint"])
    by_id = {row["id"]: row for row in sources}
    drawn = seeded_sample(
        list(by_id), limit=plan["sample_size"], seed=_rank_seed(plan, request["seed"])
    )
    return _sample_draw(plan, [by_id[source_id] for source_id in drawn])


def _scan_ordered_receipts(
    receipts: Iterable[dict[str, str]], *, limit: int = 0, seed: str = ""
) -> tuple[int, str, list[dict[str, str]]]:
    digest = sha256(b"[")
    count = 0

    def observed():
        nonlocal count
        previous = ""
        for value in receipts:
            receipt = _source_receipt(value)
            identifier = receipt["id"]
            if identifier <= previous:
                raise ArtifactError("snapshot_sample_population_not_ordered_unique")
            if count:
                digest.update(b",")
            digest.update(encode_artifact(receipt))
            previous = identifier
            count += 1
            yield receipt

    if limit:
        selected = nsmallest(
            limit, observed(), key=lambda row: sample_rank(row["id"], seed=seed)
        )
    else:
        for _ in observed():
            pass
        selected = []
    digest.update(b"]")
    return count, digest.hexdigest(), selected


def draw_production_sample_from_receipts(
    value: Any, receipts: Iterable[dict[str, str]]
) -> dict:
    """Replay a draw over ordered receipts whose owner verified ID-bound digests."""
    _bounded(value, PLAN_BYTES)
    request = _exact(value, _SAMPLE_DRAW_FIELDS - {"population"})
    plan = _exact(request["plan"], _SAMPLE_PLAN_FIELDS)
    size = plan["population_size"]
    if type(size) is not int or size < 1:
        raise ArtifactError("invalid_snapshot_sample_population_size")
    checksum = _sha(plan["population_sha256"])
    _bind_sample_plan(
        plan, _sample_plan(plan, size, checksum), request["expected_plan_fingerprint"]
    )
    observed_size, observed_sha, selected = _scan_ordered_receipts(
        receipts, limit=plan["sample_size"], seed=_rank_seed(plan, request["seed"])
    )
    if (observed_size, observed_sha) != (size, checksum):
        raise ArtifactError("snapshot_sample_population_changed")
    return _sample_draw(plan, selected)


def capture_production_sample(
    read_receipts: Callable[[], Iterable[dict[str, str]]],
    *,
    window_id: str,
    limit: int,
    seed: str,
) -> tuple[dict, dict] | None:
    """Plan and draw over two identical passes of authorized, ID-ordered receipts.

    The custodian verifies each digest binds its receipt ID. Each pass must
    yield a new iterable over the same eligible population.
    """
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ArtifactError("invalid_snapshot_sample_size")
    window_id = _identifier(window_id)
    seed = _sha(seed)
    size, checksum, _ = _scan_ordered_receipts(read_receipts())
    if size == 0:
        return None
    plan = _sample_plan(
        {
            "window_id": window_id,
            "sample_size": min(limit, size),
            "seed_sha256": sha256(seed.encode("ascii")).hexdigest(),
        },
        size,
        checksum,
    )
    draw = draw_production_sample_from_receipts(
        {"plan": plan, "expected_plan_fingerprint": plan["fingerprint"], "seed": seed},
        read_receipts(),
    )
    return plan, draw


def _manifest(
    window: str,
    review: str,
    sources: list,
    cases: list[EvalCase],
    *,
    sample_fingerprint: str | None = None,
) -> dict:
    window = _identifier(window)
    review = _sha(review)
    declared = [_source_receipt(source) for source in _cohort(sources)]
    rows = []
    for case in _cohort(cases):
        source = case.metadata.get("source_invocation_id")
        checksum = case.metadata.get("source_invocation_checksum")
        if not isinstance(source, str) or not isinstance(checksum, str):
            raise ArtifactError("snapshot_sources_do_not_match")
        rows.append(
            {
                "row_id": case.row_id,
                "source_id": source,
                "source_sha256": checksum,
                "content_sha256": _fingerprint(reviewed_case_payload(case)),
            }
        )
    try:
        mapping = production_source_mapping(cases, declared)
    except SourceMappingError as exc:
        raise ArtifactError("snapshot_sources_do_not_match") from exc
    identity = {
        "schema": MANIFEST_SCHEMA,
        "window_id": window,
        "review_sha256": review,
        "mapping_sha256": _fingerprint(mapping),
        "rows": sorted(rows, key=lambda row: row["row_id"]),
    }
    if sample_fingerprint is not None:
        identity["schema"] = SAMPLED_MANIFEST_SCHEMA
        identity["sample_fingerprint"] = _sha(sample_fingerprint)
    return {**identity, "fingerprint": _fingerprint(identity)}


def seal_production_snapshot(value: Any) -> dict:
    _bounded(value, SNAPSHOT_REQUEST_BYTES)
    draft = _exact(value, {"window_id", "review_sha256", "sources", "rows"})
    cases = [read_matrix_case(row) for row in _cohort(draft["rows"])]
    return _manifest(
        draft["window_id"], draft["review_sha256"], draft["sources"], cases
    )


def seal_sampled_production_snapshot(
    value: Any, *, receipts: Iterable[dict[str, str]] | None = None
) -> dict:
    """Seal only the deidentified rows selected by the approved draw."""
    _bounded(value, SNAPSHOT_REQUEST_BYTES)
    draft = _exact(
        value,
        {"sample_request", "expected_sample_fingerprint", "review_sha256", "rows"},
    )
    drawn = (
        draw_production_sample(draft["sample_request"])
        if receipts is None
        else draw_production_sample_from_receipts(draft["sample_request"], receipts)
    )
    if drawn["fingerprint"] != _sha(draft["expected_sample_fingerprint"]):
        raise ArtifactError("snapshot_sample_pin_mismatch")
    cases = [read_matrix_case(row) for row in _cohort(draft["rows"])]
    return _manifest(
        drawn["window_id"],
        draft["review_sha256"],
        drawn["sources"],
        cases,
        sample_fingerprint=drawn["fingerprint"],
    )


def _prepare_snapshot_run(
    value: Any,
) -> tuple[dict[str, Any], dict[str, Any], tuple[MetricSpec, ...], list[EvalCase]]:
    _bounded(value, SNAPSHOT_REQUEST_BYTES)
    inputs = _exact(value, {"manifest", "expected_manifest_fingerprint", "plan"})
    manifest = _fields(
        inputs["manifest"], _MANIFEST_FIELDS, _MANIFEST_FIELDS | {"sample_fingerprint"}
    )
    pin = _sha(inputs["expected_manifest_fingerprint"])
    sampled = "sample_fingerprint" in manifest
    schema = SAMPLED_MANIFEST_SCHEMA if sampled else MANIFEST_SCHEMA
    if manifest["schema"] != schema or manifest["fingerprint"] != pin:
        raise ArtifactError("snapshot_manifest_pin_mismatch")

    original = inputs["plan"]
    if (
        not isinstance(original, dict)
        or original.get("dataset_kind") != "real_world_snapshot"
    ):
        raise ArtifactError("snapshot_requires_production_dataset")
    if original.get("schema") == BATCHED_PLAN_SCHEMA:
        raise ArtifactError("snapshot_requires_complete_matrix")
    # Materialization fields can change after approval and must never reach graders.
    rows = []
    for row in _cohort(original.get("rows")):
        case = read_matrix_case(row)
        metadata = reviewed_case_metadata(case.metadata)
        del metadata["row_id"]
        rows.append({**row, "metadata": metadata})
    plan, specs, cases = read_matrix_plan(
        {**original, "rows": rows}, reviewed_snapshot=True
    )
    sources = []
    for value in _cohort(manifest["rows"]):
        item = _exact(value, {"row_id", "source_id", "source_sha256", "content_sha256"})
        sources.append({"id": item["source_id"], "checksum": item["source_sha256"]})
    approved_cases = (
        [read_matrix_case(row) for row in plan["rows"]]
        if plan["schema"] == SPAN_PLAN_SCHEMA
        else cases
    )
    rebuilt = _manifest(
        manifest["window_id"],
        manifest["review_sha256"],
        sources,
        approved_cases,
        sample_fingerprint=_sha(manifest["sample_fingerprint"]) if sampled else None,
    )
    if encode_artifact(manifest) != encode_artifact(rebuilt):
        raise ArtifactError("snapshot_reviewed_content_mismatch")
    return rebuilt, plan, specs, cases


def preflight_production_snapshot(value: Any) -> dict[str, Any]:
    """Validate the pinned review and scoring inputs without evaluating rows."""
    manifest, plan, specs, cases = _prepare_snapshot_run(value)
    return {
        "schema": PREFLIGHT_SCHEMA,
        "verified": True,
        "manifest_fingerprint": manifest["fingerprint"],
        "plan_fingerprint": _fingerprint(plan),
        "row_count": len(cases),
        "evaluator_count": len(specs),
    }


def run_production_snapshot(value: Any) -> dict:
    rebuilt, plan, specs, cases = _prepare_snapshot_run(value)
    run = _execute_matrix(plan, specs, cases)
    artifact = {
        "schema": RECORD_SCHEMA,
        "coverage": "local_only_partial",
        "promotion_eligible": False,
        "decision": run["decision"],
        "manifest": rebuilt,
        "run": run,
    }
    return {**artifact, "fingerprint": _fingerprint(artifact)}


def verify_production_snapshot(value: Any) -> dict:
    _bounded(value, SNAPSHOT_VERIFY_BYTES)
    request = _exact(value, {"record", "expected_manifest_fingerprint"})
    record = request["record"]
    if not isinstance(record, dict) or record.get("schema") != RECORD_SCHEMA:
        raise ArtifactError("invalid_snapshot_record")
    run = record.get("run")
    if not isinstance(run, dict):
        raise ArtifactError("invalid_snapshot_record")
    replayed = run_production_snapshot(
        {
            "manifest": record.get("manifest"),
            "expected_manifest_fingerprint": request["expected_manifest_fingerprint"],
            "plan": run.get("plan"),
        }
    )
    if encode_artifact(record) != encode_artifact(replayed):
        raise ArtifactError("snapshot_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def _claim_source(
    ids: set[str], hashes: set[str], source_id: str, source_sha256: str
) -> None:
    if source_id in ids or source_sha256 in hashes:
        raise ArtifactError("duplicate_snapshot_candidate_invocation")
    ids.add(source_id)
    hashes.add(source_sha256)


def seal_production_failure_cohort(value: Any) -> dict:
    """Pin reviewed execution failures that have no output to score."""
    _bounded(value, PLAN_BYTES)
    return _seal_failures(value)


def _seal_failures(value: Any) -> dict:
    draft = _exact(value, _FAILURE_DRAFT_FIELDS)
    window = _identifier(draft["window_id"])
    review = _sha(draft["review_sha256"])
    eval_set = _identifier(draft["eval_set"])
    ids, hashes = set(), set()
    invocations = []
    for raw in _cohort(draft["invocations"]):
        item = _exact(raw, {"source_id", "source_sha256", "failure_class"})
        source_id = _identifier(item["source_id"])
        source_sha = _sha(item["source_sha256"])
        category = item["failure_class"]
        if not isinstance(category, str) or category not in _FAILURE_CLASSES:
            raise ArtifactError("invalid_production_failure_class")
        _claim_source(ids, hashes, source_id, source_sha)
        invocations.append(
            {
                "source_id": source_id,
                "source_sha256": source_sha,
                "failure_class": category,
            }
        )
    body = {
        "schema": FAILURE_COHORT_SCHEMA,
        "window_id": window,
        "review_sha256": review,
        "eval_set": eval_set,
        "invocations": sorted(invocations, key=lambda item: item["source_id"]),
    }
    return {**body, "fingerprint": _fingerprint(body)}


def _read_failure_cohort(value: Any) -> dict:
    source = _exact(value, {"cohort", "expected_failure_fingerprint"})
    pin = _sha(source["expected_failure_fingerprint"])
    cohort = _exact(source["cohort"], {*_FAILURE_DRAFT_FIELDS, "schema", "fingerprint"})
    rebuilt = _seal_failures({key: cohort[key] for key in _FAILURE_DRAFT_FIELDS})
    if rebuilt["fingerprint"] != pin or rebuilt != cohort:
        raise ArtifactError("snapshot_candidate_failure_cohort_pin_mismatch")
    return rebuilt


def select_production_review_candidates(value: Any) -> dict:
    """Collect reviewed scored outputs and execution failures for reference review."""
    _bounded(value, SNAPSHOT_CANDIDATES_BYTES)
    fields = {"snapshots", "evaluator", "top_percent", "bottom_percent"}
    request = _fields(value, fields, fields | {"failure_cohorts"})
    evaluator = _identifier(request["evaluator"])
    percentages = [request["top_percent"], request["bottom_percent"]]
    if (
        any(type(percent) is not int or percent < 1 for percent in percentages)
        or sum(percentages) > 100
    ):
        raise ArtifactError("invalid_snapshot_candidate_percentages")
    sources = request["snapshots"]
    include_failures = "failure_cohorts" in request
    failures = request.get("failure_cohorts", [])
    if include_failures and (
        not isinstance(failures, list) or not 1 <= len(failures) <= 16
    ):
        raise ArtifactError("invalid_snapshot_candidate_failure_cohort_count")
    if not isinstance(sources, list) or len(sources) > 16 or not (sources or failures):
        raise ArtifactError("invalid_snapshot_candidate_source_count")

    snapshots = {}
    instrument = None
    source_ids, source_hashes = set(), set()
    scored, unscored = [], []
    out_of_scope = 0
    eval_sets = set()
    for value in sources:
        source = _exact(
            value,
            {
                "record",
                "expected_manifest_fingerprint",
                "expected_snapshot_fingerprint",
            },
        )
        manifest_pin = _sha(source["expected_manifest_fingerprint"])
        snapshot_pin = _sha(source["expected_snapshot_fingerprint"])
        verified = verify_production_snapshot(
            {"record": source["record"], "expected_manifest_fingerprint": manifest_pin}
        )
        if verified["fingerprint"] != snapshot_pin:
            raise ArtifactError("snapshot_candidate_record_pin_mismatch")
        record = source["record"]
        if snapshot_pin in snapshots:
            raise ArtifactError("duplicate_snapshot_candidate_source")
        snapshots[snapshot_pin] = manifest_pin

        run = record["run"]
        eval_sets.add(run["plan"]["eval_set"])
        definitions = {item["name"]: item for item in run["plan"]["evaluators"]}
        if evaluator not in definitions:
            raise ArtifactError("snapshot_candidate_evaluator_missing")
        pin = _fingerprint(
            {"evaluators": definitions, "engine_version": run["engine_version"]}
        )
        if instrument is not None and pin != instrument:
            raise ArtifactError("snapshot_candidate_instrument_mismatch")
        instrument = pin

        evaluated = {
            item["row_id"]
            for item in run["results"]
            if item["evaluator_name"] == evaluator
        }
        errors = {item["row_id"] for item in run["unusable_metrics"]}
        gates = run["gates"]["rows"]
        row_gates = {
            row["row_id"]: row for row in gates["rows"] + gates["inconclusive_rows"]
        }
        for row in record["manifest"]["rows"]:
            _claim_source(
                source_ids, source_hashes, row["source_id"], row["source_sha256"]
            )
            if row["row_id"] not in evaluated:
                out_of_scope += 1
                continue
            reference = {
                "snapshot_fingerprint": snapshot_pin,
                "row_id": row["row_id"],
                "content_sha256": row["content_sha256"],
            }
            gate = row_gates[row["row_id"]]
            if row["row_id"] in errors or gate["inconclusive_evaluators"]:
                unscored.append({**reference, "reason": "evaluator_error"})
                continue
            decision = next(
                (
                    item
                    for item in gate["evaluator_decisions"]
                    if item["evaluator_name"] == evaluator
                ),
                None,
            )
            if decision is None or decision["score"] is None:
                unscored.append({**reference, "reason": "score_unavailable"})
            else:
                scored.append(
                    {
                        **reference,
                        "score": decision["score"],
                        "passed": gate["passed"],
                    }
                )

    def identity(row: dict) -> tuple[str, str]:
        return row["snapshot_fingerprint"], row["row_id"]

    top_count, bottom_count = (
        (len(scored) * percent + 99) // 100 for percent in percentages
    )
    highest = sorted(
        (row for row in scored if row["passed"]),
        key=lambda row: (-row["score"], identity(row)),
    )[:top_count]
    highest_keys = {identity(row) for row in highest}
    lowest = sorted(
        (row for row in scored if identity(row) not in highest_keys),
        key=lambda row: (row["score"], row["passed"], identity(row)),
    )[:bottom_count]
    report = {
        "schema": CANDIDATES_SCHEMA,
        "evaluator": evaluator,
        "instrument_sha256": instrument,
        "top_percent": percentages[0],
        "bottom_percent": percentages[1],
        "snapshots": snapshots,
        "scored_count": len(scored),
        "out_of_scope_count": out_of_scope,
        "highest": highest,
        "lowest": lowest,
        "unscored": sorted(unscored, key=identity),
    }
    if include_failures:
        failure_cohorts, execution_failures = {}, []
        for failure in failures:
            cohort = _read_failure_cohort(failure)
            pin = cohort["fingerprint"]
            if pin in failure_cohorts:
                raise ArtifactError("duplicate_snapshot_candidate_failure_cohort")
            eval_sets.add(cohort["eval_set"])
            failure_cohorts[pin] = {
                "window_id": cohort["window_id"],
                "review_sha256": cohort["review_sha256"],
            }
            for item in cohort["invocations"]:
                _claim_source(
                    source_ids, source_hashes, item["source_id"], item["source_sha256"]
                )
                execution_failures.append({"failure_cohort_fingerprint": pin, **item})
        if len(eval_sets) != 1:
            raise ArtifactError("snapshot_candidate_failure_eval_set_mismatch")
        report.update(
            schema=CANDIDATES_WITH_FAILURES_SCHEMA,
            eval_set=eval_sets.pop(),
            failure_cohorts=failure_cohorts,
            execution_failures=sorted(
                execution_failures,
                key=lambda item: (
                    item["failure_cohort_fingerprint"],
                    item["source_id"],
                ),
            ),
        )
    return {**report, "fingerprint": _fingerprint(report)}
