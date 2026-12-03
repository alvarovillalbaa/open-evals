import { parseJsonWithUniqueKeys } from "@open-evals/core/strict-json";

const endpoint = "/api/v1/system-suites/comparisons";
const maxBytes = 24 * 1024 * 1024;
const sha = /^[a-f0-9]{64}$/;
export const reviewIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

type Verdict = boolean | null;
type JsonRecord = Record<string, unknown>;
type Selector = { kind: "graph" | "harbor"; systemId: string; datasetId: string; caseId: string };
export type PairedCase = { selection: Selector; baseline: Verdict; candidate: Verdict; attention: boolean };
export type Comparison = { record: JsonRecord; fingerprint: string; decision: "pass" | "fail"; cases: PairedCase[]; reasons: string[] };
export type Packet = { comparison: unknown; comparisonRecord: JsonRecord; expectedComparisonRecordFingerprint: string };
export type CaseEvidence = { fingerprint: string; baseline: JsonRecord; candidate: JsonRecord };
export type Disposition = "accept" | "reject" | "investigate";
export type ReviewReceipt = { reviewId: string; disposition: Disposition; rationale: string; fingerprint: string; comparison: Comparison };

export function record(value: unknown): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  return value as JsonRecord;
}

function identity(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value)) throw new Error("The comparison has an invalid case ID.");
  return value;
}

function verdict(value: unknown): Verdict {
  if (value !== null && typeof value !== "boolean") throw new Error("The comparison has an invalid case verdict.");
  return value;
}

export function caseKey(selection: Selector) {
  return JSON.stringify([selection.kind, selection.systemId, selection.datasetId, selection.caseId]);
}

export function readComparison(value: unknown, fingerprint: string): Comparison {
  const raw = record(value);
  const report = record(raw.report);
  const graphs = record(report.graphs);
  if (typeof raw.schema !== "string" || !/^open-evals-system-suite-comparison-v[1-5]$/.test(raw.schema) ||
      !sha.test(fingerprint) || raw.fingerprint !== fingerprint || (raw.decision !== "pass" && raw.decision !== "fail") ||
      !Array.isArray(graphs.cases) || !Array.isArray(report.harbor) || !Array.isArray(report.reasons) ||
      !report.reasons.every(reason => typeof reason === "string")) throw new Error("Choose a saved comparison report and its retained fingerprint.");
  const paired = (kind: Selector["kind"], system: unknown, dataset: unknown, id: unknown,
    before: unknown, after: unknown, checksChanged = false): PairedCase => {
    const baseline = verdict(before), candidate = verdict(after);
    return { selection: { kind, systemId: identity(system), datasetId: identity(dataset), caseId: identity(id) },
      baseline, candidate, attention: candidate !== true || baseline !== candidate || checksChanged };
  };
  const cases = [
    ...graphs.cases.map(item => {
      const { system_id, dataset_id, case_id, baseline_passed, candidate_passed, checks } = record(item);
      if (!Array.isArray(checks)) throw new Error("The comparison is missing its graph checks.");
      return paired("graph", system_id, dataset_id, case_id, baseline_passed, candidate_passed,
        checks.some(value => { const check = record(value); return check.baseline !== check.candidate; }));
    }),
    ...report.harbor.flatMap(value => {
      const dataset = record(value);
      if (!Array.isArray(dataset.cases)) throw new Error("The comparison is missing its Harbor tasks.");
      return dataset.cases.map(item => {
        const { taskId, baseline, candidate } = record(item);
        return paired("harbor", dataset.agent_id, dataset.dataset_id, taskId, baseline, candidate);
      });
    }),
  ];
  if (!cases.length || cases.length > 128 || new Set(cases.map(item => caseKey(item.selection))).size !== cases.length) {
    throw new Error("The comparison needs a valid set of paired cases.");
  }
  return { record: raw, fingerprint, decision: raw.decision, cases, reasons: report.reasons };
}

export async function readPacket(form: FormData) {
  const request = form.get("comparison");
  const report = form.get("report");
  const fingerprint = String(form.get("fingerprint") ?? "").trim();
  if (!(request instanceof File) || !(report instanceof File) || !request.size || !report.size) throw new Error("Choose both comparison files.");
  if (request.size + report.size > maxBytes) throw new Error("The comparison files exceed 24 MiB.");
  const [comparison, comparisonRecord] = await Promise.all([request, report].map(async file => {
    try { return parseJsonWithUniqueKeys(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())); }
    catch { throw new Error("Use UTF-8 JSON files with unique keys."); }
  }));
  const view = readComparison(comparisonRecord, fingerprint);
  return { view, packet: { comparison: record(comparison), comparisonRecord: view.record, expectedComparisonRecordFingerprint: fingerprint } };
}

async function call(path: string, value?: JsonRecord) {
  const body = value === undefined ? undefined : JSON.stringify(value);
  if (body && new TextEncoder().encode(body).byteLength > maxBytes) throw new Error("The review request exceeds 24 MiB.");
  const response = await fetch(endpoint + path, { method: body === undefined ? "GET" : "POST", body, cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(70_000), headers: body === undefined ? undefined : { "Content-Type": "application/json" } });
  if (response.ok) return record(parseJsonWithUniqueKeys(await response.text()));
  if (response.status === 401) throw new Error("Sign in again to continue the review.");
  if (response.status === 403) throw new Error("Your workspace role does not allow this action.");
  if (response.status === 404) throw new Error("The selected comparison or review is unavailable in this session.");
  if (response.status === 409 || response.status === 422) throw new Error("The saved evidence could not be verified against this request.");
  if (response.status === 413) throw new Error("The comparison exceeds the workspace size limit.");
  throw new Error("The review service is temporarily unavailable. Try again.");
}

export async function inspectCase(packet: Packet, selection: Selector): Promise<CaseEvidence> {
  const evidence = await call("/case", { ...packet, case: selection });
  const selected = record(evidence.case);
  if (evidence.schema !== "open-evals-system-suite-comparison-case-v1" || typeof evidence.fingerprint !== "string" ||
      !sha.test(evidence.fingerprint) || evidence.comparisonRecordFingerprint !== packet.expectedComparisonRecordFingerprint ||
      evidence.comparisonPlanFingerprint !== packet.comparisonRecord.comparisonFingerprint ||
      (Object.keys(selection) as (keyof Selector)[]).some(key => selected[key] !== selection[key])) {
    throw new Error("The server returned evidence for a different comparison or case.");
  }
  return { fingerprint: evidence.fingerprint, baseline: record(evidence.baseline), candidate: record(evidence.candidate) };
}

function readReceipt(raw: JsonRecord, reviewId: string, expectedFingerprint?: string): ReviewReceipt {
  const review = record(raw.review);
  const details = record(review.review);
  const { disposition, rationale } = details;
  if (raw.reviewId !== reviewId || review.schema !== "open-evals-system-suite-review-v1" || typeof review.fingerprint !== "string" ||
      !sha.test(review.fingerprint) || typeof review.comparisonRecordFingerprint !== "string" ||
      (expectedFingerprint !== undefined && review.comparisonRecordFingerprint !== expectedFingerprint) ||
      (disposition !== "accept" && disposition !== "reject" && disposition !== "investigate") || typeof rationale !== "string") {
    throw new Error("The returned review does not match the saved record.");
  }
  const comparison = readComparison(raw.comparison, review.comparisonRecordFingerprint);
  if (review.machineDecision !== comparison.decision) throw new Error("The returned review differs from the original decision.");
  return { reviewId, disposition, rationale, fingerprint: review.fingerprint, comparison };
}

export async function saveReview(packet: Packet, reviewId: string, disposition: Disposition, rationale: string) {
  const receipt = readReceipt(await call("/reviews", { ...packet, reviewId, disposition, rationale }), reviewId,
    packet.expectedComparisonRecordFingerprint);
  if (receipt.disposition !== disposition || receipt.rationale !== rationale) throw new Error("The returned review differs from the submitted decision.");
  return receipt;
}

export async function openReview(reviewId: string) {
  if (!reviewIdPattern.test(reviewId)) throw new Error("Enter a saved review ID.");
  return readReceipt(await call(`/reviews/${reviewId}`), reviewId);
}
