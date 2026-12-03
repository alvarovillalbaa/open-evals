import { pathToFileURL } from 'node:url';
import { countSystemJudgments, runSystem } from '../../../../packages/core/src/system-run.ts';
import { readDriverFileBinding, reserveDriverImports } from '../system/registry.mjs';

import { hasRealtimeReceipt, scenarioTargetIdentity, systemTargetReply } from '../../../../packages/core/src/scenario-target.mjs';
export { hasRealtimeReceipt, scenarioTargetIdentity, systemTargetReply, validateScenarioTargetConfig }
  from '../../../../packages/core/src/scenario-target.mjs';

export async function readScenarioTargetFiles(config, directory, fingerprint) {
  const binding = await readDriverFileBinding(directory, config.driver ?? { module: config.module, sha256: fingerprint },
    'external scenario target');
  if (fingerprint !== undefined && binding.fingerprint !== fingerprint) {
    throw new Error('Scenario target file binding differs from the sealed plan');
  }
  return binding;
}

export async function loadScenarioTargetDriver(config, binding) {
  await binding.verify();
  reserveDriverImports([binding]);
  const driver = await import(pathToFileURL(binding.module));
  const entryPoint = { browser: 'runBrowserChat', 'openai-realtime': 'realtimeTextSession', system: 'runSystemNode' }[config.kind];
  if (typeof driver[entryPoint] !== 'function') throw new Error(`The external target module must export ${entryPoint}`);
  if (config.kind === 'system' && countSystemJudgments(config.plan) && typeof driver.judgeSystemEvidence !== 'function') {
    throw new Error('The system target module must export judgeSystemEvidence');
  }
  return driver;
}

export async function withScenarioTarget(config, targetInstructions, execute, driver) {
  if (config.kind === 'system') {
    return execute(async ({ input, signal }) => {
      const systemRun = await runSystem(config.plan, input, { invoke: driver.runSystemNode, judge: driver.judgeSystemEvidence, signal });
      try {
        return { ...systemTargetReply(config, systemRun), systemRun };
      } catch (error) {
        throw Object.assign(error, { systemRun });
      }
    });
  }
  if (config.kind === 'browser') {
    return driver.runBrowserChat(config, exchange => execute(async ({ input, signal }) => {
      signal.throwIfAborted();
      const output = await exchange(lastUserMessage(input), { signal });
      signal.throwIfAborted();
      return { output, provider: 'playwright', model: config.identity };
    }));
  }
  if (config.kind === 'openai-realtime') {
    const session = await driver.realtimeTextSession(process.env.OPENAI_API_KEY, config.model, targetInstructions);
    const seen = new Set();
    try {
      return await execute(async ({ input, signal }) => {
        signal.throwIfAborted();
        const answer = await session.turn(lastUserMessage(input), { signal });
        signal.throwIfAborted();
        const result = { output: answer.output, provider: 'openai-realtime', model: config.model, requestId: answer.requestId,
          inputTokens: answer.usage?.input_tokens, outputTokens: answer.usage?.output_tokens };
        if (!hasRealtimeReceipt(result) || seen.has(result.requestId)) throw new Error('Realtime did not return a unique response with token usage');
        seen.add(result.requestId);
        return result;
      });
    } finally { await session.close(); }
  }
  throw new Error('Select a browser, openai-realtime, or system target');
}

function lastUserMessage(input) {
  const last = input?.transcript?.at(-1);
  if (last?.role !== 'user' || typeof last.content !== 'string') throw new Error('Expected the Navigator user message');
  return last.content;
}
