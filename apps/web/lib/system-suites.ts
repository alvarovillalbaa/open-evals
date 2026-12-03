import { isDeepStrictEqual } from "node:util";
import { prepareEvalWorkerRequest, prepareSystemBatchWorker, prepareSystemWorker, readSystemWorkerSourceSha256 } from "@open-evals/adapters";
import {
  compareSystemSuiteCost, compareSystemSuiteLatency, compareSystemSuiteTokenUsage, countSystemJudgments, isEngineRunId, maximumSystemDatasetPassRate, parseJsonWithUniqueKeys, prepareWorkspaceSystemCase,
  pairSystemSuiteGraphs, projectSystemSuiteGraph, projectSystemSuiteGraphCase, readSystemArtifactRequest, readWorkspaceSuiteCancellation,
  readWorkspaceSuiteComparisonCaseEvidence, readWorkspaceSuiteComparisonCaseRequest, readWorkspaceSuiteComparisonRequest,
  readSystemSuiteDatasetBound, readWorkspaceSuiteComparisonSelection, readWorkspaceSuiteCursor, readWorkspaceSuiteHarborReport, readWorkspaceSuiteHarborSources,
  readWorkspaceSuiteReviewEvidence, readWorkspaceSuiteReviewRequest, readWorkspaceSystemSuiteDraft, replaySystemArtifact,
  requiredSystemSuiteGraphRegression, requireWorkspaceSystemGrant, scoredSystemCase, stableHash, stableStringify, SYSTEM_RELEASE_INPUT_BYTES,
  SYSTEM_WORKER_HTTP_TIMEOUT_MS,
  systemSuiteAggregationManifests, systemSuiteCostReasons, systemSuiteLatencyReasons, systemSuiteTokenBudget, systemSuiteTokenUsageReasons, textHash,
  WORKSPACE_SUITE_PLAN_BYTES, WorkspaceEngineError,
  type WorkspaceSystemSuiteDraft,
  type SystemSuiteDatasetCheck,
  type SystemSuiteTokenStop,
  type SystemSuiteGraphEvidence,
} from "@open-evals/core";
import {
  cancelWorkspaceSystemSuite, claimWorkspaceSystemSuiteBatch, getWorkspaceEngineDataset, getWorkspaceSystemSuite, getWorkspaceSystemSuiteBatch,
  getWorkspaceRepeatabilityQualification, getWorkspaceSuiteReview, saveWorkspaceSuiteReview, saveWorkspaceSystemSuite, settleWorkspaceSystemRun,
} from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { registeredRunErrorResponse } from "./workspace-registered-run";
import { readWorkspaceRepeatabilitySource } from "./system-repeatability";

const engineBytes = 12 * 1024 * 1024;
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const fail = (status: number, code: string): never => { throw new WorkspaceEngineError(status, "system_suite_" + code); };
const scopeOf = (auth: RouteAuthContext) => ({ workspaceId: auth.workspaceId, actorId: auth.user.id });
type SuiteScope = ReturnType<typeof scopeOf>;
const optionsFor = (request?: Request) => ({
  origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN, signal: request?.signal,
});
type Artifact = ReturnType<typeof replaySystemArtifact>;

function grants(workspaceId: string, draft: WorkspaceSystemSuiteDraft) {
  for (const agent of draft.agents) requireWorkspaceSystemGrant(process.env.OPEN_EVALS_SYSTEM_GRANTS, workspaceId, agent);
}

function runIdFor(executionId: string, approval: string, systemId: string, rowId: string) {
  const raw = stableHash(["workspace-system-suite-case-v1", executionId, approval, systemId, rowId], 32);
  return [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16), raw.slice(16, 20), raw.slice(20)].join("-");
}

async function buildDraft(workspaceId: string, draft: WorkspaceSystemSuiteDraft) {
  const datasetIds = [...new Set(draft.agents.flatMap(agent => agent.datasets.map(dataset => dataset.datasetVersionId)))];
  const sources = new Map<string, NonNullable<Awaited<ReturnType<typeof getWorkspaceEngineDataset>>>>();
  for (const id of datasetIds) {
    const source = await getWorkspaceEngineDataset(workspaceId, id);
    if (!source) return fail(404, "dataset_not_found");
    sources.set(id, source);
  }
  const wire = {
    schema: draft.repeatability ? "open-evals-system-suite-execution-draft-v3" :
      draft.stopPolicy ? "open-evals-system-suite-execution-draft-v2" : "open-evals-system-suite-execution-draft-v1",
    suite_id: draft.executionId, maximum_invocations: draft.maximumInvocations,
    ...(draft.stopPolicy ? { stop_policy: { batch_size: draft.stopPolicy.batchSize,
      stop_on_unreachable_dataset: draft.stopPolicy.stopOnUnreachableDataset,
      ...(draft.stopPolicy.maximumTokens === undefined ? {} : { max_tokens: draft.stopPolicy.maximumTokens }) } } : {}),
    ...(draft.repeatability ? { repeatability: draft.repeatability.map(requirement => ({ system_id: requirement.systemId,
      plan_fingerprint: requirement.planFingerprint, record_fingerprint: requirement.recordFingerprint })) } : {}),
    policy: { overall_threshold: draft.policy.overallThreshold, ci_threshold: draft.policy.ciThreshold,
      criticality_thresholds: draft.policy.criticalityThresholds },
    agents: draft.agents.map(agent => ({
      id: agent.systemId, binding_fingerprint: agent.bindingFingerprint, risk_profile: agent.riskProfile,
      eval_set_threshold: agent.evalSetThreshold, dataset_pass_rate_threshold: agent.datasetPassRateThreshold,
      datasets: agent.datasets.map(dataset => ({ id: dataset.id, threshold: dataset.threshold,
        cases: dataset.rowIds.map(rowId => ({
          case_id: rowId, input: prepareWorkspaceSystemCase({ schemaVersion: "workspace-system-run-request-v1",
            runId: draft.executionId, systemId: agent.systemId, bindingFingerprint: agent.bindingFingerprint,
            datasetVersionId: dataset.datasetVersionId, rowId }, sources.get(dataset.datasetVersionId)!.snapshot).input,
        })) })),
    })),
  };
  return { wire, snapshots: Object.fromEntries([...sources].map(([id, source]) => [id, source.fingerprint])) };
}

type WorkerDraft = Awaited<ReturnType<typeof buildDraft>>["wire"];
type WorkerPlan = Omit<WorkerDraft, "agents"> & {
  agents: (Omit<WorkerDraft["agents"][number], "datasets"> & {
    invocations_per_case: number;
    datasets: { id: string; threshold: number; cases: { case_id: string; input_hash: string }[] }[];
  })[];
};
type SavedPlan = { draft: WorkspaceSystemSuiteDraft; plan: WorkerPlan; snapshots: Record<string, string>;
  aggregationFingerprint?: string; workerSourceSha256?: string };

function aggregationManifests(draft: WorkspaceSystemSuiteDraft) {
  return systemSuiteAggregationManifests(draft.agents.map(agent => ({
    id: agent.systemId,
    datasets: [
      ...agent.datasets.map(dataset => ({ id: dataset.id, kind: "graph" as const, rowIds: dataset.rowIds })),
      ...(draft.harborDatasets ?? []).filter(dataset => dataset.systemId === agent.systemId)
        .map(dataset => ({ id: dataset.id, kind: "harbor" as const, rowIds: dataset.taskIds! })),
    ],
  })));
}

async function approveAggregation(draft: WorkspaceSystemSuiteDraft, request: Request) {
  if (!draft.aggregation) return {};
  const compile = prepareEvalWorkerRequest("/v1/system-suites/aggregation/plan", optionsFor(request), {
    prefix: "system_suite", requestBytes: WORKSPACE_SUITE_PLAN_BYTES, responseBytes: 8192, timeoutMs: 20_000,
  });
  const raw = await compile({ aggregation: draft.aggregation, matrices: aggregationManifests(draft) });
  try {
    const { aggregationFingerprint } = parseJsonWithUniqueKeys(raw) as { aggregationFingerprint?: unknown };
    if (!sha(aggregationFingerprint)) throw new Error();
    return { aggregationFingerprint };
  } catch {
    return fail(502, "aggregation_plan_invalid");
  }
}

function validateWorkerPlan(raw: string, wire: WorkerDraft): WorkerPlan {
  try {
    const response = parseJsonWithUniqueKeys(raw) as { plan: WorkerPlan; expectedPlanFingerprint: string; inputs: unknown };
    let reserved = 0;
    const expected = { ...wire, schema: wire.schema.replace("-draft-", "-plan-"),
      agents: wire.agents.map((agent, index) => {
        const count = response.plan.agents[index].invocations_per_case;
        if (!Number.isSafeInteger(count) || count < 1) throw new Error();
        return { ...agent, invocations_per_case: count, datasets: agent.datasets.map(dataset => ({
          ...dataset, cases: dataset.cases.map(({ case_id, input }) => {
            reserved += count;
            return { case_id, input_hash: textHash(JSON.stringify(input), 64) };
          }),
        })) };
      }) };
    const inputs = Object.fromEntries(wire.agents.map(agent => [agent.id, Object.fromEntries(agent.datasets.flatMap(dataset =>
      dataset.cases.map(({ case_id, input }) => [case_id, input])))]));
    if (reserved > wire.maximum_invocations || stableStringify(expected) !== stableStringify(response.plan) ||
        !isDeepStrictEqual(inputs, response.inputs) || response.expectedPlanFingerprint !== stableHash(response.plan, 64)) throw new Error();
    return response.plan;
  } catch {
    return fail(502, "worker_plan_invalid");
  }
}

async function requireWorkspaceSuiteRepeatability(scope: ReturnType<typeof scopeOf>, draft: WorkspaceSystemSuiteDraft, plan: WorkerPlan) {
  for (const requirement of draft.repeatability ?? []) {
    const qualification = await getWorkspaceRepeatabilityQualification(scope, requirement);
    if (!qualification) return fail(409, "repeatability_missing");
    const agent = plan.agents.find(item => item.id === requirement.systemId);
    if (!agent || qualification.systemId !== agent.id || qualification.bindingFingerprint !== agent.binding_fingerprint ||
        agent.datasets.some(dataset => dataset.cases.some(sample =>
          sample.case_id === qualification.sourceCaseId || sample.input_hash === qualification.sourceInputHash))) {
      return fail(422, "repeatability_evidence_invalid");
    }
    const source = await readWorkspaceRepeatabilitySource(scope.workspaceId, requirement.sourceRunId);
    try {
      const artifact = replaySystemArtifact(source);
      if (artifact.fingerprint !== qualification.sourceFingerprint ||
          artifact.reference.bindingFingerprint !== qualification.bindingFingerprint ||
          artifact.request.caseId !== qualification.sourceCaseId || artifact.run.inputHash !== qualification.sourceInputHash) {
        throw new Error("Repeatability source mismatch");
      }
    } catch { return fail(409, "repeatability_source_changed"); }
  }
}

function storedPlan(record: NonNullable<Awaited<ReturnType<typeof getWorkspaceSystemSuite>>>) {
  const saved = parseJsonWithUniqueKeys(record.planJson) as SavedPlan;
  const pin = saved.aggregationFingerprint;
  if (saved.draft.aggregation ? !sha(pin) : pin !== undefined) return fail(409, "aggregation_approval_invalid");
  if (saved.workerSourceSha256 !== undefined && !sha(saved.workerSourceSha256)) {
    return fail(409, "worker_source_approval_invalid");
  }
  return { ...saved, approvalFingerprint: record.fingerprint, cancelled: record.cancelled };
}

async function getPlan(scope: SuiteScope, executionId: string) {
  const saved = isEngineRunId(executionId) ? await getWorkspaceSystemSuite(scope, executionId) : undefined;
  return saved ? storedPlan(saved) : fail(404, "not_found");
}

export async function createWorkspaceSystemSuite(auth: RouteAuthContext, request: Request) {
  const draft = readWorkspaceSystemSuiteDraft(await readInstructionJson(request, parseJsonWithUniqueKeys, WORKSPACE_SUITE_PLAN_BYTES));
  grants(auth.workspaceId, draft);
  let saved = await getWorkspaceSystemSuite(scopeOf(auth), draft.executionId);
  if (saved) {
    if (stableHash(storedPlan(saved).draft, 64) !== stableHash(draft, 64)) return fail(409, "request_conflict");
  } else {
    const workerSourceSha256 = readSystemWorkerSourceSha256(process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256);
    const { wire, snapshots } = await buildDraft(auth.workspaceId, draft);
    const call = prepareEvalWorkerRequest("/v1/system-suites/execution/plan", optionsFor(request), {
      prefix: "system_suite", requestBytes: engineBytes, responseBytes: engineBytes, timeoutMs: 20_000,
    });
    const plan = validateWorkerPlan(await call(wire), wire);
    await requireWorkspaceSuiteRepeatability(scopeOf(auth), draft, plan);
    const aggregation = await approveAggregation(draft, request);
    saved = await saveWorkspaceSystemSuite(scopeOf(auth), draft.executionId, stableStringify({ draft, plan, snapshots, ...aggregation,
      ...(workerSourceSha256 === undefined ? {} : { workerSourceSha256 }) }));
  }
  const plan = storedPlan(saved);
  return instructionJson({ plan: plan.plan, ...(await progress(auth.workspaceId, plan)).view });
}

type Approved = Awaited<ReturnType<typeof getPlan>>;
type SuiteCase = { systemId: string; caseId: string; runId: string; fingerprint: string };
type SuiteStop = { reason: "zero_budget" } |
  { reason: "dataset_pass_impossible" | "required_result_unavailable" | SystemSuiteTokenStop;
    systemId: string; datasetId: string; caseId: string;
    observedCases?: number; passedCases?: number; totalCases?: number; maximumPossiblePassRate?: number; threshold?: number } |
  { reason: "dataset_aggregation_impossible"; systemId: string; datasetId: string; caseId: string;
    observedCases: number; passedCases: number; totalCases: number; maximumPossibleScore: number | null;
    threshold: number; boundReasons: string[] };
type TokenBudget = ReturnType<typeof systemSuiteTokenBudget>;
type SuiteBoundary = Parameters<typeof claimWorkspaceSystemSuiteBatch>[2] & {
  agent: WorkspaceSystemSuiteDraft["agents"][number];
  samples: { case_id: string; input_hash: string }[];
};

async function boundWorkspaceAggregation(approved: Approved, checks: SystemSuiteDatasetCheck[]) {
  const call = prepareEvalWorkerRequest("/v1/system-suites/aggregation/bound", optionsFor(), {
    prefix: "system_suite", requestBytes: WORKSPACE_SUITE_PLAN_BYTES, responseBytes: 8192, timeoutMs: 20_000,
  });
  const raw = await call({ aggregation: approved.draft.aggregation, matrices: aggregationManifests(approved.draft), checks });
  let result;
  try { result = readSystemSuiteDatasetBound(parseJsonWithUniqueKeys(raw), checks.length); }
  catch { return fail(502, "aggregation_bound_invalid"); }
  if (result.aggregationFingerprint !== approved.aggregationFingerprint) return fail(409, "aggregation_pin_mismatch");
  return result.stop;
}

function publicProgress(approved: Approved, cases: SuiteCase[], totalCases: number, status: string, budget?: TokenBudget, stop?: SuiteStop) {
  return { executionId: approved.draft.executionId, approvalFingerprint: approved.approvalFingerprint,
    checkpointFingerprint: stableHash([approved.approvalFingerprint, cases.map(item => item.fingerprint)], 64),
    status, observedCases: cases.length, cases, totalCases, ...(stop && approved.draft.stopPolicy ? { stop } : {}),
    ...(budget ? { usage: budget.summary() } : {}),
    ...(approved.cancelled ? { cancellationRequested: true } : {}),
    ...(approved.draft.repeatability ? { repeatability: approved.draft.repeatability } : {}),
    ...(approved.aggregationFingerprint ? { aggregationFingerprint: approved.aggregationFingerprint } : {}),
    ...(approved.workerSourceSha256 ? { workerSourceSha256: approved.workerSourceSha256 } : {}),
    ...(approved.draft.harborDatasets ? { harborDatasets: approved.draft.harborDatasets } : {}) };
}

function caseSelection(approved: Approved, agent: WorkspaceSystemSuiteDraft["agents"][number], datasetVersionId: string, rowId: string) {
  const runId = runIdFor(approved.draft.executionId, approved.approvalFingerprint, agent.systemId, rowId);
  return { runId, datasetVersionId, rowId,
    requestFingerprint: stableHash([approved.approvalFingerprint, runId, datasetVersionId, rowId], 64) };
}

async function progress(workspaceId: string, approved: Approved, archive?: (artifact: Artifact, raw: string) => void) {
  const cases: SuiteCase[] = [];
  const checkpoints: { check: SystemSuiteDatasetCheck; caseId: string; total: number; position: number }[] = [];
  const batchSize = approved.draft.stopPolicy?.batchSize ?? 1;
  const maximumTokens = approved.draft.stopPolicy?.maximumTokens;
  const budget = maximumTokens === undefined ? undefined : systemSuiteTokenBudget(maximumTokens);
  const totalCases = approved.draft.agents.reduce((total, agent) =>
    total + agent.datasets.reduce((count, dataset) => count + dataset.rowIds.length, 0), 0);
  const viewOf = (status: string, stop?: SuiteStop) => {
    if (!approved.cancelled) return publicProgress(approved, cases, totalCases, status, budget, stop);
    const cancelled = status === "running" ? "cancelling" : status === "outcome_unknown" ? status : "cancelled";
    return publicProgress(approved, cases, totalCases, cancelled, budget);
  };
  async function finish(status: string, stop?: SuiteStop, boundary?: SuiteBoundary) {
    if (checkpoints.length && !approved.cancelled) {
      const bound = await boundWorkspaceAggregation(approved, checkpoints.map(item => item.check));
      if (bound) {
        const { check, caseId, total, position } = checkpoints[bound.check_index];
        if (position !== cases.length || (status !== "pending" && status !== "ready")) {
          return fail(409, "case_evidence_after_stop");
        }
        return { view: viewOf("stopped", {
          reason: "dataset_aggregation_impossible", systemId: check.system_id, datasetId: check.dataset_id, caseId,
          observedCases: check.outcomes.length, passedCases: check.outcomes.filter(Boolean).length, totalCases: total,
          maximumPossibleScore: bound.max_possible_score, threshold: bound.threshold, boundReasons: bound.reasons,
        }) };
      }
    }
    return { view: viewOf(status, stop), boundary };
  }
  if (maximumTokens === 0) return finish("stopped", { reason: "zero_budget" });
  for (const [agentIndex, agent] of approved.draft.agents.entries()) {
    const expected = approved.plan.agents[agentIndex];
    for (const [datasetIndex, dataset] of agent.datasets.entries()) {
      const snapshotPin = approved.snapshots[dataset.datasetVersionId];
      const scope = { systemId: agent.systemId, datasetId: dataset.id };
      const outcomes: boolean[] = [];
      for (let offset = 0; offset < dataset.rowIds.length; offset += batchSize) {
        const selections = dataset.rowIds.slice(offset, offset + batchSize).map(rowId =>
          caseSelection(approved, agent, dataset.datasetVersionId, rowId));
        const samples = expected.datasets[datasetIndex].cases.slice(offset, offset + selections.length);
        const boundary = { agent, selections, snapshotPin, samples };
        const views = await getWorkspaceSystemSuiteBatch(workspaceId, selections, snapshotPin);
        if (!views.length) return finish("pending", undefined, boundary);
        let unavailable: string | undefined;
        for (const [index, view] of views.entries()) {
          if (view.state !== "completed") continue;
          const { rowId, runId } = selections[index];
          let artifact: Artifact;
          try { artifact = replaySystemArtifact(parseJsonWithUniqueKeys(view.artifactJson)); }
          catch { return fail(409, "case_evidence_invalid"); }
          if (artifact.request.systemId !== agent.systemId || artifact.reference.bindingFingerprint !== agent.bindingFingerprint ||
              artifact.request.caseId !== rowId || artifact.run.inputHash !== samples[index].input_hash ||
              (approved.workerSourceSha256 !== undefined &&
                artifact.runtime?.sourceManifestSha256 !== approved.workerSourceSha256) ||
              artifact.plan.nodes.length + countSystemJudgments(artifact.plan) !== expected.invocations_per_case) {
            return fail(409, "case_evidence_invalid");
          }
          cases.push({ systemId: agent.systemId, caseId: rowId, runId, fingerprint: artifact.fingerprint });
          budget?.record(artifact);
          const scored = scoredSystemCase(artifact);
          if (scored === undefined) unavailable ??= rowId;
          else {
            outcomes.push(scored);
            archive?.(artifact, view.artifactJson);
          }
        }
        if (views.some(view => view.state === "outcome_unknown")) return finish("outcome_unknown");
        if (views.some(view => view.state === "running")) return finish("running", undefined, boundary);
        if (unavailable) return finish("stopped", { ...scope, caseId: unavailable, reason: "required_result_unavailable" });
        const reason = budget?.stopReason(totalCases - cases.length);
        if (reason) {
          return finish("stopped", { ...scope, caseId: selections.at(-1)!.rowId, reason });
        }
        const observed = offset + selections.length;
        if (approved.draft.stopPolicy?.stopOnUnreachableDataset && cases.length < totalCases) {
          if (approved.draft.aggregation) {
            checkpoints.push({
              check: { system_id: agent.systemId, dataset_id: dataset.id, threshold: dataset.threshold, outcomes: [...outcomes] },
              caseId: selections.at(-1)!.rowId, total: dataset.rowIds.length, position: cases.length,
            });
            continue;
          }
          const passed = outcomes.filter(Boolean).length;
          const maximum = maximumSystemDatasetPassRate(passed, observed, dataset.rowIds.length);
          if (maximum < dataset.threshold) return finish("stopped", { ...scope, caseId: selections.at(-1)!.rowId,
            reason: "dataset_pass_impossible", observedCases: observed, passedCases: passed, totalCases: dataset.rowIds.length,
            maximumPossiblePassRate: maximum, threshold: dataset.threshold });
        }
      }
    }
  }
  return finish("ready");
}

export async function loadWorkspaceSystemSuite(auth: RouteAuthContext, executionId: string) {
  const approved = await getPlan(scopeOf(auth), executionId);
  return instructionJson({ plan: approved.plan, ...(await progress(auth.workspaceId, approved)).view });
}

export async function requestWorkspaceSystemSuiteCancellation(auth: RouteAuthContext, executionId: string, request: Request) {
  const approvalFingerprint = readWorkspaceSuiteCancellation(await readInstructionJson(request, parseJsonWithUniqueKeys));
  const approved = await getPlan(scopeOf(auth), executionId);
  if (approvalFingerprint !== approved.approvalFingerprint) return fail(409, "approval_pin_mismatch");
  const before = await progress(auth.workspaceId, approved);
  if (approved.cancelled) return instructionJson(before.view);
  if (!before.boundary) return fail(409, "not_cancellable");
  await cancelWorkspaceSystemSuite(scopeOf(auth), { executionId, approvalFingerprint }, before.boundary);
  return instructionJson((await progress(auth.workspaceId, await getPlan(scopeOf(auth), executionId))).view);
}

export async function stepWorkspaceSystemSuite(auth: RouteAuthContext, executionId: string, request: Request) {
  const input = readWorkspaceSuiteCursor(await readInstructionJson(request, parseJsonWithUniqueKeys));
  const approved = await getPlan(scopeOf(auth), executionId);
  if (input.expectedApprovalFingerprint !== approved.approvalFingerprint) return fail(409, "approval_pin_mismatch");
  grants(auth.workspaceId, approved.draft);
  const before = await progress(auth.workspaceId, approved);
  if (before.view.status !== "pending" || !before.boundary || before.view.checkpointFingerprint !== input.expectedCheckpointFingerprint) {
    return instructionJson(before.view);
  }
  await requireWorkspaceSuiteRepeatability(scopeOf(auth), approved.draft, approved.plan);
  const { agent, selections, snapshotPin, samples } = before.boundary;
  const build: Parameters<typeof claimWorkspaceSystemSuiteBatch>[3] = (snapshot, selection, index) => {
    if (textHash(JSON.stringify(snapshot), 64) !== snapshotPin) return fail(409, "dataset_changed");
    const systemRequest = prepareWorkspaceSystemCase({
      schemaVersion: "workspace-system-run-request-v1", runId: selection.runId, datasetVersionId: selection.datasetVersionId,
      rowId: selection.rowId, systemId: agent.systemId, bindingFingerprint: agent.bindingFingerprint,
    }, snapshot);
    if (textHash(JSON.stringify(systemRequest.input), 64) !== samples[index].input_hash) return fail(409, "dataset_changed");
    return systemRequest;
  };
  await dispatchSuiteBatch(scopeOf(auth), approved, request, { selections, snapshotPin }, build);
  return instructionJson((await progress(auth.workspaceId, await getPlan(scopeOf(auth), executionId))).view);
}

async function dispatchSuiteBatch(scope: ReturnType<typeof scopeOf>, approved: Approved, request: Request,
  boundary: Parameters<typeof claimWorkspaceSystemSuiteBatch>[2], build: Parameters<typeof claimWorkspaceSystemSuiteBatch>[3]) {
  const workerSourceSha256 = readSystemWorkerSourceSha256(process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256);
  if (workerSourceSha256 !== approved.workerSourceSha256) return fail(409, "worker_source_approval_changed");
  const options = { ...optionsFor(request), workerSourceSha256 };
  let worker: ReturnType<typeof prepareSystemBatchWorker>;
  if (approved.draft.stopPolicy) {
    worker = prepareSystemBatchWorker(options);
  } else {
    const run = prepareSystemWorker(options);
    worker = async ([sample], accept) => { await accept(0, await run(sample)); };
  }
  const claims = await claimWorkspaceSystemSuiteBatch(scope, {
    executionId: approved.draft.executionId, approvalFingerprint: approved.approvalFingerprint,
  }, boundary, build);
  if (!claims.length) return;
  const pending = new Set(claims.keys());
  const settle = async (index: number, artifactJson: string | null) => {
    const { runId, claimToken } = claims[index];
    await settleWorkspaceSystemRun(scope, runId, claimToken, artifactJson === null ? { outcomeUnknown: true } : { artifactJson });
    pending.delete(index);
  };
  try {
    await worker(claims.map(claim => readSystemArtifactRequest(JSON.parse(claim.workerRequestJson))), settle);
  } catch {
    const remaining = await Promise.allSettled([...pending].map(index => settle(index, null)));
    const failed = remaining.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
}

async function archiveSuite(scope: SuiteScope, approved: Approved, includeSources: boolean) {
  const sources = new Map<string, Artifact>();
  let bytes = 0;
  const { view } = await progress(scope.workspaceId, approved, includeSources ? (artifact, raw) => {
    bytes += Buffer.byteLength(raw);
    if (bytes <= engineBytes) sources.set(artifact.fingerprint, artifact);
  } : undefined);
  if (view.status !== "ready" || (await getPlan(scope, approved.draft.executionId)).cancelled) return fail(409, "not_ready");
  if (bytes > engineBytes) return fail(413, "evidence_too_large");
  await requireWorkspaceSuiteRepeatability(scope, approved.draft, approved.plan);
  const harbor = approved.draft.harborDatasets;
  const aggregation = approved.draft.aggregation;
  let index = 0;
  const manifest = { suite_id: approved.plan.suite_id, agents: approved.plan.agents, policy: approved.plan.policy };
  const plan = { ...manifest, schema: aggregation ? "open-evals-system-suite-plan-v3" :
    harbor ? "open-evals-system-suite-plan-v2" : "open-evals-system-suite-plan-v1",
    ...(aggregation ? { aggregation } : {}),
    agents: manifest.agents.map(({ invocations_per_case, datasets, ...agent }) => ({
      ...agent,
      datasets: [
        ...datasets.map(dataset => ({ ...dataset, ...(harbor || aggregation ? { kind: "graph" } : {}),
          cases: dataset.cases.map(sample => ({ ...sample, artifact_fingerprint: view.cases[index++].fingerprint })) })),
        ...(harbor ?? []).filter(dataset => dataset.systemId === agent.id)
          .map(({ id, threshold, taskCount, planFingerprint, sourceFingerprint, taskIds }) => ({
            kind: "harbor", id, threshold, task_count: taskCount, plan_fingerprint: planFingerprint, source_fingerprint: sourceFingerprint,
            ...(taskIds ? { task_ids: taskIds } : {}),
          })),
      ],
    })) };
  return { arm: { plan, expectedPlanFingerprint: stableHash(plan, 64) }, sources: Object.fromEntries(sources),
    checkpointFingerprint: view.checkpointFingerprint };
}

function projectArchivedSuiteGraphs(archive: Awaited<ReturnType<typeof archiveSuite>>): SystemSuiteGraphEvidence {
  const graphs: SystemSuiteGraphEvidence["graphs"] = [];
  const bindings = new Map<string, Artifact>();
  for (const agent of archive.arm.plan.agents) {
    for (const dataset of agent.datasets) {
      if (!("cases" in dataset)) continue;
      for (const sample of dataset.cases) {
        const artifact = archive.sources[sample.artifact_fingerprint];
        if (!artifact) throw new Error("Missing saved system suite case");
        if (!bindings.has(agent.id)) bindings.set(agent.id, artifact);
        graphs.push(projectSystemSuiteGraph(artifact, dataset.id));
      }
    }
  }
  return { graphs, bindings };
}

export async function reportWorkspaceSystemSuite(auth: RouteAuthContext, executionId: string, request: Request) {
  const scope = scopeOf(auth);
  const approved = await getPlan(scope, executionId);
  const harbor = approved.draft.harborDatasets;
  let externalSources: Record<string, unknown> = {};
  if (harbor) {
    const evidence = readWorkspaceSuiteHarborReport(await readInstructionJson(request, parseJsonWithUniqueKeys, engineBytes),
      harbor.map(dataset => dataset.sourceFingerprint));
    if (evidence.expectedApprovalFingerprint !== approved.approvalFingerprint) return fail(409, "approval_conflict");
    externalSources = evidence.sources;
  }
  const archive = await archiveSuite(scope, approved, true);
  const { arm, sources } = archive;
  const run = prepareEvalWorkerRequest("/v1/system-suites/run", optionsFor(request), {
    prefix: "system_suite", requestBytes: SYSTEM_RELEASE_INPUT_BYTES, responseBytes: engineBytes, timeoutMs: SYSTEM_WORKER_HTTP_TIMEOUT_MS,
  });
  const raw = await run({ ...arm, sources: { ...externalSources, ...sources } });
  try {
    const record = parseJsonWithUniqueKeys(raw) as Record<string, unknown>;
    const { fingerprint, ...body } = record;
    const reportSchema = arm.plan.schema.replace("-plan-", "-run-");
    const engine = record.engine_suite as { aggregation_fingerprint?: unknown } | undefined;
    if (record.schema !== reportSchema || record.plan_fingerprint !== arm.expectedPlanFingerprint ||
        !isDeepStrictEqual(record.plan, arm.plan) || !sha(fingerprint) || fingerprint !== stableHash(body, 64) ||
        engine?.aggregation_fingerprint !== approved.aggregationFingerprint ||
        !isDeepStrictEqual(record.graphs, projectArchivedSuiteGraphs(archive).graphs)) throw new Error();
  } catch { return fail(502, "report_invalid"); }
  return new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

type ComparisonSelection = ReturnType<typeof readWorkspaceSuiteComparisonSelection>;

export async function prepareWorkspaceSuiteComparison(scope: SuiteScope, selection: ComparisonSelection,
  externalSources?: ReturnType<typeof readWorkspaceSuiteComparisonRequest>["sources"]) {
  const { baseline, candidate, maximumHarborRegressionRate, calibration, tokenLimits, costPolicy, latencyLimits } = selection;
  const before = await getPlan(scope, baseline.executionId);
  const after = await getPlan(scope, candidate.executionId);
  if (before.approvalFingerprint !== baseline.expectedApprovalFingerprint ||
      after.approvalFingerprint !== candidate.expectedApprovalFingerprint) return fail(409, "approval_conflict");
  if (before.aggregationFingerprint !== after.aggregationFingerprint) return fail(422, "comparison_aggregation_mismatch");
  async function prepare(approved: Approved, selected: ComparisonSelection["baseline"], externalSource: unknown) {
    const harbor = externalSources ? readWorkspaceSuiteHarborSources(externalSource,
      (approved.draft.harborDatasets ?? []).map(dataset => dataset.sourceFingerprint)) : {};
    const archive = await archiveSuite(scope, approved, Boolean(externalSources));
    if (archive.checkpointFingerprint !== selected.expectedCheckpointFingerprint) return fail(409, "checkpoint_conflict");
    return { archive, sources: { ...harbor, ...archive.sources } };
  }
  const left = await prepare(before, baseline, externalSources?.baseline);
  const right = await prepare(after, candidate, externalSources?.candidate);
  const schema = latencyLimits ? "open-evals-system-suite-comparison-plan-v5" : costPolicy ? "open-evals-system-suite-comparison-plan-v4" :
    tokenLimits ? "open-evals-system-suite-comparison-plan-v3" :
    calibration ? "open-evals-system-suite-comparison-plan-v2" : "open-evals-system-suite-comparison-plan-v1";
  return { plan: { schema, baseline: left.archive.arm, candidate: right.archive.arm, maximumHarborRegressionRate,
    ...(calibration ? { calibration } : {}), ...(tokenLimits ? { tokenLimits } : {}), ...(costPolicy ? { costPolicy } : {}),
    ...(latencyLimits ? { latencyLimits } : {}) },
    aggregationFingerprint: before.aggregationFingerprint,
    archives: { baseline: left.archive, candidate: right.archive },
    sources: { baseline: left.sources, candidate: right.sources } };
}

export async function planWorkspaceSystemSuiteComparison(auth: RouteAuthContext, request: Request) {
  const selection = readWorkspaceSuiteComparisonSelection(await readInstructionJson(request, parseJsonWithUniqueKeys, WORKSPACE_SUITE_PLAN_BYTES));
  const { plan, aggregationFingerprint } = await prepareWorkspaceSuiteComparison(scopeOf(auth), selection);
  const approve = prepareEvalWorkerRequest("/v1/system-suite-comparisons/plan", optionsFor(request), {
    prefix: "system_suite", requestBytes: WORKSPACE_SUITE_PLAN_BYTES, responseBytes: WORKSPACE_SUITE_PLAN_BYTES, timeoutMs: 20_000,
  });
  const raw = await approve(plan);
  const fingerprint = stableHash(plan, 64);
  try {
    const prepared = parseJsonWithUniqueKeys(raw) as { comparisonFingerprint: unknown; aggregationFingerprint?: unknown };
    if (prepared.comparisonFingerprint !== fingerprint || prepared.aggregationFingerprint !== aggregationFingerprint) throw new Error();
  } catch { return fail(502, "comparison_plan_invalid"); }
  return instructionJson({ plan, comparisonFingerprint: fingerprint, ...(aggregationFingerprint ? { aggregationFingerprint } : {}) });
}

export async function compareWorkspaceSystemSuites(auth: RouteAuthContext, request: Request) {
  const input = readWorkspaceSuiteComparisonRequest(await readInstructionJson(request, parseJsonWithUniqueKeys, SYSTEM_RELEASE_INPUT_BYTES));
  const { plan, sources, archives, aggregationFingerprint } = await prepareWorkspaceSuiteComparison(scopeOf(auth), input.selection, input.sources);
  if (stableHash(plan, 64) !== input.expectedComparisonFingerprint) return fail(409, "comparison_pin_mismatch");
  const compare = prepareEvalWorkerRequest("/v1/system-suite-comparisons/compare", optionsFor(request), {
    prefix: "system_suite", requestBytes: SYSTEM_RELEASE_INPUT_BYTES, responseBytes: engineBytes, timeoutMs: SYSTEM_WORKER_HTTP_TIMEOUT_MS,
  });
  const raw = await compare({ plan, sources, expectedComparisonFingerprint: input.expectedComparisonFingerprint,
    ...(input.calibration ? { calibration: input.calibration } : {}) });
  try {
    const record = parseJsonWithUniqueKeys(raw) as Record<string, unknown>;
    const { fingerprint, ...body } = record;
    const schema = plan.schema.replace("-plan-", "-");
    const report = record.report as { graphs?: unknown; reasons?: unknown[] } | undefined;
    const graphs = pairSystemSuiteGraphs(projectArchivedSuiteGraphs(archives.baseline), projectArchivedSuiteGraphs(archives.candidate));
    const reasons = report?.reasons;
    const matchingAggregation = ["baseline", "candidate"].every(side =>
      (record[side] as { aggregationFingerprint?: unknown } | undefined)?.aggregationFingerprint === aggregationFingerprint);
    if (record.schema !== schema || record.comparisonFingerprint !== input.expectedComparisonFingerprint ||
        !isDeepStrictEqual(record.plan, plan) || !sha(fingerprint) || fingerprint !== stableHash(body, 64) ||
        !matchingAggregation || !Array.isArray(reasons) || record.decision !== (reasons.length ? "fail" : "pass") ||
        !isDeepStrictEqual(report?.graphs, graphs) ||
        reasons.filter(reason => reason === requiredSystemSuiteGraphRegression).length !== (graphs.regressions.length ? 1 : 0)) {
      throw new Error();
    }
    if (plan.tokenLimits) {
      const expected = compareSystemSuiteTokenUsage(plan.tokenLimits, Object.values(archives.baseline.sources), Object.values(archives.candidate.sources));
      if (!isDeepStrictEqual(record.tokenUsage, expected)) throw new Error();
      const expectedReasons = systemSuiteTokenUsageReasons(expected);
      if (!isDeepStrictEqual(reasons.filter(reason => reason === "graph_token_usage_incomplete" || reason === "graph_token_regression_exceeded"), expectedReasons)) {
        throw new Error();
      }
    }
    if (plan.costPolicy) {
      const expected = compareSystemSuiteCost(plan.costPolicy, Object.values(archives.baseline.sources), Object.values(archives.candidate.sources));
      const costReasons = reasons.filter(reason => reason === "graph_cost_evidence_incomplete" || reason === "graph_cost_regression_exceeded");
      if (!isDeepStrictEqual(record.estimatedCost, expected) || !isDeepStrictEqual(costReasons, systemSuiteCostReasons(expected))) throw new Error();
    }
    if (plan.latencyLimits) {
      const expected = compareSystemSuiteLatency(plan.latencyLimits, Object.values(archives.baseline.sources), Object.values(archives.candidate.sources));
      const latencyReasons = reasons.filter(reason => reason === "graph_latency_evidence_incomplete" || reason === "graph_latency_regression_exceeded");
      if (!isDeepStrictEqual(record.latency, expected) || !isDeepStrictEqual(latencyReasons, systemSuiteLatencyReasons(expected))) throw new Error();
    }
  } catch { return fail(502, "comparison_report_invalid"); }
  return new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export async function inspectWorkspaceSystemSuiteCase(auth: RouteAuthContext, request: Request) {
  const parsed = readWorkspaceSuiteComparisonCaseRequest(await readInstructionJson(request, parseJsonWithUniqueKeys, SYSTEM_RELEASE_INPUT_BYTES));
  const { input, report, selection } = parsed;
  if (Buffer.byteLength(stableStringify(report.record)) > engineBytes) return fail(413, "comparison_too_large");
  const { plan, sources, archives } = await prepareWorkspaceSuiteComparison(scopeOf(auth), input.selection, input.sources);
  if (!isDeepStrictEqual(report.plan, plan) || report.record.schema !== plan.schema.replace("-plan-", "-")) {
    return fail(409, "case_comparison_pin_mismatch");
  }
  const inspect = prepareEvalWorkerRequest("/v1/system-suite-comparisons/case", optionsFor(request), {
    prefix: "system_suite", requestBytes: SYSTEM_RELEASE_INPUT_BYTES, responseBytes: engineBytes, timeoutMs: SYSTEM_WORKER_HTTP_TIMEOUT_MS,
  });
  const raw = await inspect({ comparison: { record: report.record, expectedComparisonFingerprint: input.expectedComparisonFingerprint,
    sources, ...(input.calibration ? { calibration: input.calibration } : {}) },
    expectedComparisonRecordFingerprint: report.fingerprint, case: selection });
  try {
    const evidence = readWorkspaceSuiteComparisonCaseEvidence(parseJsonWithUniqueKeys(raw), parsed);
    const compared = report.record.report as { harbor: { agent_id: string; dataset_id: string;
      cases: { taskId: string; baseline: boolean | null; candidate: boolean | null }[] }[] };
    const harborCase = selection.kind === "harbor" ? compared.harbor
      .find(dataset => dataset.agent_id === selection.systemId && dataset.dataset_id === selection.datasetId)
      ?.cases.find(item => item.taskId === selection.caseId) : undefined;
    for (const side of ["baseline", "candidate"] as const) {
      const archive = archives[side];
      const dataset = archive.arm.plan.agents.find(agent => agent.id === selection.systemId)
        ?.datasets.find(item => item.id === selection.datasetId);
      if (!dataset) throw new Error("Missing selected dataset");
      if (selection.kind === "graph") {
        const sample = "cases" in dataset && dataset.cases.find(item => item.case_id === selection.caseId);
        const artifact = sample && archive.sources[sample.artifact_fingerprint];
        if (!artifact || !isDeepStrictEqual(evidence[side], projectSystemSuiteGraphCase(artifact, archive.arm.expectedPlanFingerprint))) {
          throw new Error("Case evidence differs from the saved graph artifact");
        }
      } else if ("cases" in dataset || !harborCase || evidence[side].passed !== harborCase[side] ||
        evidence[side].harborPlanFingerprint !== dataset.plan_fingerprint || evidence[side].sourceFingerprint !== dataset.source_fingerprint ||
        (evidence[side].task as { id?: unknown } | null)?.id !== selection.caseId) {
        throw new Error("Case evidence differs from the pinned Harbor task");
      }
    }
    return instructionJson(evidence);
  } catch { return fail(502, "case_response_invalid"); }
}

export async function reviewWorkspaceSystemSuites(auth: RouteAuthContext, request: Request) {
  const supplied = await readInstructionJson(request, parseJsonWithUniqueKeys, SYSTEM_RELEASE_INPUT_BYTES);
  const { reviewId, input, report, disposition, rationale } = readWorkspaceSuiteReviewRequest(supplied);
  const scope = scopeOf(auth);
  const requestFingerprint = stableHash(supplied, 64);
  const existing = await getWorkspaceSuiteReview(scope, reviewId);
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) return fail(409, "review_storage_conflict");
    return instructionJson(existing.evidence);
  }
  if (Buffer.byteLength(stableStringify(report.record)) > engineBytes) return fail(413, "review_comparison_too_large");
  const { plan, sources } = await prepareWorkspaceSuiteComparison(scope, input.selection, input.sources);
  if (!isDeepStrictEqual(report.plan, plan) ||
      report.record.schema !== plan.schema.replace("-plan-", "-")) return fail(409, "review_comparison_pin_mismatch");
  const reviewer = { reviewerId: auth.user.id, disposition, rationale };
  const verify = prepareEvalWorkerRequest("/v1/system-suite-comparisons/review", optionsFor(request), {
    prefix: "system_suite", requestBytes: SYSTEM_RELEASE_INPUT_BYTES, responseBytes: 16 * 1024, timeoutMs: SYSTEM_WORKER_HTTP_TIMEOUT_MS,
  });
  const raw = await verify({
    comparison: { record: report.record, expectedComparisonFingerprint: input.expectedComparisonFingerprint, sources,
      ...(input.calibration ? { calibration: input.calibration } : {}) },
    expectedComparisonRecordFingerprint: report.fingerprint,
    review: reviewer,
  });
  let evidence;
  try {
    evidence = readWorkspaceSuiteReviewEvidence({ reviewId, comparison: report.record, review: parseJsonWithUniqueKeys(raw) });
    if (!isDeepStrictEqual(evidence.review.review, reviewer)) throw new Error();
  } catch { return fail(502, "review_response_invalid"); }
  const saved = await saveWorkspaceSuiteReview(scope, evidence, requestFingerprint);
  return instructionJson(saved.evidence, saved.created ? 201 : 200);
}

export async function loadWorkspaceSystemSuiteReview(auth: RouteAuthContext, reviewId: string) {
  const stored = await getWorkspaceSuiteReview(scopeOf(auth), reviewId);
  return stored ? instructionJson(stored.evidence) : fail(404, "review_not_found");
}

export const systemSuiteErrorResponse = (error: unknown) => registeredRunErrorResponse("system_suite", error);
