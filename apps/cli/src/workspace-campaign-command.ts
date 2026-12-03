import { isDeepStrictEqual } from "node:util";
import { stableHash } from "../../../packages/core/src/hash.ts";
import {
  readScenarioCampaignRequest, replayScenarioCampaignArtifact, SCENARIO_CAMPAIGN_ARTIFACT_BYTES,
} from "../../../packages/core/src/scenario-campaign-artifact.mjs";
import {
  sealScenarioCampaignComparison, SCENARIO_COMPARISON_PLAN_BYTES,
} from "../../../packages/core/src/scenario-campaign-comparison.mjs";
import { readScenarioStudyEmbeddingInputs, readScenarioStudyEmbeddingRequest, readWorkspaceScenarioStudyCollect, readWorkspaceScenarioStudyResult,
  SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES, SCENARIO_STUDY_PLAN_BYTES, SCENARIO_STUDY_RECORD_BYTES, SCENARIO_STUDY_RUN_BYTES }
  from "../../../packages/core/src/scenario-study.mjs";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const fileCommand = { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] } as const;
export const CAMPAIGN_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "campaign run": fileCommand,
  "campaign status": { flags: ["--run-id", "--session-file"], required: ["--run-id"] },
  "campaign export": { flags: ["--run-id", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--run-id", "--artifact-fingerprint", "--out"] },
  "campaign plan": fileCommand,
  "campaign compare": fileCommand,
  "campaign verify": { flags: ["--file", "--session-file"], required: ["--file"] },
  "campaign study-collect": fileCommand,
  "campaign study-embedding-inputs": fileCommand,
};

export const CAMPAIGN_HELP = [
  "campaign run --file approved-run.json --out archive.json",
  "campaign status --run-id ID",
  "campaign export --run-id ID --artifact-fingerprint SHA256 --out archive.json",
  "campaign plan --file comparison-draft.json --out approved-plan.json",
  "campaign compare --file comparison-request.json --out comparison.json",
  "campaign verify --file verification-request.json",
  "campaign study-collect --file approved-study.json --out study-record.json",
  "campaign study-embedding-inputs --file embedding-selection.json --out embedding-inputs.json",
];

const base = "/api/v1/scenario-campaign-runs";
const bad = (code: string) => new WorkspaceEvalCliError("campaign_" + code);
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("invalid_evidence");
  return value as Record<string, unknown>;
}

async function input(file: string, maximum: number) {
  const raw = await readBytes(file, maximum);
  try { return { raw, value: parseWorkspaceJson(raw) }; }
  catch { throw bad("input_invalid"); }
}

async function response<T>(raw: Buffer, validate: (value: unknown) => T | Promise<T>) {
  try { return await validate(parseWorkspaceJson(raw)); }
  catch { throw bad("response_invalid"); }
}

function state(raw: unknown, executionId: string, retry: boolean) {
  const value = object(raw);
  if (Object.keys(value).length !== 2 || value.executionId !== executionId ||
      (value.state !== "running" && (retry || value.state !== "outcome_unknown"))) throw bad("response_invalid");
  return { executionId, state: value.state };
}

function comparisonRecord(value: unknown) {
  const { fingerprint, ...body } = object(value);
  const { plan, planFingerprint } = sealScenarioCampaignComparison(body.plan);
  const schema = plan.schema.replace("-plan-", "-");
  if (Object.keys(body).length !== 5 || body.schema !== schema ||
      !Object.hasOwn(body, "report") || (body.decision !== "pass" && body.decision !== "fail") ||
      planFingerprint !== body.planFingerprint || !isSha(fingerprint) || stableHash(body, 64) !== fingerprint) {
    throw bad("invalid_evidence");
  }
  return { planFingerprint, fingerprint, decision: body.decision };
}

async function compareCampaigns(action: "plan" | "compare" | "verify", parsed: Parsed,
  request: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const max = action === "verify" ? SCENARIO_CAMPAIGN_ARTIFACT_BYTES : SCENARIO_COMPARISON_PLAN_BYTES;
  const draft = await input(flags.get("--file")!, max + 1024);
  const body = object(draft.value);
  const { baselineExecutionId, candidateExecutionId } = body;
  if (!isEngineRunId(baselineExecutionId) || !isEngineRunId(candidateExecutionId) ||
      baselineExecutionId === candidateExecutionId) throw bad("comparison_selection_invalid");
  const record = action === "verify" ? comparisonRecord(body.record) : undefined;
  const expected = action === "compare" ? sealScenarioCampaignComparison(body.plan).planFingerprint : record?.planFingerprint;
  if (action !== "plan" && body.expectedPlanFingerprint !== expected) throw bad("comparison_plan_pin_mismatch");

  const { raw } = await request(base + "/comparisons/" + action, [200], draft.raw);
  if (action === "plan") {
    const { baselineFingerprint, candidateFingerprint, planFingerprint } = await response(raw, value => {
      const reply = object(value);
      const { plan, planFingerprint } = sealScenarioCampaignComparison(reply.plan);
      const { baselineFingerprint, candidateFingerprint, ...reviewed } = plan;
      if (Object.keys(reply).length !== 2 || !isDeepStrictEqual(reviewed, body.plan) ||
          planFingerprint !== reply.planFingerprint) throw bad("response_invalid");
      return { baselineFingerprint, candidateFingerprint, planFingerprint };
    });
    return { exitCode: 0, value: { baselineExecutionId, candidateExecutionId, baselineFingerprint, candidateFingerprint,
      planFingerprint, artifactWrite: await writePrivateBytes(flags.get("--out")!, raw) } };
  }
  if (record) {
    return response(raw, value => {
      const reply = object(value);
      const { fingerprint, decision, planFingerprint } = record;
      if (reply.verified !== true || reply.planFingerprint !== planFingerprint || reply.fingerprint !== fingerprint ||
          reply.decision !== decision) throw bad("response_invalid");
      return { exitCode: 0, value: { verified: true, fingerprint, decision, planFingerprint } };
    });
  }
  const comparison = await response(raw, comparisonRecord);
  if (comparison.planFingerprint !== expected) throw bad("response_invalid");
  const { fingerprint, decision, planFingerprint } = comparison;
  return { exitCode: decision === "pass" ? 0 : 3, value: { fingerprint, decision, planFingerprint,
    artifactWrite: await writePrivateBytes(flags.get("--out")!, raw) } };
}

export async function runCampaignCommand(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile) throw bad("session_required");
  const action = parsed.command.slice("campaign ".length);
  const maximumResponse = action === "study-collect" ? SCENARIO_STUDY_RECORD_BYTES :
    action === "study-embedding-inputs" ? SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES : SCENARIO_CAMPAIGN_ARTIFACT_BYTES;
  const request = workspaceFileRequest(endpoint, await readWorkspaceSessionCookie(endpoint, sessionFile),
    maximumResponse, "campaign_request_timeout");
  if (action === "study-collect") {
    const draft = await input(parsed.values.get("--file")!, SCENARIO_STUDY_RUN_BYTES);
    let approved;
    try { approved = readWorkspaceScenarioStudyCollect(draft.value); }
    catch { throw bad("study_selection_invalid"); }
    const { raw } = await request(base + "/studies/collect", [200], draft.raw);
    const receipt = await response(raw, value => readWorkspaceScenarioStudyResult(value, approved));
    return { exitCode: receipt.decision === "pass" ? 0 : 3,
      value: { ...receipt, artifactWrite: await writePrivateBytes(parsed.values.get("--out")!, raw) } };
  }
  if (action === "study-embedding-inputs") {
    const draft = await input(parsed.values.get("--file")!, SCENARIO_STUDY_PLAN_BYTES);
    let approved;
    try { approved = readScenarioStudyEmbeddingRequest(draft.value); }
    catch { throw bad("study_embedding_selection_invalid"); }
    const { raw } = await request(base + "/studies/embedding-inputs", [200], draft.raw);
    const { fingerprint, planFingerprint, gates } = await response(raw, value => readScenarioStudyEmbeddingInputs(value, approved));
    return { exitCode: 0, value: { fingerprint, planFingerprint, captureCount: gates.length * 2,
      artifactWrite: await writePrivateBytes(parsed.values.get("--out")!, raw) } };
  }
  if (action === "plan" || action === "compare" || action === "verify") return compareCampaigns(action, parsed, request);

  const flags = parsed.values;
  const draft = action === "run" ? await input(flags.get("--file")!, 1024) : undefined;
  const submitted = draft && readScenarioCampaignRequest(draft.value);
  const executionId = submitted ? submitted.executionId : flags.get("--run-id");
  if (!isEngineRunId(executionId)) throw bad("run_identity_invalid");
  const exporting = action === "export";
  const expected = flags.get("--artifact-fingerprint");
  if (exporting && !isSha(expected)) throw bad("artifact_fingerprint_invalid");

  const { raw, status, headers } = draft ? await request(base, [200, 201, 202], draft.raw)
    : await request(base + "/" + executionId, [200]);
  if (status === 202 || (!draft && !headers.has("x-open-evals-run-id"))) {
    const pending = await response(raw, value => state(value, executionId, Boolean(draft)));
    if (exporting) throw bad("archive_not_completed");
    return { exitCode: 0, value: pending };
  }
  if (headers.get("x-open-evals-run-id") !== executionId ||
      (draft && headers.get("x-open-evals-replayed") !== String(status === 200))) throw bad("response_invalid");
  const archive = await response(raw, replayScenarioCampaignArtifact);
  if (archive.request.executionId !== executionId || (submitted && !isDeepStrictEqual(archive.request, submitted))) {
    throw bad("response_invalid");
  }
  const { fingerprint, summary, reference: { campaignId, bindingFingerprint } } = archive;
  if (exporting && fingerprint !== expected) throw bad("artifact_pin_mismatch");
  const out = flags.get("--out");
  return { exitCode: 0, value: { executionId, state: "completed", campaignId, bindingFingerprint, fingerprint, summary,
    ...(draft ? { replayed: status === 200 } : {}), ...(out ? { artifactWrite: await writePrivateBytes(out, raw) } : {}) } };
}

export function runCampaignCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "campaign", commands: CAMPAIGN_COMMANDS, help: CAMPAIGN_HELP, run: runCampaignCommand }, args, context);
}
