import { isDeepStrictEqual } from "node:util";
import { stableHash } from "./hash.ts";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { readSystemCalibrationStage } from "./system-run.ts";
import { isEngineRunId, readWorkspaceExecutionRow, readWorkspaceReleaseSelections, WorkspaceEngineError } from "./workspace-engine-run.ts";

const DRAFT_SCHEMA = "workspace-gym-run-request-v1";
const PLAN_SCHEMA = "open-evals-gym-plan-v2";
const RECORD_SCHEMA = "open-evals-gym-episode-v2";
const PLAN_FIELDS = ["schema", "fixture", "agent", "task", "seed", "max_steps", "gate"];
const MAX_AGENT_TOKENS = 64 * 2 * (2 ** 32 - 1);
const RELEASE_PLAN_SCHEMA = "open-evals-gym-release-plan-v1";
const REWARD_RELEASE_PLAN_SCHEMA = "open-evals-gym-release-plan-v2";
const JUDGED_RELEASE_PLAN_SCHEMA = "open-evals-gym-release-plan-v3";
const CALIBRATED_RELEASE_PLAN_SCHEMA = "open-evals-gym-release-plan-v4";
const STAGED_RELEASE_PLAN_SCHEMA = "open-evals-gym-release-plan-v5";
const RELEASE_RECORD_SCHEMAS = {
  [RELEASE_PLAN_SCHEMA]: "open-evals-gym-release-comparison-v1",
  [REWARD_RELEASE_PLAN_SCHEMA]: "open-evals-gym-release-comparison-v2",
  [JUDGED_RELEASE_PLAN_SCHEMA]: "open-evals-gym-release-comparison-v3",
  [CALIBRATED_RELEASE_PLAN_SCHEMA]: "open-evals-gym-release-comparison-v4",
  [STAGED_RELEASE_PLAN_SCHEMA]: "open-evals-gym-release-comparison-v5",
} as const;
type GymReleasePlanSchema = keyof typeof RELEASE_RECORD_SCHEMAS;
const RELEASE_ARMS = ["baseline", "candidate"] as const;
const EPISODE_FIELDS = ["schema", "plan", "plan_fingerprint", "opening", "steps", "final_state", "end", "total_reward",
  "checks", "decision", "agent_failure", "total_agent_tokens", "engine_version", "fingerprint"];
const sha = /^[a-f0-9]{64}$/;
const label = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
export const WORKSPACE_GYM_PLAN_BYTES = 128_000;
export const WORKSPACE_GYM_RECORD_BYTES = 2_000_000;
export const WORKSPACE_GYM_RELEASE_BYTES = 24_000_000;
export const WORKSPACE_GYM_JUDGE_VIEW_BYTES = 32 * 1024;
export const WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES = 12 * 1024 * 1024 + WORKSPACE_GYM_JUDGE_VIEW_BYTES + 2048;
export const WORKSPACE_GYM_JUDGMENT_RESPONSE_BYTES = WORKSPACE_GYM_JUDGE_VIEW_BYTES + 1024;

interface WorkspaceGymDraft {
  schemaVersion: typeof DRAFT_SCHEMA;
  runId: string;
  datasetVersionId: string;
  rowId: string;
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function gymPlanFields(value: unknown, identityFields: string[] = []): value is Record<string, unknown> {
  const metered = Boolean(value && typeof value === "object" && Object.hasOwn(value, "stop_policy"));
  if (!fields(value, [...PLAN_FIELDS, ...identityFields, ...(metered ? ["stop_policy"] : [])]) ||
      value.schema !== PLAN_SCHEMA) return false;
  if (!metered) return true;
  const policy = value.stop_policy;
  return fields(policy, ["max_agent_tokens"]) && typeof policy.max_agent_tokens === "number" &&
    Number.isSafeInteger(policy.max_agent_tokens) && policy.max_agent_tokens >= 0 && policy.max_agent_tokens <= MAX_AGENT_TOKENS;
}

const sourceId = (value: unknown): value is string =>
  typeof value === "string" && Boolean(value.trim()) && !value.includes("\0") && Buffer.byteLength(value) <= 512;
const rowId = (value: unknown): value is string => typeof value === "string" && label.test(value);
const sha256 = (value: unknown): value is string => typeof value === "string" && sha.test(value);

export function readWorkspaceGymDraft(value: unknown): WorkspaceGymDraft {
  if (!fields(value, ["schemaVersion", "runId", "datasetVersionId", "rowId"]) || value.schemaVersion !== DRAFT_SCHEMA ||
      !isEngineRunId(value.runId) || !sourceId(value.datasetVersionId) || !rowId(value.rowId)) {
    throw new WorkspaceEngineError(422, "gym_request_invalid");
  }
  return { schemaVersion: DRAFT_SCHEMA, runId: value.runId, datasetVersionId: value.datasetVersionId, rowId: value.rowId };
}

export function requireWorkspaceGymGrant(raw: string | undefined, workspaceId: string, draft: WorkspaceGymDraft) {
  const invalid = () => new WorkspaceEngineError(503, "gym_grants_not_configured");
  let items: unknown;
  try { items = raw && Buffer.byteLength(raw) <= 64 * 1024 ? parseJsonWithUniqueKeys(raw) : undefined; }
  catch { throw invalid(); }
  if (!Array.isArray(items) || items.length > 128) throw invalid();
  let planSha256: string | undefined;
  for (const item of items) {
    if (!fields(item, ["workspaceId", "datasetVersionId", "rowId", "planSha256"]) || !sourceId(item.workspaceId) ||
        !sourceId(item.datasetVersionId) || !rowId(item.rowId) || !sha256(item.planSha256)) throw invalid();
    if (item.workspaceId === workspaceId && item.datasetVersionId === draft.datasetVersionId && item.rowId === draft.rowId) {
      if (planSha256) throw invalid();
      planSha256 = item.planSha256;
    }
  }
  if (!planSha256) throw new WorkspaceEngineError(403, "gym_plan_not_granted");
  return planSha256;
}

export function prepareWorkspaceGymPlan(workspaceId: string, draft: WorkspaceGymDraft, planSha256: string,
  snapshot: Parameters<typeof readWorkspaceExecutionRow>[1]) {
  const input = readWorkspaceExecutionRow(draft, snapshot, "gym");
  if (!gymPlanFields(input)) {
    throw new WorkspaceEngineError(422, "gym_dataset_plan_invalid");
  }
  if (stableHash(input, 64) !== planSha256) throw new WorkspaceEngineError(403, "gym_plan_pin_mismatch");
  const episodeId = "gym:" + stableHash([workspaceId, draft.datasetVersionId, draft.rowId, draft.runId], 64);
  const plan = { ...input, episode_id: episodeId, row_id: draft.rowId };
  if (Buffer.byteLength(JSON.stringify(plan)) > WORKSPACE_GYM_PLAN_BYTES) {
    throw new WorkspaceEngineError(413, "gym_plan_too_large");
  }
  return plan;
}

function readGymEpisodeRecord(raw: string) {
  try {
    const record = parseJsonWithUniqueKeys(raw);
    if (!fields(record, EPISODE_FIELDS) ||
      record.schema !== RECORD_SCHEMA || !sha256(record.plan_fingerprint) || !sha256(record.fingerprint) ||
      (record.decision !== "pass" && record.decision !== "fail" && record.decision !== "infrastructure_error")) {
      throw new Error("Unrelated gym episode");
    }
    return { plan: record.plan, planFingerprint: record.plan_fingerprint, fingerprint: record.fingerprint, decision: record.decision };
  } catch { throw new WorkspaceEngineError(502, "gym_response_invalid"); }
}

export function readGymWorkerRecord(raw: string, plan: unknown) {
  const record = readGymEpisodeRecord(raw);
  if (!isDeepStrictEqual(record.plan, plan)) throw new WorkspaceEngineError(502, "gym_response_invalid");
  return { fingerprint: record.fingerprint, decision: record.decision };
}

export function readWorkspaceGymEpisode(raw: string) {
  const { plan, ...record } = readGymEpisodeRecord(raw);
  if (!gymPlanFields(plan, ["episode_id", "row_id"]) || !rowId(plan.row_id) ||
      typeof plan.episode_id !== "string" || !/^gym:[a-f0-9]{64}$/.test(plan.episode_id)) {
    throw new WorkspaceEngineError(502, "gym_response_invalid");
  }
  return { ...record, rowId: plan.row_id };
}

export function checkGymWorkerReplay(raw: string, expected: ReturnType<typeof readGymWorkerRecord>) {
  try {
    const replay = parseJsonWithUniqueKeys(raw);
    if (!isDeepStrictEqual(replay, { verified: true, ...expected })) throw new Error("Gym replay differs");
  } catch { throw new WorkspaceEngineError(502, "gym_replay_invalid"); }
}

function readGymEvidenceView(view: unknown, invalid: WorkspaceEngineError) {
  if (!fields(view, ["schema", "start", "end", "selectors"]) || view.schema !== "open-evals-gym-evidence-view-v1" ||
      typeof view.start !== "number" || typeof view.end !== "number" || !Number.isSafeInteger(view.start) ||
      !Number.isSafeInteger(view.end) || view.start < 0 || view.end > 64 || view.end <= view.start || view.end - view.start > 16 ||
      !Array.isArray(view.selectors) || view.selectors.length < 1 || view.selectors.length > 12) throw invalid;
  const selectorIds = view.selectors.map(selector => {
    if (!fields(selector, ["id", "source", "path"]) || typeof selector.id !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(selector.id)) throw invalid;
    return selector.id;
  });
  if (new Set(selectorIds).size !== selectorIds.length) throw invalid;
  return { start: view.start, end: view.end, selectorIds };
}

export function readWorkspaceGymJudgmentSelection(value: unknown, verify: boolean) {
  const invalid = new WorkspaceEngineError(422, "gym_judgment_request_invalid");
  const proofFields = ["caseFingerprint", "artifactFingerprint", "bindingFingerprint", "artifact"];
  if (!fields(value, ["episodeFingerprint", "view", ...(verify ? proofFields : [])]) || !sha256(value.episodeFingerprint)) {
    throw invalid;
  }
  const source = { episodeFingerprint: value.episodeFingerprint, ...readGymEvidenceView(value.view, invalid) };
  if (!verify) return { ...source, proof: undefined };
  const { caseFingerprint, artifactFingerprint, bindingFingerprint, artifact } = value;
  if (!sha256(caseFingerprint) || !sha256(artifactFingerprint) || !sha256(bindingFingerprint) ||
      !artifact || typeof artifact !== "object" || Array.isArray(artifact)) throw invalid;
  return { ...source, proof: { caseFingerprint, artifactFingerprint, bindingFingerprint } };
}

export function checkGymJudgmentWorkerResponse(raw: string, selection: ReturnType<typeof readWorkspaceGymJudgmentSelection>) {
  const invalid = new WorkspaceEngineError(502, "gym_judgment_response_invalid");
  let record: unknown;
  try { record = parseJsonWithUniqueKeys(raw); }
  catch { throw invalid; }
  const common = ["schema", "scope", "episode_fingerprint", "view_fingerprint", "fingerprint"];
  const { proof } = selection;
  let summary: { caseId: string } | { verified: true; decision: "pass" | "fail" | "incomplete" };
  if (proof) {
    if (!fields(record, [...common, "verified", "case_fingerprint", "artifact_fingerprint", "binding_fingerprint", "decision", "checks"]) ||
        record.schema !== "open-evals-gym-judgment-verification-v1" || record.verified !== true ||
        record.case_fingerprint !== proof.caseFingerprint || record.artifact_fingerprint !== proof.artifactFingerprint ||
        record.binding_fingerprint !== proof.bindingFingerprint || !Array.isArray(record.checks) || !record.checks.length ||
        !record.checks.every(check => fields(check, ["id", "status"]) && rowId(check.id) &&
          (check.status === "passed" || check.status === "failed" || check.status === "unavailable"))) throw invalid;
    const decision = record.checks.some(check => check.status === "unavailable") ? "incomplete" :
      record.checks.some(check => check.status === "failed") ? "fail" : "pass";
    if (record.decision !== decision) throw invalid;
    summary = { verified: true, decision };
  } else {
    if (!fields(record, [...common, "case"]) || record.schema !== "open-evals-gym-judge-case-v1" ||
        !fields(record.case, ["caseId", "input"]) || typeof record.case.caseId !== "string" ||
        !/^gym-[a-f0-9]{64}$/.test(record.case.caseId) || !fields(record.case.input, ["turns"])) throw invalid;
    const { turns } = record.case.input;
    if (!Array.isArray(turns) || turns.length !== selection.end - selection.start ||
        !turns.every((turn, offset) => fields(turn, ["step", "evidence"]) && turn.step === selection.start + offset &&
          fields(turn.evidence, selection.selectorIds) && Object.values(turn.evidence).every(field =>
            field === null || typeof field === "string" || typeof field === "boolean" ||
            (typeof field === "number" && Number.isFinite(field))))) throw invalid;
    summary = { caseId: record.case.caseId };
  }
  if (record.scope !== "archived_evidence" || record.episode_fingerprint !== selection.episodeFingerprint ||
      !sha256(record.view_fingerprint) || !sha256(record.fingerprint)) throw invalid;
  return { ...summary, fingerprint: record.fingerprint, viewFingerprint: record.view_fingerprint };
}

function gymAgentPin(value: unknown): value is { id: string; fingerprint: string; provider: string; model: string } {
  return fields(value, ["id", "fingerprint", "provider", "model"]) && rowId(value.id) && sha256(value.fingerprint)
    && rowId(value.provider) && rowId(value.model);
}

const passRate = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 100;
const rewardDrop = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 128 * 10 ** 12;

function readRewardPolicy(value: unknown) {
  if (!fields(value, ["maximum_case_drop", "maximum_mean_drop"]) ||
      !rewardDrop(value.maximum_case_drop) || !rewardDrop(value.maximum_mean_drop)) {
    throw new WorkspaceEngineError(422, "gym_release_request_invalid");
  }
  return { maximum_case_drop: value.maximum_case_drop, maximum_mean_drop: value.maximum_mean_drop };
}

function readStagedCalibrationEntries(value: unknown, invalid: () => WorkspaceEngineError): [string, string][] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 32) throw invalid();
  const targets = new Set<string>();
  let hasStage = false;
  const entries = value.map(pin => {
    const staged = Boolean(pin && typeof pin === "object" && Object.hasOwn(pin, "stage"));
    if (!fields(pin, ["check_id", "qualification_fingerprint", ...(staged ? ["stage"] : [])]) ||
        !rowId(pin.check_id) || !sha256(pin.qualification_fingerprint)) throw invalid();
    let stage: ReturnType<typeof readSystemCalibrationStage> | undefined;
    if (staged) {
      try { stage = readSystemCalibrationStage(pin.stage); }
      catch { throw invalid(); }
      hasStage = true;
    }
    const target = JSON.stringify([pin.check_id, stage ?? null]);
    if (targets.has(target)) throw invalid();
    targets.add(target);
    return [pin.qualification_fingerprint, pin.qualification_fingerprint] as [string, string];
  });
  if (!hasStage) throw invalid();
  return entries;
}

export function readWorkspaceGymRelease(value: unknown) {
  const invalid = () => new WorkspaceEngineError(422, "gym_release_request_invalid");
  const judgmentSources = ["judgments", "judgmentRuns"].filter(key =>
    value && typeof value === "object" && Object.hasOwn(value, key));
  const hasCalibration = Boolean(value && typeof value === "object" && Object.hasOwn(value, "calibration"));
  if (!fields(value, ["schemaVersion", "plan", "runs", ...judgmentSources, ...(hasCalibration ? ["calibration"] : [])]) ||
      value.schemaVersion !== "workspace-gym-release-request-v1") {
    throw invalid();
  }
  const { plan } = value;
  const schema = plan && typeof plan === "object" && "schema" in plan ? plan.schema : undefined;
  const staged = schema === STAGED_RELEASE_PLAN_SCHEMA;
  const calibrated = schema === CALIBRATED_RELEASE_PLAN_SCHEMA || staged;
  const judged = schema === JUDGED_RELEASE_PLAN_SCHEMA || calibrated;
  const metered = schema === REWARD_RELEASE_PLAN_SCHEMA ||
    Boolean(judged && plan && typeof plan === "object" && Object.hasOwn(plan, "reward_policy"));
  if (!fields(plan, ["schema", "baseline_agent", "candidate_agent", "absolute_threshold", "maximum_regression", "cases",
      ...(metered ? ["reward_policy"] : []), ...(judged ? ["judgment_policy"] : []), ...(calibrated ? ["calibration"] : [])]) ||
      typeof schema !== "string" || !Object.hasOwn(RELEASE_RECORD_SCHEMAS, schema) ||
      judgmentSources.length !== (judged ? 1 : 0) || calibrated !== hasCalibration ||
      !gymAgentPin(plan.baseline_agent) || !gymAgentPin(plan.candidate_agent) ||
      plan.baseline_agent.fingerprint === plan.candidate_agent.fingerprint || !passRate(plan.absolute_threshold) ||
      !passRate(plan.maximum_regression) || !Array.isArray(plan.cases) || plan.cases.length < 1 || plan.cases.length > 32) {
    throw invalid();
  }
  const rewardPolicy = metered ? readRewardPolicy(plan.reward_policy) : undefined;
  const policy = plan.judgment_policy;
  const calibration = plan.calibration;
  if (judged) {
    if (!fields(policy, ["binding_fingerprint", "view"]) || !sha256(policy.binding_fingerprint)) throw invalid();
    readGymEvidenceView(policy.view, invalid());
  }
  if (calibrated) {
    if (!calibration || typeof calibration !== "object" || (!staged && Array.isArray(calibration))) throw invalid();
    const entries = staged ? readStagedCalibrationEntries(calibration, invalid) : Object.entries(calibration);
    if (entries.length < 1 || entries.length > 32 || !fields(value.calibration, entries.map(([key]) => key)) ||
        new Set(entries.map(([, pin]) => pin)).size !== entries.length) throw invalid();
    for (const [key, pin] of entries) {
      const proof = value.calibration[key];
      if (!rowId(key) || !sha256(pin) || !proof || typeof proof !== "object" || !("fingerprint" in proof) ||
          proof.fingerprint !== pin) throw invalid();
    }
  }
  const judgmentFields = RELEASE_ARMS.map(arm => `${arm}_judgment_fingerprint` as const);
  const cases = plan.cases.map(casePin => {
    if (!fields(casePin, ["row_id", "baseline_fingerprint", "candidate_fingerprint", ...(judged ? judgmentFields : [])]) ||
      !rowId(casePin.row_id) || !sha256(casePin.baseline_fingerprint) || !sha256(casePin.candidate_fingerprint) ||
      (judged && judgmentFields.some(key => !sha256(casePin[key])))) throw invalid();
    return casePin as Record<string, unknown> & {
      row_id: string; baseline_fingerprint: string; candidate_fingerprint: string;
    };
  });
  const caseIds = cases.map(item => item.row_id);
  if (new Set(caseIds).size !== cases.length) throw invalid();
  if (judgmentSources[0] === "judgments") {
    const { judgments } = value;
    if (!fields(judgments, [...RELEASE_ARMS])) throw invalid();
    for (const arm of RELEASE_ARMS) {
      const proofs = judgments[arm];
      if (!fields(proofs, caseIds)) throw invalid();
      for (const row of cases) {
        const proof = proofs[row.row_id];
        const pin = row[`${arm}_judgment_fingerprint`];
        if (!proof || typeof proof !== "object" || !("fingerprint" in proof) ||
            proof.fingerprint !== pin) throw invalid();
      }
    }
  }
  const runs = readWorkspaceReleaseSelections(value.runs, caseIds, "gym");
  const judgmentRuns = judgmentSources[0] === "judgmentRuns"
    ? readWorkspaceReleaseSelections(value.judgmentRuns, caseIds, "gym") : undefined;
  return { plan: {
    schema: schema as GymReleasePlanSchema, cases, baseline_agent: plan.baseline_agent, candidate_agent: plan.candidate_agent,
    absolute_threshold: plan.absolute_threshold || 0, maximum_regression: plan.maximum_regression || 0,
    ...(rewardPolicy ? { reward_policy: rewardPolicy } : {}),
    ...(judged ? { judgment_policy: policy } : {}),
    ...(calibrated ? { calibration } : {}),
  }, runs, judgmentRuns };
}

type GymReleasePlan = ReturnType<typeof readWorkspaceGymRelease>["plan"];
type GymReleaseArm = "baseline" | "candidate";

/** Keep numeric tokens from the original checked episode archives. */
export function encodeGymReleaseSources(sources: { baseline: string[]; candidate: string[] }) {
  return `{"baseline":[${sources.baseline.join(",")}],"candidate":[${sources.candidate.join(",")}]}`;
}

export function readGymReleaseEpisode(raw: string, casePin: GymReleasePlan["cases"][number], agent: unknown, arm: GymReleaseArm) {
  let episode: unknown;
  try { episode = parseJsonWithUniqueKeys(raw); }
  catch { throw new WorkspaceEngineError(409, "gym_release_episode_invalid"); }
  if (!fields(episode, EPISODE_FIELDS) || episode.schema !== RECORD_SCHEMA ||
      !gymPlanFields(episode.plan, ["episode_id", "row_id"]) || !sha256(episode.plan_fingerprint) ||
      episode.plan.row_id !== casePin.row_id || episode.fingerprint !== casePin[`${arm}_fingerprint`] ||
      !isDeepStrictEqual(episode.plan.agent, agent)) throw new WorkspaceEngineError(422, "gym_release_episode_pin_mismatch");
  if (episode.decision !== "pass" && episode.decision !== "fail") {
    throw new WorkspaceEngineError(409, "gym_release_episode_incomplete");
  }
  return raw;
}

export function readGymReleaseWorkerReport(raw: string, plan: GymReleasePlan) {
  try {
    const report = parseJsonWithUniqueKeys(raw);
    const schema = RELEASE_RECORD_SCHEMAS[plan.schema];
    if (!fields(report, ["schema", "plan", "plan_fingerprint", "decision", "report", "fingerprint"]) ||
        report.schema !== schema || !isDeepStrictEqual(report.plan, plan) ||
        !sha256(report.plan_fingerprint) || !sha256(report.fingerprint) ||
        (report.decision !== "pass" && report.decision !== "fail")) throw new Error("Unrelated gym release");
    return { plan_fingerprint: report.plan_fingerprint, fingerprint: report.fingerprint, decision: report.decision };
  } catch { throw new WorkspaceEngineError(502, "gym_release_response_invalid"); }
}

export function checkGymReleaseReplay(raw: string, expected: ReturnType<typeof readGymReleaseWorkerReport>) {
  try {
    if (!isDeepStrictEqual(parseJsonWithUniqueKeys(raw), { verified: true, ...expected })) throw new Error("Gym release replay differs");
  } catch { throw new WorkspaceEngineError(502, "gym_release_replay_invalid"); }
}
