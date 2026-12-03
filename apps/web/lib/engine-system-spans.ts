import {
  parseJsonWithUniqueKeys, projectSystemSpanInputs, SPAN_ENGINE_PLAN_SCHEMA, stableStringify,
  SystemSpanInputError, WorkspaceEngineError, type SystemArtifact, type WorkspaceEnginePlan,
  type WorkspaceSystemSpanDraft,
} from "@open-evals/core";
import { getWorkspaceSystemSpanSources } from "@open-evals/db";

type Selection = WorkspaceSystemSpanDraft["systemSource"];
const provenanceKind = "workspace_system_span";
const archiveKind = "workspace_system_archive_span";
const invalid = () => new WorkspaceEngineError(409, "engine_system_span_source_evidence_mismatch");

export async function loadSystemSpanRows(workspaceId: string, datasetVersionId: string, snapshotFingerprint: string,
  { nodeId, runs }: Selection, archived = false) {
  const stored = await getWorkspaceSystemSpanSources(workspaceId, runs.map(run => run.runId), datasetVersionId, snapshotFingerprint, archived);
  try {
    const sources = stored.map((source, index) => ({
      artifact: parseJsonWithUniqueKeys(source.artifactJson) as SystemArtifact,
      expectedFingerprint: runs[index].expectedArtifactFingerprint,
    }));
    const projection = projectSystemSpanInputs({ schema: "open-evals-system-span-inputs-request-v1", nodeId, sources });
    if (new Set(stored.map(source => source.rowId)).size !== stored.length) throw invalid();
    const claims = new Map(stored.map((source, index) => {
      const { artifact } = sources[index];
      const request = parseJsonWithUniqueKeys(source.requestJson);
      if (stableStringify(request) !== stableStringify(artifact.request)) throw invalid();
      return [artifact.request.caseId, { source, artifact }];
    }));
    return projection.outputs.map(output => {
      const { source, artifact } = claims.get(output.rowId)!;
      const provenance = {
        kind: archived ? archiveKind : provenanceKind,
        ...(archived ? { source_archive_id: source.runId, archive_fingerprint: source.settlementFingerprint }
          : { source_run_id: source.runId }),
        source_artifact_fingerprint: artifact.fingerprint,
        system_id: projection.systemId, binding_fingerprint: projection.bindingFingerprint, node_id: nodeId,
        projection_fingerprint: projection.fingerprint,
      };
      const settlementPin = { runId: source.runId, settlementFingerprint: source.settlementFingerprint,
        ...(archived && { archived: true as const }) };
      return { output: { ...output, rowId: source.rowId }, input: artifact.request.input, provenance, settlementPin };
    });
  } catch (error) {
    if (error instanceof SystemSpanInputError) throw new WorkspaceEngineError(409, "engine_" + error.message);
    throw invalid();
  }
}

type Captures = Awaited<ReturnType<typeof loadSystemSpanRows>>;

export function bindSystemSpanProvenance(plan: WorkspaceEnginePlan, captures: Captures): WorkspaceEnginePlan {
  const evidence = new Map(captures.map(capture => [capture.output.rowId, capture]));
  return { ...plan, rows: plan.rows.map(row => {
    const capture = evidence.get(row.row_id);
    if (!capture || stableStringify(row.input) !== stableStringify(capture.input)) throw invalid();
    return { ...row, observation_provenance: capture.provenance };
  }) };
}

export async function verifySystemSpanProvenance(workspaceId: string,
  record: { datasetVersionId: string; datasetSnapshotFingerprint: string; artifactJson: string }) {
  const saved = parseJsonWithUniqueKeys(record.artifactJson) as { plan?: WorkspaceEnginePlan };
  if (saved.plan?.schema !== SPAN_ENGINE_PLAN_SCHEMA || !Array.isArray(saved.plan.rows)) return;
  const rows = saved.plan.rows;
  const evidence = rows.map(row => row.observation_provenance as Record<string, unknown> | undefined);
  if (!evidence.some(value => value?.kind === provenanceKind || value?.kind === archiveKind)) return;
  const kind = evidence[0]?.kind;
  if (kind !== provenanceKind && kind !== archiveKind) throw invalid();
  const archived = kind === archiveKind;
  const nodeId = evidence[0]?.node_id;
  if (typeof nodeId !== "string") throw invalid();
  const runs = evidence.map(value => {
    const runId = archived ? value?.source_archive_id : value?.source_run_id;
    if (value?.kind !== kind || value.node_id !== nodeId || typeof runId !== "string"
      || typeof value.source_artifact_fingerprint !== "string") throw invalid();
    return { runId, expectedArtifactFingerprint: value.source_artifact_fingerprint };
  });
  const captures = await loadSystemSpanRows(workspaceId, record.datasetVersionId, record.datasetSnapshotFingerprint, { nodeId, runs }, archived);
  const projected = new Map(captures.map(capture => [capture.output.rowId, capture]));
  for (const row of rows) {
    const capture = projected.get(row.row_id);
    if (!capture || row.output !== capture.output.output || stableStringify(row.trace) !== stableStringify(capture.output.trace)
      || stableStringify(row.input) !== stableStringify(capture.input)
      || stableStringify(row.observation_provenance) !== stableStringify(capture.provenance)) throw invalid();
  }
}
