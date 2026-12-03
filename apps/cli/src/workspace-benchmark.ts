import { BENCHMARK_IMPORT_BYTES, BenchmarkImportError, parseJsonWithUniqueKeys, prepareBenchmarkImport, textHash } from "@open-evals/core";
import { readBytes, writePrivateBytes } from "./prompt-files";
import { isLoopbackWorkspace, readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-eval";

interface BenchmarkConnection {
  endpoint: string;
  apiKey?: string;
  sessionFile?: string;
  out: string;
}

interface BenchmarkOptions extends BenchmarkConnection {
  manifest: string;
  sourceFile: string;
}

const manifestKeys = ["family", "version", "sourceName", "license", "sourceSha256"] as const;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function importWorkspaceBenchmark(connection: BenchmarkOptions) {
  const { manifest, sourceFile, out } = connection;
  let body: string;
  let prepared: ReturnType<typeof prepareBenchmarkImport>;
  try {
    const raw = parseJsonWithUniqueKeys(decoder.decode(await readBytes(manifest, 4096)));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== manifestKeys.length ||
      !manifestKeys.every(key => Object.hasOwn(raw, key))) throw new Error();
    const payload = decoder.decode(await readBytes(sourceFile, BENCHMARK_IMPORT_BYTES));
    const request = { ...raw, payload };
    body = JSON.stringify(request);
    if (Buffer.byteLength(body) > BENCHMARK_IMPORT_BYTES) throw new BenchmarkImportError("benchmark_request_too_large");
    prepared = prepareBenchmarkImport(request);
  } catch (error) {
    throw new WorkspaceEvalCliError(error instanceof BenchmarkImportError ? error.message : "benchmark_files_invalid");
  }

  const response = await requestBenchmark(connection, "/api/v1/benchmarks/import", body);
  const receipt = await readImportReceipt(response, prepared);
  const artifactWrite = await writePrivateBytes(out, Buffer.from(JSON.stringify(receipt, null, 2) + "\n"));
  return { ...receipt, artifactWrite, replayed: response.status === 200 };
}

async function requestBenchmark({ endpoint, apiKey, sessionFile }: BenchmarkConnection, path: string, body?: string) {
  if (new URL(endpoint).protocol !== "https:" && !isLoopbackWorkspace(endpoint)) {
    throw new WorkspaceEvalCliError(body === undefined ? "benchmark_inputs_requires_https" : "benchmark_import_requires_https");
  }
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  const headers = { ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...(cookie ? { cookie } : apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  let response: Response;
  try {
    response = await fetch(endpoint + path, {
      method: body === undefined ? "GET" : "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000), headers, body,
    });
  } catch { throw new WorkspaceEvalCliError("request_failed"); }
  if (response.status !== 200 && (body === undefined || response.status !== 201)) {
    await response.body?.cancel().catch(() => undefined);
    throw new WorkspaceEvalCliError("http_request_failed", response.status);
  }
  return response;
}

function readInputPin(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
  const { schema, benchmarkVersionId, datasetVersionId, sourceSha256, fingerprint, rowCount } = raw as Record<string, unknown>;
  if (schema !== "open-evals-benchmark-import-v1" || typeof benchmarkVersionId !== "string" ||
    !/^benchmark_(?:gsm8k|bfcl)_[a-f0-9]{32}_[a-f0-9]{24}$/.test(benchmarkVersionId) ||
    datasetVersionId !== `dataset_${benchmarkVersionId}_v1` || typeof sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(sourceSha256) ||
    typeof fingerprint !== "string" || !/^[a-f0-9]{24}$/.test(fingerprint) ||
    typeof rowCount !== "number" || !Number.isSafeInteger(rowCount) || rowCount < 1 || rowCount > 100) throw new Error();
  return { benchmarkVersionId, datasetVersionId, sourceSha256, importFingerprint: fingerprint, rowCount };
}

export async function exportWorkspaceBenchmarkInputs(connection: BenchmarkConnection, receiptFile: string) {
  let pin;
  try { pin = readInputPin(parseJsonWithUniqueKeys(decoder.decode(await readBytes(receiptFile, 8192)))); }
  catch { throw new WorkspaceEvalCliError("benchmark_receipt_invalid"); }
  const { rowCount, ...identity } = pin;
  const response = await requestBenchmark(connection, `/api/v1/benchmarks/${pin.benchmarkVersionId}/inputs`);
  const source = { schema: "open-evals-benchmark-inputs-v1", ...identity };
  let rows;
  try {
    const raw = parseJsonWithUniqueKeys(decoder.decode(await readWorkspaceResponse(response, BENCHMARK_IMPORT_BYTES))) as Record<string, unknown> | null;
    if (!raw || Object.keys(raw).length !== Object.keys(source).length + 1 ||
      !Object.entries(source).every(([key, value]) => raw[key] === value) ||
      !Array.isArray(raw.rows) || raw.rows.length !== rowCount) throw new Error();
    rows = raw.rows.map(row => {
      if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 3 ||
        typeof row.rowId !== "string" || !/^row_[a-f0-9]{20}$/.test(row.rowId) ||
        typeof row.rowKey !== "string" || !row.rowKey || typeof row.input !== "string" ||
        row.rowId !== `row_${textHash(`${pin.datasetVersionId}:${row.rowKey}`, 20)}`) throw new Error();
      return { rowId: row.rowId, rowKey: row.rowKey, input: row.input };
    });
    if (new Set(rows.map(row => row.rowId)).size !== rowCount) throw new Error();
  } catch { throw new WorkspaceEvalCliError("invalid_response"); }
  const artifactWrite = await writePrivateBytes(connection.out, Buffer.from(JSON.stringify({ ...source, rows }, null, 2) + "\n"));
  return { ...identity, rowCount, artifactWrite };
}

async function readImportReceipt(response: Response, { result, source }: ReturnType<typeof prepareBenchmarkImport>) {
  try {
    const raw = parseJsonWithUniqueKeys(decoder.decode(await readWorkspaceResponse(response, 8192))) as {
      receipt?: Record<string, unknown>;
      replayed?: boolean;
    } | null;
    const expected = { schema: "open-evals-benchmark-import-v1", ...source, family: result.family,
      license: result.license, fingerprint: result.fingerprint, rowCount: result.datasetRows.length };
    const { benchmarkId, benchmarkVersionId, datasetId, datasetVersionId, evalSetVersionId } = raw?.receipt ?? {};
    if (!raw?.receipt || raw.replayed !== (response.status === 200) ||
      !Object.entries(expected).every(([key, value]) => raw.receipt?.[key] === value) ||
      typeof benchmarkId !== "string" || !new RegExp(`^benchmark_${result.family}_[a-f0-9]{32}$`).test(benchmarkId) ||
      benchmarkVersionId !== `${benchmarkId}_${textHash(source.version, 24)}` ||
      datasetId !== `dataset_${benchmarkVersionId}` || datasetVersionId !== `${datasetId}_v1` ||
      evalSetVersionId !== `eval_set_benchmark_${textHash(benchmarkVersionId, 32)}_v1`) throw new Error();
    return { ...expected, benchmarkId, benchmarkVersionId, datasetId, datasetVersionId, evalSetVersionId };
  } catch { throw new WorkspaceEvalCliError("invalid_response"); }
}
