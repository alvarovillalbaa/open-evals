"""Project selected rubric receipts from an authorized, frozen run archive."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
from typing import Any

from ..artifacts import PLAN_BYTES, ArtifactError, encode_artifact, parse_artifact
from .heldout import (
    REFERENCE_COHORT_PLAN_SCHEMA,
    SOURCE_QUALIFICATION_SCHEMA,
    prepare_reference_cohort,
    verify_judge_calibration,
)
from .judge_promotion import RECORD_SCHEMA as PROMOTION_RECORD_SCHEMA
from .judge_promotion_archive import (
    PromotionArchiveReader,
    bind_archived_judge_promotion,
)
from .paired import (
    _ID,
    _PIN,
    _SIDES,
    JUDGE_SCORE_CHECK,
    MIXED_SUITE_REPORT_SCHEMA,
    check_pair_suite,
)
from .pairwise_release import prepare_pairwise_release_projection
from .receipt_source import prepare_receipt_pair_input, read_receipt_pair_protocol
from .reference_archive import project_archived_reference_rows
from .source_aliases import read_archive_source_aliases


@dataclass(frozen=True)
class CalibrationArchiveIdentity:
    """Expected identity supplied by the source ledger."""

    run_id: str
    plan_fingerprint: str
    mode: str
    dataset_id: str
    dataset_sha256: str
    calibration_slot: str | None = None


def bind_paired_calibration_archives(
    calibration: Any,
    reservations: Any,
    *,
    collect_archive: Callable[[dict[str, Any], str, dict[str, Any]], dict[str, Any]],
    is_run_id: Callable[[str], bool],
    collect_heldout: Callable[[dict[str, Any], Any], dict[str, str]] | None = None,
    collect_pairwise: Callable[[dict[str, Any], Any], dict[str, str]] | None = None,
    collect_repeatability: Callable[[dict[str, Any], Any], dict[str, str]]
    | None = None,
    load_promotion_archive: PromotionArchiveReader | None = None,
) -> dict[str, dict[str, str]]:
    """Resolve portable cases only after an authorized archive reproduces each check."""
    report = check_pair_suite(calibration, allow_full_pairwise=False)
    if report["missing"]:
        raise ArtifactError("private_calibration_evidence_incomplete")
    kinds = (
        {name: check["kind"] for name, check in report["checks"].items()}
        if report["schema"] == MIXED_SUITE_REPORT_SCHEMA
        else dict.fromkeys(report["evaluators"], "paired")
    )
    extra = {}
    if collect_heldout is not None:
        extra["heldout"] = lambda result, sources: collect_heldout(
            result["record"], sources
        )
    if collect_pairwise is not None:
        extra["pairwise-qualification"] = collect_pairwise
    if collect_repeatability is not None or load_promotion_archive is not None:

        def bind_judge_scores(result, sources):
            if (
                load_promotion_archive is not None
                and result["record"].get("schema") == PROMOTION_RECORD_SCHEMA
            ):
                return bind_archived_judge_promotion(
                    result, sources, load_archive=load_promotion_archive
                )
            if collect_repeatability is None:
                raise ArtifactError("unsupported_archived_calibration_check")
            return collect_repeatability(result, sources)

        extra[JUDGE_SCORE_CHECK] = bind_judge_scores
    supported = {"paired", *extra}
    if set(kinds.values()) - supported:
        raise ArtifactError("unsupported_archived_calibration_check")
    results = calibration["results"]
    if not isinstance(reservations, dict) or reservations.keys() != results.keys():
        raise ArtifactError("invalid_calibration_archive_reservations")
    if len(encode_artifact(reservations)) > PLAN_BYTES:
        raise ArtifactError("calibration_archive_reservations_too_large")

    bindings, other = {}, {}
    for name, result in results.items():
        binding = reservations[name]
        if (
            not isinstance(binding, dict)
            or binding.keys() != {"sources_json", "sources_fingerprint"}
            or not isinstance(binding["sources_json"], str)
        ):
            raise ArtifactError("invalid_calibration_archive_reservations")
        raw = binding["sources_json"].encode("utf-8")
        if sha256(raw).hexdigest() != binding["sources_fingerprint"]:
            raise ArtifactError("calibration_archive_sources_fingerprint_mismatch")
        sources = parse_artifact(raw, PLAN_BYTES)
        if kinds[name] in extra:
            other[name] = (result, sources)
            continue
        expected = result["record"]["input"]
        protocol = expected["protocol"]
        aliases = read_archive_source_aliases(
            sources, protocol=protocol, is_run_id=is_run_id
        )
        pin = expected["protocol_fingerprint"]
        sealed = {"protocol": protocol, "fingerprint": pin}
        bindings[name] = (expected, sealed, pin, sources, aliases)

    case_ids = {}
    for name, (expected, sealed, pin, sources, aliases) in bindings.items():
        if encode_artifact(collect_archive(sealed, pin, sources)) != encode_artifact(
            expected
        ):
            raise ArtifactError("calibration_archive_input_mismatch")
        case_ids[name] = {alias: row for row, alias in aliases.rows.items()}
    for name, (result, sources) in other.items():
        case_ids[name] = extra[kinds[name]](result, sources)
    return case_ids


def collect_paired_calibration_archive(
    sealed: Any,
    retained_fingerprint: str,
    sources: Any,
    *,
    load_archive: Callable[
        [str], tuple[str, CalibrationArchiveIdentity, dict[str, Any]]
    ],
    is_run_id: Callable[[str], bool],
    receipt_source: str,
) -> dict[str, Any]:
    """Build paired input from archives supplied by an authorized host reader."""
    protocol = read_receipt_pair_protocol(sealed, retained_fingerprint)
    aliases = read_archive_source_aliases(
        sources, protocol=protocol, is_run_id=is_run_id
    )
    seen_receipts = set()
    runs = []
    for pair in protocol["runs"]:
        for side in _SIDES:
            slot = pair[side]
            checksum, identity, result = load_archive(aliases.runs[slot])
            if checksum in seen_receipts:
                raise ValueError(
                    "Calibration requires distinct sealed result attachments"
                )
            if identity.dataset_sha256 != protocol["dataset_sha256"]:
                raise ValueError(
                    "Archive must match a frozen provided-output calibration run"
                )
            runs.append(
                {
                    "id": slot,
                    "source_sha256": checksum,
                    "rows": project_calibration_archive(
                        result,
                        identity=identity,
                        row_aliases=aliases.rows,
                        evaluator=aliases.evaluator,
                        receipt_source=receipt_source,
                        include_score=protocol["check"] == "stability",
                    ),
                }
            )
            seen_receipts.add(checksum)
    return prepare_receipt_pair_input(
        {
            "sealed_protocol": sealed,
            "expected_protocol_fingerprint": retained_fingerprint,
            "runs": runs,
        }
    )


def collect_scored_reference_archive(
    sealed: Any,
    retained_fingerprint: str,
    sources: Any,
    pseudonym_key: bytes,
    *,
    load_reference: Callable[[Any, str, Any, bytes], dict[str, Any]],
    load_archive: Callable[
        [str], tuple[str, CalibrationArchiveIdentity, dict[str, Any]]
    ],
    is_run_id: Callable[[str], bool],
    receipt_source: str,
) -> dict[str, Any]:
    """Join an authorized human reference cohort to its archived judge scores."""
    if not isinstance(sources, dict) or sources.keys() != {
        "review_id",
        "rows",
        "judged_execution_id",
        "evaluator",
    }:
        raise ValueError("Invalid scored reference archive bindings")
    run_id = sources["judged_execution_id"]
    if not isinstance(run_id, str) or not is_run_id(run_id):
        raise ValueError("Scored references require a canonical judge execution ID")
    if (
        not isinstance(sealed, dict)
        or sealed.keys() != {"plan", "plan_fingerprint"}
        or sealed["plan_fingerprint"] != retained_fingerprint
        or prepare_reference_cohort(sealed["plan"]) != sealed
    ):
        raise ArtifactError("reference_cohort_plan_pin_mismatch")
    rows = sources["rows"]
    reference = load_reference(
        sealed,
        retained_fingerprint,
        {"review_id": sources["review_id"], "rows": rows},
        pseudonym_key,
    )
    request = reference["input"]
    if (
        request["plan"] != sealed["plan"]
        or request["plan_fingerprint"] != retained_fingerprint
    ):
        raise ArtifactError("reference_cohort_plan_pin_mismatch")
    checksum, identity, archive = load_archive(run_id)
    if identity.run_id != run_id:
        raise ArtifactError("reference_archive_judge_execution_mismatch")
    return project_archived_reference_rows(
        reference,
        archive_sha256=checksum,
        row_ids=rows,
        receipts=project_calibration_archive(
            archive,
            identity=identity,
            row_aliases={row_id: alias for alias, row_id in rows.items()},
            evaluator=sources["evaluator"],
            receipt_source=receipt_source,
            include_score=True,
            include_reference=True,
        ),
    )


def bind_heldout_calibration_archive(
    record: Any,
    sources: Any,
    *,
    load_scored_reference: Callable[[dict[str, Any], str, Any, bytes], dict[str, Any]],
) -> dict[str, str]:
    """Rebuild both splits of a qualification from independently retained archives."""
    if (
        not isinstance(record, dict)
        or record.get("schema") != SOURCE_QUALIFICATION_SCHEMA
    ):
        raise ValueError(
            "Archive binding requires a source-bound held-out qualification"
        )
    if (
        not isinstance(sources, dict)
        or sources.keys() != {"fit", "holdout", "pseudonym_key_hex"}
        or not isinstance(key := sources["pseudonym_key_hex"], str)
        or not _PIN.fullmatch(key)
    ):
        raise ValueError("Invalid held-out archive bindings")
    verify_judge_calibration(record)
    pseudonym_key = bytes.fromhex(key)
    fit = record["fit"]["plan"]
    aliases = {}
    for split, expected in (
        ("fit", fit["calibration_rows"]),
        ("holdout", record["holdout_rows"]),
    ):
        sealed = prepare_reference_cohort(
            {
                "schema": REFERENCE_COHORT_PLAN_SCHEMA,
                "cohort_id": f"release-{split}",
                "agreement_tolerance": fit["policy"]["agreement_tolerance"],
                "rows": [
                    {
                        key: row[key]
                        for key in ("id", "group", "source_sha256", "evidence_sha256")
                    }
                    for row in expected
                ],
            }
        )
        scored = load_scored_reference(
            sealed, sealed["plan_fingerprint"], sources[split], pseudonym_key
        )
        if encode_artifact(scored["rows"]) != encode_artifact(expected):
            raise ValueError("heldout_calibration_archive_input_mismatch")
        aliases.update(sources[split]["rows"])
    return aliases


def bind_pairwise_calibration_archive(
    submission: dict[str, Any],
    sources: Any,
    *,
    load_review: Callable[[Any, bytes], dict[str, Any]],
) -> dict[str, str]:
    """Bind a qualification to its pinned receipts and authorized human archive."""
    if (
        not isinstance(sources, dict)
        or sources.keys() != {"review", "pseudonym_key_hex", "machine_receipts_sha256"}
        or not isinstance(key := sources["pseudonym_key_hex"], str)
        or not _PIN.fullmatch(key)
    ):
        raise ValueError("Invalid pairwise archive bindings")
    if (
        sha256(encode_artifact(submission["receipts"])).hexdigest()
        != sources["machine_receipts_sha256"]
    ):
        raise ValueError("pairwise_machine_archive_fingerprint_mismatch")
    archived = load_review(sources["review"], bytes.fromhex(key))
    projection = submission["projection"]
    plan = archived["human_plan"]
    rebuilt = prepare_pairwise_release_projection(
        {
            "study": {
                "human_plan": plan,
                "expected_human_plan_fingerprint": plan["fingerprint"],
                "judge": projection["judge"],
                "expected_plan_fingerprint": projection["qualification"][
                    "judge_plan_fingerprint"
                ],
            },
            "plan": projection["qualification"],
            "human_review_request": archived["human_review_request"],
        }
    )
    if encode_artifact(rebuilt) != encode_artifact(projection) or encode_artifact(
        archived["human_reviews"]
    ) != encode_artifact(submission["human_reviews"]):
        raise ValueError("pairwise_calibration_archive_input_mismatch")
    return sources["review"]["rows"]


def project_calibration_archive(
    result: Any,
    *,
    identity: CalibrationArchiveIdentity,
    row_aliases: dict[str, str],
    evaluator: str,
    receipt_source: str,
    include_score: bool,
    include_reference: bool = False,
) -> dict[str, dict[str, Any]]:
    """Require the full reserved cohort and project only its receipt fields.

    The source adapter verifies authorization and attachment integrity before
    calling this function. Paired receipt preparation then checks freshness,
    distinct sources and responses, and the reserved evidence and instruments.
    """
    if (
        any(
            not isinstance(value, str) or not value
            for value in (identity.run_id, identity.dataset_id)
        )
        or not isinstance(identity.plan_fingerprint, str)
        or not _PIN.fullmatch(identity.plan_fingerprint)
        or not isinstance(identity.dataset_sha256, str)
        or not _PIN.fullmatch(identity.dataset_sha256)
        or identity.mode not in ("calibration", "certification")
        or not isinstance(result, dict)
        or result.get("schema") != "evaluation_run_result"
        or result.get("schema_version") != 1
        or result.get("evaluation_run_id") != identity.run_id
        or result.get("plan_fingerprint") != identity.plan_fingerprint
        or result.get("mode") != identity.mode
    ):
        raise ArtifactError(
            "Archive must match a frozen provided-output calibration run"
        )
    if (
        not isinstance(row_aliases, dict)
        or not 1 <= len(row_aliases) <= 2048
        or any(
            not isinstance(row_id, str)
            or not row_id
            or not isinstance(alias, str)
            or not _ID.fullmatch(alias)
            for row_id, alias in row_aliases.items()
        )
        or len(set(row_aliases.values())) != len(row_aliases)
        or row_aliases.keys() & row_aliases.values()
    ):
        raise ArtifactError("Local source aliases must bind the exact reserved rows")
    dataset, progress, provider = (
        result.get("dataset_version"),
        result.get("batch_progress"),
        result.get("provider"),
    )
    executed, rows = result.get("executed_row_ids"), result.get("rows")
    row_ids = row_aliases.keys()
    if (
        not isinstance(dataset, dict)
        or dataset.get("id") != identity.dataset_id
        or dataset.get("checksum") != identity.dataset_sha256
        or not isinstance(progress, dict)
        or progress.get("stop_reason") is not None
        or progress.get("total_rows") != len(row_ids)
        or progress.get("observed_rows") != len(row_ids)
        or not isinstance(provider, dict)
        or provider.get("status") != "completed"
        or result.get("status") not in ("passed", "soft_failed", "failed", "withheld")
        or result.get("unrun_row_ids") != []
        or not isinstance(executed, list)
        or len(executed) != len(row_ids)
        or any(not isinstance(key, str) for key in executed)
        or set(executed) != row_ids
        or not isinstance(rows, list)
        or len(rows) != len(row_ids)
        or any(
            not isinstance(row, dict) or not isinstance(row.get("row_id"), str)
            for row in rows
        )
    ):
        raise ArtifactError("Archive must cover every reserved row exactly")
    indexed = {row["row_id"]: row for row in rows}
    if indexed.keys() != row_ids:
        raise ArtifactError("Archive must cover every reserved row exactly")
    return {
        alias: _receipt(
            indexed[row_id],
            evaluator=evaluator,
            receipt_source=receipt_source,
            include_score=include_score,
            include_reference=include_reference,
        )
        for row_id, alias in row_aliases.items()
    }


def _receipt(
    row: dict[str, Any],
    *,
    evaluator: str,
    receipt_source: str,
    include_score: bool,
    include_reference: bool,
) -> dict[str, Any]:
    assertions = row.get("assertions")
    selected = (
        [
            entry
            for entry in assertions
            if isinstance(entry, dict) and entry.get("name") == evaluator
        ]
        if isinstance(assertions, list)
        else []
    )
    if len(selected) != 1:
        raise ArtifactError(
            "Each row must contain exactly one selected judge assertion"
        )
    item = selected[0]
    passed, receipt = item.get("passed"), item.get("judge_prompt")
    if (
        item.get("metric_id") != "llm_rubric"
        or type(passed) is not bool
        or item.get("outcome") != ("passed" if passed else "failed_task")
        or not isinstance(receipt, dict)
        or receipt.get("source") != receipt_source
    ):
        raise ArtifactError("Archive must contain a completed local rubric judgment")
    case = receipt.get("case")
    if not isinstance(case, dict) or case.keys() != {"sha256", "instrument_sha256"}:
        raise ArtifactError("Invalid calibration input fields")
    projected = {
        "passed": passed,
        "score": item.get("score") if include_score else None,
        "cached": receipt.get("cached"),
        "response_id": receipt.get("response_id"),
        "rubric_sha256": receipt.get("sha256"),
        "evidence_sha256": case["sha256"],
        "instrument_sha256": case["instrument_sha256"],
    }
    if include_reference:
        projected["reference"] = receipt.get("reference")
    return projected
