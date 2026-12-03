"""Run and verify engine artifacts from the command line."""

from __future__ import annotations

import argparse
import logging
import os
import shutil
import sys
import tempfile
from functools import partial
from importlib import import_module
from pathlib import Path

from open_evals_engine.agent_chains import (
    MATRIX_VERIFY_BYTES as AGENT_CHAIN_MATRIX_VERIFY_BYTES,
    plan_agent_chain,
    prepare_agent_chain_matrix,
    replay_agent_chain,
    verify_agent_chain_matrix,
)
from open_evals_engine.aggregation.suite_policy import (
    bound_graph_suite_datasets,
    prepare_suite_policy,
)
from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    encode_artifact,
    execute_plan,
    parse_artifact,
    report_record,
    validate_evaluators,
    verify_record,
)
from open_evals_engine.batch_checkpoints import (
    REQUEST_BYTES as MATRIX_BATCH_STEP_BYTES,
    cancel_matrix_batches,
    plan_matrix_batches,
    step_matrix_batches,
)
from open_evals_engine.bfcl import (
    BFCL_BIND_BYTES,
    BFCL_PREPARE_BYTES,
    bfcl_inputs,
    bfcl_matrix,
    prepare_bfcl,
)
from open_evals_engine.bfcl_agentic import (
    BFCL_AGENTIC_BIND_BYTES,
    BFCL_AGENTIC_PREPARE_BYTES,
    bfcl_agentic_inputs,
    bfcl_agentic_matrix,
    prepare_bfcl_agentic,
)
from open_evals_engine.bfcl_agentic_gym import (
    bfcl_agentic_gym_matrix,
    prepare_bfcl_agentic_gym_plan,
)
from open_evals_engine.bfcl_campaigns import (
    BFCL_CAMPAIGN_VERIFY_BYTES,
    reconcile_bfcl_campaign,
    run_bfcl_campaign,
    verify_bfcl_campaign,
)
from open_evals_engine.bfcl_gym_replay import (
    BFCL_GYM_MATRIX_BYTES,
    bfcl_gym_matrix,
    prepare_bfcl_gym_reference,
)
from open_evals_engine.bfcl_multiturn import (
    BFCL_MULTITURN_BIND_BYTES,
    BFCL_MULTITURN_PREPARE_BYTES,
    bfcl_multiturn_matrix,
    prepare_bfcl_multiturn,
)
from open_evals_engine.bfcl_provider import (
    BFCL_PROVIDER_BIND_BYTES,
    BFCL_PROVIDER_VERIFY_BYTES,
    bind_bfcl_provider,
    plan_bfcl_provider,
    verify_bfcl_provider,
)
from open_evals_engine.bfcl_transport import connect_bfcl_transport
from open_evals_engine.calibration.blind_review import (
    HUMAN_REVIEW_CAPTURE_INPUT_BYTES,
    HUMAN_REVIEW_INPUT_BYTES,
    prepare_human_review,
    resolve_blind_review,
    review_blind_view,
    seal_review_capture,
)
from open_evals_engine.calibration.pairwise_judge import (
    PAIRWISE_JUDGE_BYTES,
    pairwise_judge_manifest,
    pairwise_judge_view,
    pairwise_judge_views,
    prepare_pairwise_judge,
    resolve_pairwise_judge,
)
from open_evals_engine.calibration.pairwise_qualification import (
    PAIRWISE_QUALIFICATION_BYTES,
    prepare_pairwise_qualification,
    qualify_pairwise_judge,
)
from open_evals_engine.calibration.pairwise_release import (
    PAIRWISE_RELEASE_PREPARE_BYTES,
    prepare_pairwise_release_projection,
    replay_pairwise_release,
)
from open_evals_engine.calibration.heldout import (
    REFERENCE_COHORT_CALIBRATION_BYTES,
    REFERENCE_COHORT_VERIFY_BYTES,
    assemble_reference_review_submissions,
    collect_reference_cohort,
    fit_judge_from_reference_cohort,
    fit_judge_threshold,
    prepare_blind_review,
    prepare_calibration_manifest_row,
    prepare_calibration_row,
    prepare_reference_cohort,
    prepare_reference_review_assignments,
    prepare_reference_review_packet,
    qualify_judge_from_reference_cohort,
    qualify_judge_threshold,
    resolve_review_reference,
    verify_calibration_request,
    verify_reference_cohort,
    verify_reference_review_packet,
)
from open_evals_engine.calibration.matrix_source import (
    execute_matrix_calibration,
    prepare_matrix_calibration,
)
from open_evals_engine.calibration.archive_repeatability import prepare_archived_repeatability
from open_evals_engine.calibration.judge_fallback import (
    COMMANDS as JUDGE_FALLBACK_COMMANDS,
)
from open_evals_engine.calibration.judge_repeatability_projection import (
    project_judge_repeatability,
    replay_judge_repeatability,
)
from open_evals_engine.calibration.judge_score_sources import (
    PLAN_BYTES as JUDGE_CALIBRATION_PLAN_BYTES,
    RUN_BYTES as JUDGE_CALIBRATION_RUN_BYTES,
    VERIFY_BYTES as JUDGE_CALIBRATION_VERIFY_BYTES,
    execute_judge_score_calibration,
    prepare_judge_score_calibration,
    verify_judge_score_calibration,
)
from open_evals_engine.calibration.judge_score_review import (
    COLLECT_BYTES as JUDGE_REVIEW_COLLECT_BYTES,
    REVIEW_BYTES as JUDGE_REVIEW_PLAN_BYTES,
    collect_judge_score_review_cases,
    prepare_judge_score_review,
)
from open_evals_engine.calibration.paired import (
    check_pair_suite,
    execute_pair_protocol,
    prepare_pair_protocol,
    prepare_pair_protocol_from_previews,
    prepare_pair_suite,
    verify_pair_record,
)
from open_evals_engine.calibration.reference_adjudication import (
    collect_reference_adjudication,
    prepare_reference_adjudication,
)
from open_evals_engine.calibration.promptfoo_review import project_promptfoo_review_case
from open_evals_engine.calibration.promptfoo_source import (
    PROJECTION_BYTES as CALIBRATION_PROJECTION_BYTES,
)
from open_evals_engine.calibration.promptfoo_source import (
    preview_promptfoo_calibration,
    project_promptfoo_calibration,
)
from open_evals_engine.calibration.local_preview import project_preview_receipts
from open_evals_engine.calibration.receipt_source import prepare_receipt_pair_input
from open_evals_engine.change_impact import project_change_impact, verify_change_impact
from open_evals_engine.comparison.inspect_release import (
    CHECK_BYTES as INSPECT_AI_RELEASE_BYTES,
)
from open_evals_engine.comparison.inspect_release import (
    check_inspect_ai_release,
    prepare_inspect_ai_release,
)
from open_evals_engine.comparison.matrix_review import (
    MATRIX_REVIEW_BYTES,
    review_release_matrix,
)
from open_evals_engine.comparison.release import (
    PROJECTED_SOURCE_PLAN_BYTES,
    PROJECTION_BYTES,
    compare_release_runs,
    compare_release_sources,
    prepare_projected_release_sources,
    prepare_repository_release_sources,
    project_release_run,
    verify_release_comparison,
    verify_release_sources,
)
from open_evals_engine.comparison.release import (
    SOURCE_COMPARE_BYTES as RELEASE_SOURCE_COMPARE_BYTES,
)
from open_evals_engine.comparison.release import (
    SOURCE_VERIFY_BYTES as RELEASE_SOURCE_VERIFY_BYTES,
)
from open_evals_engine.comparison.release_alerts import (
    REQUEST_BYTES as RELEASE_ALERTS_BYTES,
    SYSTEM_REQUEST_BYTES as RELEASE_ALERTS_SYSTEM_BYTES,
    plan_release_alerts,
)
from open_evals_engine.comparison.suite_window import (
    OBSERVATION_BYTES as SUITE_WINDOW_BYTES,
    observe_suite_window,
    pin_suite_window_snapshot,
    prepare_suite_window,
)
from open_evals_engine.comparison.suite_window_store import (
    close_suite_window,
    register_suite_window,
    run_suite_window,
)
from open_evals_engine.comparison.release_alert_outbox import (
    COMMIT_BYTES as ALERT_OUTBOX_COMMIT_BYTES,
    READ_BYTES as ALERT_OUTBOX_READ_BYTES,
    SYSTEM_COMMIT_BYTES as ALERT_OUTBOX_SYSTEM_BYTES,
    commit_release_alerts,
    load_alert_policy,
    read_release_alerts,
)
from open_evals_engine.comparison.release_alert_review import (
    acknowledge_release_alert,
    review_release_alerts,
)
from open_evals_engine.comparison.release_evidence import (
    SYSTEM_CHECK_BYTES as RELEASE_EVIDENCE_SYSTEM_CHECK_BYTES,
)
from open_evals_engine.comparison.release_evidence import (
    CHECK_BYTES as RELEASE_EVIDENCE_CHECK_BYTES,
)
from open_evals_engine.comparison.release_evidence import (
    PREPARE_BYTES as RELEASE_EVIDENCE_PLAN_BYTES,
)
from open_evals_engine.comparison.release_evidence import (
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.context_artifact import (
    BIND_BYTES as CONTEXT_BIND_BYTES,
)
from open_evals_engine.context_artifact import (
    VERIFY_BYTES as CONTEXT_VERIFY_BYTES,
)
from open_evals_engine.context_artifact import (
    bind_matrix_context,
    prepare_context_artifact,
    verify_context_artifact,
)
from open_evals_engine.dataset_candidates import (
    REQUEST_BYTES as DATASET_CANDIDATE_REQUEST_BYTES,
    SYSTEM_SOURCE_COMMANDS,
    build_dataset_candidate_artifact,
)
from open_evals_engine.dataset_coverage import COVERAGE_BYTES, audit_dataset_coverage
from open_evals_engine.dataset_reference_audit import (
    REFERENCE_AUDIT_BYTES,
    audit_dataset_references,
)
from open_evals_engine.dataset_matrix import (
    MATRIX_REQUEST_BYTES as DATASET_MATRIX_REQUEST_BYTES,
    MATRIX_VERIFY_BYTES as DATASET_MATRIX_VERIFY_BYTES,
    prepare_dataset_matrix,
    verify_dataset_matrix,
)
from open_evals_engine.dataset_preparation import (
    VERIFY_BYTES as DATASET_PREPARATION_VERIFY_BYTES,
)
from open_evals_engine.dataset_preparation import (
    WORKSPACE_BYTES as DATASET_PREPARATION_WORKSPACE_BYTES,
)
from open_evals_engine.dataset_preparation import (
    IMPROVEMENT_COHORT_BYTES,
    PINNED_ROWS_BYTES,
    prepare_dataset,
    prepare_fixture_workspace,
    prepare_improvement_cohorts,
    project_pinned_dataset_rows,
    verify_prepared_dataset,
)
from open_evals_engine.benchmark_adaptation import (
    VERIFY_BYTES as BENCHMARK_ADAPTATION_VERIFY_BYTES,
)
from open_evals_engine.benchmark_adaptation import (
    prepare_benchmark_adaptation,
    verify_benchmark_adaptation,
)
from open_evals_engine.benchmark_derivation import (
    REPLAY_BYTES as BENCHMARK_DERIVATION_REPLAY_BYTES,
    replay_benchmark_derivation,
)
from open_evals_engine.dataset_revision_artifact import (
    PREPARE_BYTES as DATASET_REVISION_PREPARE_BYTES,
)
from open_evals_engine.dataset_revision_artifact import (
    VERIFY_BYTES as DATASET_REVISION_VERIFY_BYTES,
)
from open_evals_engine.dataset_revision_artifact import (
    WORKSPACE_BYTES as DATASET_REVISION_WORKSPACE_BYTES,
)
from open_evals_engine.dataset_revision_artifact import (
    prepare_dataset_revision,
    prepare_dataset_revision_workspace,
    verify_dataset_revision,
)
from open_evals_engine.distribution import (
    SOURCE_LOCK_ENV,
    SOURCE_LOCK_EXIT,
    match_engine_wheel,
    pin_engine_source,
    pin_engine_wheel,
    verify_installed_engine,
    verify_engine_source,
)
from open_evals_engine.gym_contexts import prepare_gym_contexts
from open_evals_engine.gym_episode import (
    GYM_INSPECT_BYTES,
    GYM_RECORD_BYTES,
    GymEpisodeRunner,
    encode_episode,
    inspect_gym_episode,
)
from open_evals_engine.gym_judgment import (
    GYM_CALIBRATION_CASE_BYTES,
    GYM_JUDGE_CASE_BYTES,
    GYM_JUDGMENT_VERIFY_BYTES,
    prepare_gym_judge_case,
    project_gym_calibration_case,
    verify_gym_judgment,
)
from open_evals_engine.synthetic_inputs import (
    materialize_synthetic_inputs,
    plan_synthetic_inputs,
)
from open_evals_engine.gym_release import (
    GYM_EVIDENCE_DEPTH,
    GYM_RELEASE_BYTES,
    compare_gym_release,
    gym_release_plan_fingerprint,
    verify_gym_release,
)
from open_evals_engine.gym_study import (
    STUDY_DEPTH,
    collect_gym_study,
    gym_study_plan_fingerprint,
    run_gym_study,
    schedule_gym_study,
    verify_gym_study,
)
from open_evals_engine.gym_study_execution import (
    MAX_GYM_STUDY_JOBS,
    execute_judged_gym_study,
    local_gym_study_transport,
)
from open_evals_engine.system_gym import (
    GYM_GRAPH_GATE_BYTES,
    GYM_SYSTEM_VERIFY_BYTES,
    system_gym_policy_pin,
    verify_system_gym_episode,
    verify_system_gym_gate,
)
from open_evals_engine.improvement_evidence import prepare_improvement_evidence
from open_evals_engine.judge_prompt_artifact import (
    CASE_BYTES as JUDGE_CASE_BYTES,
    VERIFY_BYTES as JUDGE_PROMPT_VERIFY_BYTES,
)
from open_evals_engine.judge_prompt_artifact import (
    compile_judge,
    prepare_judge_case,
    verify_compiled_judge,
    verify_judge_case,
)
from open_evals_engine.judge_scores import (
    SCORE_BYTES as JUDGE_SCORE_BYTES,
    VERIFY_BYTES as JUDGE_SCORE_VERIFY_BYTES,
    import_judge_scores,
    prepare_judge_score_dispatch,
    prepare_judge_score_plan,
    verify_judge_scores,
)
from open_evals_engine.production_reference import (
    REFERENCE_REQUEST_BYTES,
    REFERENCE_VERIFY_BYTES,
    REFERENCE_WORKSPACE_BYTES,
    prepare_production_reference,
    prepare_production_reference_workspace,
    verify_production_reference,
)
from open_evals_engine.production_triage import (
    TRIAGE_REQUEST_BYTES,
    prepare_production_triage,
)
from open_evals_engine.production_snapshot import (
    SNAPSHOT_CANDIDATES_BYTES,
    SNAPSHOT_REQUEST_BYTES,
    SNAPSHOT_VERIFY_BYTES,
    draw_production_sample,
    plan_production_sample,
    preflight_production_snapshot,
    run_production_snapshot,
    seal_production_failure_cohort,
    seal_production_snapshot,
    seal_sampled_production_snapshot,
    select_production_review_candidates,
    verify_production_snapshot,
)
from open_evals_engine.fapo_archive import COMPARE_BYTES as FAPO_COMPARE_BYTES
from open_evals_engine.fapo_archive import compare_fapo_archives, prepare_fapo_release
from open_evals_engine.inspect_ai_archive import (
    PARITY_BYTES as INSPECT_AI_PARITY_BYTES,
    compare_inspect_ai,
    pin_inspect_ai_log,
    verify_inspect_ai_parity,
)
from open_evals_engine.fapo_handoff import (
    prepare_fapo_handoff,
    prepare_fapo_optimizer_release,
)
from open_evals_engine.openai_evals_archive import (
    VERIFY_BYTES as OPENAI_EVALS_VERIFY_BYTES,
)
from open_evals_engine.openai_evals_archive import (
    import_openai_evals,
    pin_openai_evals,
    verify_openai_evals,
)
from open_evals_engine.promptfoo import (
    JUDGE_RECEIPTS_BYTES,
    VERIFY_BYTES,
    import_promptfoo,
    project_promptfoo_judge_receipts,
    verify_promptfoo,
)
from open_evals_engine.promptfoo_capabilities import (
    CAPABILITY_BYTES,
    check_promptfoo_capabilities,
)
from open_evals_engine.repository_behavior import (
    BehaviorFingerprintError,
    pin_repository_behavior,
    prepare_repository_pair,
    verify_repository_behavior,
    verify_repository_pair,
)
from open_evals_engine.repository_staging import (
    stage_repository_execution_request,
    stage_repository_pair,
    verify_staged_instrument,
    verify_staged_repository_execution,
    verify_staged_repository_pair,
)
from open_evals_engine.run_spec import preview_eval_run_spec
from open_evals_engine.scripted_scenarios import (
    REPLAY_BYTES as SCRIPTED_REPLAY_BYTES,
)
from open_evals_engine.scripted_scenarios import (
    VERIFY_BYTES as SCRIPTED_VERIFY_BYTES,
)
from open_evals_engine.scripted_scenarios import (
    prepare_scripted_scenarios,
    replay_scripted_scenario,
    verify_scripted_scenario,
)
from open_evals_engine.dpo_data import prepare_dpo_data, verify_dpo_data
from open_evals_engine.sft_data import prepare_sft_data, verify_sft_data
from open_evals_engine.training_data import PREPARE_BYTES as TRAINING_DATA_PREPARE_BYTES
from open_evals_engine.training_data import VERIFY_BYTES as TRAINING_DATA_VERIFY_BYTES
from open_evals_engine.suite_sequences import (
    RECEIPT_BYTES as SUITE_SEQUENCE_RECEIPT_BYTES,
)
from open_evals_engine.suite_sequences import (
    RUN_BYTES as SUITE_SEQUENCE_RUN_BYTES,
)
from open_evals_engine.suite_sequences import (
    VERIFY_BYTES as SUITE_SEQUENCE_VERIFY_BYTES,
)
from open_evals_engine.suite_sequences import (
    execute_suite_sequence,
    prepare_execution_receipt,
    prepare_suite_sequence,
    schedule_suite_sequence,
    verify_suite_sequence,
)
from open_evals_engine.suites import (
    SOURCE_RUN_BYTES,
    SOURCE_VERIFY_BYTES,
    execute_source_suite,
    execute_suite,
    verify_source_suite,
    verify_suite,
)


def _read(name: str, maximum: int) -> bytes:
    if name == "-":
        return sys.stdin.buffer.read(maximum + 1)
    with Path(name).open("rb") as handle:
        return handle.read(maximum + 1)


def _write(data: bytes, output: Path | None) -> None:
    if output is None:
        sys.stdout.buffer.write(data)
        return
    descriptor, name = tempfile.mkstemp(dir=output.parent, prefix=".open-evals-")
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.link(temporary, output)
    finally:
        temporary.unlink()


def main() -> int:
    parser = argparse.ArgumentParser(prog="open-evals engine")
    commands = parser.add_subparsers(dest="command", required=True)
    gym_releases = ("gym-release-compare", "gym-release-verify")
    gym_study_replays = (
        "gym-study-schedule",
        "gym-study-preflight",
        "gym-study-collect",
        "gym-study-verify",
    )
    gym_studies = ("gym-study-run", "gym-study-execute", *gym_study_replays)
    gym_commands = (
        "bfcl-agentic-gym-matrix",
        "bfcl-multiturn-gym-matrix",
        "gym-run",
        "gym-run-agent",
        "gym-fixture-qualify",
        "gym-verify",
        "gym-graph-gate-verify",
        *gym_releases,
        *gym_studies,
    )
    gym_agent_commands = (
        "gym-run-agent",
        "gym-study-run",
        "gym-study-execute",
        "gym-study-preflight",
    )
    release_replays = (
        "release-source-compare",
        "release-source-verify",
        "release-evidence-check",
        "release-alerts-plan",
        "release-alerts-commit",
    )
    calibration_commands = (
        "calibration-review-view",
        "calibration-manifest-row",
        "calibration-row",
        "calibration-reference",
        "calibration-reference-cohort-plan",
        "calibration-reference-cohort-check",
        "calibration-reference-cohort-verify",
        "calibration-reference-packet",
        "calibration-reference-packet-verify",
        "calibration-reference-packet-html",
        "calibration-reference-assignments",
        "calibration-reference-submissions",
        "calibration-reference-adjudication-plan",
        "calibration-reference-adjudication-collect",
        "calibration-cohort-fit",
        "calibration-cohort-qualify",
        "calibration-fit",
        "calibration-qualify",
        "calibration-verify",
        "calibration-pair-plan",
        "calibration-pair-run",
        "calibration-pair-verify",
        "calibration-suite-plan",
        "calibration-suite-check",
        "calibration-source-plan",
        "calibration-render-preview",
        "calibration-receipts-prepare",
        "calibration-matrix-plan",
        "calibration-matrix-run",
        "calibration-judge-scores-plan",
        "calibration-judge-scores-run",
        "calibration-judge-scores-verify",
        "calibration-judge-scores-project",
        "calibration-judge-scores-replay",
        "calibration-judge-scores-archive-plan",
        "calibration-judge-scores-review",
        "calibration-judge-scores-cases",
        "calibration-promptfoo-preview",
        "calibration-promptfoo-project",
        "calibration-promptfoo-case",
    )
    alert_outbox_commands = (
        "release-alerts-commit",
        "release-alerts-read",
        "release-alerts-review",
        "release-alerts-acknowledge",
    )
    suite_window_commands = {
        "suite-window-register": (register_suite_window, PLAN_BYTES),
        "suite-window-run": (run_suite_window, SUITE_WINDOW_BYTES),
        "suite-window-close": (close_suite_window, PLAN_BYTES),
    }
    release_commands = (
        "release-project",
        "release-compare",
        "release-verify",
        "release-projected-plan",
        "release-repository-source-plan",
        "release-source-compare",
        "release-source-verify",
        "release-matrix-review",
        "release-evidence-plan",
        "release-evidence-check",
        "release-alerts-plan",
        *alert_outbox_commands,
    )
    promptfoo_commands = (
        "promptfoo-import",
        "promptfoo-verify",
        "promptfoo-capabilities",
        "promptfoo-judge-receipts",
    )
    openai_evals_commands = (
        "openai-evals-pin",
        "openai-evals-import",
        "openai-evals-verify",
    )
    inspect_ai_commands = (
        "inspect-ai-pin",
        "inspect-ai-compare",
        "inspect-ai-verify",
        "inspect-ai-release-plan",
        "inspect-ai-release-check",
    )
    snapshot_commands = (
        "snapshot-seal",
        "snapshot-sample-plan",
        "snapshot-sample-draw",
        "snapshot-sample-seal",
        "snapshot-failures-seal",
        "snapshot-preflight",
        "snapshot-run",
        "snapshot-verify",
        "snapshot-candidates",
        "snapshot-reference-prepare",
        "snapshot-reference-verify",
        "snapshot-reference-workspace",
        "snapshot-triage-plan",
    )
    behavior_commands = {
        "behavior-pin": pin_repository_behavior,
        "behavior-verify": verify_repository_behavior,
        "behavior-pair-plan": prepare_repository_pair,
        "behavior-pair-verify": verify_repository_pair,
    }
    staging_commands = (
        "behavior-pair-stage",
        "behavior-pair-stage-verify",
        "behavior-execution-stage",
        "behavior-execution-verify",
        "behavior-instrument-verify",
    )
    for command in (
        "run",
        "verify",
        "report",
        "suite-run",
        "suite-aggregation-plan",
        "suite-aggregation-bound",
        "suite-verify",
        "suite-source-run",
        "suite-source-verify",
        "suite-window-plan",
        "suite-window-snapshot-pin",
        "suite-window-observe",
        *suite_window_commands,
        "suite-sequence-plan",
        "suite-sequence-run",
        "suite-sequence-schedule",
        "suite-sequence-receipt",
        "suite-sequence-verify",
        "change-impact-project",
        "change-impact-verify",
        "improvement-evidence",
        "validate-evaluators",
        "scripted-scenario-plan",
        "scripted-scenario-replay",
        "scripted-scenario-verify",
        "agent-chain-plan",
        "agent-chain-replay",
        "agent-chain-matrix",
        "agent-chain-matrix-verify",
        "context-prepare",
        "context-verify",
        "context-bind-matrix",
        "dataset-prepare",
        "dataset-verify",
        "dataset-coverage",
        "dataset-reference-audit",
        "dataset-pinned-rows",
        "dataset-matrix-plan",
        "dataset-matrix-verify",
        "dataset-workspace-draft",
        "dataset-improvement-cohorts",
        "run-spec-validate",
        "dataset-candidates",
        "bfcl-prepare",
        "bfcl-inputs",
        "bfcl-matrix",
        "bfcl-provider-plan",
        "bfcl-provider-bind",
        "bfcl-provider-verify",
        "bfcl-campaign-run",
        "bfcl-campaign-reconcile",
        "bfcl-campaign-verify",
        "bfcl-multiturn-prepare",
        "bfcl-multiturn-matrix",
        "bfcl-multiturn-gym-plan",
        "bfcl-agentic-prepare",
        "bfcl-agentic-inputs",
        "bfcl-agentic-matrix",
        "bfcl-agentic-gym-plan",
        "matrix-batch-plan",
        "matrix-batch-step",
        "matrix-batch-cancel",
        "human-review-plan",
        "human-review-view",
        "human-review-resolve",
        "pairwise-judge-plan",
        "pairwise-judge-manifest",
        "pairwise-judge-view",
        "pairwise-judge-views",
        "pairwise-judge-resolve",
        "pairwise-judge-qualification-plan",
        "pairwise-judge-qualify",
        "pairwise-release-project",
        "pairwise-release-replay",
        "dataset-revision-prepare",
        "dataset-revision-verify",
        "dataset-revision-workspace",
        "sft-data-prepare",
        "sft-data-verify",
        "dpo-data-prepare",
        "dpo-data-verify",
        "benchmark-adaptation-prepare",
        "benchmark-adaptation-verify",
        "benchmark-derivation-replay",
        "synthetic-inputs-plan",
        "synthetic-inputs-materialize",
        "judge-compile",
        "judge-verify",
        "judge-case",
        "judge-case-verify",
        "judge-score-plan",
        "judge-score-dispatch",
        "judge-score-import",
        "judge-score-verify",
        *JUDGE_FALLBACK_COMMANDS,
        *gym_commands,
        *calibration_commands,
        *release_commands,
        *promptfoo_commands,
        *openai_evals_commands,
        *inspect_ai_commands,
        "fapo-compare",
        "fapo-release-plan",
        "fapo-optimizer-release-plan",
        "fapo-handoff",
        *snapshot_commands,
        *behavior_commands,
        *staging_commands,
        "distribution-attest",
        "distribution-source-attest",
        "gym-contexts-prepare",
        "gym-inspect",
        "gym-judge-case",
        "gym-judgment-verify",
        "gym-calibration-case",
        "gym-system-policy-pin",
        "gym-system-policy-verify",
        "gym-release-plan",
        "gym-study-plan",
    ):
        action = commands.add_parser(command)
        action.add_argument(
            "artifact", help="JSON file or - to read from standard input"
        )
        action.add_argument(
            "--out",
            type=Path,
            required=command == "fapo-handoff",
            help="Write a new file instead of stdout",
        )
        if command == "fapo-handoff":
            action.add_argument("--workspace", type=Path, required=True)
        if command in ("bfcl-campaign-run", "bfcl-campaign-reconcile"):
            action.add_argument("--journal", required=True, type=Path)
        if command == "bfcl-campaign-run":
            action.add_argument("--execute", required=True, action="store_true")
            action.add_argument("--max-rows", type=int, default=128)
            action.add_argument(
                "--transport-module", help="Trusted local module providing SEND"
            )
        if command == "gym-study-execute":
            action.add_argument("--execute", required=True, action="store_true")
            action.add_argument("--journal", required=True, type=Path)
            mode = action.add_mutually_exclusive_group(required=True)
            mode.add_argument("--system-registry", type=Path)
            mode.add_argument(
                "--workers",
                action="store_true",
                help="Use the configured engine and system worker origins",
            )
            action.add_argument("--max-jobs", type=int, default=MAX_GYM_STUDY_JOBS)
        if command == "distribution-attest":
            action.add_argument(
                "--require-wheel-receipt",
                action="store_true",
                help="Verify the installer's recorded wheel SHA-256",
            )
        if command in behavior_commands or command in (
            "behavior-pair-stage",
            "behavior-execution-stage",
        ):
            action.add_argument(
                "--repo-root", type=Path, default=Path.cwd(), help="Local Git checkout"
            )
        if command in staging_commands:
            action.add_argument(
                "--destination",
                type=Path,
                required=True,
                help="Local staging directory",
            )
        if command in ("change-impact-project", "change-impact-verify"):
            action.add_argument(
                "--calibration-baselines",
                type=Path,
                help="Read reviewed calibration baselines from this local directory",
            )
        if command in gym_commands or command in release_replays:
            action.add_argument(
                "--gym-registry",
                required=command in gym_commands and command != "gym-study-execute",
                help="Trusted Python module with ENVIRONMENTS",
            )
        if command in (
            *SYSTEM_SOURCE_COMMANDS,
            "release-evidence-check",
            "release-alerts-plan",
            "release-alerts-commit",
            "gym-judgment-verify",
            "gym-calibration-case",
            "gym-system-policy-verify",
            "gym-graph-gate-verify",
            "gym-study-execute",
            "gym-study-preflight",
            "gym-study-schedule",
            "gym-study-collect",
            "gym-study-verify",
            *gym_releases,
        ):
            action.add_argument(
                "--system-verifier",
                type=Path,
                required=command
                in (
                    "gym-judgment-verify",
                    "gym-calibration-case",
                    "gym-system-policy-verify",
                    "gym-graph-gate-verify",
                    "gym-study-preflight",
                ),
                help="Trusted open-evals CLI executable",
            )
        if command in alert_outbox_commands:
            action.add_argument("--alert-outbox", type=Path, required=True)
            action.add_argument("--alert-policy", type=Path, required=True)
            action.add_argument("--alert-policy-fingerprint")
        if command in suite_window_commands:
            action.add_argument("--suite-window-journal", type=Path, required=True)
        if command == "release-alerts-acknowledge":
            action.add_argument("--execute", action="store_true", required=True)
            action.add_argument("--operator-id", required=True)
        if command in gym_agent_commands:
            action.add_argument(
                "--gym-agent-registry",
                required=command != "gym-study-execute",
                help="Trusted Python module with AGENTS",
            )
    pinned_release = commands.add_parser("release-compare-pinned")
    pinned_release.add_argument(
        "artifact", help="Comparison plan JSON file or - for stdin"
    )
    pinned_release.add_argument(
        "--wheel", required=True, type=Path, help="Trusted local wheel"
    )
    pinned_release.add_argument(
        "--wheel-sha256", required=True, help="Independently retained wheel SHA-256"
    )
    pinned_release.add_argument("--calibration-plan-sha256")
    pinned_release.add_argument("--calibration-input", type=Path)
    pinned_release.add_argument(
        "--out", type=Path, help="Write a new file instead of stdout"
    )
    embedding = commands.add_parser("embeddings-capture")
    embedding.add_argument(
        "artifact", help="JSON file or - to read from standard input"
    )
    embedding.add_argument("--execute", required=True, action="store_true")
    embedding.add_argument("--out", required=True, type=Path)
    embedding.add_argument("--projection-fingerprint")
    embedding.add_argument("--study-gate")
    embedding.add_argument("--study-arm", choices=("baseline", "candidate"))
    embedding_assembly = commands.add_parser("embeddings-assemble-study")
    embedding_assembly.add_argument(
        "artifact", help="Study projection and receipt map JSON, or -"
    )
    embedding_assembly.add_argument("--projection-fingerprint", required=True)
    embedding_assembly.add_argument("--out", required=True, type=Path)
    for terminal_command in ("release-terminal-seal", "release-terminal-commit"):
        terminal = commands.add_parser(terminal_command)
        terminal.add_argument(
            "artifact", help="JSON file or - to read from standard input"
        )
        if terminal_command == "release-terminal-seal":
            destination = terminal.add_mutually_exclusive_group(required=True)
            destination.add_argument("--out", type=Path)
            destination.add_argument("--stdout", action="store_true")
        else:
            terminal.add_argument("--out", type=Path)
        terminal.add_argument(
            "--gym-registry", help="Trusted Python module with ENVIRONMENTS"
        )
        terminal.add_argument(
            "--system-verifier", type=Path, help="Trusted Open Evals CLI executable"
        )
        if terminal_command == "release-terminal-commit":
            terminal.add_argument("--execute", required=True, action="store_true")
            terminal.add_argument(
                "--expected-fingerprint",
                help="Retained archive pin, or supply it in the commit request envelope",
            )
            terminal.add_argument("--alert-outbox", type=Path, required=True)
            terminal.add_argument("--alert-policy", type=Path, required=True)
            terminal.add_argument("--alert-policy-fingerprint")
    deliver = commands.add_parser(
        "release-alerts-deliver",
        help="Hand one page of committed alerts to a local receiver",
    )
    deliver.add_argument("--execute", action="store_true", required=True)
    deliver.add_argument("--alert-outbox", type=Path, required=True)
    deliver.add_argument("--alert-policy", type=Path, required=True)
    deliver.add_argument("--alert-policy-fingerprint", required=True)
    deliver.add_argument(
        "--state", type=Path, required=True, help="Private delivery state directory"
    )
    deliver.add_argument(
        "--receiver-module",
        required=True,
        help="Trusted module with RECEIVER_ID and ROUTES",
    )
    deliver.add_argument("--limit", type=int, default=32)
    deliver.add_argument("--out", type=Path)
    capture = commands.add_parser(
        "human-review-capture", help="Seal selected outputs from a pinned local result"
    )
    capture.add_argument("artifact", help="UTF-8 result JSON file or - for stdin")
    capture.add_argument("--result-sha256", required=True)
    capture.add_argument("--fixture-sha256", required=True)
    capture.add_argument("--row-id", action="append", required=True)
    capture.add_argument("--output-field", help="Response field for structured outputs")
    capture.add_argument(
        "--out", type=Path, required=True, help="A new private capture file"
    )
    pin = commands.add_parser(
        "distribution-pin", help="Record the contents of a local engine wheel"
    )
    pin.add_argument("wheel", type=Path)
    pin.add_argument("--out", type=Path, help="Write a new file instead of stdout")
    source_pin = commands.add_parser(
        "distribution-source-pin", help="Lock the exact engine source project"
    )
    source_pin.add_argument("project", type=Path)
    source_pin.add_argument("--out", type=Path)
    match = commands.add_parser(
        "distribution-match-source",
        help="Match a wheel to a retained engine source lock",
    )
    match.add_argument("lock")
    match.add_argument("--wheel", type=Path, required=True)
    match.add_argument("--out", type=Path)
    serve = commands.add_parser("serve", help="Serve the engine API on loopback")
    serve.add_argument("--port", type=int, default=3217)
    identity = serve.add_mutually_exclusive_group()
    identity.add_argument(
        "--distribution-pin",
        type=Path,
        help="Verify this installed wheel pin before listening",
    )
    identity.add_argument(
        "--source-lock",
        type=Path,
        help="Verify the loaded source tree before listening",
    )
    serve.add_argument(
        "--attestation-timeout-seconds",
        type=int,
        help="Startup engine attestation deadline (1–120 seconds, default 15)",
    )
    serve.add_argument(
        "--max-jobs", type=int, default=1, help="Simultaneous engine jobs (1–8)"
    )
    serve.add_argument(
        "--gym-registry", help="Enable gym routes using this trusted Python module"
    )
    serve.add_argument("--gym-agent-registry", help="Enable registered agent episodes")
    serve.add_argument(
        "--system-verifier",
        type=Path,
        help="Trusted open-evals CLI executable for system release evidence",
    )
    serve.add_argument(
        "--gym-agent-timeout",
        type=int,
        default=90,
        help="Agent episode wall timeout in seconds",
    )
    serve.add_argument("--alert-outbox", type=Path)
    serve.add_argument("--suite-window-journal", type=Path)
    serve.add_argument("--alert-policy", type=Path)
    serve.add_argument(
        "--alert-operator-id", help="Operator identity for the worker bearer credential"
    )
    args = parser.parse_args()
    if args.command == "gym-study-execute":
        local_registries = (
            args.gym_registry,
            args.gym_agent_registry,
            args.system_verifier,
        )
        if args.workers and any(option is not None for option in local_registries):
            parser.error("Choose --workers or local registry options")
        if not args.workers and not all(local_registries):
            parser.error(
                "Specify --gym-registry, --gym-agent-registry and --system-verifier for local execution"
            )
    runtime_lock = os.environ.get(SOURCE_LOCK_ENV)
    if runtime_lock is not None:
        try:
            verify_engine_source(runtime_lock)
        except (ArtifactError, OSError):
            sys.stderr.write("engine_runtime_source_lock_mismatch\n")
            return SOURCE_LOCK_EXIT
    if args.command == "serve":
        from open_evals_engine.local_server import serve_local
        from open_evals_engine.worker_api import create_app

        try:
            request_timeout_text = os.environ.get("OPEN_EVALS_ENGINE_REQUEST_TIMEOUT_SECONDS")
            request_timeout = None
            if request_timeout_text is not None:
                if not (
                    request_timeout_text.isascii()
                    and request_timeout_text.isdecimal()
                    and len(request_timeout_text) <= 3
                    and not request_timeout_text.startswith("0")
                ):
                    raise ValueError("OPEN_EVALS_ENGINE_REQUEST_TIMEOUT_SECONDS must be an integer from 1 to 120")
                request_timeout = int(request_timeout_text)
            app = create_app(
                os.environ.get("OPEN_EVALS_ENGINE_TOKEN", ""),
                gym_registry=args.gym_registry,
                gym_agent_registry=args.gym_agent_registry,
                gym_agent_timeout=args.gym_agent_timeout,
                max_active_jobs=args.max_jobs,
                request_timeout_seconds=request_timeout,
                distribution_pin=args.distribution_pin,
                source_lock=args.source_lock,
                attestation_timeout_seconds=args.attestation_timeout_seconds,
                system_verifier=args.system_verifier,
                alert_outbox=args.alert_outbox,
                suite_window_journal=args.suite_window_journal,
                alert_policy=args.alert_policy,
                alert_operator_id=args.alert_operator_id,
            )
            serve_local(args.port, app, args.max_jobs)
        except (OSError, ValueError, OverflowError) as exc:
            parser.error(str(exc))
        except KeyboardInterrupt:
            return 0
        return 0
    # Machine-readable failures are returned in the record. The matrix logger
    # can include evidence values, so do not forward its messages in CLI workers.
    logger = logging.getLogger("open_evals_engine.matrix")
    logger.addHandler(logging.NullHandler())
    logger.propagate = False
    try:
        if args.command == "human-review-capture":
            artifact = seal_review_capture(
                _read(args.artifact, HUMAN_REVIEW_CAPTURE_INPUT_BYTES),
                expected_result_sha256=args.result_sha256,
                fixture_sha256=args.fixture_sha256,
                row_ids=args.row_id,
                output_field=args.output_field,
            )
            _write(encode_artifact(artifact) + b"\n", args.out)
            return 0
        if args.command == "embeddings-capture":
            from open_evals_engine.openai_embeddings import (
                EMBEDDING_CAPTURE_BYTES,
                EMBEDDING_STUDY_PROJECTION_BYTES,
                capture_openai_embedding_pair,
                select_study_embedding_capture,
            )

            if os.path.lexists(args.out) or not args.out.parent.is_dir():
                raise ArtifactError("embedding_capture_requires_new_output_path")
            selection = (args.projection_fingerprint, args.study_gate, args.study_arm)
            if any(item is not None for item in selection) and not all(selection):
                raise ArtifactError(
                    "embedding_study_capture_requires_complete_selection"
                )
            limit = (
                EMBEDDING_STUDY_PROJECTION_BYTES
                if all(selection)
                else EMBEDDING_CAPTURE_BYTES
            )
            value = parse_artifact(_read(args.artifact, limit), limit)
            if all(selection):
                value = select_study_embedding_capture(value, *selection)
            receipt = capture_openai_embedding_pair(
                value, load_api_key=lambda: os.environ.get("OPENAI_API_KEY")
            )
            _write(encode_artifact(receipt) + b"\n", args.out)
            return 0
        if args.command == "embeddings-assemble-study":
            from open_evals_engine.openai_embeddings import (
                EMBEDDING_STUDY_ASSEMBLY_BYTES,
                assemble_study_embedding_evidence,
            )

            limit = EMBEDDING_STUDY_ASSEMBLY_BYTES
            value = parse_artifact(_read(args.artifact, limit), limit)
            evidence = assemble_study_embedding_evidence(
                value, args.projection_fingerprint
            )
            _write(encode_artifact(evidence) + b"\n", args.out)
            return 0
        if args.command in ("bfcl-campaign-run", "bfcl-campaign-reconcile"):
            if args.out is not None and (
                args.out.exists() or args.out.resolve() == args.journal.resolve()
            ):
                raise ArtifactError("bfcl_campaign_requires_new_output_path")
            raw = _read(args.artifact, BFCL_BIND_BYTES)
            value = parse_artifact(raw, BFCL_BIND_BYTES)
            if args.command == "bfcl-campaign-run":
                result = run_bfcl_campaign(
                    value,
                    args.journal,
                    args.max_rows,
                    lambda name, profile: connect_bfcl_transport(
                        name, profile, args.transport_module
                    ),
                )
            else:
                result = reconcile_bfcl_campaign(value, args.journal)
            _write(encode_artifact(result) + b"\n", args.out)
            if result["status"] == "reconciliation_required":
                return 4
            if result["status"] == "completed" and result["record"]["run"][
                "decision"
            ] in (
                "soft_fail",
                "hard_fail",
            ):
                return 3
            return 0
        if args.command == "release-compare-pinned":
            from open_evals_engine.comparison.pinned_wheel import (
                compare_with_pinned_engine,
            )

            plan = parse_artifact(_read(args.artifact, PLAN_BYTES), PLAN_BYTES)
            try:
                record = compare_with_pinned_engine(
                    plan=plan,
                    wheel=args.wheel,
                    wheel_sha256=args.wheel_sha256,
                    calibration_plan_sha256=args.calibration_plan_sha256,
                    calibration_input=args.calibration_input,
                )
            except ValueError as exc:
                raise ArtifactError(str(exc)) from exc
            _write(encode_artifact(record) + b"\n", args.out)
            return 0 if record["decision"] == "pass" else 3
        if args.command == "distribution-pin":
            _write(encode_artifact(pin_engine_wheel(args.wheel)) + b"\n", args.out)
            return 0
        if args.command == "distribution-source-pin":
            _write(encode_artifact(pin_engine_source(args.project)) + b"\n", args.out)
            return 0
        if args.command == "distribution-match-source":
            lock = parse_artifact(_read(args.lock, PLAN_BYTES), PLAN_BYTES)
            _write(
                encode_artifact(match_engine_wheel(lock, args.wheel)) + b"\n", args.out
            )
            return 0
        if args.command == "calibration-reference-packet-html":
            from open_evals_engine.calibration.review_page import (
                render_reference_review_page,
            )

            raw = _read(args.artifact, REFERENCE_COHORT_VERIFY_BYTES)
            value = parse_artifact(raw, REFERENCE_COHORT_VERIFY_BYTES)
            _write(render_reference_review_page(value) + b"\n", args.out)
            return 0
        if args.command in behavior_commands:
            value = parse_artifact(_read(args.artifact, PLAN_BYTES), PLAN_BYTES)
            operation = behavior_commands[args.command]
            _write(
                encode_artifact(operation(value, repo_root=args.repo_root)) + b"\n",
                args.out,
            )
            return 0
        if args.command in staging_commands:
            value = parse_artifact(_read(args.artifact, PLAN_BYTES), PLAN_BYTES)
            if args.command == "behavior-execution-stage":
                result = stage_repository_execution_request(
                    value, repo_root=args.repo_root, destination=args.destination
                )
                try:
                    _write(encode_artifact(result) + b"\n", args.out)
                except BaseException:
                    shutil.rmtree(args.destination)
                    raise
                return 0
            if args.command == "behavior-pair-stage":
                result = stage_repository_pair(
                    value, repo_root=args.repo_root, destination=args.destination
                )
            elif args.command == "behavior-pair-stage-verify":
                result = verify_staged_repository_pair(
                    value, destination=args.destination
                )
            elif args.command == "behavior-execution-verify":
                result = verify_staged_repository_execution(
                    value, destination=args.destination
                )
            else:
                result = verify_staged_instrument(value, destination=args.destination)
            _write(encode_artifact(result) + b"\n", args.out)
            return 0
        if args.command in ("release-terminal-seal", "release-terminal-commit"):
            from open_evals_engine.comparison.release_terminal import (
                COMMIT_ENVELOPE_BYTES,
                SYSTEM_TERMINAL_BYTES,
                TERMINAL_BYTES,
                commit_terminal_release,
                encode_terminal_release,
                seal_terminal_release,
            )

            limit = SYSTEM_TERMINAL_BYTES if args.system_verifier else TERMINAL_BYTES
            if (
                args.command == "release-terminal-commit"
                and args.expected_fingerprint is None
            ):
                limit += COMMIT_ENVELOPE_BYTES
            artifact = parse_artifact(_read(args.artifact, limit), limit)
            verifier = args.system_verifier and args.system_verifier.resolve()

            def load_terminal_gym():
                return GymEpisodeRunner(import_module(args.gym_registry).ENVIRONMENTS)

            options = {
                "load_gym_runner": load_terminal_gym if args.gym_registry else None,
                "system_verifier": verifier,
            }
            if args.command == "release-terminal-seal":
                archive = seal_terminal_release(artifact, **options)
                # Some native sources hash input and output field order.
                _write(
                    encode_terminal_release(archive, sort_keys=False) + b"\n", args.out
                )
                return 3 if archive["report"]["decision"] == "fail" else 0
            result = commit_terminal_release(
                artifact,
                expected_fingerprint=args.expected_fingerprint,
                root=args.alert_outbox,
                policy=load_alert_policy(
                    args.alert_policy, args.alert_policy_fingerprint
                ),
                **options,
            )
            _write(encode_artifact(result) + b"\n", args.out)
            return 0
        if args.command == "release-alerts-deliver":
            from open_evals_engine.comparison.release_alert_delivery import (
                deliver_release_alerts,
            )

            policy = load_alert_policy(args.alert_policy, args.alert_policy_fingerprint)
            try:
                receiver = import_module(args.receiver_module)
                receiver_id, routes = receiver.RECEIVER_ID, receiver.ROUTES
            except Exception:
                raise ArtifactError("release_alert_receiver_config_invalid") from None
            result = deliver_release_alerts(
                root=args.alert_outbox,
                state_root=args.state,
                policy=policy,
                expected_policy_fingerprint=args.alert_policy_fingerprint,
                receiver_id=receiver_id,
                routes=routes,
                limit=args.limit,
            )
            _write(encode_artifact(result) + b"\n", args.out)
            return 0
        if args.command in alert_outbox_commands:
            policy = load_alert_policy(args.alert_policy, args.alert_policy_fingerprint)
            if args.command == "release-alerts-commit":
                limit = (
                    ALERT_OUTBOX_SYSTEM_BYTES
                    if args.system_verifier
                    else ALERT_OUTBOX_COMMIT_BYTES
                )
                request = parse_artifact(_read(args.artifact, limit), limit)

                def load_alert_gym():
                    return GymEpisodeRunner(
                        import_module(args.gym_registry).ENVIRONMENTS
                    )

                result = commit_release_alerts(
                    request,
                    root=args.alert_outbox,
                    policy=policy,
                    load_gym_runner=load_alert_gym if args.gym_registry else None,
                    system_verifier=args.system_verifier
                    and args.system_verifier.resolve(),
                )
            else:
                request = parse_artifact(
                    _read(args.artifact, ALERT_OUTBOX_READ_BYTES),
                    ALERT_OUTBOX_READ_BYTES,
                )
                if args.command == "release-alerts-acknowledge":
                    result = acknowledge_release_alert(
                        request,
                        root=args.alert_outbox,
                        policy=policy,
                        operator_id=args.operator_id,
                    )
                else:
                    reader = (
                        review_release_alerts
                        if args.command == "release-alerts-review"
                        else read_release_alerts
                    )
                    result = reader(request, root=args.alert_outbox, policy=policy)
            _write(encode_artifact(result) + b"\n", args.out)
            return 0
        if args.command in suite_window_commands:
            action, limit = suite_window_commands[args.command]
            request = parse_artifact(_read(args.artifact, limit), limit)
            result = action(request, root=args.suite_window_journal)
            _write(encode_artifact(result) + b"\n", args.out)
            return 0
        operations = {
            "run": execute_plan,
            "verify": verify_record,
            "report": report_record,
            "suite-run": execute_suite,
            "suite-aggregation-plan": prepare_suite_policy,
            "suite-aggregation-bound": bound_graph_suite_datasets,
            "suite-window-plan": prepare_suite_window,
            "suite-window-snapshot-pin": pin_suite_window_snapshot,
            "suite-window-observe": observe_suite_window,
            "suite-verify": verify_suite,
            "suite-source-run": execute_source_suite,
            "suite-source-verify": verify_source_suite,
            "suite-sequence-plan": prepare_suite_sequence,
            "suite-sequence-run": execute_suite_sequence,
            "suite-sequence-schedule": schedule_suite_sequence,
            "suite-sequence-receipt": prepare_execution_receipt,
            "suite-sequence-verify": verify_suite_sequence,
            "change-impact-project": project_change_impact,
            "change-impact-verify": verify_change_impact,
            "improvement-evidence": prepare_improvement_evidence,
            "run-spec-validate": preview_eval_run_spec,
            "validate-evaluators": validate_evaluators,
            "calibration-review-view": prepare_blind_review,
            "calibration-manifest-row": prepare_calibration_manifest_row,
            "calibration-row": prepare_calibration_row,
            "calibration-reference": resolve_review_reference,
            "calibration-reference-cohort-plan": prepare_reference_cohort,
            "calibration-reference-cohort-check": collect_reference_cohort,
            "calibration-reference-cohort-verify": verify_reference_cohort,
            "calibration-reference-packet": prepare_reference_review_packet,
            "calibration-reference-packet-verify": verify_reference_review_packet,
            "calibration-reference-assignments": prepare_reference_review_assignments,
            "calibration-reference-submissions": assemble_reference_review_submissions,
            "calibration-reference-adjudication-plan": prepare_reference_adjudication,
            "calibration-reference-adjudication-collect": collect_reference_adjudication,
            "calibration-cohort-fit": fit_judge_from_reference_cohort,
            "calibration-cohort-qualify": qualify_judge_from_reference_cohort,
            "calibration-fit": fit_judge_threshold,
            "calibration-qualify": qualify_judge_threshold,
            "calibration-verify": verify_calibration_request,
            "calibration-pair-plan": prepare_pair_protocol,
            "calibration-pair-run": execute_pair_protocol,
            "calibration-pair-verify": verify_pair_record,
            "calibration-suite-plan": prepare_pair_suite,
            "calibration-suite-check": check_pair_suite,
            "calibration-source-plan": prepare_pair_protocol_from_previews,
            "calibration-render-preview": project_preview_receipts,
            "calibration-receipts-prepare": prepare_receipt_pair_input,
            "calibration-matrix-plan": prepare_matrix_calibration,
            "calibration-matrix-run": execute_matrix_calibration,
            "calibration-judge-scores-plan": prepare_judge_score_calibration,
            "calibration-judge-scores-run": execute_judge_score_calibration,
            "calibration-judge-scores-verify": verify_judge_score_calibration,
            "calibration-judge-scores-project": project_judge_repeatability,
            "calibration-judge-scores-replay": replay_judge_repeatability,
            "calibration-judge-scores-archive-plan": prepare_archived_repeatability,
            "calibration-judge-scores-review": prepare_judge_score_review,
            "calibration-judge-scores-cases": collect_judge_score_review_cases,
            "calibration-promptfoo-preview": preview_promptfoo_calibration,
            "calibration-promptfoo-project": project_promptfoo_calibration,
            "calibration-promptfoo-case": project_promptfoo_review_case,
            "release-project": project_release_run,
            "release-compare": compare_release_runs,
            "release-verify": verify_release_comparison,
            "release-projected-plan": prepare_projected_release_sources,
            "release-repository-source-plan": prepare_repository_release_sources,
            "release-source-compare": compare_release_sources,
            "release-source-verify": verify_release_sources,
            "release-matrix-review": review_release_matrix,
            "release-evidence-plan": prepare_release_evidence,
            "release-evidence-check": check_release_evidence,
            "release-alerts-plan": plan_release_alerts,
            "context-prepare": prepare_context_artifact,
            "context-verify": verify_context_artifact,
            "context-bind-matrix": bind_matrix_context,
            "scripted-scenario-plan": prepare_scripted_scenarios,
            "scripted-scenario-replay": replay_scripted_scenario,
            "scripted-scenario-verify": verify_scripted_scenario,
            "agent-chain-plan": plan_agent_chain,
            "agent-chain-replay": replay_agent_chain,
            "agent-chain-matrix": prepare_agent_chain_matrix,
            "agent-chain-matrix-verify": verify_agent_chain_matrix,
            "dataset-prepare": prepare_dataset,
            "dataset-verify": verify_prepared_dataset,
            "dataset-coverage": audit_dataset_coverage,
            "dataset-reference-audit": audit_dataset_references,
            "dataset-pinned-rows": project_pinned_dataset_rows,
            "dataset-matrix-plan": prepare_dataset_matrix,
            "dataset-matrix-verify": verify_dataset_matrix,
            "dataset-workspace-draft": prepare_fixture_workspace,
            "dataset-improvement-cohorts": prepare_improvement_cohorts,
            "dataset-candidates": build_dataset_candidate_artifact,
            "bfcl-prepare": prepare_bfcl,
            "bfcl-inputs": bfcl_inputs,
            "bfcl-matrix": bfcl_matrix,
            "bfcl-provider-plan": plan_bfcl_provider,
            "bfcl-provider-bind": bind_bfcl_provider,
            "bfcl-provider-verify": verify_bfcl_provider,
            "bfcl-campaign-verify": verify_bfcl_campaign,
            "bfcl-multiturn-prepare": prepare_bfcl_multiturn,
            "bfcl-multiturn-matrix": bfcl_multiturn_matrix,
            "bfcl-multiturn-gym-plan": prepare_bfcl_gym_reference,
            "bfcl-agentic-prepare": prepare_bfcl_agentic,
            "bfcl-agentic-inputs": bfcl_agentic_inputs,
            "bfcl-agentic-matrix": bfcl_agentic_matrix,
            "bfcl-agentic-gym-plan": prepare_bfcl_agentic_gym_plan,
            "matrix-batch-plan": plan_matrix_batches,
            "matrix-batch-step": step_matrix_batches,
            "matrix-batch-cancel": cancel_matrix_batches,
            "human-review-plan": prepare_human_review,
            "human-review-view": review_blind_view,
            "human-review-resolve": resolve_blind_review,
            "pairwise-judge-plan": prepare_pairwise_judge,
            "pairwise-judge-manifest": pairwise_judge_manifest,
            "pairwise-judge-view": pairwise_judge_view,
            "pairwise-judge-views": pairwise_judge_views,
            "pairwise-judge-resolve": resolve_pairwise_judge,
            "pairwise-judge-qualification-plan": prepare_pairwise_qualification,
            "pairwise-judge-qualify": qualify_pairwise_judge,
            "pairwise-release-project": prepare_pairwise_release_projection,
            "pairwise-release-replay": replay_pairwise_release,
            "dataset-revision-prepare": prepare_dataset_revision,
            "dataset-revision-verify": verify_dataset_revision,
            "dataset-revision-workspace": prepare_dataset_revision_workspace,
            "sft-data-prepare": prepare_sft_data,
            "sft-data-verify": verify_sft_data,
            "dpo-data-prepare": prepare_dpo_data,
            "dpo-data-verify": verify_dpo_data,
            "benchmark-adaptation-prepare": prepare_benchmark_adaptation,
            "benchmark-adaptation-verify": verify_benchmark_adaptation,
            "benchmark-derivation-replay": replay_benchmark_derivation,
            "synthetic-inputs-plan": plan_synthetic_inputs,
            "synthetic-inputs-materialize": materialize_synthetic_inputs,
            "judge-compile": compile_judge,
            "judge-verify": verify_compiled_judge,
            "judge-case": prepare_judge_case,
            "judge-case-verify": verify_judge_case,
            "judge-score-plan": prepare_judge_score_plan,
            "judge-score-dispatch": prepare_judge_score_dispatch,
            "judge-score-import": import_judge_scores,
            "judge-score-verify": verify_judge_scores,
            **{name: operation for name, (operation, _) in JUDGE_FALLBACK_COMMANDS.items()},
            "promptfoo-import": import_promptfoo,
            "promptfoo-verify": verify_promptfoo,
            "promptfoo-judge-receipts": project_promptfoo_judge_receipts,
            "promptfoo-capabilities": check_promptfoo_capabilities,
            "openai-evals-pin": pin_openai_evals,
            "openai-evals-import": import_openai_evals,
            "openai-evals-verify": verify_openai_evals,
            "inspect-ai-pin": pin_inspect_ai_log,
            "inspect-ai-compare": compare_inspect_ai,
            "inspect-ai-verify": verify_inspect_ai_parity,
            "inspect-ai-release-plan": prepare_inspect_ai_release,
            "inspect-ai-release-check": check_inspect_ai_release,
            "fapo-compare": compare_fapo_archives,
            "fapo-release-plan": prepare_fapo_release,
            "fapo-optimizer-release-plan": prepare_fapo_optimizer_release,
            "fapo-handoff": lambda value: prepare_fapo_handoff(value, args.workspace),
            "snapshot-seal": seal_production_snapshot,
            "snapshot-sample-plan": plan_production_sample,
            "snapshot-sample-draw": draw_production_sample,
            "snapshot-sample-seal": seal_sampled_production_snapshot,
            "snapshot-failures-seal": seal_production_failure_cohort,
            "snapshot-preflight": preflight_production_snapshot,
            "snapshot-run": run_production_snapshot,
            "snapshot-verify": verify_production_snapshot,
            "snapshot-candidates": select_production_review_candidates,
            "snapshot-reference-prepare": prepare_production_reference,
            "snapshot-reference-verify": verify_production_reference,
            "snapshot-reference-workspace": prepare_production_reference_workspace,
            "snapshot-triage-plan": prepare_production_triage,
            "distribution-attest": lambda pin: verify_installed_engine(
                pin, require_wheel_receipt=args.require_wheel_receipt
            ),
            "distribution-source-attest": verify_engine_source,
            "gym-contexts-prepare": prepare_gym_contexts,
            "gym-inspect": inspect_gym_episode,
            "gym-judge-case": prepare_gym_judge_case,
            "gym-judgment-verify": lambda value: verify_gym_judgment(
                value, system_verifier=args.system_verifier.resolve()
            ),
            "gym-calibration-case": lambda value: project_gym_calibration_case(
                value, system_verifier=args.system_verifier.resolve()
            ),
            "gym-system-policy-pin": system_gym_policy_pin,
            "gym-system-policy-verify": lambda value: verify_system_gym_episode(
                value, system_verifier=args.system_verifier.resolve()
            ),
            "gym-release-plan": gym_release_plan_fingerprint,
            "gym-study-plan": gym_study_plan_fingerprint,
        }
        operation = operations.get(args.command)
        encoder = encode_artifact
        limit = (
            RECORD_BYTES
            if args.command
            in (
                "verify",
                "report",
                "suite-verify",
                "change-impact-verify",
                "calibration-qualify",
                "calibration-reference-cohort-check",
                "calibration-reference-packet",
                "calibration-verify",
                "calibration-pair-verify",
                "calibration-suite-check",
                "calibration-matrix-run",
                "calibration-receipts-prepare",
                "release-verify",
                "promptfoo-import",
                "openai-evals-pin",
                "openai-evals-import",
                "inspect-ai-pin",
                "synthetic-inputs-materialize",
                "agent-chain-replay",
                "agent-chain-matrix",
                "benchmark-adaptation-prepare",
            )
            else PLAN_BYTES
        )
        if args.command in ("promptfoo-verify", "improvement-evidence"):
            limit = VERIFY_BYTES
        if args.command == "promptfoo-judge-receipts":
            limit = JUDGE_RECEIPTS_BYTES
        if args.command == "fapo-compare":
            limit = FAPO_COMPARE_BYTES
        if args.command == "agent-chain-matrix-verify":
            limit = AGENT_CHAIN_MATRIX_VERIFY_BYTES
        if args.command == "promptfoo-capabilities":
            limit = CAPABILITY_BYTES
        if args.command == "openai-evals-verify":
            limit = OPENAI_EVALS_VERIFY_BYTES
        if args.command in ("inspect-ai-compare", "inspect-ai-verify"):
            limit = INSPECT_AI_PARITY_BYTES
        if args.command == "inspect-ai-release-check":
            limit = INSPECT_AI_RELEASE_BYTES
        if args.command == "dataset-verify":
            limit = DATASET_PREPARATION_VERIFY_BYTES
        if args.command == "dataset-coverage":
            limit = COVERAGE_BYTES
        if args.command == "dataset-reference-audit":
            limit = REFERENCE_AUDIT_BYTES
        if args.command == "dataset-pinned-rows":
            limit = PINNED_ROWS_BYTES
        if args.command == "dataset-matrix-plan":
            limit = DATASET_MATRIX_REQUEST_BYTES
        if args.command == "dataset-matrix-verify":
            limit = DATASET_MATRIX_VERIFY_BYTES
        if args.command == "dataset-workspace-draft":
            limit = DATASET_PREPARATION_WORKSPACE_BYTES
        if args.command == "dataset-improvement-cohorts":
            limit = IMPROVEMENT_COHORT_BYTES
        if args.command == "context-verify":
            limit = CONTEXT_VERIFY_BYTES
        if args.command == "context-bind-matrix":
            limit = CONTEXT_BIND_BYTES
        if args.command == "scripted-scenario-replay":
            limit = SCRIPTED_REPLAY_BYTES
        if args.command == "scripted-scenario-verify":
            limit = SCRIPTED_VERIFY_BYTES
        if args.command == "dataset-revision-prepare":
            limit = DATASET_REVISION_PREPARE_BYTES
        if args.command == "dataset-revision-verify":
            limit = DATASET_REVISION_VERIFY_BYTES
        if args.command == "dataset-revision-workspace":
            limit = DATASET_REVISION_WORKSPACE_BYTES
        if args.command in ("sft-data-prepare", "dpo-data-prepare"):
            limit = TRAINING_DATA_PREPARE_BYTES
        if args.command in ("sft-data-verify", "dpo-data-verify"):
            limit = TRAINING_DATA_VERIFY_BYTES
        if args.command == "benchmark-adaptation-verify":
            limit = BENCHMARK_ADAPTATION_VERIFY_BYTES
        if args.command == "benchmark-derivation-replay":
            limit = BENCHMARK_DERIVATION_REPLAY_BYTES
        if args.command == "dataset-candidates":
            limit = DATASET_CANDIDATE_REQUEST_BYTES
        if args.command == "bfcl-prepare":
            limit = BFCL_PREPARE_BYTES
        if args.command in ("bfcl-inputs", "bfcl-matrix", "bfcl-provider-plan"):
            limit = BFCL_BIND_BYTES
        if args.command == "bfcl-provider-bind":
            limit = BFCL_PROVIDER_BIND_BYTES
        if args.command == "bfcl-provider-verify":
            limit = BFCL_PROVIDER_VERIFY_BYTES
        if args.command == "bfcl-campaign-verify":
            limit = BFCL_CAMPAIGN_VERIFY_BYTES
        if args.command == "bfcl-multiturn-prepare":
            limit = BFCL_MULTITURN_PREPARE_BYTES
        if args.command == "bfcl-multiturn-matrix":
            limit = BFCL_MULTITURN_BIND_BYTES
        if args.command == "bfcl-multiturn-gym-plan":
            limit = BFCL_BIND_BYTES
        if args.command == "bfcl-agentic-prepare":
            limit = BFCL_AGENTIC_PREPARE_BYTES
        if args.command in (
            "bfcl-agentic-inputs",
            "bfcl-agentic-matrix",
            "bfcl-agentic-gym-plan",
        ):
            limit = BFCL_AGENTIC_BIND_BYTES
        if args.command in ("matrix-batch-step", "matrix-batch-cancel"):
            limit = MATRIX_BATCH_STEP_BYTES
        if args.command in (
            "human-review-plan",
            "human-review-view",
            "human-review-resolve",
        ):
            limit = HUMAN_REVIEW_INPUT_BYTES
        if args.command in (
            "pairwise-judge-plan",
            "pairwise-judge-manifest",
            "pairwise-judge-view",
            "pairwise-judge-views",
            "pairwise-judge-resolve",
        ):
            limit = PAIRWISE_JUDGE_BYTES
        if args.command in (
            "pairwise-judge-qualification-plan",
            "pairwise-judge-qualify",
        ):
            limit = PAIRWISE_QUALIFICATION_BYTES
        if args.command == "pairwise-release-project":
            limit = PAIRWISE_RELEASE_PREPARE_BYTES
        if args.command == "judge-verify":
            limit = JUDGE_PROMPT_VERIFY_BYTES
        if args.command in ("judge-case", "judge-case-verify"):
            limit = JUDGE_CASE_BYTES
        if args.command in ("judge-score-plan", "judge-score-dispatch", "judge-score-import"):
            limit = JUDGE_SCORE_BYTES
        if args.command == "judge-score-verify":
            limit = JUDGE_SCORE_VERIFY_BYTES
        if args.command in JUDGE_FALLBACK_COMMANDS:
            limit = JUDGE_FALLBACK_COMMANDS[args.command][1]
        if args.command in (
            "calibration-judge-scores-plan",
            "calibration-judge-scores-replay",
            "calibration-judge-scores-archive-plan",
        ):
            limit = JUDGE_CALIBRATION_PLAN_BYTES
        if args.command == "calibration-judge-scores-run":
            limit = JUDGE_CALIBRATION_RUN_BYTES
        if args.command in (
            "calibration-judge-scores-verify",
            "calibration-judge-scores-project",
        ):
            limit = JUDGE_CALIBRATION_VERIFY_BYTES
        if args.command == "calibration-judge-scores-review":
            limit = JUDGE_REVIEW_PLAN_BYTES
        if args.command == "calibration-judge-scores-cases":
            limit = JUDGE_REVIEW_COLLECT_BYTES
        if args.command in (
            "calibration-reference-cohort-verify",
            "calibration-reference-packet-verify",
            "calibration-reference-assignments",
            "calibration-reference-submissions",
            "calibration-reference-adjudication-plan",
            "calibration-reference-adjudication-collect",
        ):
            limit = REFERENCE_COHORT_VERIFY_BYTES
        if args.command in ("calibration-cohort-fit", "calibration-cohort-qualify"):
            limit = REFERENCE_COHORT_CALIBRATION_BYTES
        if args.command in snapshot_commands:
            limit = {
                "snapshot-sample-plan": PLAN_BYTES,
                "snapshot-sample-draw": PLAN_BYTES,
                "snapshot-verify": SNAPSHOT_VERIFY_BYTES,
                "snapshot-candidates": SNAPSHOT_CANDIDATES_BYTES,
                "snapshot-reference-prepare": REFERENCE_REQUEST_BYTES,
                "snapshot-reference-verify": REFERENCE_VERIFY_BYTES,
                "snapshot-reference-workspace": REFERENCE_WORKSPACE_BYTES,
                "snapshot-triage-plan": TRIAGE_REQUEST_BYTES,
                "snapshot-failures-seal": PLAN_BYTES,
            }.get(args.command, SNAPSHOT_REQUEST_BYTES)
        if args.command == "suite-source-run":
            limit = SOURCE_RUN_BYTES
        if args.command == "suite-source-verify":
            limit = SOURCE_VERIFY_BYTES
        if args.command in ("suite-sequence-run", "suite-sequence-schedule"):
            limit = SUITE_SEQUENCE_RUN_BYTES
        if args.command == "suite-sequence-receipt":
            limit = SUITE_SEQUENCE_RECEIPT_BYTES
        if args.command == "suite-sequence-verify":
            limit = SUITE_SEQUENCE_VERIFY_BYTES
        if args.command == "release-project":
            limit = PROJECTION_BYTES
        if args.command == "release-projected-plan":
            limit = PROJECTED_SOURCE_PLAN_BYTES
        if args.command == "release-source-compare":
            limit = RELEASE_SOURCE_COMPARE_BYTES
        if args.command == "release-source-verify":
            limit = RELEASE_SOURCE_VERIFY_BYTES
        if args.command == "release-matrix-review":
            limit = MATRIX_REVIEW_BYTES
        if args.command == "release-evidence-plan":
            limit = RELEASE_EVIDENCE_PLAN_BYTES
        if args.command in ("suite-window-snapshot-pin", "suite-window-observe"):
            limit = SUITE_WINDOW_BYTES
        if args.command == "release-evidence-check":
            limit = (
                RELEASE_EVIDENCE_SYSTEM_CHECK_BYTES
                if args.system_verifier
                else RELEASE_EVIDENCE_CHECK_BYTES
            )
        if args.command == "release-alerts-plan":
            limit = (
                RELEASE_ALERTS_SYSTEM_BYTES
                if args.system_verifier
                else RELEASE_ALERTS_BYTES
            )
        if args.command in (
            "calibration-promptfoo-project",
            "calibration-promptfoo-case",
        ):
            limit = CALIBRATION_PROJECTION_BYTES
        if args.command == "gym-inspect":
            limit = GYM_INSPECT_BYTES
        if args.command == "gym-judge-case":
            limit = GYM_JUDGE_CASE_BYTES
        if args.command == "gym-judgment-verify":
            limit = GYM_JUDGMENT_VERIFY_BYTES
        if args.command == "gym-calibration-case":
            limit = GYM_CALIBRATION_CASE_BYTES
        if args.command == "gym-system-policy-verify":
            limit = GYM_SYSTEM_VERIFY_BYTES
        if args.command == "gym-study-execute":
            if args.out is not None and os.path.lexists(args.out):
                raise ArtifactError("gym_output_path_exists")
            if args.out is not None and args.out.resolve() == args.journal.resolve():
                raise ArtifactError("gym_study_output_conflicts_with_journal")
            if args.workers:
                from open_evals_engine.gym_study_workers import (
                    worker_gym_study_transport,
                )

                transport = worker_gym_study_transport()
            else:
                runner = GymEpisodeRunner(
                    import_module(args.gym_registry).ENVIRONMENTS,
                    agents=import_module(args.gym_agent_registry).AGENTS,
                )
                transport = local_gym_study_transport(
                    runner,
                    system_verifier=args.system_verifier.resolve(),
                    system_registry=args.system_registry.resolve(),
                )
            operation = partial(
                execute_judged_gym_study,
                transport=transport,
                journal=args.journal,
                max_jobs=args.max_jobs,
            )
            limit = GYM_RELEASE_BYTES
            encoder = partial(
                encode_episode, max_depth=GYM_EVIDENCE_DEPTH, sort_keys=False
            )
        elif args.command in gym_commands:
            agents = None
            if args.command in gym_agent_commands:
                if args.out is not None and os.path.lexists(args.out):
                    raise ArtifactError("gym_output_path_exists")
                agents = import_module(args.gym_agent_registry).AGENTS
            runner = GymEpisodeRunner(
                import_module(args.gym_registry).ENVIRONMENTS,
                agents=agents,
            )
            operation = {
                "bfcl-agentic-gym-matrix": lambda value: bfcl_agentic_gym_matrix(
                    value, runner
                ),
                "bfcl-multiturn-gym-matrix": lambda value: bfcl_gym_matrix(
                    value, runner
                ),
                "gym-verify": runner.verify,
                "gym-run": runner.run_actions,
                "gym-run-agent": runner.run_agent,
                "gym-fixture-qualify": runner.qualify_fixture,
                "gym-release-compare": lambda value: compare_gym_release(
                    value,
                    runner,
                    system_verifier=args.system_verifier
                    and args.system_verifier.resolve(),
                ),
                "gym-release-verify": lambda value: verify_gym_release(
                    value,
                    runner,
                    system_verifier=args.system_verifier
                    and args.system_verifier.resolve(),
                ),
                "gym-graph-gate-verify": lambda value: verify_system_gym_gate(
                    value, runner, system_verifier=args.system_verifier.resolve()
                ),
                "gym-study-run": lambda value: run_gym_study(value, runner),
                "gym-study-schedule": lambda value: schedule_gym_study(
                    value,
                    runner,
                    system_verifier=args.system_verifier
                    and args.system_verifier.resolve(),
                ),
                "gym-study-preflight": lambda value: schedule_gym_study(
                    value,
                    runner,
                    system_verifier=args.system_verifier.resolve(),
                    preflight_agents=True,
                ),
                "gym-study-collect": lambda value: collect_gym_study(
                    value,
                    runner,
                    system_verifier=args.system_verifier
                    and args.system_verifier.resolve(),
                ),
                "gym-study-verify": lambda value: verify_gym_study(
                    value,
                    runner,
                    system_verifier=args.system_verifier
                    and args.system_verifier.resolve(),
                ),
            }[args.command]
            encoder = encode_episode
            if args.command in ("bfcl-agentic-gym-matrix", "bfcl-multiturn-gym-matrix"):
                limit = BFCL_GYM_MATRIX_BYTES
            if args.command == "gym-verify":
                limit = GYM_RECORD_BYTES
            if args.command in gym_releases:
                limit = GYM_RELEASE_BYTES
            if args.command == "gym-graph-gate-verify":
                limit = GYM_GRAPH_GATE_BYTES
            if args.command in gym_studies:
                encoder = partial(encode_episode, max_depth=STUDY_DEPTH)
            if args.command in gym_study_replays:
                limit = GYM_RELEASE_BYTES
        value = parse_artifact(_read(args.artifact, limit), limit)
        if args.command in ("change-impact-project", "change-impact-verify"):
            result = operation(value, baseline_directory=args.calibration_baselines)
        elif args.command in SYSTEM_SOURCE_COMMANDS:
            result = operation(
                value,
                system_verifier=args.system_verifier and args.system_verifier.resolve(),
            )
        elif args.command in release_replays:

            def load_gym_runner():
                return GymEpisodeRunner(import_module(args.gym_registry).ENVIRONMENTS)

            result = operation(
                value,
                load_gym_runner=load_gym_runner if args.gym_registry else None,
                **(
                    {
                        "system_verifier": args.system_verifier
                        and args.system_verifier.resolve()
                    }
                    if args.command in ("release-evidence-check", "release-alerts-plan")
                    else {}
                ),
            )
        else:
            result = operation(value)
        output = args.out
        if args.command == "gym-study-execute" and "record" not in result:
            output = None
        _write(encoder(result) + b"\n", output)
    except (ArtifactError, BehaviorFingerprintError) as exc:
        sys.stderr.write(str(exc) + "\n")
        return 2
    except (TypeError, OverflowError, KeyError):
        sys.stderr.write("invalid_metric_parameters\n")
        return 2
    except OSError:
        sys.stderr.write("artifact_io_failed\n")
        return 1
    if args.command == "suite-sequence-schedule":
        return 3 if result["decision"] in ("soft_fail", "hard_fail") else 0
    if args.command in ("human-review-resolve", "pairwise-judge-resolve"):
        return 3 if result["status"] == "pending" else 0
    if args.command in ("pairwise-judge-qualify", "pairwise-release-replay"):
        return 0 if result["decision"] == "qualified" else 3
    if args.command in ("matrix-batch-step", "matrix-batch-cancel"):
        return (
            3
            if result.get("record", {}).get("decision") in ("soft_fail", "hard_fail")
            else 0
        )
    if args.command == "gym-study-execute":
        if result.get("status") == "needs_reconciliation":
            return 2
        return (
            3
            if result.get("record", {}).get("decision") in ("fail", "inconclusive")
            else 0
        )
    return (
        3
        if args.command
        in (
            "run",
            "suite-run",
            "suite-window-observe",
            "suite-source-run",
            "suite-sequence-run",
            "change-impact-project",
            "gym-run",
            "gym-run-agent",
            "gym-fixture-qualify",
            "gym-release-compare",
            "gym-study-run",
            "gym-study-collect",
            "calibration-fit",
            "calibration-qualify",
            "calibration-cohort-fit",
            "calibration-cohort-qualify",
            "calibration-reference-cohort-check",
            "calibration-pair-run",
            "calibration-suite-check",
            "calibration-matrix-run",
            "calibration-judge-scores-run",
            "calibration-judge-scores-replay",
            "release-compare",
            "release-source-compare",
            "release-evidence-check",
            "promptfoo-import",
            "promptfoo-capabilities",
            "openai-evals-import",
            "judge-score-import",
            "judge-score-fallback-run",
            "inspect-ai-compare",
            "inspect-ai-release-check",
            "fapo-compare",
            "fapo-handoff",
            "snapshot-run",
            "dataset-coverage",
            "dataset-reference-audit",
        )
        and result["decision"] != "pass"
        else 0
    )


if __name__ == "__main__":
    raise SystemExit(main())
