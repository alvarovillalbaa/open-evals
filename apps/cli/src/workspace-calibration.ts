import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { ENGINE_PLAN_BYTES, ENGINE_RECORD_BYTES, isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import { readSystemCalibrationStage } from "../../../packages/core/src/system-run.ts";
import { readScenarioCalibrationStage } from "../../../packages/core/src/scenario-campaign-artifact.mjs";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { parseWorkspaceJson as json } from "./workspace-file-command.ts";
import { isLoopbackWorkspace, readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const manifestKeys = ["id", "group", "evidence_sha256", "source_sha256"] as const;
const sourcePlan = "open-evals-judge-calibration-plan-v2";
const sourceFit = "open-evals-judge-calibration-fit-v2";
const sourceQualification = "open-evals-judge-calibration-qualification-v2";
const referencePlan = "open-evals-reference-cohort-plan-v1";
const submissionBytes = 2 * ENGINE_RECORD_BYTES;
const maxRows = 1024;
const bad = (code = "calibration_input_invalid") => new WorkspaceEvalCliError(code);
const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(value);
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function object(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad(code);
  return value as Record<string, unknown>;
}

function exact(value: unknown, keys: readonly string[], code = "calibration_input_invalid") {
  const record = object(value, code);
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) throw bad(code);
  return record;
}

type Manifest = { id: string; group: string; evidence_sha256: string; source_sha256: string };
function manifest(value: unknown): Manifest {
  const { id: row, group, evidence_sha256, source_sha256 } = exact(value, manifestKeys, "calibration_response_invalid");
  if (!id(row) || !id(group) || !sha(evidence_sha256) || !sha(source_sha256)) throw bad("calibration_response_invalid");
  return { id: row, group, evidence_sha256, source_sha256 };
}

function cases(value: unknown, labeled: boolean) {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxRows) throw bad();
  return value.map(entry => {
    const { source, executionId, selection: raw, reviews } = exact(entry,
      ["source", "executionId", "selection", ...(labeled ? ["reviews"] : [])]);
    if ((source !== "system" && source !== "scenario") || !isEngineRunId(executionId) ||
        (labeled && (!Array.isArray(reviews) || reviews.length > 3))) throw bad();
    const input = object(raw, "calibration_input_invalid");
    const selector = source === "system" ? "checkId" : "runId";
    const modes = ["memberId", "policy", "stage", ...(source === "system" ? ["fallback", "cascade"] : [])]
      .filter(mode => Object.hasOwn(input, mode));
    const selection = exact(input, ["fingerprint", selector, "group", ...modes]);
    if (!sha(selection.fingerprint) || !id(selection[selector]) || !id(selection.group) || modes.length > 1 ||
        modes.some(mode => mode === "memberId" ? !id(selection[mode]) : mode !== "stage" && selection[mode] !== true)) throw bad();
    if (Object.hasOwn(selection, "stage")) {
      const readStage = source === "system" ? readSystemCalibrationStage : readScenarioCalibrationStage;
      try { readStage(selection.stage); } catch { throw bad(); }
    }
    return { path: `/api/v1/${source === "system" ? "system-runs" : "scenario-campaign-runs"}/${executionId}`,
      selection, group: selection.group, reviews };
  });
}

type Case = ReturnType<typeof cases>[number];
type Instrument = { provider: unknown; model: unknown; prompt_sha256: unknown };
type Labeled = Manifest & { instrument: unknown; prediction: unknown; reviews: unknown };
function transport(endpoint: string, cookie?: string) {
  return async (path: string, operation: "calibration-review" | "calibration-manifest-row" | "calibration-row", payload: unknown) => {
    const deadline = AbortSignal.timeout(30_000);
    try {
      const response = await fetch(endpoint + path + "/" + operation, {
        method: "POST", redirect: "error", cache: "no-store", signal: deadline,
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(payload),
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw new WorkspaceEvalCliError("http_request_failed", response.status);
      }
      const bytes = await readWorkspaceResponse(response, ENGINE_PLAN_BYTES + (operation === "calibration-review" ? 512 : 0));
      return json(bytes);
    } catch (error) {
      if (error instanceof WorkspaceEvalCliError) throw error;
      throw bad(deadline.aborted ? "calibration_request_timeout" : "calibration_request_failed");
    }
  };
}

type CalibrationRequest = ReturnType<typeof transport>;

async function reserve(request: CalibrationRequest, items: Case[]) {
  const rows = [];
  for (const { path, selection, group } of items) {
    const row = manifest(await request(path, "calibration-manifest-row", selection));
    if (group !== row.group) throw bad("calibration_response_invalid");
    rows.push(row);
  }
  return rows;
}

function byId(a: Manifest, b: Manifest) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

type Env = Readonly<Record<string, string | undefined>>;
type Operation = "fit" | "qualify" | "verify" | "reference-cohort-plan" | "reference-packet"
  | "reference-submissions" | "reference-adjudication-collect";

function nativeCalibration(operation: Operation, input: Buffer, env: Env) {
  const maximum = operation === "fit" || operation === "reference-cohort-plan" ? ENGINE_PLAN_BYTES
    : operation === "reference-submissions" || operation === "reference-adjudication-collect"
      ? submissionBytes : ENGINE_RECORD_BYTES;
  if (input.length > maximum) throw bad("calibration_input_too_large");
  const processResult = spawnSync(env.OPEN_EVALS_PYTHON ?? "python3", ["-P", "-B", "-m", "open_evals_engine", `calibration-${operation}`, "-"], {
    env: { PATH: env.PATH, PYTHONPATH: env.PYTHONPATH }, input, timeout: 30_000, maxBuffer: ENGINE_RECORD_BYTES + 1024,
  });
  const { status, stdout, error } = processResult;
  if (error || status === null) throw bad("calibration_engine_unavailable");
  if (status !== 0 && (status !== 3 || (operation !== "fit" && operation !== "qualify"))) throw bad("calibration_engine_rejected");
  try { return { status, bytes: stdout, artifact: object(json(stdout), "calibration_engine_response_invalid") }; }
  catch { throw bad("calibration_engine_response_invalid"); }
}

async function readFileJson(path: string, maximum = ENGINE_RECORD_BYTES) {
  try {
    const bytes = await readBytes(path, maximum);
    return { bytes, value: json(bytes) };
  } catch { throw bad("calibration_input_file_invalid"); }
}

async function readReviewIntake(path: string, env: Env) {
  const { bytes, value } = await readFileJson(path, submissionBytes);
  const operation = value && typeof value === "object" && Object.hasOwn(value, "primary")
    ? "reference-adjudication-collect" : "reference-submissions";
  return nativeCalibration(operation, bytes, env).artifact;
}

function referenceRows(plan: Record<string, unknown>) {
  if (!Array.isArray(plan.rows)) throw bad("calibration_reference_plan_invalid");
  return plan.rows.map(manifest).sort(byId);
}

async function prepareReview(command: "cohort" | "packet", draft: unknown, out: string, env: Env, request: CalibrationRequest) {
  if (command === "cohort") {
    const { cohort_id, agreement_tolerance, cases: selection } = exact(draft, ["cohort_id", "agreement_tolerance", "cases"]);
    if (!id(cohort_id) || typeof agreement_tolerance !== "number" || agreement_tolerance < 0 || agreement_tolerance > 1) throw bad();
    const rows = (await reserve(request, cases(selection, false))).sort(byId);
    const { bytes, artifact } = nativeCalibration("reference-cohort-plan",
      Buffer.from(JSON.stringify({ schema: referencePlan, cohort_id, agreement_tolerance, rows })), env);
    if (!sha(artifact.plan_fingerprint)) throw bad("calibration_engine_response_invalid");
    return { decision: "pass", planFingerprint: artifact.plan_fingerprint, caseCount: rows.length,
      artifactWrite: await writePrivateBytes(out, bytes) };
  }

  const { plan, plan_fingerprint, cases: selection } = exact(draft, ["plan", "plan_fingerprint", "cases"]);
  if (!sha(plan_fingerprint)) throw bad("calibration_reference_plan_invalid");
  const sealed = nativeCalibration("reference-cohort-plan", Buffer.from(JSON.stringify(plan)), env).artifact;
  if (sealed.plan_fingerprint !== plan_fingerprint || !isDeepStrictEqual(sealed.plan, plan)) throw bad("calibration_reference_plan_pin_mismatch");
  const expected = new Map(referenceRows(object(plan, "calibration_reference_plan_invalid")).map(row => [row.id, row]));
  const items = cases(selection, false);
  const requested = await reserve(request, items);
  if (new Set(requested.map(row => row.id)).size !== requested.length ||
      requested.some(row => !isDeepStrictEqual(row, expected.get(row.id)))) throw bad("calibration_reference_case_mismatch");

  const packet = { plan, plan_fingerprint, cases: [] as { id: string; evidence: unknown }[] };
  let size = Buffer.byteLength(JSON.stringify(packet));
  for (const [index, { path, selection }] of items.entries()) {
    const selector = Object.hasOwn(selection, "checkId") ? { checkId: selection.checkId } : { runId: selection.runId };
    const view = exact(await request(path, "calibration-review", { fingerprint: selection.fingerprint, ...selector }),
      ["schema", "id", "evidence_sha256", "evidence"], "calibration_response_invalid");
    const row = requested[index];
    if (view.schema !== "open-evals-calibration-review-view-v1" || view.id !== row.id ||
        view.evidence_sha256 !== row.evidence_sha256) throw bad("calibration_reference_view_mismatch");
    const reviewed = { id: row.id, evidence: view.evidence };
    size += Buffer.byteLength(JSON.stringify(reviewed)) + 1;
    if (size > ENGINE_RECORD_BYTES) throw bad("calibration_input_too_large");
    packet.cases.push(reviewed);
  }
  const { bytes, artifact } = nativeCalibration("reference-packet", Buffer.from(JSON.stringify(packet)), env);
  if (!sha(artifact.fingerprint) || artifact.plan_fingerprint !== plan_fingerprint) throw bad("calibration_engine_response_invalid");
  return { decision: "pass", planFingerprint: plan_fingerprint, fingerprint: artifact.fingerprint, caseCount: items.length,
    artifactWrite: await writePrivateBytes(out, bytes) };
}

function reviewedCases(selected: Case[], submitted: Record<string, unknown>, tolerance: unknown, rows: Manifest[]) {
  const plan = object(submitted.plan, "calibration_reference_plan_invalid");
  if (!isDeepStrictEqual([...rows].sort(byId), referenceRows(plan)) ||
      plan.agreement_tolerance !== tolerance) throw bad("calibration_reference_case_mismatch");
  const receipts = object(submitted.reviews, "calibration_response_invalid");
  return selected.map((item, index) => ({ ...item,
    reviews: Object.hasOwn(receipts, rows[index].id) ? receipts[rows[index].id] : [] }));
}

export type WorkspaceCalibrationOperation = "cohort" | "packet" | "fit" | "qualify";

export async function runWorkspaceCalibration(command: WorkspaceCalibrationOperation, options: {
  endpoint: string; sessionFile?: string; file: string; fitFile?: string; reviewSubmissions?: string; out: string; env: Env;
}) {
  const { endpoint, sessionFile, file, fitFile, reviewSubmissions, out, env } = options;
  if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw bad("calibration_session_required");
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  const { value } = await readFileJson(file);
  const request = transport(endpoint, cookie);
  if (command === "cohort" || command === "packet") return prepareReview(command, value, out, env, request);
  const submitted = reviewSubmissions ? await readReviewIntake(reviewSubmissions, env) : undefined;
  const draft = exact(value, command === "fit" ? ["instrument", "policy", "calibration", "holdout"] : ["fit_fingerprint", "holdout"]);
  const holdout = cases(draft.holdout, command === "qualify" && !submitted);
  const label = async (item: Case, instrument: Instrument, reserved?: Manifest) => {
    const value = await request(item.path, "calibration-row", { ...item.selection, reviews: item.reviews });
    const { instrument: actual, prediction, reviews, ...raw } = exact(value,
      [...manifestKeys, "instrument", "prediction", "reviews"], "calibration_response_invalid");
    const pins = manifest(raw);
    if (pins.group !== item.group || !isDeepStrictEqual(reviews, item.reviews)) throw bad("calibration_response_invalid");
    if (!isDeepStrictEqual(instrument, actual)) throw bad("calibration_instrument_mismatch");
    if (reserved && !isDeepStrictEqual(reserved, pins)) throw bad("calibration_holdout_mismatch");
    return { ...pins, instrument: actual, prediction, reviews } satisfies Labeled;
  };

  let input;
  if (command === "fit") {
    const instrument = exact(draft.instrument, ["provider", "model", "prompt_sha256"]) as Instrument;
    if (!id(instrument.provider) || !id(instrument.model) || !sha(instrument.prompt_sha256)) throw bad();
    const selected = cases(draft.calibration, !submitted);
    const holdoutManifest = (await reserve(request, holdout)).sort(byId);
    const fitReservations = submitted ? await reserve(request, selected) : [];
    const fitCases = submitted ? reviewedCases(selected, submitted,
      object(draft.policy, "calibration_input_invalid").agreement_tolerance, fitReservations) : selected;
    const rows = [];
    for (const [index, item] of fitCases.entries()) rows.push(await label(item, instrument, fitReservations[index]));
    input = { schema: sourcePlan, instrument, policy: draft.policy, calibration_rows: rows.sort(byId), holdout_manifest: holdoutManifest };
  } else {
    if (!fitFile || !sha(draft.fit_fingerprint)) throw bad();
    const { bytes, value } = await readFileJson(fitFile);
    const fit = object(value, "calibration_fit_invalid");
    if (fit.schema !== sourceFit || fit.fingerprint !== draft.fit_fingerprint || fit.decision !== "pass") throw bad("calibration_fit_invalid");
    const replay = nativeCalibration("verify", bytes, env).artifact;
    if (!isDeepStrictEqual(replay, { verified: true, fingerprint: draft.fit_fingerprint, decision: "pass" })) throw bad("calibration_fit_invalid");
    const plan = object(fit.plan, "calibration_fit_invalid");
    const expected = (plan.holdout_manifest as unknown[]).map(manifest).sort(byId);
    const reserved = await reserve(request, holdout);
    if (!isDeepStrictEqual([...reserved].sort(byId), expected)) throw bad("calibration_holdout_mismatch");
    const rows = [];
    const selected = submitted ? reviewedCases(holdout, submitted,
      object(plan.policy, "calibration_fit_invalid").agreement_tolerance, reserved) : holdout;
    for (const [index, item] of selected.entries()) rows.push(await label(item, plan.instrument as Instrument, reserved[index]));
    input = { fit, fit_fingerprint: draft.fit_fingerprint, holdout_rows: rows.sort(byId) };
  }
  const { artifact, status, bytes } = nativeCalibration(command, Buffer.from(JSON.stringify(input)), env);
  const { schema, fingerprint, decision } = artifact;
  if (schema !== (command === "fit" ? sourceFit : sourceQualification) || !sha(fingerprint) ||
      (decision !== "pass" && decision !== "fail" && decision !== "inconclusive") || (status === 0) !== (decision === "pass")) {
    throw bad("calibration_engine_response_invalid");
  }
  return { decision, fingerprint, artifactWrite: await writePrivateBytes(out, bytes) };
}
