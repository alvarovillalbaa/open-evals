import { isDeepStrictEqual } from "node:util";
import {
  PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES, PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES, isMultiArmExperimentPlan, readMultiArmExperimentPlan,
  readPromptExperimentDesign, readPromptExperimentPlan, sealMultiArmExperimentCohort, sealPromptExperimentCohort,
  verifyMultiArmExperiment, verifyPromptExperiment, type MultiArmExperimentPlan, type MultiArmExperimentReport,
  type PromptExperimentPlan,
} from "../../../packages/core/src/prompt-experiment.mjs";
import { prepareImprovementContinuation, PROMPT_IMPROVEMENT_CONTINUATION_BYTES }
  from "../../../packages/core/src/prompt-improvement-continuation.mjs";
import { QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES, readQualifiedPromptExperimentLaunch,
  readQualifiedPromptExperimentProof, replayQualifiedPromptExperimentLaunch, verifyQualifiedPromptExperiment }
  from "../../../packages/core/src/qualified-prompt-experiment.mjs";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { parseWorkspaceJson } from "./workspace-file-command.ts";
import { isLoopbackWorkspace, readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const base = "/api/v1/prompt-experiments";
const reviewSchema = "open-evals-workspace-prompt-ab-review-v1";
const multiArmPrepareSchema = "open-evals-workspace-prompt-multi-arm-prepare-v1";
const multiArmReviewSchema = "open-evals-workspace-prompt-multi-arm-review-v1";
const schemaOf = (value: unknown) => (value as { schema?: unknown } | null)?.schema;
const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(value);
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const has = (value: unknown, key: string) => value !== null && typeof value === "object" && Object.hasOwn(value, key);
const invalid = () => new WorkspaceEvalCliError("invalid_response");

function exact<K extends string>(raw: unknown, keys: readonly K[]): Record<K, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== keys.length ||
      keys.some(key => !Object.hasOwn(raw, key))) throw invalid();
  return raw as Record<K, unknown>;
}

async function readInput(file: string, maximum: number, ordinaryMaximum = maximum) {
  try {
    const bytes = await readBytes(file, maximum);
    const parsed = parseWorkspaceJson(bytes);
    if (bytes.length > ordinaryMaximum && !has(parsed, "qualifiedLaunch")) throw invalid();
    return parsed;
  }
  catch { throw new WorkspaceEvalCliError("experiment_input_file_invalid"); }
}

export function promptExperimentHttp(endpoint: string, cookie?: string) {
  return async (path: string, body?: unknown, maximum = PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES) => {
    const deadline = AbortSignal.timeout(body === undefined ? 30_000 : 145_000);
    try {
      const response = await fetch(endpoint + path, {
        method: body === undefined ? "GET" : "POST", redirect: "error", cache: "no-store", signal: deadline,
        headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.status !== 200 && response.status !== 201) {
        await response.body?.cancel().catch(() => undefined);
        throw new WorkspaceEvalCliError("http_request_failed", response.status);
      }
      const bytes = await readWorkspaceResponse(response, maximum);
      try { return { status: response.status, value: parseWorkspaceJson(bytes) }; }
      catch { throw invalid(); }
    } catch (error) {
      if (error instanceof WorkspaceEvalCliError) throw error;
      throw new WorkspaceEvalCliError(deadline.aborted ? "experiment_request_timeout" : "request_failed");
    }
  };
}

type Http = ReturnType<typeof promptExperimentHttp>;

async function prepareQualifiedExperiment(request: Http, endpoint: string, input: unknown, out: string) {
  let draft;
  let expected;
  try {
    const saved = has(input, "studyExecutionId");
    const fields = exact(input, saved ? ["qualifiedLaunch", "studyExecutionId"] : ["qualifiedLaunch"]);
    if (saved && !isEngineRunId(fields.studyExecutionId)) throw invalid();
    const qualifiedLaunch = readQualifiedPromptExperimentProof(fields.qualifiedLaunch);
    draft = { qualifiedLaunch, ...(isEngineRunId(fields.studyExecutionId) ? { studyExecutionId: fields.studyExecutionId } : {}) };
    expected = await replayQualifiedPromptExperimentLaunch(qualifiedLaunch);
  } catch { throw new WorkspaceEvalCliError("experiment_input_file_invalid"); }
  const limit = QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES;
  const response = await request(base + "/prepare", draft, limit);
  const { plan, planFingerprint, qualifiedLaunch } = exact(response.value, ["plan", "planFingerprint", "qualifiedLaunch"]);
  if (response.status !== 200 || planFingerprint !== expected.plan.fingerprint || !isDeepStrictEqual(plan, expected.plan) ||
      !isDeepStrictEqual(qualifiedLaunch, expected.launch)) throw invalid();
  const review = { schema: reviewSchema, endpoint, ...draft, planFingerprint, plan };
  const bytes = Buffer.from(JSON.stringify(review) + "\n");
  if (bytes.length > limit) throw new WorkspaceEvalCliError("experiment_review_file_too_large");
  const artifactWrite = await writePrivateBytes(out, bytes);
  return { experimentId: expected.plan.design.id, planFingerprint, qualifiedLaunch: expected.launch, artifactWrite,
    ...(draft.studyExecutionId ? { studyExecutionId: draft.studyExecutionId } : {}) };
}

async function prepareExperiment(request: Http, endpoint: string, file: string, out: string) {
  const input = await readInput(file, QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES, PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES);
  if (has(input, "qualifiedLaunch")) return prepareQualifiedExperiment(request, endpoint, input, out);
  if (schemaOf(input) === multiArmPrepareSchema) {
    const studied = has(input, "studyExecutionId");
    const draft = exact(input, ["schema", "definitionId", "design", "controlArm", "arms", ...(studied ? ["studyExecutionId"] : [])]);
    if (studied && !isEngineRunId(draft.studyExecutionId)) throw new WorkspaceEvalCliError("experiment_input_file_invalid");
    const response = await request(base + "/prepare", draft);
    const { plan: raw, planFingerprint } = exact(response.value, ["plan", "planFingerprint"]);
    let plan;
    try {
      if (response.status !== 200 || !sha(planFingerprint)) throw invalid();
      plan = readMultiArmExperimentPlan(raw, planFingerprint);
      const arms = plan.arms.map(({ id, versionId, weightBps }) => ({ id, versionId, weightBps }));
      if (Boolean(plan.source) !== studied || plan.definitionId !== draft.definitionId || plan.controlArm !== draft.controlArm ||
          !isDeepStrictEqual(plan.design, draft.design) || !isDeepStrictEqual(arms, draft.arms)) throw invalid();
    } catch { throw invalid(); }
    const source = studied ? { studyExecutionId: draft.studyExecutionId } : {};
    const review = { schema: multiArmReviewSchema, endpoint, planFingerprint, plan, ...source };
    const artifactWrite = await writePrivateBytes(out, Buffer.from(JSON.stringify(review, null, 2) + "\n"));
    return { experimentId: plan.design.id, planFingerprint, artifactWrite, ...source };
  }
  let draft;
  try {
    const { studyExecutionId, definitionId, baselineVersionId, candidateVersionId, design } =
      exact(input, ["studyExecutionId", "definitionId", "baselineVersionId", "candidateVersionId", "design"]);
    if (!isEngineRunId(studyExecutionId) || !id(definitionId) || !id(baselineVersionId) || !id(candidateVersionId)) throw invalid();
    draft = { studyExecutionId, definitionId, baselineVersionId, candidateVersionId, design: readPromptExperimentDesign(design) };
  } catch { throw new WorkspaceEvalCliError("experiment_input_file_invalid"); }
  const response = await request(base + "/prepare", draft);
  const { plan: raw, planFingerprint } = exact(response.value, ["plan", "planFingerprint"]);
  let plan;
  try {
    if (response.status !== 200 || !sha(planFingerprint)) throw invalid();
    plan = readPromptExperimentPlan(raw, planFingerprint);
    if (!plan.source.study || plan.definitionId !== draft.definitionId || plan.baseline.versionId !== draft.baselineVersionId ||
        plan.candidate.versionId !== draft.candidateVersionId || !isDeepStrictEqual(plan.design, draft.design)) throw invalid();
  } catch { throw invalid(); }
  const review = { schema: reviewSchema, endpoint, studyExecutionId: draft.studyExecutionId, planFingerprint, plan };
  const artifactWrite = await writePrivateBytes(out, Buffer.from(JSON.stringify(review, null, 2) + "\n"));
  return { experimentId: plan.design.id, studyExecutionId: draft.studyExecutionId, planFingerprint, artifactWrite };
}

async function readExperimentReview(endpoint: string, file: string) {
  const input = await readInput(file, QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES, PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES);
  let draft;
  let expectedLaunch;
  try {
    if (schemaOf(input) === multiArmReviewSchema) {
      const studied = has(input, "studyExecutionId");
      const { endpoint: reviewedEndpoint, planFingerprint, plan, studyExecutionId } =
        exact(input, ["schema", "endpoint", "planFingerprint", "plan", ...(studied ? ["studyExecutionId"] : [])]);
      if (reviewedEndpoint !== endpoint) throw new WorkspaceEvalCliError("experiment_review_endpoint_mismatch");
      if (!sha(planFingerprint) || studied && !isEngineRunId(studyExecutionId)) throw invalid();
      const checked = readMultiArmExperimentPlan(plan, planFingerprint);
      if (Boolean(checked.source) !== studied) throw invalid();
      return { draft: { planFingerprint, plan: checked, ...(studied ? { studyExecutionId } : {}) }, expectedLaunch: undefined };
    }
    const qualified = has(input, "qualifiedLaunch");
    const saved = !qualified || has(input, "studyExecutionId");
    const fields = exact(input, ["schema", "endpoint", "planFingerprint", "plan",
      ...(saved ? ["studyExecutionId"] : []), ...(qualified ? ["qualifiedLaunch"] : [])]);
    const { schema, endpoint: reviewedEndpoint, studyExecutionId, planFingerprint, plan } = fields;
    if (reviewedEndpoint !== endpoint) throw new WorkspaceEvalCliError("experiment_review_endpoint_mismatch");
    if (schema !== reviewSchema || saved && !isEngineRunId(studyExecutionId) || !sha(planFingerprint)) throw invalid();
    const checked = readPromptExperimentPlan(plan, planFingerprint);
    if (!checked.source.study) throw invalid();
    const qualifiedLaunch = qualified ? readQualifiedPromptExperimentProof(fields.qualifiedLaunch) : undefined;
    if (qualifiedLaunch) {
      const replay = await replayQualifiedPromptExperimentLaunch(qualifiedLaunch);
      if (!isDeepStrictEqual(replay.plan, checked)) throw invalid();
      expectedLaunch = replay.launch;
    }
    draft = { planFingerprint, plan: checked, ...(qualifiedLaunch ? { qualifiedLaunch } : {}),
      ...(isEngineRunId(studyExecutionId) ? { studyExecutionId } : {}) };
  } catch (error) {
    if (error instanceof WorkspaceEvalCliError && error.code === "experiment_review_endpoint_mismatch") throw error;
    throw new WorkspaceEvalCliError("experiment_review_file_invalid");
  }
  return { draft, expectedLaunch };
}

async function enrollExperiment(request: Http, endpoint: string, file: string) {
  const { draft, expectedLaunch } = await readExperimentReview(endpoint, file);
  const response = await request(base, draft, expectedLaunch ? QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES : PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES);
  const receipt = exact(response.value, expectedLaunch ? ["plan", "replayed", "qualifiedLaunch"] : ["plan", "replayed"]);
  const { plan, replayed } = receipt;
  if (replayed !== (response.status === 200) || !isDeepStrictEqual(plan, draft.plan) ||
      !isDeepStrictEqual(receipt.qualifiedLaunch, expectedLaunch)) throw invalid();
  return { experimentId: draft.plan.design.id, planFingerprint: draft.planFingerprint, replayed,
    ...(expectedLaunch ? { qualifiedLaunch: expectedLaunch } : {}) };
}

function verifyWorkspaceExperimentReport(plan: PromptExperimentPlan | MultiArmExperimentPlan, raw: unknown) {
  if (!isDeepStrictEqual((raw as { cohort?: { plan?: unknown } } | null)?.cohort?.plan, plan)) throw invalid();
  if (isMultiArmExperimentPlan(plan)) {
    const report = raw as MultiArmExperimentReport;
    if (!sha(report.fingerprint)) throw invalid();
    const { fingerprint, decision, selectedArm } =
      verifyMultiArmExperiment({ report, planFingerprint: plan.fingerprint, reportFingerprint: report.fingerprint });
    return { reportFingerprint: fingerprint, decision, selectedArm };
  }
  const { fingerprint, decision } = verifyPromptExperiment(raw);
  return { reportFingerprint: fingerprint, decision };
}

async function finalizeExperiment(request: Http, endpoint: string, operation: "seal" | "analyze", file: string, out: string) {
  const { draft } = await readExperimentReview(endpoint, file);
  const { plan, planFingerprint } = draft;
  const qualifiedLaunch = "qualifiedLaunch" in draft ? draft.qualifiedLaunch : undefined;
  const experimentId = plan.design.id;
  const response = await request(base + "/" + encodeURIComponent(experimentId) + "/" + operation,
    { planFingerprint, ...(operation === "analyze" && qualifiedLaunch ? { qualifiedLaunch } : {}) });
  let result;
  try {
    if (response.status !== 200) throw invalid();
    if (operation === "seal") {
      const cohort = exact(response.value, ["schema", "plan", "sealedAt", "exposures", "fingerprint"]);
      if (typeof cohort.sealedAt !== "string" || !Array.isArray(cohort.exposures)) throw invalid();
      const evidence = { planFingerprint, sealedAt: cohort.sealedAt, exposures: cohort.exposures };
      const checked = isMultiArmExperimentPlan(plan)
        ? sealMultiArmExperimentCohort({ plan, ...evidence }) : sealPromptExperimentCohort({ plan, ...evidence });
      if (!isDeepStrictEqual(checked, cohort)) throw invalid();
      result = { cohortFingerprint: checked.fingerprint };
    } else {
      result = verifyWorkspaceExperimentReport(plan, response.value);
    }
  } catch { throw invalid(); }
  const artifactWrite = await writePrivateBytes(out, Buffer.from(JSON.stringify(response.value) + "\n"));
  return { experimentId, planFingerprint, ...result, artifactWrite };
}

async function experimentStatus(request: Http, experimentId: string) {
  const response = await request(base + "/" + encodeURIComponent(experimentId));
  const qualified = has(response.value, "qualifiedLaunch");
  const fields = exact(response.value, qualified ? ["status", "plan", "report", "qualifiedLaunch"] : ["status", "plan", "report"]);
  const { status, plan: raw, report } = fields;
  try {
    const pin = (raw as { fingerprint?: unknown } | null)?.fingerprint;
    if (response.status !== 200 || !sha(pin)) throw invalid();
    const plan = isMultiArmExperimentPlan(raw) ? readMultiArmExperimentPlan(raw, pin) : readPromptExperimentPlan(raw, pin);
    if (plan.design.id !== experimentId) throw invalid();
    const launchPin = (fields.qualifiedLaunch as { fingerprint?: unknown } | null)?.fingerprint;
    if (qualified && !sha(launchPin)) throw invalid();
    if (qualified && isMultiArmExperimentPlan(plan)) throw invalid();
    const launch = !isMultiArmExperimentPlan(plan) && qualified && sha(launchPin)
      ? readQualifiedPromptExperimentLaunch(fields.qualifiedLaunch, plan, launchPin) : undefined;
    const identity = { experimentId, status, planFingerprint: pin, ...(launch ? { qualifiedLaunch: launch } : {}) };
    if (status === "prompt_ab_scheduled" && report === null) return identity;
    if (status !== "prompt_ab_completed") throw invalid();
    return { ...identity, ...verifyWorkspaceExperimentReport(plan, report) };
  } catch { throw invalid(); }
}

async function exportQualifiedEvidence(request: Http, experimentId: string, file: string, out: string) {
  const limit = QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES;
  const input = await readInput(file, limit);
  let expected;
  try {
    expected = exact(input, ["preparation", "expectedLaunchFingerprint", "reportFingerprint"]);
    if (!sha(expected.expectedLaunchFingerprint) || !sha(expected.reportFingerprint)) throw invalid();
  } catch { throw new WorkspaceEvalCliError("experiment_input_file_invalid"); }
  const response = await request(base + "/" + encodeURIComponent(experimentId) + "/qualified-evidence", expected, limit);
  const { comparison: raw, verification } = exact(response.value, ["comparison", "verification"]);
  const comparison = exact(raw, ["record", "expected_record_fingerprint", "expected_plan_fingerprint", "preparation", "sources"]);
  let checked;
  try {
    const record = comparison.record as { cohort?: { plan?: { design?: { id?: string } } } } | null;
    if (response.status !== 200 || record?.cohort?.plan?.design?.id !== experimentId ||
        comparison.expected_record_fingerprint !== expected.reportFingerprint ||
        comparison.expected_plan_fingerprint !== expected.expectedLaunchFingerprint ||
        !isDeepStrictEqual(comparison.preparation, expected.preparation)) throw invalid();
    checked = await verifyQualifiedPromptExperiment({ preparation: comparison.preparation,
      expectedLaunchFingerprint: comparison.expected_plan_fingerprint, report: comparison.record,
      reportFingerprint: comparison.expected_record_fingerprint, sources: comparison.sources });
    if (!isDeepStrictEqual(checked, verification)) throw invalid();
  } catch { throw invalid(); }
  const artifactWrite = await writePrivateBytes(out, Buffer.from(JSON.stringify(comparison) + "\n"));
  return { experimentId, launchFingerprint: checked.launchFingerprint, reportFingerprint: checked.reportFingerprint,
    verificationFingerprint: checked.fingerprint, decision: checked.decision, artifactWrite };
}

async function continueExperiment(request: Http, experimentId: string, file: string, out: string) {
  const input = await readInput(file, PROMPT_IMPROVEMENT_CONTINUATION_BYTES);
  let draft;
  try {
    draft = exact(input, ["campaignId", "driverSha256", "plan", "history"]);
    if (!id(draft.campaignId) || !sha(draft.driverSha256) || !Array.isArray(draft.history) ||
        draft.history.length < 1 || draft.history.length > 8 ||
        (draft.history.at(-1) as { experimentId?: unknown } | null)?.experimentId !== experimentId) throw invalid();
  } catch { throw new WorkspaceEvalCliError("experiment_input_file_invalid"); }
  const response = await request(base + "/" + encodeURIComponent(experimentId) + "/continue", draft,
    PROMPT_IMPROVEMENT_CONTINUATION_BYTES + Buffer.byteLength(JSON.stringify(draft.plan)) + 64 * 1024);
  const { plan, reference, proof } = exact(response.value, ["plan", "reference", "proof"]);
  let checked;
  try {
    const replay = exact(proof, ["campaignId", "driverSha256", "plan", "history"]);
    if (response.status !== 200 || replay.campaignId !== draft.campaignId || replay.driverSha256 !== draft.driverSha256 ||
        !Array.isArray(replay.history) || replay.history.length !== draft.history.length) throw invalid();
    const replayInput = replay as Parameters<typeof prepareImprovementContinuation>[0];
    const replayDraft = replayInput.plan as { prompts: { baseline: string; ruleEdits: unknown } };
    const { baseline: _baseline, ...prompts } = replayDraft.prompts;
    if (!isDeepStrictEqual({ ...replayDraft, prompts }, draft.plan) ||
        !replayInput.history.every((round, index) => {
          const requested = (draft.history as Array<{ experimentId?: unknown; planFingerprint?: unknown;
            reportFingerprint?: unknown; qualifiedLaunch?: unknown }>)[index];
          return round.report?.cohort?.plan?.design?.id === requested?.experimentId && round.reportFingerprint === requested?.reportFingerprint &&
            ("planFingerprint" in round ? round.planFingerprint : undefined) === requested?.planFingerprint &&
            isDeepStrictEqual("qualifiedLaunch" in round ? round.qualifiedLaunch : undefined, requested?.qualifiedLaunch);
        })) throw invalid();
    checked = await prepareImprovementContinuation(replayInput);
    if (!isDeepStrictEqual(checked, { plan, reference })) throw invalid();
  } catch { throw invalid(); }
  const bytes = Buffer.from(JSON.stringify(proof));
  if (bytes.length > PROMPT_IMPROVEMENT_CONTINUATION_BYTES) throw invalid();
  const artifactWrite = await writePrivateBytes(out, bytes);
  return { experimentId, campaignId: checked.reference.campaignId, bindingFingerprint: checked.reference.bindingFingerprint, artifactWrite };
}

export async function runWorkspaceExperiment(command: string, options: {
  endpoint: string; sessionFile?: string; file?: string; out?: string; experimentId?: string;
}) {
  const { endpoint, sessionFile, file, out, experimentId } = options;
  if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw new WorkspaceEvalCliError("experiment_session_required");
  const request = promptExperimentHttp(endpoint, sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined);
  if (command === "experiment prepare" && file && out) return prepareExperiment(request, endpoint, file, out);
  if (command === "experiment enroll" && file) return enrollExperiment(request, endpoint, file);
  if (command === "experiment seal" && file && out) return finalizeExperiment(request, endpoint, "seal", file, out);
  if (command === "experiment analyze" && file && out) return finalizeExperiment(request, endpoint, "analyze", file, out);
  if (!id(experimentId)) throw new WorkspaceEvalCliError("experiment_identity_invalid");
  if (command === "experiment status") return experimentStatus(request, experimentId);
  if (command === "experiment qualified-evidence" && file && out) return exportQualifiedEvidence(request, experimentId, file, out);
  if (command === "experiment continue" && file && out) return continueExperiment(request, experimentId, file, out);
  throw new WorkspaceEvalCliError("unknown_command");
}
