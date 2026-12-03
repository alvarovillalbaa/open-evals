import { stableHash } from "../../../packages/core/src/hash.ts";
import { parseJsonWithUniqueKeys } from "../../../packages/core/src/strict-json.ts";
import { readSystemSuiteCalibrationSources, replaySystemArtifact, SYSTEM_RELEASE_INPUT_BYTES } from "../../../packages/core/src/system-run.ts";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import {
  readWorkspaceSuiteComparisonCaseEvidence, readWorkspaceSuiteComparisonCaseRequest,
  readWorkspaceSuiteComparisonRequest, readWorkspaceSuiteComparisonSelection,
  readWorkspaceSuiteCursor, readWorkspaceSuiteHarborSources, readWorkspaceSuiteReviewEvidence, readWorkspaceSuiteReviewRequest,
  readWorkspaceSystemSuiteDraft, WORKSPACE_SUITE_PLAN_BYTES,
} from "../../../packages/core/src/workspace-system-run.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";
import { workspaceFileRequest } from "./workspace-file-command.ts";

const base = "/api/v1/system-suites";
const reportBytes = 12 * 1024 * 1024;
const invalid = () => new WorkspaceEvalCliError("suite_response_invalid");
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const json = (bytes: Buffer) => parseJsonWithUniqueKeys(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));

type Options = { endpoint: string; sessionFile?: string; file?: string; sourceFile?: string;
  runId?: string; artifactFingerprint?: string; out?: string };
type Summary = { decision?: string } & Record<string, unknown>;
type Operation = { path: string; body?: string; maximum?: number; created?: boolean;
  check: (value: unknown, headers: Headers) => Summary };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function responseJson(raw: Buffer) {
  try { return json(raw); }
  catch { throw invalid(); }
}

async function input<T>(file: string | undefined, maximum: number, parse: (value: unknown) => T) {
  try {
    const raw = await readBytes(file!, maximum);
    return { value: parse(json(raw)), body: raw.toString("utf8") };
  } catch { throw new WorkspaceEvalCliError("suite_input_invalid"); }
}

function progress(value: unknown) {
  const raw = object(value);
  const { executionId, approvalFingerprint, checkpointFingerprint, aggregationFingerprint, workerSourceSha256,
    status, observedCases, totalCases } = raw;
  if (!isEngineRunId(executionId) || !sha(approvalFingerprint) || !sha(checkpointFingerprint) ||
      aggregationFingerprint !== undefined && !sha(aggregationFingerprint) ||
      workerSourceSha256 !== undefined && !sha(workerSourceSha256) ||
      typeof status !== "string" || !["pending", "running", "ready", "outcome_unknown", "stopped", "cancelling", "cancelled"].includes(status) ||
      !Array.isArray(raw.cases) || observedCases !== raw.cases.length || typeof totalCases !== "number" ||
      !Number.isSafeInteger(totalCases) || totalCases < raw.cases.length || totalCases > 128 ||
      status === "ready" && observedCases !== totalCases) throw invalid();
  const cases = raw.cases.map(sample => {
    const { fingerprint, runId } = object(sample);
    if (!sha(fingerprint) || !isEngineRunId(runId)) throw invalid();
    return { fingerprint, runId };
  });
  if (stableHash([approvalFingerprint, cases.map(item => item.fingerprint)], 64) !== checkpointFingerprint) throw invalid();
  return { executionId, approvalFingerprint, checkpointFingerprint, status, observedCases, totalCases, cases,
    aggregationFingerprint, workerSourceSha256, harborDatasets: raw.harborDatasets };
}

function checkProgress(value: unknown, executionId: string, previous?: ReturnType<typeof progress>) {
  const { cases, harborDatasets, ...view } = progress(value);
  if (view.executionId !== executionId || previous && (previous.approvalFingerprint !== view.approvalFingerprint ||
      previous.aggregationFingerprint !== view.aggregationFingerprint ||
      previous.workerSourceSha256 !== view.workerSourceSha256)) throw invalid();
  return view;
}

function sealedReport(value: unknown, choices: readonly string[]) {
  const { fingerprint, ...body } = object(value);
  const { decision } = body;
  if (!sha(fingerprint) || typeof decision !== "string" || !choices.includes(decision) ||
      stableHash(body, 64) !== fingerprint) throw invalid();
  return { fingerprint, decision, body };
}

function suiteReport(value: unknown, view: ReturnType<typeof progress>) {
  const { fingerprint, decision, body: report } = sealedReport(value, ["pass", "soft_fail", "hard_fail"]);
  const plan = object(report.plan);
  const engine = object(report.engine_suite);
  if (plan.suite_id !== view.executionId || report.plan_fingerprint !== stableHash(plan, 64) ||
      engine.aggregation_fingerprint !== view.aggregationFingerprint || !Array.isArray(plan.agents)) throw invalid();
  const cases = plan.agents.flatMap(agent => agent.datasets.flatMap((dataset: { cases?: { artifact_fingerprint: string }[] }) =>
    (dataset.cases ?? []).map(sample => sample.artifact_fingerprint)));
  if (cases.length !== view.cases.length || cases.some((pin, index) => pin !== view.cases[index].fingerprint)) throw invalid();
  return { executionId: view.executionId, fingerprint, decision, plan, expectedPlanFingerprint: report.plan_fingerprint };
}

function archivedReview(value: unknown, reviewId: string, request?: ReturnType<typeof readWorkspaceSuiteReviewRequest>) {
  const { review, reviewId: id } = readWorkspaceSuiteReviewEvidence(value);
  if (id !== reviewId || request && (review.comparisonRecordFingerprint !== request.report.fingerprint ||
      review.review.disposition !== request.disposition || review.review.rationale !== request.rationale)) throw invalid();
  return { reviewId: id, fingerprint: review.fingerprint, comparisonRecordFingerprint: review.comparisonRecordFingerprint,
    machineDecision: review.machineDecision, disposition: review.review.disposition, reviewerId: review.review.reviewerId };
}

function frontierSelection(raw: unknown) {
  const { schemaVersion, candidates: supplied, calibrationEvidence, ...rest } = object(raw);
  const candidates = Object.entries(object(supplied)).sort(([left], [right]) => left < right ? -1 : 1);
  if (schemaVersion !== "workspace-system-suite-frontier-selection-v1" ||
      !candidates.length || candidates.length > 5 ||
      candidates.some(([id]) => id === "baseline" || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) ||
      Object.hasOwn(rest, "candidate") || Object.hasOwn(rest, "maximumHarborRegressionRate")) throw invalid();
  const { baseline, candidate: _, maximumHarborRegressionRate: __, ...policy } = readWorkspaceSuiteComparisonSelection({
    ...rest, schemaVersion: "workspace-system-suite-comparison-selection-v5", candidate: candidates[0][1], maximumHarborRegressionRate: 0,
  });
  if (!policy.costPolicy || !policy.latencyLimits) throw invalid();
  const evidence = readSystemSuiteCalibrationSources(policy.calibration, calibrationEvidence);
  const ids = new Set([baseline.executionId]);
  return { baseline, policy, evidence, candidates: candidates.map(([id, raw]) => {
    const { executionId, ...cursor } = object(raw);
    if (!isEngineRunId(executionId) || ids.has(executionId)) throw invalid();
    ids.add(executionId);
    return [id, { executionId, ...readWorkspaceSuiteCursor(cursor) }] as const;
  }) };
}

async function runSuiteFrontier(options: Options, cookie: string) {
  const { value: request } = await input(options.file, SYSTEM_RELEASE_INPUT_BYTES, frontierSelection);
  const deadline = AbortSignal.timeout(150_000);
  const send = workspaceFileRequest(options.endpoint, cookie, reportBytes, "suite_request_timeout", deadline);
  const selections = [["baseline", request.baseline] as const, ...request.candidates];
  const ready = [];
  for (const [id, arm] of selections) {
    const { raw } = await send(base + "/" + arm.executionId, [200]);
    const view = progress(responseJson(raw));
    if (view.executionId !== arm.executionId || view.approvalFingerprint !== arm.expectedApprovalFingerprint ||
        view.checkpointFingerprint !== arm.expectedCheckpointFingerprint) throw new WorkspaceEvalCliError("suite_frontier_checkpoint_mismatch");
    if (view.status !== "ready") throw new WorkspaceEvalCliError("suite_not_ready");
    if (view.harborDatasets !== undefined && (!Array.isArray(view.harborDatasets) || view.harborDatasets.length)) {
      throw new WorkspaceEvalCliError("suite_frontier_graph_suites_required");
    }
    ready.push({ id, view });
  }
  const reports = new Map<string, ReturnType<typeof suiteReport>>();
  for (const { id, view } of ready) {
    const { raw } = await send(base + "/" + view.executionId + "/report", [200],
      JSON.stringify({ expectedApprovalFingerprint: view.approvalFingerprint, sources: {} }));
    reports.set(id, suiteReport(responseJson(raw), view));
  }
  const planArm = (id: string) => {
    const { plan, expectedPlanFingerprint } = reports.get(id)!;
    return { plan, expectedPlanFingerprint };
  };
  const draft = { schema: "open-evals-system-suite-frontier-plan-v1", baseline: planArm("baseline"),
    candidates: Object.fromEntries(request.candidates.map(([id]) => [id, planArm(id)])), ...request.policy };
  if (Buffer.byteLength(JSON.stringify(draft)) > WORKSPACE_SUITE_PLAN_BYTES) throw new WorkspaceEvalCliError("suite_input_invalid");
  const { executeSuiteFrontier } = await import("./system/suite-frontier.mjs");
  let sealed;
  try { sealed = await executeSuiteFrontier("plan", draft, { signal: deadline }); }
  catch { throw new WorkspaceEvalCliError("suite_frontier_plan_invalid"); }

  const calibration = request.policy.calibration ? { calibration: request.evidence ?? {} } : {};
  let bytes = Buffer.byteLength(JSON.stringify({ plan: sealed.plan, ...calibration }));
  const sources = new Map<string, Record<string, unknown>>();
  for (const { id, view } of ready) {
    const cases: Record<string, unknown> = {};
    for (const { runId, fingerprint } of view.cases) {
      const { raw, headers } = await send("/api/v1/system-runs/" + runId, [200]);
      bytes += raw.length + 72;
      if (bytes > SYSTEM_RELEASE_INPUT_BYTES) throw new WorkspaceEvalCliError("suite_frontier_sources_too_large");
      const artifact = object(responseJson(raw));
      if (headers.get("x-open-evals-run-id") !== runId || artifact.fingerprint !== fingerprint ||
          (view.workerSourceSha256 !== undefined &&
            object(artifact.runtime).sourceManifestSha256 !== view.workerSourceSha256)) throw invalid();
      cases[fingerprint] = artifact;
    }
    sources.set(id, cases);
  }
  const originals = { baseline: sources.get("baseline")!,
    candidates: Object.fromEntries(request.candidates.map(([id]) => [id, sources.get(id)!])) };
  let record;
  try {
    record = await executeSuiteFrontier("compare", {
      plan: sealed.plan, expectedPlanFingerprint: sealed.planFingerprint, sources: originals, ...calibration,
    }, { signal: deadline });
  } catch { throw new WorkspaceEvalCliError("suite_frontier_replay_failed"); }
  if (!("arms" in record) || record.arms.some(arm => reports.get(arm.id)?.fingerprint !== arm.suiteFingerprint)) throw invalid();
  const proof = Buffer.from(JSON.stringify({
    record, expectedPlanFingerprint: sealed.planFingerprint, expectedRecordFingerprint: record.fingerprint,
    sources: originals, ...calibration,
  }) + "\n");
  if (proof.length > SYSTEM_RELEASE_INPUT_BYTES) throw new WorkspaceEvalCliError("suite_frontier_sources_too_large");
  const artifactWrite = await writePrivateBytes(options.out!, proof);
  return { exitCode: record.decision === "candidate_on_frontier" ? 0 : 3, value: {
    decision: record.decision, frontier: record.frontier, planFingerprint: sealed.planFingerprint,
    fingerprint: record.fingerprint, artifactWrite,
  } };
}

async function prepare(command: string, options: Options): Promise<Operation> {
  const { file, runId, sourceFile, artifactFingerprint } = options;
  switch (command) {
    case "approve": {
      const { value: draft, body } = await input(file, WORKSPACE_SUITE_PLAN_BYTES, readWorkspaceSystemSuiteDraft);
      return { path: base, body, check(value) {
        const view = checkProgress(value, draft.executionId);
        if (Boolean(draft.aggregation) !== Boolean(view.aggregationFingerprint)) throw invalid();
        return view;
      } };
    }
    case "status":
    case "case": {
      if (!isEngineRunId(runId)) throw new WorkspaceEvalCliError("engine_run_identity_invalid");
      if (command === "status") return { path: base + "/" + runId, check: value => checkProgress(value, runId) };
      if (!sha(artifactFingerprint)) throw new WorkspaceEvalCliError("engine_artifact_fingerprint_invalid");
      return { path: "/api/v1/system-runs/" + runId, maximum: reportBytes, check(value, headers) {
        const artifact = replaySystemArtifact(value);
        if (headers.get("x-open-evals-run-id") !== runId || artifact.fingerprint !== artifactFingerprint) throw invalid();
        return { runId, artifactFingerprint };
      } };
    }
    case "step":
    case "cancel":
    case "report": {
      const { value: view } = await input(file, WORKSPACE_SUITE_PLAN_BYTES, progress);
      const path = base + "/" + view.executionId;
      const expectedApprovalFingerprint = view.approvalFingerprint;
      if (command === "step") return { path, body: JSON.stringify({ expectedApprovalFingerprint,
        expectedCheckpointFingerprint: view.checkpointFingerprint }), check: value => checkProgress(value, view.executionId, view) };
      if (command === "cancel") return { path: path + "/cancellation-requests", body: JSON.stringify({ expectedApprovalFingerprint }),
        check: value => checkProgress(value, view.executionId, view) };
      if (view.status !== "ready") throw new WorkspaceEvalCliError("suite_not_ready");
      const pins = Array.isArray(view.harborDatasets) ? view.harborDatasets.map(dataset => dataset?.sourceFingerprint) : [];
      if (pins.some(pin => !sha(pin)) || Boolean(pins.length) !== Boolean(sourceFile)) throw new WorkspaceEvalCliError("suite_sources_required");
      const sources = sourceFile ? (await input(sourceFile, reportBytes, value => readWorkspaceSuiteHarborSources(value, pins))).value : {};
      const body = JSON.stringify({ expectedApprovalFingerprint, sources });
      if (Buffer.byteLength(body) > reportBytes) throw new WorkspaceEvalCliError("suite_input_invalid");
      return { path: path + "/report", body, maximum: reportBytes, check(value) {
        const { executionId, fingerprint, decision } = suiteReport(value, view);
        return { executionId, fingerprint, decision };
      } };
    }
    case "compare-plan": {
      const { value: selected, body } = await input(file, WORKSPACE_SUITE_PLAN_BYTES, readWorkspaceSuiteComparisonSelection);
      return { path: base + "/comparisons/plan", body, check(value) {
        const { plan: raw, comparisonFingerprint, aggregationFingerprint } = object(value);
        const plan = object(raw);
        if (!sha(comparisonFingerprint) || stableHash(plan, 64) !== comparisonFingerprint ||
            aggregationFingerprint !== undefined && !sha(aggregationFingerprint)) throw invalid();
        for (const side of ["baseline", "candidate"] as const) {
          const arm = object(plan[side]);
          const archive = object(arm.plan);
          if (archive.suite_id !== selected[side].executionId || arm.expectedPlanFingerprint !== stableHash(archive, 64)) throw invalid();
        }
        return { comparisonFingerprint, aggregationFingerprint };
      } };
    }
    case "compare": {
      const { value: approved, body } = await input(file, SYSTEM_RELEASE_INPUT_BYTES, readWorkspaceSuiteComparisonRequest);
      return { path: base + "/comparisons/compare", body, maximum: reportBytes, check(value) {
        const { fingerprint, decision, body: report } = sealedReport(value, ["pass", "fail"]);
        if (report.comparisonFingerprint !== approved.expectedComparisonFingerprint ||
            stableHash(object(report.plan), 64) !== approved.expectedComparisonFingerprint) throw invalid();
        return { comparisonFingerprint: report.comparisonFingerprint, fingerprint, decision };
      } };
    }
    case "compare-case": {
      const { value: request, body } = await input(file, SYSTEM_RELEASE_INPUT_BYTES, readWorkspaceSuiteComparisonCaseRequest);
      return { path: base + "/comparisons/case", body, maximum: reportBytes, check(value) {
        const { comparisonRecordFingerprint, fingerprint, case: selection } = readWorkspaceSuiteComparisonCaseEvidence(value, request);
        return { comparisonRecordFingerprint, fingerprint, case: selection };
      } };
    }
    case "review": {
      const { value: request, body } = await input(file, SYSTEM_RELEASE_INPUT_BYTES, readWorkspaceSuiteReviewRequest);
      return { path: base + "/comparisons/reviews", body, maximum: reportBytes + 16 * 1024, created: true,
        check: value => archivedReview(value, request.reviewId, request) };
    }
    case "review-get": {
      if (!isEngineRunId(runId)) throw new WorkspaceEvalCliError("engine_run_identity_invalid");
      return { path: base + "/comparisons/reviews/" + runId, maximum: reportBytes + 16 * 1024,
        check: value => archivedReview(value, runId) };
    }
    default: throw new WorkspaceEvalCliError("unknown_command");
  }
}

export async function runWorkspaceSuite(command: string, options: Options) {
  const { endpoint, sessionFile, out } = options;
  if (!sessionFile) throw new WorkspaceEvalCliError("suite_session_required");
  const cookie = await readWorkspaceSessionCookie(endpoint, sessionFile);
  if (command === "frontier") return runSuiteFrontier(options, cookie);
  const { path, body, maximum, created, check } = await prepare(command, options);
  const signal = AbortSignal.timeout(130_000);
  let raw: Buffer;
  let headers: Headers;
  try {
    const response = await fetch(endpoint + path, {
      method: body === undefined ? "GET" : "POST", body, redirect: "error", cache: "no-store", signal,
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    });
    if (response.status !== 200 && !(created && response.status === 201)) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceEvalCliError("http_request_failed", response.status);
    }
    headers = response.headers;
    raw = await readWorkspaceResponse(response, maximum ?? WORKSPACE_SUITE_PLAN_BYTES);
  } catch (error) {
    if (error instanceof WorkspaceEvalCliError) throw error;
    throw new WorkspaceEvalCliError(signal.aborted ? "suite_request_timeout" : "request_failed");
  }
  let value: unknown;
  let summary: Summary;
  try {
    value = json(raw);
    summary = check(value, headers);
  } catch { throw invalid(); }
  const exitCode = summary.decision && summary.decision !== "pass" ? 3 : 0;
  if (!out) return { exitCode, value };
  return { exitCode, value: { ...summary, artifactWrite: await writePrivateBytes(out, raw) } };
}
