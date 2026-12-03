import { BENCHMARK_IMPORT_BYTES, BenchmarkImportError, parseJsonWithUniqueKeys, prepareBenchmarkImport } from "@open-evals/core";
import { isDatabaseUnavailable, persistBenchmarkImport } from "@open-evals/db";
import { requireRouteAuth } from "@/lib/auth";
import { instructionErrorResponse, instructionJson, readInstructionJson } from "@/lib/instruction-request";

export async function POST(request: Request) {
  try {
    const auth = await requireRouteAuth("editor", "evals:write");
    const { source, result } = prepareBenchmarkImport(
      await readInstructionJson(request, parseJsonWithUniqueKeys, BENCHMARK_IMPORT_BYTES)
    );
    const saved = await persistBenchmarkImport(auth.workspaceId, result, source);
    const status = saved.replayed ? 200 : 201;
    return instructionJson(source.sourceSha256 === null ? saved : { receipt: saved.receipt, replayed: saved.replayed }, status);
  } catch (error) {
    if (error instanceof BenchmarkImportError) return instructionJson({ error: error.message }, 400);
    if (isDatabaseUnavailable(error)) return instructionJson({ error: "database_unavailable" }, 503);
    return instructionErrorResponse(error);
  }
}
