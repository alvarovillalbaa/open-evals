import {
  checkGymReleaseReplay, checkGymWorkerReplay, encodeGymReleaseSources, readGymReleaseWorkerReport, readGymWorkerRecord,
  checkGymJudgmentWorkerResponse, WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES, WORKSPACE_GYM_JUDGMENT_RESPONSE_BYTES,
  WORKSPACE_GYM_JUDGE_VIEW_BYTES,
  parseJsonWithUniqueKeys, WORKSPACE_GYM_PLAN_BYTES, WORKSPACE_GYM_RECORD_BYTES, WORKSPACE_GYM_RELEASE_BYTES, WorkspaceEngineError,
  type WorkspaceGymStudyEvidence,
  type readWorkspaceGymJudgmentSelection,
} from "@open-evals/core";
import { prepareEvalWorkerRequest, type EngineWorkerOptions } from "./engine-worker";
import { isDeepStrictEqual } from "node:util";

export async function verifyGymStudyWorker(evidence: WorkspaceGymStudyEvidence, options: EngineWorkerOptions) {
  const request = prepareEvalWorkerRequest("/v1/gym/studies/verify", options, {
    prefix: "gym_study", requestBytes: WORKSPACE_GYM_RELEASE_BYTES, responseBytes: 2048, timeoutMs: 123_000,
  }, (raw: string) => raw);
  const raw = await request(evidence.evidenceJson);
  try {
    if (isDeepStrictEqual(parseJsonWithUniqueKeys(raw), {
      verified: true, plan_fingerprint: evidence.planFingerprint,
      fingerprint: evidence.recordFingerprint, decision: evidence.decision,
    })) return;
  } catch { /* A malformed worker response is not a verification. */ }
  throw new WorkspaceEngineError(502, "gym_study_replay_invalid");
}

export function prepareGymWorker(options: EngineWorkerOptions) {
  const run = prepareEvalWorkerRequest("/v1/gym/agent-episodes", options, {
    prefix: "gym", requestBytes: WORKSPACE_GYM_PLAN_BYTES, responseBytes: WORKSPACE_GYM_RECORD_BYTES, timeoutMs: 123_000,
  });
  const verify = prepareEvalWorkerRequest("/v1/gym/episodes/verify", options, {
    prefix: "gym", requestBytes: WORKSPACE_GYM_RECORD_BYTES, responseBytes: 2048, timeoutMs: 18_000,
  }, (raw: string) => raw);
  return async (plan: unknown) => {
    const raw = await run(plan);
    const expected = readGymWorkerRecord(raw, plan);
    // Preserve numeric wire types such as reward 1.0 during Python replay.
    checkGymWorkerReplay(await verify(raw), expected);
    return raw;
  };
}

export async function resolveGymJudgmentWorker(
  projection: { record: string; view: string; artifact?: string },
  selection: ReturnType<typeof readWorkspaceGymJudgmentSelection>, options: EngineWorkerOptions,
) {
  const { proof, episodeFingerprint } = selection;
  const source = `{"record":${projection.record},"view":${projection.view},"expected_fingerprint":${JSON.stringify(episodeFingerprint)}}`;
  const path = proof ? "/v1/gym/episodes/judgment/verify" : "/v1/gym/episodes/judge-case";
  const request = prepareEvalWorkerRequest(path, options, {
    prefix: "gym_judgment", requestBytes: WORKSPACE_GYM_RECORD_BYTES + 1024 +
      (proof ? WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES : WORKSPACE_GYM_JUDGE_VIEW_BYTES),
    responseBytes: WORKSPACE_GYM_JUDGMENT_RESPONSE_BYTES, timeoutMs: proof ? 123_000 : 20_000,
  }, (text: string) => text);
  // Preserve the original episode's number types and the archived graph's wire order.
  const raw = await request(proof ? `{"projection":${source},"artifact":${projection.artifact},` +
    `"expected_case_fingerprint":${JSON.stringify(proof.caseFingerprint)},` +
    `"expected_artifact_fingerprint":${JSON.stringify(proof.artifactFingerprint)},` +
    `"expected_binding_fingerprint":${JSON.stringify(proof.bindingFingerprint)}}` : source);
  checkGymJudgmentWorkerResponse(raw, selection);
  return raw;
}

export async function compareGymWorker(plan: Parameters<typeof readGymReleaseWorkerReport>[1],
  sources: { baseline: string[]; candidate: string[] }, options: EngineWorkerOptions,
  { judgments, calibration }: { judgments?: string; calibration?: string } = {}) {
  const profile = { prefix: "gym_release", requestBytes: WORKSPACE_GYM_RELEASE_BYTES,
    responseBytes: WORKSPACE_GYM_PLAN_BYTES, timeoutMs: 123_000 };
  const rawBody = (raw: string) => raw;
  const compare = prepareEvalWorkerRequest("/v1/gym/releases/compare", options, profile, rawBody);
  const verify = prepareEvalWorkerRequest("/v1/gym/releases/verify", options, { ...profile, responseBytes: 2048 }, rawBody);
  // The worker distinguishes integral and floating JSON tokens during episode replay.
  const sourceJson = encodeGymReleaseSources(sources);
  const evidence = `"sources":${sourceJson}` +
    (judgments === undefined ? "" : `,"judgments":${judgments}`) +
    (calibration === undefined ? "" : `,"calibration":${calibration}`);
  const raw = await compare(`{"plan":${JSON.stringify(plan)},${evidence}}`);
  const expected = readGymReleaseWorkerReport(raw, plan);
  const replayRequest = `{"record":${raw},${evidence},"expected_plan_fingerprint":${JSON.stringify(expected.plan_fingerprint)}}`;
  let replay: string;
  try { replay = await verify(replayRequest); }
  catch (error) {
    if (error instanceof WorkspaceEngineError && error.status === 422) throw new WorkspaceEngineError(502, "gym_release_replay_invalid");
    throw error;
  }
  checkGymReleaseReplay(replay, expected);
  return raw;
}
