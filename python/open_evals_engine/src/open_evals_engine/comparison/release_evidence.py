"""Bind verified change routing to the release evidence it requires."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from time import monotonic
from typing import Any

from ..artifacts import PLAN_BYTES, RECORD_BYTES, ArtifactError
from ..calibration.paired import CalibrationCohortExclusions
from ..change_impact import verify_change_impact
from ..fapo_archive import RELEASE_KIND as FAPO_RELEASE
from ..fapo_archive import replay_fapo_release
from ..fapo_handoff import RELEASE_KIND as FAPO_OPTIMIZER_RELEASE
from ..fapo_handoff import replay_fapo_optimizer_release
from ..gym_episode import GymEpisodeRunner, encode_episode
from ..gym_release import verify_gym_release
from ..gym_study import verify_gym_study
from ..system_verifier import SYSTEM_REPLAY_TIMEOUT
from .inspect_release import KIND as INSPECT_AI_RELEASE
from .inspect_release import replay_inspect_ai_release
from .release import (
    _PIN,
    SOURCE_VERIFY_BYTES,
    _bounded_source_artifact,
    _digest,
    _exact,
    _identity,
    check_release_calibration_suite,
    release_calibration_exclusions,
    verify_release_comparison,
    verify_release_sources,
)
from .suite_release import replay_engine_suite
from .suite_window import KIND as SCHEDULED_SUITE
from .suite_window import replay_suite_window
from .system_replay import (
    SYSTEM_COMPARISON_KINDS,
    SYSTEM_RELEASE_DEPTH,
    replay_system_comparison,
)

PLAN_SCHEMA = "open-evals-release-evidence-plan-v1"
REPORT_SCHEMA = "open-evals-release-evidence-report-v1"
MIXED_REQUEST_SCHEMA = "open-evals-release-evidence-request-v2"
MIXED_PLAN_SCHEMA = "open-evals-release-evidence-plan-v2"
MIXED_REPORT_SCHEMA = "open-evals-release-evidence-report-v2"
PREPARE_BYTES = RECORD_BYTES + PLAN_BYTES
CHECK_BYTES = SOURCE_VERIFY_BYTES + 2 * RECORD_BYTES
SYSTEM_CHECK_BYTES = 32 * 1024 * 1024


def _required_pins(value: Any, selected: list[str]) -> dict[str, str]:
    if not isinstance(value, dict) or value.keys() != set(selected):
        raise ArtifactError("release_evidence_routes_do_not_match_pins")
    return {target: _identity(pin, _PIN) for target, pin in value.items()}


def _comparison_pins(value: Any, selected: list[str]) -> dict[str, dict[str, str]]:
    if not isinstance(value, dict) or value.keys() != set(selected):
        raise ArtifactError("release_evidence_routes_do_not_match_pins")
    pins = {}
    suite_fingerprints = set()
    gym_fingerprints = set()
    system_fingerprints = set()
    has_scheduled_suite = False
    for target, raw in value.items():
        approval = _exact(raw, {"kind", "plan_fingerprint"})
        kind = approval["kind"]
        if kind not in (
            "engine",
            "engine-suite",
            INSPECT_AI_RELEASE,
            FAPO_RELEASE,
            FAPO_OPTIMIZER_RELEASE,
            "gym",
            "gym-study",
            SCHEDULED_SUITE,
            *SYSTEM_COMPARISON_KINDS,
        ):
            raise ArtifactError("unsupported_release_evidence_comparison_kind")
        pin = _identity(approval["plan_fingerprint"], _PIN)
        if kind == "engine-suite":
            if pin in suite_fingerprints:
                raise ArtifactError("duplicate_release_evidence_engine_suite_plan")
            suite_fingerprints.add(pin)
        if kind in ("gym", "gym-study"):
            if pin in gym_fingerprints:
                raise ArtifactError("duplicate_release_evidence_gym_plan")
            gym_fingerprints.add(pin)
        if kind in SYSTEM_COMPARISON_KINDS:
            if pin in system_fingerprints:
                raise ArtifactError("duplicate_release_evidence_system_plan")
            system_fingerprints.add(pin)
        if kind == SCHEDULED_SUITE:
            if has_scheduled_suite:
                raise ArtifactError(
                    "release_evidence_requires_one_scheduled_occurrence"
                )
            has_scheduled_suite = True
        pins[target] = {"kind": kind, "plan_fingerprint": pin}
    return pins


def prepare_release_evidence(value: Any) -> dict[str, Any]:
    """Seal the exact comparison and calibration plans required by a verified route."""
    _bounded_source_artifact(value, PREPARE_BYTES)
    mixed = isinstance(value, dict) and value.get("schema") == MIXED_REQUEST_SCHEMA
    fields = {"impact", "comparison_plans", "calibration_plans"}
    request = _exact(value, fields | {"schema"} if mixed else fields)
    impact = request["impact"]
    verified = verify_change_impact(impact)
    record = impact["record"]
    plan = {
        "schema": MIXED_PLAN_SCHEMA if mixed else PLAN_SCHEMA,
        "impact_fingerprint": verified["fingerprint"],
        "impact_decision": verified["decision"],
        "comparison_plans": (_comparison_pins if mixed else _required_pins)(
            request["comparison_plans"], record["model_eval_slugs"]
        ),
        "calibration_plans": _required_pins(
            request["calibration_plans"], record["judge_calibration_slugs"]
        ),
        "static_validation_paths": record["static_validation_only"],
    }
    return {"plan": plan, "plan_fingerprint": _digest(plan)}


def _supplied(value: Any, required: dict[str, Any]) -> dict:
    if not isinstance(value, dict) or value.keys() - required.keys():
        raise ArtifactError("unexpected_release_evidence_target")
    return value


def _check_comparison(
    value: Any,
    target: str,
    expected: str,
    load_gym_runner: Callable[[], GymEpisodeRunner] | None,
) -> tuple[dict, CalibrationCohortExclusions]:
    fields = {"record", "expected_plan_fingerprint"}
    has_sources = isinstance(value, dict) and "sources" in value
    source = _exact(value, fields | {"sources"} if has_sources else fields)
    record = source["record"]
    if source["expected_plan_fingerprint"] != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    if has_sources:
        verified = verify_release_sources(source, load_gym_runner=load_gym_runner)
        observed_target = record["plan"]["target"]
    else:
        _bounded_source_artifact(record, RECORD_BYTES)
        verified = verify_release_comparison(record)
        if _digest(record["plan"]) != expected:
            raise ArtifactError("release_evidence_comparison_plan_mismatch")
        observed_target = record["plan"]["candidate"]["target"]
    if observed_target != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    return (
        {
            "source_fingerprint": verified["fingerprint"],
            "decision": verified["decision"],
        },
        release_calibration_exclusions(record, source.get("sources")),
    )


def _check_gym_comparison(
    value: Any,
    kind: str,
    expected: str,
    load_gym_runner: Callable[[], GymEpisodeRunner] | None,
    *,
    system_verifier: Path | None,
    deadline: float,
) -> tuple[dict, CalibrationCohortExclusions]:
    fields = {"record", "expected_plan_fingerprint"} | (
        {"sources"} if kind == "gym" else set()
    )
    if isinstance(value, dict):
        fields.update(key for key in ("calibration", "binding_witness") if key in value)
        if "judgments" in value:
            fields.add("judgments")
        if kind == "gym-study" and "retained_judgments" in value:
            fields.add("retained_judgments")
    source = _exact(value, fields | {"expected_record_fingerprint"})
    if source["expected_plan_fingerprint"] != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    record = source["record"]
    pin = _identity(source["expected_record_fingerprint"], _PIN)
    if not isinstance(record, dict) or record.get("fingerprint") != pin:
        raise ArtifactError("release_evidence_gym_record_pin_mismatch")
    if load_gym_runner is None:
        raise ArtifactError("release_evidence_gym_registry_required")
    runner = load_gym_runner()
    verification = {key: source[key] for key in fields}
    if kind == "gym":
        verified = verify_gym_release(
            verification,
            runner,
            system_verifier=system_verifier,
            judgment_deadline=deadline,
        )
        episodes = source["sources"]
    else:
        verified = verify_gym_study(
            verification,
            runner,
            system_verifier=system_verifier,
            judgment_deadline=deadline,
        )
        episodes = record["sources"]
    pins = {
        episode["fingerprint"]
        for arm in ("baseline", "candidate")
        for episode in episodes[arm]
    }
    case_ids = {row["row_id"] for row in record["plan"]["cases"]}
    comparison = record if kind == "gym" else record["comparison"]
    if comparison is not None:
        for row in comparison["report"]["cases"]:
            for judgment in row.get("judgments", {}).values():
                case_ids.add(judgment["case_id"])
                pins.add(judgment["artifact_fingerprint"])
    return (
        {
            "source_fingerprint": verified["fingerprint"],
            "decision": verified["decision"],
        },
        CalibrationCohortExclusions(
            case_ids=frozenset(case_ids),
            source_fingerprints=frozenset(pins),
        ),
    )


def check_release_evidence(
    value: Any,
    *,
    load_gym_runner: Callable[[], GymEpisodeRunner] | None = None,
    system_verifier: Path | None = None,
) -> dict[str, Any]:
    """Replay each supplied source and fail the evaluation gate on coverage gaps."""
    request = _exact(
        value, {"plan", "plan_fingerprint", "impact", "comparisons", "calibrations"}
    )
    plan = _exact(
        request["plan"],
        {
            "schema",
            "impact_fingerprint",
            "impact_decision",
            "comparison_plans",
            "calibration_plans",
            "static_validation_paths",
        },
    )
    mixed = plan["schema"] == MIXED_PLAN_SCHEMA
    if mixed:
        limit, depth = (
            (SYSTEM_CHECK_BYTES, SYSTEM_RELEASE_DEPTH)
            if system_verifier
            else (CHECK_BYTES, 44)
        )
        if len(encode_episode(value, max_depth=depth)) > limit:
            raise ArtifactError("release_source_artifact_too_large")
    else:
        _bounded_source_artifact(value, CHECK_BYTES)
    if plan["schema"] not in (PLAN_SCHEMA, MIXED_PLAN_SCHEMA) or _digest(
        plan
    ) != _identity(request["plan_fingerprint"], _PIN):
        raise ArtifactError("release_evidence_plan_pin_mismatch")
    sealed = prepare_release_evidence(
        {
            "impact": request["impact"],
            "comparison_plans": plan["comparison_plans"],
            "calibration_plans": plan["calibration_plans"],
            **({"schema": MIXED_REQUEST_SCHEMA} if mixed else {}),
        }
    )
    if sealed["plan_fingerprint"] != request["plan_fingerprint"]:
        raise ArtifactError("release_evidence_impact_pin_mismatch")

    deadline = monotonic() + SYSTEM_REPLAY_TIMEOUT
    comparisons, calibrations, exclusions = {}, {}, {}
    engine_plans = {}
    for target, source in _supplied(
        request["comparisons"], plan["comparison_plans"]
    ).items():
        approval = plan["comparison_plans"][target]
        kind = approval["kind"] if mixed else "engine"
        expected = approval["plan_fingerprint"] if mixed else approval
        if kind == "engine":
            comparison, exclusions[target] = _check_comparison(
                source, target, expected, load_gym_runner
            )
            engine_plans[target] = source["record"]["plan"]
        elif kind == INSPECT_AI_RELEASE:
            comparison, exclusions[target] = replay_inspect_ai_release(
                source, target, expected
            )
            engine_plans[target] = source["comparison"]["record"]["plan"]
        elif kind == "engine-suite":
            comparison, exclusions[target] = replay_engine_suite(
                source, target, expected
            )
        elif kind == FAPO_RELEASE:
            comparison, exclusions[target] = replay_fapo_release(
                source, target, expected
            )
        elif kind == FAPO_OPTIMIZER_RELEASE:
            comparison, exclusions[target] = replay_fapo_optimizer_release(
                source, target, expected
            )
        elif kind == SCHEDULED_SUITE:
            comparison, exclusions[target] = replay_suite_window(
                source, target, expected
            )
        elif kind in SYSTEM_COMPARISON_KINDS:
            comparison, exclusions[target] = replay_system_comparison(
                source,
                kind,
                target,
                expected,
                executable=system_verifier,
                timeout=deadline - monotonic(),
            )
        else:
            comparison, exclusions[target] = _check_gym_comparison(
                source,
                kind,
                expected,
                load_gym_runner,
                system_verifier=system_verifier,
                deadline=deadline,
            )
        comparisons[target] = {**comparison, "kind": kind} if mixed else comparison

    release_pins = frozenset().union(
        *(cohort.source_fingerprints for cohort in exclusions.values())
    )
    for target, source in _supplied(
        request["calibrations"], plan["calibration_plans"]
    ).items():
        source = _exact(source, {"plan", "plan_fingerprint", "results"})
        if source["plan_fingerprint"] != plan["calibration_plans"][target]:
            raise ArtifactError("release_evidence_calibration_plan_mismatch")
        cohort = exclusions.get(target)
        verified = check_release_calibration_suite(
            engine_plans.get(target),
            source,
            CalibrationCohortExclusions(
                case_ids=cohort.case_ids if cohort is not None else frozenset(),
                source_fingerprints=release_pins,
                evidence_fingerprints=cohort.evidence_fingerprints
                if cohort is not None
                else frozenset(),
            ),
        )
        if verified["target"] != target:
            raise ArtifactError("release_evidence_calibration_target_mismatch")
        calibrations[target] = {
            "source_fingerprint": verified["fingerprint"],
            "decision": verified["decision"],
        }

    missing_comparisons = sorted(plan["comparison_plans"].keys() - comparisons.keys())
    missing_calibrations = sorted(
        plan["calibration_plans"].keys() - calibrations.keys()
    )
    passed = (
        plan["impact_decision"] == "pass"
        and not missing_comparisons
        and not missing_calibrations
        and all(item["decision"] == "pass" for item in comparisons.values())
        and all(item["decision"] == "pass" for item in calibrations.values())
    )
    report = {
        "schema": MIXED_REPORT_SCHEMA if mixed else REPORT_SCHEMA,
        "plan_fingerprint": request["plan_fingerprint"],
        "impact_fingerprint": plan["impact_fingerprint"],
        "impact_decision": plan["impact_decision"],
        "comparisons": comparisons,
        "calibrations": calibrations,
        "missing_comparisons": missing_comparisons,
        "missing_calibrations": missing_calibrations,
        "static_validation_paths": plan["static_validation_paths"],
        "decision": "pass" if passed else "fail",
    }
    sealed_report = {**report, "fingerprint": _digest(report)}
    _bounded_source_artifact(sealed_report, RECORD_BYTES)
    return sealed_report
