import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  analyzeMultiArmExperiment, analyzePromptExperiment, isEngineRunId, parseJsonWithUniqueKeys,
  prepareMultiArmExperimentAssignment, preparePromptExperimentAssignment, PROMPT_EXPERIMENT_MAX_EXPOSURES,
  preparePromptExperimentSystemOutcome, qualifiedPromptExperimentReceipt, QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES,
  isMultiArmExperimentPlan, readMultiArmExperimentPlan, readPromptExperimentOutcome, readPromptExperimentPlan, readQualifiedPromptExperimentLaunch,
  sealMultiArmExperimentCohort, sealPromptExperimentCohort, verifyMultiArmExperiment, verifyPromptExperiment, verifyQualifiedPromptExperiment,
  type MultiArmExperimentCohort, type MultiArmExperimentPlan, type MultiArmExperimentReport,
  type PromptExperimentCohort, type PromptExperimentExposure, type PromptExperimentOutcome,
  type PromptExperimentPlan, type PromptExperimentReport, type QualifiedPromptExperimentLaunch, type QualifiedPromptExperimentProof,
  type QualifiedPromptExperimentSource, type QualifiedPromptExperimentVerification, type SystemArtifact,
} from "@open-evals/core";
import type { PoolClient } from "pg";
import { engineDigest as digest, engineStoreFail as fail, lockEngineWorkspace } from "./engine-run-profile";
import { withTransaction } from "./service";
import { readWorkspaceSystemRunEvidence } from "./system-runs";

const profile = "workspace-prompt-ab-v1";
const scheduled = "prompt_ab_scheduled";
const completed = "prompt_ab_completed";
type Scope = { workspaceId: string; actorId: string; projectId?: string };
type WorkspacePlan = PromptExperimentPlan | MultiArmExperimentPlan;
type WorkspaceCohort = PromptExperimentCohort | MultiArmExperimentCohort;
type WorkspaceReport = PromptExperimentReport | MultiArmExperimentReport;
type WorkspaceExposure = WorkspaceCohort["exposures"][number];
type Enrollment = { plan: WorkspacePlan; executionId?: string; studyExecutionId?: string; qualifiedLaunch?: QualifiedPromptExperimentLaunch };
type Experiment = Enrollment & {
  key: string; workflow: string; releaseProjectId: string | null; enrolledProjectId?: string | null;
  status: typeof scheduled | typeof completed;
};
type AssignmentInput = { requestId: string; assignmentUnitId: string };
type OutcomeInput = Omit<PromptExperimentOutcome, "recordedAt">;
type SystemOutcomeInput = Pick<OutcomeInput, "requestId" | "costMicrousd" | "latencyMs"> & {
  systemRunId: string; artifactFingerprint: string; artifact: unknown; claimedAt: string;
};
type StoredOutcome = PromptExperimentOutcome & { systemRunId?: string };

function validEnrollmentSource({ plan, executionId, studyExecutionId, qualifiedLaunch }: Enrollment) {
  if (isMultiArmExperimentPlan(plan)) {
    return executionId === undefined && qualifiedLaunch === undefined &&
      (plan.source ? isEngineRunId(studyExecutionId) : studyExecutionId === undefined);
  }
  return plan.source.study
    ? executionId === undefined && (studyExecutionId === undefined || isEngineRunId(studyExecutionId))
    : studyExecutionId === undefined && isEngineRunId(executionId);
}

function identity(scope: Scope, id: string) {
  const key = "prompt_ab_" + digest(JSON.stringify([scope.workspaceId, id]));
  return { key, workflow: key + "_receipts" };
}

async function readExperiment(client: PoolClient, scope: Scope, id: string, lock: boolean, expected?: string): Promise<Experiment | undefined> {
  const { key, workflow } = identity(scope, id);
  if (lock) {
    const locked = await client.query("select id from online_experiments where workspace_id = $1 and id = $2 for update", [scope.workspaceId, key]);
    if (!locked.rows.length) return undefined;
  }
  const { rows: [row] } = await client.query<{
    policy: Enrollment & { enrolledProjectId?: string | null }; definitionId: string; status: string; workflowId: string; workflowStatus: string;
    workflowSubject: string; workflowFingerprint: string; releaseProjectId: string | null;
  }>(`select e.policy, e.prompt_definition_id as "definitionId", e.status, w.id as "workflowId",
       w.status as "workflowStatus", w.subject_id as "workflowSubject", w.idempotency_key as "workflowFingerprint", p.id as "releaseProjectId"
     from online_experiments e join prompt_definitions d on d.id = e.prompt_definition_id and d.workspace_id = e.workspace_id
     left join targets t on t.id = d.target_id and t.workspace_id = e.workspace_id
     left join projects p on p.id = t.project_id and p.workspace_id = e.workspace_id
     left join workflow_runs w on w.id = $3 and w.workspace_id = e.workspace_id and w.workflow_id = $5
     where e.workspace_id = $1 and e.id = $2 and ($4::text is null or p.id = $4)
       and (d.target_id is null or (t.id is not null and (t.project_id is null or p.id is not null)))`,
    [scope.workspaceId, key, workflow, scope.projectId ?? null, profile]);
  if (!row) return undefined;
  let plan: WorkspacePlan;
  let qualifiedLaunch: QualifiedPromptExperimentLaunch | undefined;
  try {
    const stored = row.policy?.qualifiedLaunch;
    const supplied = row.policy?.plan;
    if (isMultiArmExperimentPlan(supplied)) {
      plan = readMultiArmExperimentPlan(supplied, row.workflowFingerprint);
    } else {
      plan = readPromptExperimentPlan(supplied, stored === undefined ? row.workflowFingerprint : supplied?.fingerprint ?? "");
      if (stored !== undefined) qualifiedLaunch = readQualifiedPromptExperimentLaunch(stored, plan, row.workflowFingerprint);
    }
  }
  catch { return fail(409, "prompt_experiment_storage_conflict"); }
  const { enrolledProjectId, executionId, studyExecutionId } = row.policy;
  if (plan.design.id !== id || plan.definitionId !== row.definitionId || row.workflowId !== workflow || row.workflowSubject !== key ||
      (row.status !== scheduled && row.status !== completed) || row.workflowStatus !== row.status ||
      !validEnrollmentSource({ plan, executionId, studyExecutionId, qualifiedLaunch: row.policy.qualifiedLaunch })) {
    return fail(409, "prompt_experiment_storage_conflict");
  }
  if (expected !== undefined && expected !== plan.fingerprint) return fail(409, "prompt_experiment_plan_conflict");
  const releaseProjectId = row.releaseProjectId ?? null;
  if (enrolledProjectId !== undefined && enrolledProjectId !== releaseProjectId) return fail(409, "prompt_experiment_scope_conflict");
  return { key, workflow, plan, executionId, studyExecutionId, qualifiedLaunch, status: row.status, releaseProjectId, enrolledProjectId };
}

async function requiredExperiment(client: PoolClient, scope: Scope, id: string, fingerprint: string) {
  return await readExperiment(client, scope, id, true, fingerprint) ?? fail(404, "prompt_experiment_not_found");
}

async function clock(client: PoolClient) {
  const { rows: [row] } = await client.query<{ now: Date | string }>("select clock_timestamp() as now");
  return new Date(row.now).toISOString();
}

async function audit(client: PoolClient, scope: Scope, key: string, action: string, fingerprint: string) {
  await client.query(`insert into audit_events (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash)
    values ($1, $2, $3, $4, 'prompt_experiment', $5, $6)`,
  [`audit_${randomUUID()}`, scope.workspaceId, scope.actorId, `prompt_experiment.${action}`, key, fingerprint]);
}

export function enrollWorkspacePromptExperiment(scope: Scope, enrollment: Enrollment) {
  const { plan, executionId, studyExecutionId, qualifiedLaunch } = enrollment;
  return withTransaction(async client => {
    if (!validEnrollmentSource(enrollment)) return fail(422, "prompt_experiment_source_mismatch");
    if (isMultiArmExperimentPlan(plan)) {
      try { readMultiArmExperimentPlan(plan, plan.fingerprint); }
      catch { return fail(422, "prompt_experiment_plan_invalid"); }
    } else if (qualifiedLaunch) {
      try { readQualifiedPromptExperimentLaunch(qualifiedLaunch, plan, qualifiedLaunch.fingerprint); }
      catch { return fail(422, "prompt_experiment_qualified_launch_mismatch"); }
    }
    await lockEngineWorkspace(client, scope.workspaceId);
    const existing = await readExperiment(client, scope, plan.design.id, true, plan.fingerprint);
    if (existing) {
      if (existing.executionId !== executionId || existing.studyExecutionId !== studyExecutionId ||
          existing.qualifiedLaunch?.fingerprint !== qualifiedLaunch?.fingerprint) {
        return fail(409, "prompt_experiment_source_conflict");
      }
      return { plan: existing.plan, replayed: true, ...(existing.qualifiedLaunch ? { qualifiedLaunch: existing.qualifiedLaunch } : {}) };
    }
    if (await clock(client) >= plan.design.startsAt) return fail(409, "prompt_experiment_enrollment_closed");
    const { key, workflow } = identity(scope, plan.design.id);
    const added = await client.query(`insert into online_experiments (id, workspace_id, prompt_definition_id, status, assignment_unit, policy)
      select $1, d.workspace_id, d.id, $4, 'opaque_unit', $5::jsonb || jsonb_build_object('enrolledProjectId', p.id)
      from prompt_definitions d
      left join targets t on t.id = d.target_id and t.workspace_id = d.workspace_id
      left join projects p on p.id = t.project_id and p.workspace_id = d.workspace_id
      where d.workspace_id = $2 and d.id = $3 and ($6::text is null or p.id = $6)
        and (d.target_id is null or (t.id is not null and (t.project_id is null or p.id is not null)))
      returning id`,
    [key, scope.workspaceId, plan.definitionId, scheduled, JSON.stringify(enrollment), scope.projectId ?? null]);
    if (added.rows.length !== 1) return fail(404, "prompt_experiment_definition_not_found");
    for (const arm of planArms(plan)) {
      if (isMultiArmExperimentPlan(plan)) await readPinnedPrompt(client, plan.definitionId, arm);
      const inserted = await client.query(`insert into experiment_arms (id, experiment_id, prompt_version_id, weight)
        select $1, $2, v.id, $4 from prompt_versions v where v.id = $3 and v.prompt_definition_id = $5 returning id`,
      [`${key}_${arm.id}`, key, arm.versionId, arm.weightBps, plan.definitionId]);
      if (inserted.rows.length !== 1) return fail(409, "prompt_experiment_version_conflict");
    }
    const enrollmentPin = qualifiedLaunch?.fingerprint ?? plan.fingerprint;
    await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key)
      values ($1, $2, $3, $4, $5, $6)`, [workflow, scope.workspaceId, profile, key, scheduled, enrollmentPin]);
    await audit(client, scope, key, "enrolled", enrollmentPin);
    return { plan, replayed: false, ...(qualifiedLaunch ? { qualifiedLaunch } : {}) };
  });
}

function planArms(plan: WorkspacePlan) {
  if (isMultiArmExperimentPlan(plan)) return plan.arms;
  return [
    { id: "baseline", ...plan.baseline, weightBps: 10_000 - plan.design.candidateWeightBps },
    { id: "candidate", ...plan.candidate, weightBps: plan.design.candidateWeightBps },
  ];
}

function armWeight(plan: WorkspacePlan, arm: string) {
  return planArms(plan).find(candidate => candidate.id === arm)?.weightBps ?? fail(409, "prompt_experiment_storage_conflict");
}

function assignment(experiment: Experiment, input: AssignmentInput, at: string): WorkspaceExposure {
  const { plan } = experiment;
  const timing = { planFingerprint: plan.fingerprint, assignmentUnitId: input.assignmentUnitId, assignedAt: at };
  const assigned = isMultiArmExperimentPlan(plan)
    ? prepareMultiArmExperimentAssignment({ plan, ...timing })
    : preparePromptExperimentAssignment({ plan, ...timing });
  return { requestId: input.requestId, ...assigned };
}

async function readPinnedPrompt(client: PoolClient, definitionId: string, pin: { versionId: string; promptSha256: string }) {
  const { rows: [version] } = await client.query<{ compiledText: string }>(
    `select compiled_text as "compiledText" from prompt_versions
     where id = $1 and prompt_definition_id = $2 for share`,
    [pin.versionId, definitionId],
  );
  if (!version || typeof version.compiledText !== "string" ||
      Buffer.byteLength(version.compiledText) > 16 * 1024 || digest(version.compiledText) !== pin.promptSha256) {
    return fail(409, "prompt_experiment_version_conflict");
  }
  return { definitionId, compiledText: version.compiledText };
}

async function readExposures(client: PoolClient, experiment: Experiment, requestId?: string) {
  const { rows } = await client.query<{
    requestId: string; assignmentUnitId: string; createdAt: Date | string; armId: string; versionId: string;
    armVersion: string; weight: number; probability: string;
  }>(`select x.request_id as "requestId", x.assignment_unit_id as "assignmentUnitId", x.created_at as "createdAt",
       x.arm_id as "armId", x.prompt_version_id as "versionId", a.prompt_version_id as "armVersion", a.weight,
       x.assignment_probability as probability from experiment_exposures x
     left join experiment_arms a on a.id = x.arm_id and a.experiment_id = x.experiment_id
     where x.experiment_id = $1 and ($2::text is null or x.request_id = $2)
     order by x.request_id limit $3`, [experiment.key, requestId ?? null, PROMPT_EXPERIMENT_MAX_EXPOSURES + 1]);
  if (rows.length > PROMPT_EXPERIMENT_MAX_EXPOSURES) return fail(409, "prompt_experiment_storage_conflict");
  return rows.map(row => {
    let computed: WorkspaceExposure;
    try { computed = assignment(experiment, row, new Date(row.createdAt).toISOString()); }
    catch { return fail(409, "prompt_experiment_storage_conflict"); }
    if (row.armId !== `${experiment.key}_${computed.arm}` || row.versionId !== computed.versionId ||
        row.armVersion !== computed.versionId || row.weight !== armWeight(experiment.plan, computed.arm) ||
        Number(row.probability) !== row.weight / 10_000) return fail(409, "prompt_experiment_storage_conflict");
    return computed;
  });
}

export function recordWorkspacePromptExposure(scope: Scope, id: string, fingerprint: string, input: AssignmentInput,
  resolvePrompt = false, approvedLaunchFingerprint?: string) {
  return withTransaction(async client => {
    const experiment = await requiredExperiment(client, scope, id, fingerprint);
    if (experiment.qualifiedLaunch?.fingerprint !== approvedLaunchFingerprint) return fail(403, "prompt_experiment_not_approved");
    const [saved] = await readExposures(client, experiment, input.requestId);
    if (saved) {
      if (saved.assignmentUnitId !== input.assignmentUnitId) return fail(409, "prompt_experiment_exposure_conflict");
      return { exposure: saved, replayed: true };
    }
    const when = await clock(client);
    if (experiment.status !== scheduled || when < experiment.plan.design.startsAt || when >= experiment.plan.design.assignmentEndsAt) {
      return fail(409, "prompt_experiment_assignment_closed");
    }
    const { rows: [size] } = await client.query<{ count: number }>("select count(*)::int as count from experiment_exposures where experiment_id = $1", [experiment.key]);
    if (size.count >= PROMPT_EXPERIMENT_MAX_EXPOSURES) return fail(409, "prompt_experiment_exposure_limit");
    const exposure = assignment(experiment, input, when);
    const prompt = resolvePrompt ? await readPinnedPrompt(client, experiment.plan.definitionId, exposure) : undefined;
    const weight = armWeight(experiment.plan, exposure.arm);
    const inserted = await client.query(`insert into experiment_exposures
      (id, experiment_id, arm_id, prompt_version_id, assignment_unit_id, request_id, assignment_probability, created_at)
      select $1, $2, id, prompt_version_id, $5, $6, $7, $8 from experiment_arms
      where experiment_id = $2 and id = $3 and prompt_version_id = $4 and weight = $9 returning id`,
    [`exposure_${digest(JSON.stringify([experiment.key, input.requestId]))}`, experiment.key, `${experiment.key}_${exposure.arm}`,
      exposure.versionId, input.assignmentUnitId, input.requestId, weight / 10_000, when, weight]);
    if (inserted.rows.length !== 1) return fail(409, "prompt_experiment_storage_conflict");
    return { exposure, replayed: false, ...(prompt ? { prompt } : {}) };
  });
}

const outcomeEvent = "prompt_ab.outcome";
const cohortEvent = "prompt_ab.cohort";
const receiptId = (experiment: Experiment, kind: string, requestId = "") =>
  "prompt_ab_receipt_" + digest(JSON.stringify([experiment.key, kind, requestId]));

async function readEvent(client: PoolClient, experiment: Experiment, type: string, id: string) {
  const { rows: [row] } = await client.query<{ payload: unknown }>(`select payload from workflow_events
    where workflow_run_id = $1 and event_type = $2 and id = $3`, [experiment.workflow, type, id]);
  return row?.payload;
}

export function recordWorkspacePromptOutcome(scope: Scope, id: string, fingerprint: string, input: OutcomeInput | SystemOutcomeInput) {
  return withTransaction(async client => {
    const experiment = await requiredExperiment(client, scope, id, fingerprint);
    const { plan } = experiment;
    const selection = isMultiArmExperimentPlan(plan) ? undefined : plan.design.outcomeEvidence;
    if (Boolean(selection) !== ("systemRunId" in input)) return fail(422, "prompt_experiment_outcome_source_required");
    const [exposure] = await readExposures(client, experiment, input.requestId);
    if (!exposure) return fail(404, "prompt_experiment_exposure_not_found");
    const key = receiptId(experiment, outcomeEvent, input.requestId);
    const stored = await readEvent(client, experiment, outcomeEvent, key) as StoredOutcome | undefined;
    const recordedAt = stored?.recordedAt ?? await clock(client);
    if (!stored && (experiment.status !== scheduled || recordedAt >= experiment.plan.design.outcomeEndsAt)) {
      return fail(409, "prompt_experiment_outcomes_closed");
    }
    let payload: StoredOutcome;
    try {
      if ("systemRunId" in input) {
        const { systemRunId, artifact, artifactFingerprint, costMicrousd, latencyMs, claimedAt } = input;
        if (!selection || isMultiArmExperimentPlan(plan) ||
            (exposure.arm !== "baseline" && exposure.arm !== "candidate") ||
            !isEngineRunId(systemRunId)) throw new Error("Invalid system run source");
        const graph = experiment.qualifiedLaunch?.graph;
        const reference = (artifact as SystemArtifact | undefined)?.reference;
        if (graph && (reference?.systemId !== graph.systemId ||
            reference.bindingFingerprint !== (exposure.arm === "baseline" ? graph.baselineBindingFingerprint : graph.candidateBindingFingerprint))) {
          throw new Error("System run differs from the approved graph binding");
        }
        const claimTime = Date.parse(claimedAt);
        if (!Number.isFinite(claimTime) || claimTime < Date.parse(exposure.assignedAt) || claimTime > Date.parse(recordedAt)) {
          throw new Error("System run claim is outside the exposure window");
        }
        payload = { ...preparePromptExperimentSystemOutcome({ plan, planFingerprint: fingerprint,
          exposure: { ...exposure, arm: exposure.arm }, artifact, artifactFingerprint,
          promptNodeId: selection.promptNodeId, criticalCheckIds: selection.criticalCheckIds,
          recordedAt, costMicrousd, latencyMs }), systemRunId };
      } else {
        payload = readPromptExperimentOutcome(experiment.plan, exposure, { ...input, recordedAt });
      }
    } catch { return fail(422, "prompt_experiment_outcome_invalid"); }
    const { systemRunId, ...outcome } = payload;
    const source = systemRunId ? { systemRunId } : {};
    if (stored) {
      if (!isDeepStrictEqual(stored, payload)) return fail(409, "prompt_experiment_outcome_conflict");
      return { outcome, ...source, replayed: true };
    }
    const duplicate = await client.query(`select 1 from workflow_events
      where workflow_run_id = $1 and event_type = $2 and payload ->> 'evidenceFingerprint' = $3 limit 1`,
    [experiment.workflow, outcomeEvent, outcome.evidenceFingerprint]);
    if (duplicate.rows.length) return fail(409, "prompt_experiment_outcome_conflict");
    await client.query(`insert into workflow_events (id, workflow_run_id, event_type, payload, created_at) values ($1, $2, $3, $4::jsonb, $5)`,
      [key, experiment.workflow, outcomeEvent, JSON.stringify(payload), recordedAt]);
    return { outcome, ...source, replayed: false };
  });
}

async function readRecordedOutcomes(client: PoolClient, experiment: Experiment) {
  const { plan } = experiment;
  const systemOutcomes = !isMultiArmExperimentPlan(plan) && Boolean(plan.design.outcomeEvidence);
  const { rows } = await client.query<{ payload: StoredOutcome }>(`select payload from workflow_events
      where workflow_run_id = $1 and event_type = $2 limit $3`, [experiment.workflow, outcomeEvent, PROMPT_EXPERIMENT_MAX_EXPOSURES + 1]);
  if (rows.length > PROMPT_EXPERIMENT_MAX_EXPOSURES) return fail(409, "prompt_experiment_storage_conflict");
  return rows.map(({ payload }) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail(409, "prompt_experiment_storage_conflict");
    const { systemRunId, ...outcome } = payload;
    if (systemOutcomes ? !isEngineRunId(systemRunId) : systemRunId !== undefined) {
      return fail(409, "prompt_experiment_storage_conflict");
    }
    return { outcome, systemRunId };
  });
}

function buildCohort(plan: WorkspacePlan, sealedAt: string, exposures: WorkspaceExposure[]): WorkspaceCohort {
  if (isMultiArmExperimentPlan(plan)) {
    return sealMultiArmExperimentCohort({ plan, planFingerprint: plan.fingerprint, sealedAt, exposures });
  }
  // The A/B sealer replays and checks each exposure against the plan.
  return sealPromptExperimentCohort({ plan, planFingerprint: plan.fingerprint, sealedAt, exposures: exposures as PromptExperimentExposure[] });
}

async function loadCohort(client: PoolClient, experiment: Experiment) {
  const value = await readEvent(client, experiment, cohortEvent, receiptId(experiment, cohortEvent)) as WorkspaceCohort | undefined;
  if (value === undefined) return undefined;
  try {
    const rebuilt = buildCohort(experiment.plan, value.sealedAt, value.exposures);
    if (!isDeepStrictEqual(value, rebuilt)) throw new Error("Stored cohort differs");
    return rebuilt;
  } catch { return fail(409, "prompt_experiment_storage_conflict"); }
}

export function sealWorkspacePromptCohort(scope: Scope, id: string, fingerprint: string) {
  return withTransaction(async client => {
    const experiment = await requiredExperiment(client, scope, id, fingerprint);
    const existing = await loadCohort(client, experiment);
    if (existing) return existing;
    const sealedAt = await clock(client);
    if (sealedAt < experiment.plan.design.assignmentEndsAt) return fail(409, "prompt_experiment_assignment_open");
    const cohort = buildCohort(experiment.plan, sealedAt, await readExposures(client, experiment));
    await client.query(`insert into workflow_events (id, workflow_run_id, event_type, payload, created_at) values ($1, $2, $3, $4::jsonb, $5)`,
      [receiptId(experiment, cohortEvent), experiment.workflow, cohortEvent, JSON.stringify(cohort), sealedAt]);
    await audit(client, scope, experiment.key, "sealed", cohort.fingerprint);
    return cohort;
  });
}

async function readReport(client: PoolClient, experiment: Experiment) {
  const { rows: [row] } = await client.query<{ output: { artifactJson: string; fingerprint: string; verification?: unknown } }>(
    `select case when octet_length(output::text) <= $3 then output end as output from workflow_runs where id = $1 and status = $2`,
    [experiment.workflow, completed, 12 * 1024 * 1024]);
  const cohort = await loadCohort(client, experiment);
  try {
    const report = parseJsonWithUniqueKeys(row.output.artifactJson) as WorkspaceReport;
    if (!cohort || report.cohort.fingerprint !== cohort.fingerprint) throw new Error("Report plan differs");
    const verified = report.schema === "open-evals-prompt-multi-arm-report-v1"
      ? verifyMultiArmExperiment({ report, planFingerprint: experiment.plan.fingerprint, reportFingerprint: row.output.fingerprint })
      : verifyPromptExperiment(report);
    if (verified.fingerprint !== row.output.fingerprint) throw new Error("Report fingerprint differs");
    const expected = report.schema === "open-evals-prompt-ab-report-v1" && experiment.qualifiedLaunch
      ? qualifiedPromptExperimentReceipt(experiment.qualifiedLaunch, report) : undefined;
    if (!isDeepStrictEqual(row.output.verification, expected)) throw new Error("Stored qualification differs");
    return report;
  } catch { return fail(409, "prompt_experiment_storage_conflict"); }
}

async function verifyQualifiedAnalysis(client: PoolClient, scope: Scope, proof: QualifiedPromptExperimentProof,
  report: PromptExperimentReport, outcomes: Awaited<ReturnType<typeof readRecordedOutcomes>>) {
  const sources: QualifiedPromptExperimentSource[] = [];
  const input = { ...proof, report, reportFingerprint: report.fingerprint, sources };
  const limit = QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES;
  let bytes = Buffer.byteLength(JSON.stringify(input));
  if (bytes > limit) return fail(413, "prompt_experiment_qualified_evidence_too_large");
  for (const { systemRunId, outcome } of outcomes) {
    if (!systemRunId) return fail(409, "prompt_experiment_storage_conflict");
    const saved = await readWorkspaceSystemRunEvidence(client, scope.workspaceId, systemRunId);
    if (!saved || saved.state !== "completed") return fail(409, "prompt_experiment_qualified_evidence_unavailable");
    if (bytes + Buffer.byteLength(saved.artifactJson) > limit) return fail(413, "prompt_experiment_qualified_evidence_too_large");
    let artifact: unknown;
    try { artifact = parseJsonWithUniqueKeys(saved.artifactJson); }
    catch { return fail(409, "prompt_experiment_storage_conflict"); }
    const source = { artifact, artifactFingerprint: outcome.evidenceFingerprint };
    bytes += Buffer.byteLength(JSON.stringify(source)) + 1;
    if (bytes > limit) return fail(413, "prompt_experiment_qualified_evidence_too_large");
    sources.push(source);
  }
  try { return await verifyQualifiedPromptExperiment(input); }
  catch { return fail(422, "prompt_experiment_qualified_evidence_mismatch"); }
}

export function analyzeWorkspacePromptExperiment(scope: Scope, id: string, fingerprint: string, proof?: QualifiedPromptExperimentProof) {
  return withTransaction(async client => {
    const experiment = await requiredExperiment(client, scope, id, fingerprint);
    if (experiment.qualifiedLaunch?.fingerprint !== proof?.expectedLaunchFingerprint) {
      return fail(422, "prompt_experiment_qualified_launch_mismatch");
    }
    if (experiment.status === completed) return readReport(client, experiment);
    const analyzedAt = await clock(client);
    if (analyzedAt < experiment.plan.design.outcomeEndsAt) return fail(409, "prompt_experiment_outcomes_open");
    const cohort = await loadCohort(client, experiment);
    if (!cohort) return fail(409, "prompt_experiment_cohort_required");
    const outcomes = await readRecordedOutcomes(client, experiment);
    let report: WorkspaceReport;
    const measured = outcomes.map(row => row.outcome);
    try {
      report = cohort.schema === "open-evals-prompt-multi-arm-cohort-v1"
        ? analyzeMultiArmExperiment({ cohort, cohortFingerprint: cohort.fingerprint, analyzedAt, outcomes: measured })
        : analyzePromptExperiment({ cohort, cohortFingerprint: cohort.fingerprint, analyzedAt, outcomes: measured });
    }
    catch { return fail(409, "prompt_experiment_storage_conflict"); }
    const verification: QualifiedPromptExperimentVerification | undefined =
      proof && report.schema === "open-evals-prompt-ab-report-v1"
        ? await verifyQualifiedAnalysis(client, scope, proof, report, outcomes) : undefined;
    await client.query("update online_experiments set status = $2 where id = $1", [experiment.key, completed]);
    await client.query("update workflow_runs set status = $2, output = $3::jsonb, updated_at = clock_timestamp() where id = $1",
      [experiment.workflow, completed, JSON.stringify({ artifactJson: JSON.stringify(report), fingerprint: report.fingerprint,
        ...(verification ? { verification } : {}) })]);
    await audit(client, scope, experiment.key, "analyzed", report.fingerprint);
    return report;
  });
}

export function getWorkspacePromptExperiment(scope: Scope, id: string, includeSystemRuns = false) {
  return withTransaction(async client => {
    const experiment = await readExperiment(client, scope, id, false);
    if (!experiment) return undefined;
    const report = experiment.status === completed ? await readReport(client, experiment) : null;
    let systemRuns: Array<{ runId: string; artifactFingerprint: string }> | undefined;
    if (includeSystemRuns && report && !isMultiArmExperimentPlan(experiment.plan) &&
        experiment.plan.design.outcomeEvidence) {
      const saved = await readRecordedOutcomes(client, experiment);
      const byRequest = new Map(saved.map(entry => [entry.outcome.requestId, entry]));
      if (byRequest.size !== report.outcomes.length || byRequest.size !== saved.length) return fail(409, "prompt_experiment_storage_conflict");
      systemRuns = report.outcomes.map(outcome => {
        const entry = byRequest.get(outcome.requestId);
        if (!entry?.systemRunId || !isDeepStrictEqual(entry.outcome, outcome)) return fail(409, "prompt_experiment_storage_conflict");
        return { runId: entry.systemRunId, artifactFingerprint: entry.outcome.evidenceFingerprint };
      });
    }
    return { status: experiment.status, plan: experiment.plan, executionId: experiment.executionId,
      studyExecutionId: experiment.studyExecutionId, qualifiedLaunch: experiment.qualifiedLaunch, report, systemRuns };
  });
}

/** Read the final report under the experiment lock so release actions can bind the same transaction. */
export async function readPromptExperimentReleaseEvidence(client: PoolClient, scope: Scope, id: string, reportFingerprint: string) {
  const experiment = await readExperiment(client, scope, id, true);
  if (!experiment) return fail(404, "prompt_experiment_not_found");
  if (isMultiArmExperimentPlan(experiment.plan)) return fail(409, "prompt_experiment_report_not_eligible");
  if (experiment.status !== completed) return fail(409, "prompt_experiment_report_required");
  if (experiment.enrolledProjectId !== experiment.releaseProjectId) return fail(409, "prompt_release_scope_conflict");
  const report = await readReport(client, experiment);
  if (report.fingerprint !== reportFingerprint || report.decision !== "candidate_eligible") {
    return fail(409, "prompt_experiment_report_not_eligible");
  }
  return { key: experiment.key, workflow: experiment.workflow, plan: experiment.plan, reportFingerprint,
    scopeType: experiment.releaseProjectId ? "project" as const : "workspace" as const,
    scopeId: experiment.releaseProjectId ?? scope.workspaceId };
}
