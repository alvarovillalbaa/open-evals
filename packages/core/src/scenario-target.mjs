import { readSystemPlan } from './system-run.ts';
import { describeDriverFiles } from './driver-files.mjs';

const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function validateScenarioTargetConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Provide an external target configuration with a driver module');
  }
  const bundled = Object.hasOwn(config, 'driver');
  if (bundled ? Object.hasOwn(config, 'module') : !nonempty(config.module)) {
    throw new Error('Choose a target module path or a pinned driver file set');
  }
  let driver;
  if (bundled) {
    const files = describeDriverFiles(config.driver);
    if (!files.bundled) throw new Error('Provide dependencies for the target driver file set');
    driver = { module: files.entry.path, sha256: files.entry.sha256, dependencies: files.dependencies };
  }
  if (config.kind === 'browser') {
    const required = ['identity', 'url', 'inputName', 'submitName', 'responseSelector'];
    if (!required.every(field => nonempty(config[field])) ||
        (config.completionSelector !== undefined && !nonempty(config.completionSelector))) {
      throw new Error('Configure the browser identity, URL, input, submit button and reply locator');
    }
    if (config.responseIdAttribute !== undefined &&
        (typeof config.responseIdAttribute !== 'string' || !/^data-[a-z][a-z0-9-]{0,63}$/.test(config.responseIdAttribute))) {
      throw new Error('Use a lowercase data-* attribute for browser response IDs');
    }
    const url = URL.parse(config.url);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Use an HTTP or HTTPS target URL without credentials');
    }
    return bundled ? { ...config, driver } : config;
  }
  if (config.kind === 'openai-realtime') {
    if (!nonempty(config.model) || (config.identity !== undefined && config.identity !== config.model)) {
      throw new Error('Select one OpenAI Realtime model as the target identity');
    }
    return bundled ? { ...config, driver } : config;
  }
  if (config.kind === 'system' && Object.keys(config).every(key => ['kind', bundled ? 'driver' : 'module', 'plan'].includes(key))) {
    const plan = readSystemPlan(config.plan);
    if (!plan.nodes.length) throw new Error('A scenario target needs at least one system node');
    return { kind: config.kind, ...(bundled ? { driver } : { module: config.module }), plan };
  }
  throw new Error('Select a browser, openai-realtime, or system target');
}

export function scenarioTargetIdentity(config) {
  if (config.kind === 'system') return config.plan.id;
  return config.kind === 'browser' ? config.identity : config.model;
}

export function hasRealtimeReceipt({ requestId, inputTokens, outputTokens }) {
  return nonempty(requestId) && [inputTokens, outputTokens].every(value => Number.isSafeInteger(value) && value >= 0);
}

export function systemTargetReply(config, systemRun) {
  if (systemRun.status !== 'completed') throw new Error('A system target node failed');
  const selected = systemRun.outputs.length === 1 ? systemRun.outputs[0].output : systemRun.outputs;
  const output = typeof selected === 'string' ? selected : JSON.stringify(selected);
  if (!nonempty(output) || output.length > 32_000) throw new Error('Invalid system target transcript output');
  return { output, provider: 'system', model: scenarioTargetIdentity(config), requestId: `system:${systemRun.fingerprint}` };
}
