import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { approvedUrl, discover, DiscoveryFailure, normalizeSteps, replay, routeLabel } from './qa.mjs';

const goalCatalog = [
  'Verify one primary navigation journey and its destination.',
  'Verify a distinctive search, filter, select or content interaction and observe its outcome.',
  'Verify that a primary action can be reached from an alternate route and observe a visible outcome.',
];
const publicFiles = new Map([['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']], ['/app.js', ['app.js', 'text/javascript']]]);
const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const activeTrajectories = items => items.filter(item => item.state === 'stored' || item.state === 'draft');
const trajectoryKey = steps => JSON.stringify(normalizeSteps(steps));

function summarizeCoverage(items, target) {
  const coverage = new Set();
  for (const item of items) {
    for (const step of item.steps) {
      const scope = step.within ? ` within ${step.within.role} ${step.within.name}` : '';
      if (step.action === 'assert-path') coverage.add(`Path ${routeLabel(new URL(step.path, target))}`);
      else if (step.role && step.name) coverage.add(`${step.action} ${step.role} ${step.name}${scope}`.slice(0, 160));
      if (coverage.size === 24) return [...coverage];
    }
  }
  return [...coverage];
}

async function runSuite(browser, target, { existing, goals, chooser, coverage, signal }) {
  const confirmations = new Map();
  function confirm(steps) {
    const key = trajectoryKey(steps);
    if (!confirmations.has(key)) confirmations.set(key, replay(browser, target, steps, signal));
    return confirmations.get(key);
  }
  const work = [
    ...goals.map(goal => () => discover(browser, target, goal, chooser, coverage, signal, confirm)),
    ...existing.map(test => async () => ({ ...await replay(browser, target, test.steps, signal), id: test.id, title: test.title })),
  ];
  const results = new Array(work.length);
  const incomplete = new Array(goals.length);
  let next = 0;
  let replayFailure;
  async function drain() {
    while (next < work.length && !signal.aborted && !replayFailure) {
      const index = next++;
      try { results[index] = await work[index](); }
      catch (error) {
        if (index >= goals.length) replayFailure ??= { error };
        else if (!signal.aborted) incomplete[index] = {
          title: goals[index], ...(error instanceof DiscoveryFailure ? error.details : { reason: 'browser', proposals: 0, completedSteps: 0 }),
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, work.length) }, drain));
  signal.throwIfAborted();
  if (replayFailure) throw replayFailure.error;
  return {
    candidates: results.slice(0, goals.length).filter(Boolean),
    replayed: results.slice(goals.length),
    incompleteDiscoveries: incomplete.filter(Boolean),
  };
}

function send(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function readBody(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('Use application/json');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 20000) throw new Error('Request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function createBrowserQaServer({ port, allowedOrigins, launch, choose, dataDirectory = new URL('../data/', import.meta.url) }) {
  const host = `127.0.0.1:${port}`;
  const localOrigin = `http://${host}`;
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const saved = new URL('suite.json', dataDirectory);
  let updates = Promise.resolve();
  let running;

  async function readSuite() {
    try { return JSON.parse(await readFile(saved, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  }

  function updateSuite(change) {
    const write = updates.then(async () => {
      const suite = await readSuite();
      const result = await change(suite);
      const revision = new URL(`${crypto.randomUUID()}.json`, dataDirectory);
      await writeFile(revision, JSON.stringify(suite, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(revision, saved);
      return result;
    });
    updates = write.catch(() => {});
    return write;
  }

  async function handle(request, response) {
    const source = new URL(request.url, localOrigin);
    const asset = request.method === 'GET' && publicFiles.get(source.pathname);
    if (asset) {
      const contents = await readFile(new URL(`../web/${asset[0]}`, import.meta.url));
      response.writeHead(200, { 'content-type': `${asset[1]}; charset=utf-8`, 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" });
      return response.end(contents);
    }
    if (request.headers.host !== host) return send(response, 404, { error: 'Page not found' });
    if (request.method === 'GET' && source.pathname === '/api/suite') {
      const url = approvedUrl(source.searchParams.get('url'), allowedOrigins).href;
      return send(response, 200, (await readSuite())[url] ?? []);
    }
    if (request.method !== 'POST' || request.headers.origin !== localOrigin) return send(response, 404, { error: 'Page not found' });
    const body = await readBody(request);
    const target = approvedUrl(body.url, allowedOrigins);
    if (source.pathname === '/api/run/cancel') {
      if (!running?.id || running.id !== body.runId || running.target !== target.href || !running.cancellable) {
        return send(response, 409, { error: 'That run is no longer available to stop.' });
      }
      running.controller.abort(new Error('Browser QA operator stopped the run'));
      return send(response, 202, { stopping: true });
    }
    if (source.pathname === '/api/run') {
      const count = body.discover ?? 0;
      if (!Number.isSafeInteger(count) || count < 0 || count > 3) throw new Error('Choose 0–3 new explorations');
      const id = body.runId;
      if (id !== undefined && (typeof id !== 'string' || !runIdPattern.test(id))) throw new Error('Use a valid run ID');
      if (running) return send(response, 409, { error: 'Another run is in progress.' });
      const controller = new AbortController();
      const { signal } = controller;
      let disconnected = false;
      const cancel = () => {
        disconnected = true;
        controller.abort(new Error('Browser QA client disconnected'));
      };
      response.once('close', cancel);
      if (response.destroyed) cancel();
      const run = { id, target: target.href, controller, cancellable: true };
      running = run;
      let browser;
      let result;
      try {
        signal.throwIfAborted();
        const chooser = count ? choose() : null;
        browser = await launch();
        signal.throwIfAborted();
        const current = activeTrajectories((await readSuite())[target.href] ?? []);
        const existing = current.filter(item => item.state === 'stored');
        const goals = goalCatalog.slice(0, count);
        const coverage = count ? summarizeCoverage(current, target) : [];
        const { replayed, candidates, incompleteDiscoveries } = await runSuite(browser, target, { existing, goals, chooser, coverage, signal });
        signal.throwIfAborted();
        run.cancellable = false;
        const drafts = candidates.length ? await updateSuite(suite => {
          signal.throwIfAborted();
          const items = suite[target.href] ?? [];
          const known = new Set(activeTrajectories(items).map(item => trajectoryKey(item.steps)));
          const additions = candidates.filter(draft => {
            const key = trajectoryKey(draft.steps);
            if (known.has(key)) return false;
            known.add(key);
            return true;
          });
          suite[target.href] = [...items, ...additions];
          return additions;
        }) : [];
        result = { replayed, drafts, failedDiscoveries: incompleteDiscoveries.length, incompleteDiscoveries,
          duplicateDiscoveries: candidates.length - drafts.length };
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        try { await browser?.close(); } finally {
          response.off('close', cancel);
          running = undefined;
        }
      }
      if (disconnected) return;
      if (signal.aborted) return send(response, 200, { cancelled: true });
      return send(response, 200, result);
    }
    if (source.pathname === '/api/trajectory') {
      if (!['store', 'refine', 'discard'].includes(body.action)) throw new Error('Choose store, refine or discard');
      const hasEdits = body.action === 'refine' || (body.action === 'store' && body.steps !== undefined);
      const steps = hasEdits ? normalizeSteps(body.steps, { requireFinalAssertion: true }) : null;
      const result = await updateSuite(async suite => {
        const item = (suite[target.href] ?? []).find(test => test.id === body.id);
        if (!item || item.state === 'discarded') throw new Error('Trajectory is unavailable');
        if (body.action === 'discard') { item.state = 'discarded'; return item; }
        const actions = steps ?? normalizeSteps(item.steps, { requireFinalAssertion: item.state !== 'stored' });
        const browser = await launch();
        try {
          const checked = await replay(browser, target, actions);
          if (!checked.passed) throw new Error(`Trajectory failed verification at step ${checked.failedStep}`);
        } finally { await browser.close(); }
        if (steps) item.steps = steps;
        if (body.action === 'store') item.state = 'stored';
        return item;
      });
      return send(response, 200, result);
    }
    return send(response, 404, { error: 'Page not found' });
  }

  return createServer((request, response) => handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) return response.end();
    send(response, 400, { error: String(error.message).split('\n')[0].slice(0, 200) });
  }));
}
