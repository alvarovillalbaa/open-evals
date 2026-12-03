import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import { replaySystemArtifact } from '../../../../packages/core/src/system-run.ts';
import { loadSystemRegistry } from './registry.mjs';
import { executeSuiteExecution } from './suite-execution.mjs';

export const suiteProbeRoutes = ['plan', 'run', 'verify'].map(operation => `/v1/system-suites/execution/${operation}`);
const registryPath = new URL('../../examples/system-suite-probe/registry.json', import.meta.url);
const invalid = stage => new Error(`worker_suite_probe_${stage}_invalid`);

function hasValidFingerprint(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const { fingerprint, ...body } = record;
  return fingerprint === stableHash(body, 64);
}

export async function probeSystemSuites(post) {
  const registry = await loadSystemRegistry(fileURLToPath(registryPath), { loadDrivers: false });
  const [reference] = registry.list();
  const { systemId, bindingFingerprint } = reference;
  const datasetIds = ['smoke', 'regression'];
  const cases = datasetIds.map(dataset => ({ case_id: `${dataset}-case`, input: { topic: 'arrival', urgent: true, dataset } }));
  const draft = { schema: 'open-evals-system-suite-execution-draft-v1', suite_id: 'worker-suite-probe', maximum_invocations: 6,
    agents: [{ id: systemId, binding_fingerprint: bindingFingerprint, risk_profile: 'critical_risk',
      eval_set_threshold: 100, dataset_pass_rate_threshold: 100,
      datasets: datasetIds.map((id, index) => ({ id, threshold: 100, cases: [cases[index]] })),
    }], policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
  const [planPath, runPath, verifyPath] = suiteProbeRoutes;
  const planned = await post(planPath, 'suite_probe_plan', draft);
  const expected = await executeSuiteExecution('plan', draft, { registry });
  if (!isDeepStrictEqual(planned, expected)) throw invalid('plan');

  function verifyCases(record, expectedCount, status) {
    if (!hasValidFingerprint(record) || record.schema !== 'open-evals-system-suite-execution-v1' ||
        record.plan_fingerprint !== planned.expectedPlanFingerprint || !isDeepStrictEqual(record.plan, planned.plan) ||
        record.status !== status || record.stop !== null || record.reserved_invocations !== draft.maximum_invocations ||
        !Array.isArray(record.sources) || record.sources.length !== expectedCount) throw invalid(status);
    try {
      for (const [index, source] of record.sources.entries()) {
        const artifact = replaySystemArtifact(source);
        if (!isDeepStrictEqual(artifact.reference, reference) || artifact.request.caseId !== cases[index].case_id ||
            !isDeepStrictEqual(artifact.request.input, cases[index].input) || artifact.decision !== 'pass') throw invalid(status);
      }
    } catch { throw invalid(status); }
  }

  const step = { ...planned, maxCases: 1 };
  const checkpoint = await post(runPath, 'suite_probe_checkpoint', step);
  verifyCases(checkpoint, 1, 'pending');
  if (checkpoint.suite !== null) throw invalid('pending');

  const wrongPin = (checkpoint.fingerprint[0] === '0' ? '1' : '0') + checkpoint.fingerprint.slice(1);
  const rejected = await post(runPath, 'suite_probe_wrong_pin', {
    ...step, resume: { record: checkpoint, expectedFingerprint: wrongPin },
  }, 422);
  if (!isDeepStrictEqual(rejected, { error: 'system_suite_execution_checkpoint_pin_mismatch' })) throw invalid('wrong_pin');

  const complete = await post(runPath, 'suite_probe_resume', {
    ...step, resume: { record: checkpoint, expectedFingerprint: checkpoint.fingerprint },
  });
  if (complete?.status === 'ready') {
    verifyCases(complete, 2, 'ready');
    if (complete.suite !== null || !isDeepStrictEqual(complete.sources[0], checkpoint.sources[0])) throw invalid('ready');
    throw new Error('worker_suite_probe_aggregation_unavailable');
  }
  verifyCases(complete, 2, 'completed');
  const { suite } = complete;
  const graphCases = Array.isArray(suite?.graphs) && suite.graphs.map(graph => [graph?.dataset_id, graph?.case_id, graph?.passed]);
  if (!isDeepStrictEqual(complete.sources[0], checkpoint.sources[0]) || !hasValidFingerprint(suite) ||
      suite.schema !== 'open-evals-system-suite-run-v1' || suite.decision !== 'pass' || suite.engine_suite?.decision !== 'pass' ||
      !isDeepStrictEqual(graphCases, datasetIds.map((id, index) => [id, cases[index].case_id, true]))) throw invalid('completed');

  const verified = await post(verifyPath, 'suite_probe_replay', { record: complete, expectedPlanFingerprint: planned.expectedPlanFingerprint });
  if (!isDeepStrictEqual(verified, { verified: true, fingerprint: complete.fingerprint, status: 'completed', decision: 'pass' })) {
    throw invalid('replay');
  }
  return { verified: true, bindingFingerprint, planFingerprint: planned.expectedPlanFingerprint,
    checkpointFingerprint: checkpoint.fingerprint, executionFingerprint: complete.fingerprint, reportFingerprint: suite.fingerprint };
}
