"""WSGI transport for the portable evaluator, with one bounded job per request."""

from __future__ import annotations

import hmac
import os
import subprocess
import sys
from collections.abc import Callable, Iterable
from pathlib import Path
from threading import BoundedSemaphore
from typing import Any

from open_evals_engine.agent_chains import MATRIX_VERIFY_BYTES as AGENT_CHAIN_MATRIX_VERIFY_BYTES
from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    encode_artifact,
    parse_artifact,
)
from open_evals_engine.batch_checkpoints import REQUEST_BYTES as MATRIX_BATCH_STEP_BYTES
from open_evals_engine.bfcl import BFCL_BIND_BYTES, BFCL_PREPARE_BYTES
from open_evals_engine.bfcl_agentic import (
    BFCL_AGENTIC_BIND_BYTES,
    BFCL_AGENTIC_PREPARE_BYTES,
)
from open_evals_engine.bfcl_campaigns import BFCL_CAMPAIGN_VERIFY_BYTES
from open_evals_engine.bfcl_gym_replay import BFCL_GYM_MATRIX_BYTES
from open_evals_engine.bfcl_multiturn import (
    BFCL_MULTITURN_BIND_BYTES,
    BFCL_MULTITURN_PREPARE_BYTES,
)
from open_evals_engine.bfcl_provider import (
    BFCL_PROVIDER_BIND_BYTES,
    BFCL_PROVIDER_VERIFY_BYTES,
)
from open_evals_engine.calibration.blind_review import HUMAN_REVIEW_INPUT_BYTES
from open_evals_engine.calibration.pairwise_judge import PAIRWISE_JUDGE_BYTES
from open_evals_engine.calibration.pairwise_qualification import PAIRWISE_QUALIFICATION_BYTES
from open_evals_engine.calibration.pairwise_release import PAIRWISE_RELEASE_PREPARE_BYTES
from open_evals_engine.calibration.heldout import (
    REFERENCE_COHORT_CALIBRATION_BYTES,
    REFERENCE_COHORT_VERIFY_BYTES,
)
from open_evals_engine.calibration.promptfoo_source import (
    PROJECTION_BYTES as CALIBRATION_PROJECTION_BYTES,
)
from open_evals_engine.calibration.judge_fallback import (
    COMMANDS as JUDGE_FALLBACK_COMMANDS,
)
from open_evals_engine.calibration.judge_score_review import (
    COLLECT_BYTES as JUDGE_REVIEW_COLLECT_BYTES,
    REVIEW_BYTES as JUDGE_REVIEW_PLAN_BYTES,
)
from open_evals_engine.comparison.inspect_release import CHECK_BYTES as INSPECT_AI_RELEASE_BYTES
from open_evals_engine.comparison.matrix_review import MATRIX_REVIEW_BYTES
from open_evals_engine.comparison.release import (
    PROJECTED_SOURCE_PLAN_BYTES,
    PROJECTION_BYTES,
    SOURCE_COMPARE_BYTES as RELEASE_SOURCE_COMPARE_BYTES,
    SOURCE_VERIFY_BYTES as RELEASE_SOURCE_VERIFY_BYTES,
    _digest,
    _identity,
)
from open_evals_engine.comparison.release_alert_outbox import (
    COMMIT_BYTES as ALERT_OUTBOX_COMMIT_BYTES,
    READ_BYTES as ALERT_OUTBOX_READ_BYTES,
    SYSTEM_COMMIT_BYTES as ALERT_OUTBOX_SYSTEM_BYTES,
    load_alert_policy,
)
from open_evals_engine.comparison.release_alerts import (
    REQUEST_BYTES as RELEASE_ALERTS_BYTES,
    SYSTEM_REQUEST_BYTES as RELEASE_ALERTS_SYSTEM_BYTES,
)
from open_evals_engine.comparison.release_evidence import (
    CHECK_BYTES as RELEASE_EVIDENCE_CHECK_BYTES,
    PREPARE_BYTES as RELEASE_EVIDENCE_PLAN_BYTES,
    SYSTEM_CHECK_BYTES as RELEASE_EVIDENCE_SYSTEM_CHECK_BYTES,
)
from open_evals_engine.comparison.release_terminal import (
    COMMIT_ENVELOPE_BYTES as TERMINAL_COMMIT_ENVELOPE_BYTES,
    SYSTEM_TERMINAL_BYTES,
    TERMINAL_BYTES,
)
from open_evals_engine.comparison.suite_window import OBSERVATION_BYTES as SUITE_WINDOW_BYTES
from open_evals_engine.comparison.suite_window_store import validate_suite_window_journal
from open_evals_engine.system_verifier import SYSTEM_REPLAY_TIMEOUT
from open_evals_engine.context_artifact import BIND_BYTES as CONTEXT_BIND_BYTES
from open_evals_engine.context_artifact import VERIFY_BYTES as CONTEXT_VERIFY_BYTES
from open_evals_engine.fapo_archive import COMPARE_BYTES as FAPO_COMPARE_BYTES
from open_evals_engine.dataset_coverage import COVERAGE_BYTES
from open_evals_engine.dataset_reference_audit import REFERENCE_AUDIT_BYTES
from open_evals_engine.dataset_matrix import MATRIX_REQUEST_BYTES as DATASET_MATRIX_REQUEST_BYTES
from open_evals_engine.dataset_matrix import MATRIX_VERIFY_BYTES as DATASET_MATRIX_VERIFY_BYTES
from open_evals_engine.dataset_preparation import (
    IMPROVEMENT_COHORT_BYTES,
    PINNED_ROWS_BYTES,
    VERIFY_BYTES as DATASET_PREPARATION_VERIFY_BYTES,
)
from open_evals_engine.dataset_preparation import (
    WORKSPACE_BYTES as DATASET_PREPARATION_WORKSPACE_BYTES,
)
from open_evals_engine.dataset_candidates import REQUEST_BYTES as DATASET_CANDIDATE_REQUEST_BYTES
from open_evals_engine.dataset_candidates import SYSTEM_SOURCE_COMMANDS
from open_evals_engine.benchmark_adaptation import VERIFY_BYTES as BENCHMARK_ADAPTATION_VERIFY_BYTES
from open_evals_engine.benchmark_derivation import REPLAY_BYTES as BENCHMARK_DERIVATION_REPLAY_BYTES
from open_evals_engine.dataset_revision_artifact import (
    PREPARE_BYTES as DATASET_REVISION_PREPARE_BYTES,
)
from open_evals_engine.dataset_revision_artifact import (
    VERIFY_BYTES as DATASET_REVISION_VERIFY_BYTES,
)
from open_evals_engine.dataset_revision_artifact import (
    WORKSPACE_BYTES as DATASET_REVISION_WORKSPACE_BYTES,
)
from open_evals_engine.distribution import (
    SOURCE_LOCK_ENV,
    SOURCE_LOCK_EXIT,
    verify_engine_source,
    verify_installed_engine,
)
from open_evals_engine.gym_episode import GYM_INSPECT_BYTES, GYM_RECORD_BYTES
from open_evals_engine.gym_judgment import (
    GYM_CALIBRATION_CASE_BYTES,
    GYM_JUDGE_CASE_BYTES,
    GYM_JUDGMENT_VERIFY_BYTES,
)
from open_evals_engine.gym_release import GYM_RELEASE_BYTES
from open_evals_engine.system_gym import GYM_SYSTEM_VERIFY_BYTES
from open_evals_engine.judge_prompt_artifact import (
    CASE_BYTES as JUDGE_CASE_BYTES,
    VERIFY_BYTES as JUDGE_PROMPT_VERIFY_BYTES,
)
from open_evals_engine.judge_scores import (
    SCORE_BYTES as JUDGE_SCORE_BYTES,
    VERIFY_BYTES as JUDGE_SCORE_VERIFY_BYTES,
)
from open_evals_engine.calibration.judge_score_sources import (
    PLAN_BYTES as JUDGE_CALIBRATION_PLAN_BYTES,
    RUN_BYTES as JUDGE_CALIBRATION_RUN_BYTES,
    VERIFY_BYTES as JUDGE_CALIBRATION_VERIFY_BYTES,
)
from open_evals_engine.production_reference import (
    REFERENCE_REQUEST_BYTES,
    REFERENCE_VERIFY_BYTES,
    REFERENCE_WORKSPACE_BYTES,
)
from open_evals_engine.production_triage import TRIAGE_REQUEST_BYTES
from open_evals_engine.production_snapshot import (
    SNAPSHOT_CANDIDATES_BYTES,
    SNAPSHOT_REQUEST_BYTES,
    SNAPSHOT_VERIFY_BYTES,
)
from open_evals_engine.openai_evals_archive import VERIFY_BYTES as OPENAI_EVALS_VERIFY_BYTES
from open_evals_engine.inspect_ai_archive import PARITY_BYTES as INSPECT_AI_PARITY_BYTES
from open_evals_engine.promptfoo import JUDGE_RECEIPTS_BYTES, VERIFY_BYTES
from open_evals_engine.promptfoo_capabilities import CAPABILITY_BYTES
from open_evals_engine.scripted_scenarios import REPLAY_BYTES as SCRIPTED_REPLAY_BYTES
from open_evals_engine.scripted_scenarios import VERIFY_BYTES as SCRIPTED_VERIFY_BYTES
from open_evals_engine.training_data import PREPARE_BYTES as TRAINING_DATA_PREPARE_BYTES
from open_evals_engine.training_data import VERIFY_BYTES as TRAINING_DATA_VERIFY_BYTES
from open_evals_engine.suite_sequences import (
    RECEIPT_BYTES as SUITE_SEQUENCE_RECEIPT_BYTES,
)
from open_evals_engine.suite_sequences import (
    RUN_BYTES as SUITE_SEQUENCE_RUN_BYTES,
    VERIFY_BYTES as SUITE_SEQUENCE_VERIFY_BYTES,
)
from open_evals_engine.suites import SOURCE_RUN_BYTES, SOURCE_VERIFY_BYTES

_ROUTES = {
    "/v1/run-specs/validate": ("run-spec-validate", PLAN_BYTES),
    "/v1/runs": ("run", PLAN_BYTES),
    "/v1/runs/verify": ("verify", RECORD_BYTES),
    "/v1/runs/report": ("report", RECORD_BYTES),
    "/v1/gym/contexts/prepare": ("gym-contexts-prepare", PLAN_BYTES),
    "/v1/gym/episodes/inspect": ("gym-inspect", GYM_INSPECT_BYTES),
    "/v1/gym/episodes/judge-case": ("gym-judge-case", GYM_JUDGE_CASE_BYTES),
    "/v1/gym/system-policies/pin": ("gym-system-policy-pin", PLAN_BYTES),
    "/v1/gym/studies/plan": ("gym-study-plan", PLAN_BYTES),
    "/v1/contexts/prepare": ("context-prepare", PLAN_BYTES),
    "/v1/contexts/verify": ("context-verify", CONTEXT_VERIFY_BYTES),
    "/v1/contexts/bind-matrix": ("context-bind-matrix", CONTEXT_BIND_BYTES),
    "/v1/scenarios/scripted/plan": ("scripted-scenario-plan", PLAN_BYTES),
    "/v1/agent-chains/plan": ("agent-chain-plan", PLAN_BYTES),
    "/v1/agent-chains/replay": ("agent-chain-replay", RECORD_BYTES),
    "/v1/agent-chains/matrix": ("agent-chain-matrix", RECORD_BYTES),
    "/v1/agent-chains/matrix/verify": (
        "agent-chain-matrix-verify",
        AGENT_CHAIN_MATRIX_VERIFY_BYTES,
    ),
    "/v1/scenarios/scripted/replay": (
        "scripted-scenario-replay",
        SCRIPTED_REPLAY_BYTES,
    ),
    "/v1/scenarios/scripted/verify": (
        "scripted-scenario-verify",
        SCRIPTED_VERIFY_BYTES,
    ),
    "/v1/datasets/prepare": ("dataset-prepare", PLAN_BYTES),
    "/v1/datasets/workspace-draft": (
        "dataset-workspace-draft",
        DATASET_PREPARATION_WORKSPACE_BYTES,
    ),
    "/v1/datasets/improvement-cohorts": (
        "dataset-improvement-cohorts",
        IMPROVEMENT_COHORT_BYTES,
    ),
    "/v1/datasets/candidates": ("dataset-candidates", DATASET_CANDIDATE_REQUEST_BYTES),
    "/v1/matrix/batches/plan": ("matrix-batch-plan", PLAN_BYTES),
    "/v1/matrix/batches/step": ("matrix-batch-step", MATRIX_BATCH_STEP_BYTES),
    "/v1/matrix/batches/cancel": ("matrix-batch-cancel", MATRIX_BATCH_STEP_BYTES),
    "/v1/human-reviews/plan": ("human-review-plan", HUMAN_REVIEW_INPUT_BYTES),
    "/v1/human-reviews/view": ("human-review-view", HUMAN_REVIEW_INPUT_BYTES),
    "/v1/human-reviews/resolve": ("human-review-resolve", HUMAN_REVIEW_INPUT_BYTES),
    "/v1/pairwise-judges/plan": ("pairwise-judge-plan", PAIRWISE_JUDGE_BYTES),
    "/v1/pairwise-judges/manifest": ("pairwise-judge-manifest", PAIRWISE_JUDGE_BYTES),
    "/v1/pairwise-judges/view": ("pairwise-judge-view", PAIRWISE_JUDGE_BYTES),
    "/v1/pairwise-judges/views": ("pairwise-judge-views", PAIRWISE_JUDGE_BYTES),
    "/v1/pairwise-judges/resolve": ("pairwise-judge-resolve", PAIRWISE_JUDGE_BYTES),
    "/v1/pairwise-judges/qualification-plan": (
        "pairwise-judge-qualification-plan",
        PAIRWISE_QUALIFICATION_BYTES,
    ),
    "/v1/pairwise-judges/qualify": (
        "pairwise-judge-qualify",
        PAIRWISE_QUALIFICATION_BYTES,
    ),
    "/v1/pairwise-judges/release-projection": (
        "pairwise-release-project",
        PAIRWISE_RELEASE_PREPARE_BYTES,
    ),
    "/v1/pairwise-judges/release-replay": ("pairwise-release-replay", RECORD_BYTES),
    "/v1/datasets/synthetic/plan": ("synthetic-inputs-plan", PLAN_BYTES),
    "/v1/datasets/synthetic/materialize": (
        "synthetic-inputs-materialize",
        RECORD_BYTES,
    ),
    "/v1/datasets/verify": ("dataset-verify", DATASET_PREPARATION_VERIFY_BYTES),
    "/v1/datasets/coverage": ("dataset-coverage", COVERAGE_BYTES),
    "/v1/datasets/reference-audit": ("dataset-reference-audit", REFERENCE_AUDIT_BYTES),
    "/v1/datasets/pinned-rows": ("dataset-pinned-rows", PINNED_ROWS_BYTES),
    "/v1/datasets/matrix-plan": ("dataset-matrix-plan", DATASET_MATRIX_REQUEST_BYTES),
    "/v1/datasets/matrix-verify": ("dataset-matrix-verify", DATASET_MATRIX_VERIFY_BYTES),
    "/v1/datasets/revisions/prepare": (
        "dataset-revision-prepare",
        DATASET_REVISION_PREPARE_BYTES,
    ),
    "/v1/benchmarks/adaptations/prepare": (
        "benchmark-adaptation-prepare",
        RECORD_BYTES,
    ),
    "/v1/benchmarks/adaptations/verify": (
        "benchmark-adaptation-verify",
        BENCHMARK_ADAPTATION_VERIFY_BYTES,
    ),
    "/v1/benchmarks/adaptations/derivation/replay": (
        "benchmark-derivation-replay",
        BENCHMARK_DERIVATION_REPLAY_BYTES,
    ),
    "/v1/datasets/revisions/verify": (
        "dataset-revision-verify",
        DATASET_REVISION_VERIFY_BYTES,
    ),
    "/v1/datasets/revisions/workspace-draft": (
        "dataset-revision-workspace",
        DATASET_REVISION_WORKSPACE_BYTES,
    ),
    "/v1/datasets/sft/prepare": ("sft-data-prepare", TRAINING_DATA_PREPARE_BYTES),
    "/v1/datasets/sft/verify": ("sft-data-verify", TRAINING_DATA_VERIFY_BYTES),
    "/v1/datasets/dpo/prepare": ("dpo-data-prepare", TRAINING_DATA_PREPARE_BYTES),
    "/v1/datasets/dpo/verify": ("dpo-data-verify", TRAINING_DATA_VERIFY_BYTES),
    "/v1/judges/compile": ("judge-compile", PLAN_BYTES),
    "/v1/judges/verify": ("judge-verify", JUDGE_PROMPT_VERIFY_BYTES),
    "/v1/judges/case": ("judge-case", JUDGE_CASE_BYTES),
    "/v1/judges/case-verify": ("judge-case-verify", JUDGE_CASE_BYTES),
    "/v1/judges/scores/plan": ("judge-score-plan", JUDGE_SCORE_BYTES),
    "/v1/judges/scores/dispatch": ("judge-score-dispatch", JUDGE_SCORE_BYTES),
    "/v1/judges/scores/import": ("judge-score-import", JUDGE_SCORE_BYTES),
    "/v1/judges/scores/verify": ("judge-score-verify", JUDGE_SCORE_VERIFY_BYTES),
    **{
        f"/v1/judges/scores/fallback/{name.removeprefix('judge-score-fallback-')}": (
            name,
            limit,
        )
        for name, (_, limit) in JUDGE_FALLBACK_COMMANDS.items()
    },
    "/v1/suites/run": ("suite-run", PLAN_BYTES),
    "/v1/suites/aggregation/plan": ("suite-aggregation-plan", PLAN_BYTES),
    "/v1/suites/aggregation/bound": ("suite-aggregation-bound", PLAN_BYTES),
    "/v1/suites/windows/plan": ("suite-window-plan", PLAN_BYTES),
    "/v1/suites/windows/snapshot-pin": (
        "suite-window-snapshot-pin",
        SUITE_WINDOW_BYTES,
    ),
    "/v1/suites/windows/observe": ("suite-window-observe", SUITE_WINDOW_BYTES),
    "/v1/suites/verify": ("suite-verify", RECORD_BYTES),
    "/v1/suites/sources/run": ("suite-source-run", SOURCE_RUN_BYTES),
    "/v1/suites/sources/verify": ("suite-source-verify", SOURCE_VERIFY_BYTES),
    "/v1/suites/sequences/plan": ("suite-sequence-plan", PLAN_BYTES),
    "/v1/suites/sequences/run": ("suite-sequence-run", SUITE_SEQUENCE_RUN_BYTES),
    "/v1/suites/sequences/schedule": (
        "suite-sequence-schedule",
        SUITE_SEQUENCE_RUN_BYTES,
    ),
    "/v1/suites/sequences/receipt": (
        "suite-sequence-receipt",
        SUITE_SEQUENCE_RECEIPT_BYTES,
    ),
    "/v1/suites/sequences/verify": (
        "suite-sequence-verify",
        SUITE_SEQUENCE_VERIFY_BYTES,
    ),
    "/v1/evaluator-sets/validate": ("validate-evaluators", PLAN_BYTES),
    "/v1/change-impact/project": ("change-impact-project", PLAN_BYTES),
    "/v1/change-impact/verify": ("change-impact-verify", RECORD_BYTES),
    "/v1/improvement/evidence": ("improvement-evidence", VERIFY_BYTES),
    "/v1/calibration/review-view": ("calibration-review-view", PLAN_BYTES),
    "/v1/calibration/manifest-row": ("calibration-manifest-row", PLAN_BYTES),
    "/v1/calibration/row": ("calibration-row", PLAN_BYTES),
    "/v1/calibration/reference": ("calibration-reference", PLAN_BYTES),
    "/v1/calibration/reference-cohorts/plan": (
        "calibration-reference-cohort-plan",
        PLAN_BYTES,
    ),
    "/v1/calibration/reference-cohorts/check": (
        "calibration-reference-cohort-check",
        RECORD_BYTES,
    ),
    "/v1/calibration/reference-cohorts/verify": (
        "calibration-reference-cohort-verify",
        REFERENCE_COHORT_VERIFY_BYTES,
    ),
    "/v1/calibration/reference-cohorts/packet": (
        "calibration-reference-packet",
        RECORD_BYTES,
    ),
    "/v1/calibration/reference-cohorts/packet/verify": (
        "calibration-reference-packet-verify",
        REFERENCE_COHORT_VERIFY_BYTES,
    ),
    "/v1/calibration/reference-cohorts/assignments": (
        "calibration-reference-assignments",
        REFERENCE_COHORT_VERIFY_BYTES,
    ),
    "/v1/calibration/reference-cohorts/submissions": (
        "calibration-reference-submissions",
        REFERENCE_COHORT_VERIFY_BYTES,
    ),
    "/v1/calibration/reference-cohorts/adjudication/plan": (
        "calibration-reference-adjudication-plan",
        REFERENCE_COHORT_VERIFY_BYTES,
    ),
    "/v1/calibration/reference-cohorts/adjudication/collect": (
        "calibration-reference-adjudication-collect",
        REFERENCE_COHORT_VERIFY_BYTES,
    ),
    "/v1/calibration/reference-cohorts/fit": (
        "calibration-cohort-fit",
        REFERENCE_COHORT_CALIBRATION_BYTES,
    ),
    "/v1/calibration/reference-cohorts/qualify": (
        "calibration-cohort-qualify",
        REFERENCE_COHORT_CALIBRATION_BYTES,
    ),
    "/v1/calibration/fit": ("calibration-fit", PLAN_BYTES),
    "/v1/calibration/qualify": ("calibration-qualify", RECORD_BYTES),
    "/v1/calibration/verify": ("calibration-verify", RECORD_BYTES),
    "/v1/calibration/pairs/plan": ("calibration-pair-plan", PLAN_BYTES),
    "/v1/calibration/pairs/run": ("calibration-pair-run", PLAN_BYTES),
    "/v1/calibration/pairs/verify": ("calibration-pair-verify", RECORD_BYTES),
    "/v1/calibration/suites/plan": ("calibration-suite-plan", PLAN_BYTES),
    "/v1/calibration/suites/check": ("calibration-suite-check", RECORD_BYTES),
    "/v1/calibration/sources/plan": ("calibration-source-plan", PLAN_BYTES),
    "/v1/calibration/sources/render-preview": (
        "calibration-render-preview",
        PLAN_BYTES,
    ),
    "/v1/calibration/receipts/prepare": ("calibration-receipts-prepare", RECORD_BYTES),
    "/v1/calibration/matrix/plan": ("calibration-matrix-plan", PLAN_BYTES),
    "/v1/calibration/matrix/run": ("calibration-matrix-run", RECORD_BYTES),
    "/v1/calibration/judge-scores/plan": (
        "calibration-judge-scores-plan", JUDGE_CALIBRATION_PLAN_BYTES
    ),
    "/v1/calibration/judge-scores/run": (
        "calibration-judge-scores-run", JUDGE_CALIBRATION_RUN_BYTES
    ),
    "/v1/calibration/judge-scores/verify": (
        "calibration-judge-scores-verify", JUDGE_CALIBRATION_VERIFY_BYTES
    ),
    "/v1/calibration/judge-scores/project": (
        "calibration-judge-scores-project",
        JUDGE_CALIBRATION_VERIFY_BYTES,
    ),
    "/v1/calibration/judge-scores/replay": (
        "calibration-judge-scores-replay",
        JUDGE_CALIBRATION_PLAN_BYTES,
    ),
    "/v1/calibration/judge-scores/archive-plan": (
        "calibration-judge-scores-archive-plan",
        JUDGE_CALIBRATION_PLAN_BYTES,
    ),
    "/v1/calibration/judge-scores/review": (
        "calibration-judge-scores-review", JUDGE_REVIEW_PLAN_BYTES,
    ),
    "/v1/calibration/judge-scores/cases": (
        "calibration-judge-scores-cases", JUDGE_REVIEW_COLLECT_BYTES,
    ),
    "/v1/calibration/promptfoo/preview": ("calibration-promptfoo-preview", PLAN_BYTES),
    "/v1/calibration/promptfoo/project": (
        "calibration-promptfoo-project",
        CALIBRATION_PROJECTION_BYTES,
    ),
    "/v1/calibration/promptfoo/case": (
        "calibration-promptfoo-case",
        CALIBRATION_PROJECTION_BYTES,
    ),
    "/v1/release/project": ("release-project", PROJECTION_BYTES),
    "/v1/release/compare": ("release-compare", PLAN_BYTES),
    "/v1/release/verify": ("release-verify", RECORD_BYTES),
    "/v1/release/sources/projected-plan": (
        "release-projected-plan",
        PROJECTED_SOURCE_PLAN_BYTES,
    ),
    "/v1/release/sources/repository-plan": (
        "release-repository-source-plan",
        PLAN_BYTES,
    ),
    "/v1/release/sources/compare": (
        "release-source-compare",
        RELEASE_SOURCE_COMPARE_BYTES,
    ),
    "/v1/release/sources/verify": (
        "release-source-verify",
        RELEASE_SOURCE_VERIFY_BYTES,
    ),
    "/v1/release/matrix/review": ("release-matrix-review", MATRIX_REVIEW_BYTES),
    "/v1/release/evidence/plan": ("release-evidence-plan", RELEASE_EVIDENCE_PLAN_BYTES),
    "/v1/release/inspect-ai/plan": ("inspect-ai-release-plan", PLAN_BYTES),
    "/v1/release/inspect-ai/check": ("inspect-ai-release-check", INSPECT_AI_RELEASE_BYTES),
    "/v1/release/alerts/plan": ("release-alerts-plan", RELEASE_ALERTS_BYTES),
    "/v1/release/evidence/check": (
        "release-evidence-check",
        RELEASE_EVIDENCE_CHECK_BYTES,
    ),
    "/v1/imports/promptfoo": ("promptfoo-import", RECORD_BYTES),
    "/v1/imports/promptfoo/verify": ("promptfoo-verify", VERIFY_BYTES),
    "/v1/imports/promptfoo/judge-receipts": (
        "promptfoo-judge-receipts",
        JUDGE_RECEIPTS_BYTES,
    ),
    "/v1/promptfoo/capabilities": ("promptfoo-capabilities", CAPABILITY_BYTES),
    "/v1/imports/openai-evals/pin": ("openai-evals-pin", RECORD_BYTES),
    "/v1/imports/inspect-ai/pin": ("inspect-ai-pin", RECORD_BYTES),
    "/v1/imports/inspect-ai/compare": ("inspect-ai-compare", INSPECT_AI_PARITY_BYTES),
    "/v1/imports/inspect-ai/verify": ("inspect-ai-verify", INSPECT_AI_PARITY_BYTES),
    "/v1/imports/openai-evals": ("openai-evals-import", RECORD_BYTES),
    "/v1/imports/openai-evals/verify": (
        "openai-evals-verify",
        OPENAI_EVALS_VERIFY_BYTES,
    ),
    "/v1/imports/fapo/compare": ("fapo-compare", FAPO_COMPARE_BYTES),
    "/v1/imports/fapo/release-plan": ("fapo-release-plan", PLAN_BYTES),
    "/v1/imports/fapo/optimizer-release-plan": (
        "fapo-optimizer-release-plan",
        PLAN_BYTES,
    ),
    "/v1/imports/bfcl": ("bfcl-prepare", BFCL_PREPARE_BYTES),
    "/v1/imports/bfcl/inputs": ("bfcl-inputs", BFCL_BIND_BYTES),
    "/v1/imports/bfcl/matrix": ("bfcl-matrix", BFCL_BIND_BYTES),
    "/v1/imports/bfcl/provider/plan": ("bfcl-provider-plan", BFCL_BIND_BYTES),
    "/v1/imports/bfcl/provider/bind": ("bfcl-provider-bind", BFCL_PROVIDER_BIND_BYTES),
    "/v1/imports/bfcl/provider/verify": (
        "bfcl-provider-verify",
        BFCL_PROVIDER_VERIFY_BYTES,
    ),
    "/v1/imports/bfcl/campaign/verify": (
        "bfcl-campaign-verify",
        BFCL_CAMPAIGN_VERIFY_BYTES,
    ),
    "/v1/imports/bfcl/multi-turn": (
        "bfcl-multiturn-prepare",
        BFCL_MULTITURN_PREPARE_BYTES,
    ),
    "/v1/imports/bfcl/multi-turn/matrix": (
        "bfcl-multiturn-matrix",
        BFCL_MULTITURN_BIND_BYTES,
    ),
    "/v1/imports/bfcl/multi-turn/gym/plan": (
        "bfcl-multiturn-gym-plan",
        BFCL_BIND_BYTES,
    ),
    "/v1/imports/bfcl/agentic": ("bfcl-agentic-prepare", BFCL_AGENTIC_PREPARE_BYTES),
    "/v1/imports/bfcl/agentic/inputs": ("bfcl-agentic-inputs", BFCL_AGENTIC_BIND_BYTES),
    "/v1/imports/bfcl/agentic/matrix": ("bfcl-agentic-matrix", BFCL_AGENTIC_BIND_BYTES),
    "/v1/imports/bfcl/agentic/gym/plan": (
        "bfcl-agentic-gym-plan",
        BFCL_AGENTIC_BIND_BYTES,
    ),
    "/v1/snapshots/seal": ("snapshot-seal", SNAPSHOT_REQUEST_BYTES),
    "/v1/snapshots/sample/plan": ("snapshot-sample-plan", PLAN_BYTES),
    "/v1/snapshots/sample/draw": ("snapshot-sample-draw", PLAN_BYTES),
    "/v1/snapshots/sample/seal": ("snapshot-sample-seal", SNAPSHOT_REQUEST_BYTES),
    "/v1/snapshots/failures/seal": ("snapshot-failures-seal", PLAN_BYTES),
    "/v1/snapshots/preflight": ("snapshot-preflight", SNAPSHOT_REQUEST_BYTES),
    "/v1/snapshots/run": ("snapshot-run", SNAPSHOT_REQUEST_BYTES),
    "/v1/snapshots/verify": ("snapshot-verify", SNAPSHOT_VERIFY_BYTES),
    "/v1/snapshots/candidates": ("snapshot-candidates", SNAPSHOT_CANDIDATES_BYTES),
    "/v1/snapshots/reference/prepare": (
        "snapshot-reference-prepare",
        REFERENCE_REQUEST_BYTES,
    ),
    "/v1/snapshots/reference/verify": (
        "snapshot-reference-verify",
        REFERENCE_VERIFY_BYTES,
    ),
    "/v1/snapshots/reference/workspace": (
        "snapshot-reference-workspace",
        REFERENCE_WORKSPACE_BYTES,
    ),
    "/v1/snapshots/triage/plan": ("snapshot-triage-plan", TRIAGE_REQUEST_BYTES),
}
_GYM_ROUTES = {
    "/v1/imports/bfcl/agentic/gym/matrix": (
        "bfcl-agentic-gym-matrix",
        BFCL_GYM_MATRIX_BYTES,
    ),
    "/v1/imports/bfcl/multi-turn/gym/matrix": (
        "bfcl-multiturn-gym-matrix",
        BFCL_GYM_MATRIX_BYTES,
    ),
    "/v1/gym/episodes": ("gym-run", PLAN_BYTES),
    "/v1/gym/fixtures/qualify": ("gym-fixture-qualify", PLAN_BYTES),
    "/v1/gym/episodes/verify": ("gym-verify", GYM_RECORD_BYTES),
    "/v1/gym/releases/compare": ("gym-release-compare", GYM_RELEASE_BYTES),
    "/v1/gym/releases/verify": ("gym-release-verify", GYM_RELEASE_BYTES),
    "/v1/gym/studies/verify": ("gym-study-verify", GYM_RELEASE_BYTES),
    "/v1/gym/studies/schedule": ("gym-study-schedule", GYM_RELEASE_BYTES),
    "/v1/gym/studies/collect": ("gym-study-collect", GYM_RELEASE_BYTES),
}
_GYM_AGENT_ROUTES = {
    "/v1/gym/agent-episodes": ("gym-run-agent", PLAN_BYTES),
    "/v1/gym/studies/run": ("gym-study-run", PLAN_BYTES),
}
_GYM_STUDY_PREFLIGHT = "/v1/gym/studies/preflight"
_RELEASE_REPLAY_COMMANDS = {
    "release-evidence-check",
    "release-alerts-plan",
    "release-alerts-commit",
    "release-terminal-seal",
    "release-terminal-commit",
}
_GYM_RELEASE_REPLAY_COMMANDS = _RELEASE_REPLAY_COMMANDS | {
    "release-source-compare",
    "release-source-verify",
}
_ALERT_OUTBOX_COMMANDS = {
    "release-alerts-commit",
    "release-alerts-read",
    "release-alerts-review",
    "release-alerts-acknowledge",
    "release-terminal-commit",
}
_CAPABILITIES = "/v1/capabilities"
_WORKER_SECONDS = 15


def _attest_worker_runtime(
    path: str | Path,
    command: list[str],
    environment: dict[str, str],
    *,
    source: bool,
    timeout_seconds: int,
) -> dict:
    with Path(path).open("rb") as handle:
        pin_bytes = handle.read(PLAN_BYTES + 1)
    pin = parse_artifact(pin_bytes, PLAN_BYTES)
    if source:
        if not isinstance(pin, dict):
            raise ArtifactError("invalid_engine_source_lock")
        verified = verify_engine_source(pin)
        arguments = ["distribution-source-attest", "-"]
        identity = "source"
    else:
        verified = verify_installed_engine(pin, require_wheel_receipt=True)
        arguments = ["distribution-attest", "-", "--require-wheel-receipt"]
        identity = "distribution"
    try:
        child = subprocess.run(
            [*command, *arguments],
            input=pin_bytes,
            capture_output=True,
            timeout=timeout_seconds,
            env=environment,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ArtifactError(f"engine_worker_{identity}_attestation_timed_out") from exc
    if child.returncode != 0 or child.stdout != encode_artifact(verified) + b"\n":
        raise ArtifactError(f"engine_worker_{identity}_attestation_mismatch")
    return verified


def create_app(
    token: str,
    *,
    gym_registry: str | None = None,
    gym_agent_registry: str | None = None,
    gym_agent_timeout: int = 90,
    max_active_jobs: int = 1,
    request_timeout_seconds: int | None = None,
    distribution_pin: str | Path | None = None,
    source_lock: str | Path | None = None,
    attestation_timeout_seconds: int | None = None,
    system_verifier: str | Path | None = None,
    alert_outbox: str | Path | None = None,
    alert_policy: str | Path | None = None,
    alert_operator_id: str | None = None,
    suite_window_journal: str | Path | None = None,
) -> Callable[..., Iterable[bytes]]:
    if not token.isascii() or len(token) < 32 or any(char.isspace() for char in token):
        raise ValueError(
            "OPEN_EVALS_ENGINE_TOKEN must contain at least 32 ASCII characters and no whitespace"
        )
    if type(max_active_jobs) is not int or not 1 <= max_active_jobs <= 8:
        raise ValueError("Use 1–8 simultaneous engine jobs")
    if request_timeout_seconds is None:
        request_timeout_seconds = _WORKER_SECONDS
    if type(request_timeout_seconds) is not int or not 1 <= request_timeout_seconds <= 120:
        raise ValueError("Engine request timeout must be 1–120 seconds")
    active = BoundedSemaphore(max_active_jobs)
    if (
        (gym_agent_registry and not gym_registry)
        or type(gym_agent_timeout) is not int
        or not 1 <= gym_agent_timeout <= 120
    ):
        raise ValueError(
            "Agent episodes need an environment registry and a timeout between 1 and 120 seconds"
        )
    authorization = f"Bearer {token}".encode()
    if distribution_pin is not None and source_lock is not None:
        raise ArtifactError("engine_worker_identity_conflict")
    if attestation_timeout_seconds is not None:
        if (
            type(attestation_timeout_seconds) is not int
            or not 1 <= attestation_timeout_seconds <= 120
        ):
            raise ValueError("Startup attestation timeout must be 1–120 seconds")
        if distribution_pin is None and source_lock is None:
            raise ValueError("Startup attestation timeout requires an engine identity pin")
    startup_timeout = attestation_timeout_seconds or _WORKER_SECONDS
    worker_environment = {
        key: os.environ[key] for key in ("PATH", "PYTHONPATH") if key in os.environ
    }
    engine_command = [sys.executable, "-P", "-B", "-m", "open_evals_engine"]
    identity = {"schema": "open-evals-worker-capabilities-v1"}
    expected_source = None
    if source_lock is not None:
        engine_command[3:3] = ["-X", f"pycache_prefix={os.devnull}"]
        receipt = _attest_worker_runtime(
            source_lock,
            engine_command,
            worker_environment,
            source=True,
            timeout_seconds=startup_timeout,
        )
        expected_source = receipt["source_lock_sha256"]
        worker_environment[SOURCE_LOCK_ENV] = expected_source
        identity = {
            "schema": "open-evals-worker-capabilities-v3",
            "source": {
                "version": receipt["version"],
                "sourceSha256": receipt["source_sha256"],
                "sourceLockSha256": expected_source,
            },
        }
    elif distribution_pin is not None:
        receipt = _attest_worker_runtime(
            distribution_pin,
            engine_command,
            worker_environment,
            source=False,
            timeout_seconds=startup_timeout,
        )
        identity = {
            "schema": "open-evals-worker-capabilities-v2",
            "distribution": {
                "version": receipt["version"],
                "sourceSha256": receipt["source_sha256"],
                "wheelSha256": receipt["wheel_sha256"],
            },
        }
    routes = {**_ROUTES}
    suite_window_commands = {
        "suite-window-register": PLAN_BYTES,
        "suite-window-run": SUITE_WINDOW_BYTES,
        "suite-window-close": PLAN_BYTES,
    }
    if suite_window_journal is not None:
        suite_window_journal = Path(suite_window_journal).absolute()
        validate_suite_window_journal(suite_window_journal)
        for command, limit in suite_window_commands.items():
            suffix = command.removeprefix("suite-window-")
            routes[f"/v1/suites/windows/{suffix}"] = (command, limit)
    terminal_limit = SYSTEM_TERMINAL_BYTES if system_verifier else TERMINAL_BYTES
    routes["/v1/release/terminal/seal"] = ("release-terminal-seal", terminal_limit)
    alert_arguments: list[str] = []
    if (alert_outbox is None) != (alert_policy is None):
        raise ValueError("Release alert routes require both an outbox and a policy")
    if alert_operator_id is not None:
        if alert_outbox is None:
            raise ValueError("A release alert operator requires a configured outbox")
        _identity(alert_operator_id)
    if alert_outbox is not None:
        outbox_path = Path(alert_outbox).resolve(strict=True)
        policy_path = Path(alert_policy).resolve(strict=True)
        if not outbox_path.is_dir() or not policy_path.is_file():
            raise ValueError("Release alerts require a local outbox directory and a policy file")
        policy_pin = _digest(load_alert_policy(policy_path))
        alert_arguments = [
            "--alert-outbox", str(outbox_path), "--alert-policy", str(policy_path),
            "--alert-policy-fingerprint", policy_pin,
        ]
        routes["/v1/release/alerts/commit"] = (
            "release-alerts-commit",
            ALERT_OUTBOX_SYSTEM_BYTES if system_verifier else ALERT_OUTBOX_COMMIT_BYTES,
        )
        routes["/v1/release/alerts/read"] = ("release-alerts-read", ALERT_OUTBOX_READ_BYTES)
        routes["/v1/release/alerts/review"] = (
            "release-alerts-review",
            ALERT_OUTBOX_READ_BYTES,
        )
        if alert_operator_id is not None:
            routes["/v1/release/alerts/acknowledge"] = (
                "release-alerts-acknowledge",
                ALERT_OUTBOX_READ_BYTES,
            )
        routes["/v1/release/terminal/commit"] = (
            "release-terminal-commit",
            terminal_limit + TERMINAL_COMMIT_ENVELOPE_BYTES,
        )
    if system_verifier is not None:
        system_verifier = Path(system_verifier).resolve()
        if not (system_verifier.is_file() and os.access(system_verifier, os.X_OK)):
            raise ValueError("The system release verifier must be an executable file")
        routes["/v1/release/evidence/check"] = (
            "release-evidence-check",
            RELEASE_EVIDENCE_SYSTEM_CHECK_BYTES,
        )
        routes["/v1/release/alerts/plan"] = (
            "release-alerts-plan",
            RELEASE_ALERTS_SYSTEM_BYTES,
        )
        routes["/v1/gym/episodes/judgment/verify"] = (
            "gym-judgment-verify",
            GYM_JUDGMENT_VERIFY_BYTES,
        )
        routes["/v1/gym/episodes/calibration-case"] = (
            "gym-calibration-case",
            GYM_CALIBRATION_CASE_BYTES,
        )
        routes["/v1/gym/episodes/system-policy/verify"] = (
            "gym-system-policy-verify",
            GYM_SYSTEM_VERIFY_BYTES,
        )
    if gym_registry:
        routes.update(_GYM_ROUTES)
    if gym_agent_registry:
        routes.update(_GYM_AGENT_ROUTES)
        if system_verifier is not None:
            routes[_GYM_STUDY_PREFLIGHT] = ("gym-study-preflight", GYM_RELEASE_BYTES)
    capabilities = encode_artifact(
        {
            **identity,
            "kind": "engine",
            "routes": [
                {"method": "GET", "path": _CAPABILITIES},
                *(
                    {"method": "POST", "path": path, "maxRequestBytes": maximum}
                    for path, (_, maximum) in sorted(routes.items())
                ),
            ],
        }
    )

    def app(environ: dict[str, Any], start_response: Callable) -> Iterable[bytes]:
        def reply(status: str, payload: bytes, extra: tuple = ()) -> Iterable[bytes]:
            start_response(
                status,
                [
                    ("Content-Type", "application/json"),
                    ("Content-Length", str(len(payload))),
                    ("Cache-Control", "no-store"),
                    *extra,
                ],
            )
            return [payload]

        def error(status: str, code: str, extra: tuple = ()) -> Iterable[bytes]:
            return reply(status, encode_artifact({"error": code}), extra)

        header = environ.get("HTTP_AUTHORIZATION", "").encode()
        if not hmac.compare_digest(header, authorization):
            return error(
                "401 Unauthorized",
                "engine_auth_required",
                (("WWW-Authenticate", "Bearer"),),
            )
        path = environ.get("PATH_INFO")
        if path == _CAPABILITIES:
            if environ.get("REQUEST_METHOD") != "GET":
                return error(
                    "405 Method Not Allowed",
                    "engine_method_not_allowed",
                    (("Allow", "GET"),),
                )
            if expected_source is not None:
                try:
                    verify_engine_source(expected_source)
                except (ArtifactError, OSError):
                    return error("503 Service Unavailable", "engine_worker_source_lock_mismatch")
            return reply("200 OK", capabilities)
        route = routes.get(path)
        if route is None:
            return error("404 Not Found", "engine_route_not_found")
        if environ.get("REQUEST_METHOD") != "POST":
            return error(
                "405 Method Not Allowed",
                "engine_method_not_allowed",
                (("Allow", "POST"),),
            )
        if (
            environ.get("CONTENT_TYPE", "").split(";", 1)[0].strip().lower()
            != "application/json"
        ):
            return error("415 Unsupported Media Type", "engine_json_required")
        command, maximum = route
        managed = path in _GYM_AGENT_ROUTES or path == _GYM_STUDY_PREFLIGHT
        length = environ.get("CONTENT_LENGTH", "")
        if not length.isascii() or not length.isdecimal() or len(length) > 12:
            return error("411 Length Required", "engine_content_length_required")
        size = int(length)
        if size > maximum:
            return error("413 Payload Too Large", "artifact_too_large")
        if not active.acquire(blocking=False):
            return error("503 Service Unavailable", "engine_worker_busy")
        try:
            try:
                incoming = environ["wsgi.input"].read(size)
            except TimeoutError:
                return error("408 Request Timeout", "engine_body_timed_out")
            if len(incoming) != size:
                return error("400 Bad Request", "engine_incomplete_body")
            release_with_gym = (
                bool(gym_registry) and command in _GYM_RELEASE_REPLAY_COMMANDS
            )
            registry_args = (
                ["--gym-registry", gym_registry]
                if path in _GYM_ROUTES or managed or release_with_gym
                else []
            )
            if managed:
                registry_args.extend(["--gym-agent-registry", gym_agent_registry])
            timeout = request_timeout_seconds
            if (
                managed
                or release_with_gym
                or command
                in {
                    "bfcl-agentic-gym-matrix",
                    "bfcl-multiturn-gym-matrix",
                    "gym-release-compare",
                    "gym-release-verify",
                    "gym-study-verify",
                    "gym-study-schedule",
                    "gym-study-collect",
                }
            ):
                timeout = gym_agent_timeout
            if (
                command in _RELEASE_REPLAY_COMMANDS
                or command in SYSTEM_SOURCE_COMMANDS
                or command in {
                    "gym-judgment-verify",
                    "gym-calibration-case",
                    "gym-system-policy-verify",
                    "gym-release-compare",
                    "gym-release-verify",
                    "gym-study-schedule",
                    "gym-study-preflight",
                    "gym-study-collect",
                    "gym-study-verify",
                }
            ) and system_verifier is not None:
                registry_args.extend(["--system-verifier", str(system_verifier)])
                timeout = max(timeout, SYSTEM_REPLAY_TIMEOUT + _WORKER_SECONDS)
            if command in _ALERT_OUTBOX_COMMANDS:
                registry_args.extend(alert_arguments)
            if command in suite_window_commands:
                registry_args.extend(["--suite-window-journal", str(suite_window_journal)])
            if command == "release-terminal-seal":
                registry_args.append("--stdout")
            if command == "release-terminal-commit":
                registry_args.append("--execute")
            if command == "release-alerts-acknowledge":
                assert alert_operator_id is not None
                registry_args.extend(["--execute", "--operator-id", alert_operator_id])
            result = subprocess.run(
                [*engine_command, command, "-", *registry_args],
                input=incoming,
                capture_output=True,
                timeout=timeout,
                env=worker_environment,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return error("504 Gateway Timeout", "engine_worker_timed_out")
        except OSError:
            return error("503 Service Unavailable", "engine_worker_unavailable")
        finally:
            active.release()
        if expected_source is not None and result.returncode == SOURCE_LOCK_EXIT:
            return error("503 Service Unavailable", "engine_worker_source_lock_mismatch")
        if result.returncode == 2:
            return error("422 Unprocessable Content", "engine_artifact_invalid")
        if result.returncode not in (
            {0, 3}
            if command
            in (
                "run",
                "matrix-batch-step",
                "matrix-batch-cancel",
                "suite-run",
                "suite-window-observe",
                "suite-source-run",
                "suite-sequence-run",
                "suite-sequence-schedule",
                "change-impact-project",
                "gym-run",
                "gym-run-agent",
                "gym-fixture-qualify",
                "gym-release-compare",
                "gym-study-run",
                "gym-study-collect",
                "human-review-resolve",
                "pairwise-judge-resolve",
                "pairwise-judge-qualify",
                "pairwise-release-replay",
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
                "release-terminal-seal",
                "promptfoo-import",
                "promptfoo-capabilities",
                "openai-evals-import",
                "judge-score-import",
                "judge-score-fallback-run",
                "inspect-ai-compare",
                "inspect-ai-release-check",
                "fapo-compare",
                "snapshot-run",
                "dataset-coverage",
                "dataset-reference-audit",
            )
            else {0}
        ):
            return error("500 Internal Server Error", "engine_execution_failed")
        return reply("200 OK", result.stdout)

    return app
