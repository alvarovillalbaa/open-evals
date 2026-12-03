import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseSystemJson, readFileBytes } from './system/registry.mjs';

const episodePath = '/v1/gym/episodes';
const agentPath = '/v1/gym/agent-episodes';
const verifyPath = '/v1/gym/episodes/verify';
const inspectPath = '/v1/gym/episodes/inspect';
export const gymProbeRoutes = [episodePath, agentPath, verifyPath, inspectPath];
const fixtureSource = new URL('../../../python/open_evals_engine/examples/gym_worker_probe.py', import.meta.url);
const invalid = stage => new Error(`worker_gym_probe_${stage}_invalid`);

export async function probeEngineGym(post) {
  const fingerprint = createHash('sha256').update(await readFileBytes(fixtureSource, 64 * 1024)).digest('hex');
  const actions = ['collect', 'deliver'];
  const plan = {
    schema: 'open-evals-gym-plan-v1', episode_id: 'worker-probe-scripted', row_id: 'parcel',
    fixture: { id: 'worker-probe/parcel-route', fingerprint }, task: { destination: 'dock-2' }, seed: 17, max_steps: 2,
    gate: { expected_end: 'terminated', min_reward: 2, state_equals: [
      { path: ['destination'], value: 'dock-2' }, { path: ['delivered'], value: true },
    ] },
  };
  const agent = { id: 'worker-probe/parcel-policy', fingerprint, provider: 'fixture', model: 'parcel-policy' };
  const managed = { ...plan, schema: 'open-evals-gym-plan-v2', episode_id: 'worker-probe-agent',
    agent, gate: { ...plan.gate, max_agent_tokens: 10 }, stop_policy: { max_agent_tokens: 10 } };
  const wrongPin = (fingerprint[0] === '0' ? '1' : '0') + fingerprint.slice(1);
  const wrong = await post(episodePath, 'gym_probe_wrong_fixture',
    { plan: { ...plan, fixture: { ...plan.fixture, fingerprint: wrongPin } }, actions }, 422);
  if (parseSystemJson(wrong)?.error !== 'engine_artifact_invalid') throw invalid('wrong_fixture');

  async function checkEpisode(bytes, expectedPlan, schema, receipts) {
    const record = parseSystemJson(bytes);
    if (record?.schema !== schema || record.decision !== 'pass' || record.end !== 'terminated' ||
        !/^[a-f0-9]{64}$/.test(record.fingerprint ?? '') || !/^[a-f0-9]{64}$/.test(record.plan_fingerprint ?? '') ||
        !isDeepStrictEqual(record.plan, expectedPlan) || record.total_reward !== 2 ||
        !isDeepStrictEqual(record.opening, { phase: 'waiting', parcel: 17 }) ||
        !isDeepStrictEqual(record.final_state, { destination: 'dock-2', delivered: true }) ||
        !isDeepStrictEqual(record.steps, [
          { action: actions[0], observation: { phase: 'collected', parcel: 17 }, reward: 0, terminated: false, truncated: false,
            ...(receipts ? { agent_receipt: receipts[0] } : {}) },
          { action: actions[1], observation: { phase: 'delivered', parcel: 17 }, reward: 2, terminated: true, truncated: false,
            ...(receipts ? { agent_receipt: receipts[1] } : {}) },
        ]) || (receipts && (record.total_agent_tokens !== 10 || record.agent_failure !== null))) throw invalid('episode');

    const verified = parseSystemJson(await post(verifyPath, 'gym_probe_replay', bytes));
    if (!isDeepStrictEqual(verified, { verified: true, fingerprint: record.fingerprint, decision: 'pass' })) throw invalid('replay');

    // Preserve the Python numeric representation (including total_reward: 2.0).
    const inspection = Buffer.concat([
      Buffer.from(`{"expected_fingerprint":"${record.fingerprint}","record":`), bytes, Buffer.from('}'),
    ]);
    const inspected = parseSystemJson(await post(inspectPath, 'gym_probe_inspection', inspection));
    if (!isDeepStrictEqual(inspected, { scope: 'archived_evidence', fingerprint: record.fingerprint,
      plan_fingerprint: record.plan_fingerprint, decision: 'pass', end: 'terminated', steps: 2, total_reward: 2,
      ...(receipts ? { total_agent_tokens: 10 } : {}),
    })) throw invalid('inspection');
    return record.fingerprint;
  }

  const scripted = await post(episodePath, 'gym_probe_scripted', { plan, actions });
  const scriptedFingerprint = await checkEpisode(scripted, plan, 'open-evals-gym-episode-v1');
  const episode = await post(agentPath, 'gym_probe_agent', managed);
  const receipts = actions.map((_, step) => ({ provider: agent.provider, model: agent.model,
    request_id: `parcel-decision-${step}`, usage: { input_tokens: 4, output_tokens: 1 } }));
  const agentFingerprint = await checkEpisode(episode, managed, 'open-evals-gym-episode-v2', receipts);
  return { verified: true, fixtureFingerprint: fingerprint, scriptedFingerprint, agentFingerprint, agentTokens: 10 };
}
