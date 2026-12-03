import { textHash } from "./hash.ts";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { WorkspaceEngineError } from "./workspace-engine-run.ts";

export const WORKSPACE_HARBOR_COMPARISON_BYTES = 24 * 1024 * 1024;
export const WORKSPACE_HARBOR_IMPORT_BYTES = 2 * WORKSPACE_HARBOR_COMPARISON_BYTES + 4096;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const isHarborSuiteId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const invalid = () => new WorkspaceEngineError(422, "harbor_comparison_evidence_invalid");

export type WorkspaceHarborComparison = {
  evidenceJson: string;
  artifactSha256: string;
  suiteId: string;
  planFingerprint: string;
  recordFingerprint: string;
  decision: "pass" | "fail";
};

export function readWorkspaceHarborComparison(evidenceJson: unknown) {
  if (typeof evidenceJson !== "string" || !evidenceJson.length ||
      Buffer.byteLength(evidenceJson) > WORKSPACE_HARBOR_COMPARISON_BYTES) throw invalid();
  let packet: unknown;
  try { packet = parseJsonWithUniqueKeys(evidenceJson); }
  catch { throw invalid(); }
  if (!fields(packet, ["record", "sources", "expected_plan_fingerprint", "expected_record_fingerprint"])) throw invalid();
  const { record, sources, expected_plan_fingerprint: planFingerprint, expected_record_fingerprint: recordFingerprint } = packet;
  if (!isSha(planFingerprint) || !isSha(recordFingerprint) || !isObject(record) ||
      record.schema !== "open-evals-harbor-comparison-v1" || record.fingerprint !== recordFingerprint ||
      record.comparisonFingerprint !== planFingerprint || (record.decision !== "pass" && record.decision !== "fail") ||
      !fields(sources, ["baseline", "candidate"]) || !fields(sources.baseline, ["plan", "sources"]) ||
      !fields(sources.candidate, ["plan", "sources"]) || !isObject(sources.baseline.plan) ||
      !isObject(sources.candidate.plan)) throw invalid();
  const { suite_id: suiteId } = sources.baseline.plan;
  if (!isHarborSuiteId(suiteId) || sources.candidate.plan.suite_id !== suiteId) throw invalid();
  const evidence: WorkspaceHarborComparison = {
    evidenceJson, artifactSha256: textHash(evidenceJson, 64), suiteId, planFingerprint, recordFingerprint, decision: record.decision,
  };
  return { evidence, verification: { record, sources, expectedComparisonFingerprint: planFingerprint } };
}
