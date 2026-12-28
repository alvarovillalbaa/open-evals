import { createServer } from 'node:http';
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { normalizeChecks, normalizePhone, normalizeTrajectory } from './trajectory.mjs';

const goals = [
  'Learn which information the destination provides and verify one supported request.',
  'Identify an option the destination mentions and verify one detail about it.',
  'Discover a limitation the destination mentions and verify the available fallback.',
];
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const callBatchSize = 3;
const coverageLimit = 8;
const coverageBytes = 6000;
const trajectoryKey = steps => JSON.stringify(normalizeTrajectory(steps));
const trajectoryStates = { refine: 'draft', store: 'stored', discard: 'discarded' };

function discoveryCoverage(suite, recentDrafts = new Set()) {
  const priority = item => recentDrafts.has(item.id) ? 2 : item.state === 'stored' ? 1 : 0;
  const checks = [];
  const seen = new Set();
  let bytes = 2;
  for (const item of suite.toSorted((a, b) => priority(b) - priority(a))) {
    for (const check of normalizeTrajectory(item.steps)) {
      if (check.observe) continue;
      const key = JSON.stringify(check);
      if (seen.has(key)) continue;
      const entry = { goal: item.goal, state: item.state, ...check };
      const size = Buffer.byteLength(JSON.stringify(entry)) + Number(checks.length > 0);
      if (bytes + size > coverageBytes) continue;
      seen.add(key);
      checks.push(entry);
      bytes += size;
      if (checks.length === coverageLimit) return checks;
    }
  }
  return checks;
}

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 18000) throw new Error('Request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function createPhoneQaServer({ port, allowed, queueCall, discoveryEnabled, data = new URL('../data/', import.meta.url) }) {
  const host = `127.0.0.1:${port}`;
  const localOrigin = `http://${host}`;
  const jobs = new Map();
  const callHold = new URL('call-hold.json', data);
  let updates = Promise.resolve();
  await mkdir(data, { recursive: true, mode: 0o700 });

  async function syncData() {
    const directory = await open(data, 'r');
    try { await directory.sync(); }
    finally { await directory.close(); }
  }

  async function claimCalls(jobId) {
    let marker;
    try { marker = await open(callHold, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    try {
      await marker.writeFile(JSON.stringify({ jobId, startedAt: new Date().toISOString() }) + '\n');
      await marker.sync();
    } finally { await marker.close(); }
    await syncData();
    return true;
  }

  function ownedPhone(value) {
    const phone = normalizePhone(value);
    if (!allowed.has(phone)) throw new Error('This number is outside the configured test destinations');
    return phone;
  }
  async function readTrajectory(id) {
    if (typeof id !== 'string' || !guid.test(id)) throw new Error('Invalid trajectory ID');
    return JSON.parse(await readFile(new URL(`${id}.json`, data), 'utf8'));
  }
  async function readSuite(phone) {
    const ids = (await readdir(data)).filter(name => name.endsWith('.json') && guid.test(name.slice(0, -5)));
    const items = await Promise.all(ids.map(name => readTrajectory(name.slice(0, -5))));
    return items.filter(item => item.phone === phone && item.state !== 'discarded');
  }
  async function save(item) {
    const revision = new URL(`${crypto.randomUUID()}.tmp`, data);
    await writeFile(revision, JSON.stringify(item, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(revision, new URL(`${item.id}.json`, data));
  }
  function updateSuite(change) {
    const update = updates.then(change);
    updates = update.catch(() => {});
    return update;
  }
  function changeTrajectory(phone, body) {
    return updateSuite(async () => {
      const item = await readTrajectory(body.id);
      if (item.phone !== phone || item.state === 'discarded') throw new Error('Trajectory is unavailable');
      if (typeof body.action !== 'string' || !Object.hasOwn(trajectoryStates, body.action)) throw new Error('Choose refine, store or discard');
      if (body.action === 'refine' || body.action === 'store') {
        const steps = body.action === 'store' && body.steps === undefined ? item.steps : body.steps;
        item.steps = normalizeTrajectory(steps);
      }
      item.state = trajectoryStates[body.action];
      await save(item);
      return item;
    });
  }
  async function runJob(phone, job, work, coverage) {
    const orderedResults = new Array(work.length);
    const recentDrafts = new Set();
    let retainHold = false;
    let state = 'completed';
    try {
      for (let offset = 0; offset < work.length; offset += callBatchSize) {
        const group = work.slice(offset, offset + callBatchSize);
        const outcomes = await Promise.allSettled(group.map(async item =>
          queueCall(phone, item.goal, item.steps, item.steps ? undefined : coverage, item.check)));
        const batch = outcomes.map((outcome, index) => ({
          title: group[index].goal,
          ...(outcome.status === 'fulfilled' ? outcome.value : { status: 'call_failed', cleanupConfirmed: false }),
        }));
        retainHold = batch.some(item => item.cleanupConfirmed === false);
        for (const [index, result] of batch.entries()) orderedResults[group[index].position] = result;
        job.results = orderedResults.filter(Boolean);
        const candidates = batch.filter((item, index) => !group[index].steps && item.result?.passed);
        if (candidates.length) await updateSuite(async () => {
          const suite = await readSuite(phone);
          const known = new Set(suite.map(item => trajectoryKey(item.steps)));
          for (const outcome of candidates) {
            const steps = normalizeTrajectory(outcome.result.trajectory);
            const key = JSON.stringify(steps);
            if (known.has(key)) { outcome.duplicate = true; continue; }
            const draft = { id: crypto.randomUUID(), phone, state: 'draft', goal: outcome.title, steps };
            await save(draft);
            known.add(key);
            suite.push(draft);
            recentDrafts.add(draft.id);
            outcome.draftId = draft.id;
          }
          coverage = discoveryCoverage(suite, recentDrafts);
        });
        if (retainHold) {
          for (const item of work.slice(offset + callBatchSize)) orderedResults[item.position] = { title: item.goal, status: 'not_started' };
          job.results = orderedResults;
          state = 'stopped';
          break;
        }
      }
    } catch { state = 'failed'; }
    if (!retainHold) {
      try { await unlink(callHold); await syncData(); }
      catch { state = 'failed'; }
    }
    job.state = state;
  }

  async function serve(request, response) {
    const url = new URL(request.url, localOrigin);
    if (request.method === 'GET' && ['/', '/app.js', '/style.css'].includes(url.pathname)) {
      const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const contents = await readFile(new URL(`../web/${path}`, import.meta.url));
      response.writeHead(200, { 'content-type': { 'index.html': 'text/html', 'app.js': 'text/javascript', 'style.css': 'text/css' }[path],
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'" });
      return response.end(contents);
    }
    if (request.headers.host !== host) return reply(response, 404, { error: 'Page not found' });
    if (request.method === 'GET' && url.pathname === '/api/suite') {
      const phone = ownedPhone(url.searchParams.get('phone'));
      return reply(response, 200, await readSuite(phone));
    }
    if (request.method === 'GET' && url.pathname === '/api/run') return reply(response, 200, jobs.get(url.searchParams.get('id')) ?? { state: 'unknown' });
    if (request.method !== 'POST' || request.headers.origin !== localOrigin || request.headers['content-type'] !== 'application/json') return reply(response, 404, { error: 'Page not found' });
    const body = await readBody(request);
    const phone = ownedPhone(body.phone);
    if (url.pathname === '/api/run') {
      if (body.consent !== true) throw new Error('Confirm the destination and participants have approved this QA call');
      const discover = body.discover ?? 0;
      if (!Number.isSafeInteger(discover) || discover < 0 || discover > 3) throw new Error('Choose 0–3 new explorations');
      if (discover && !discoveryEnabled) throw new Error('Set OPENAI_API_KEY for live discovery');
      const explorations = goals.slice(0, discover).map(goal => ({ goal }));
      if (body.check !== undefined) {
        if (!discover) throw new Error('Choose at least one new exploration to use a custom check');
        const goal = typeof body.check?.goal === 'string' ? body.check.goal.trim() : '';
        if (!goal || goal.length > 240) throw new Error('Enter a custom check goal of up to 240 characters');
        const { expect, reject } = body.check;
        explorations[0] = { goal, check: normalizeChecks({ expect: expect ?? [], reject }) };
      }
      const selected = Array.isArray(body.replayIds) ? [...new Set(body.replayIds)] : [];
      if (!selected.length && !discover) throw new Error('Choose at least one replay or exploration');
      if (selected.length > 10) throw new Error('Replay up to ten trajectories per run');
      const suite = await Promise.all(selected.map(readTrajectory));
      if (suite.some(item => item.phone !== phone || item.state !== 'stored')) throw new Error('Replay requires stored trajectories for the same number');
      const work = suite.map((item, position) => ({ goal: item.goal, steps: normalizeTrajectory(item.steps), position }));
      const coverage = discover ? discoveryCoverage(await readSuite(phone)) : [];
      if ([...jobs.values()].some(job => job.state === 'running')) throw new Error('A phone QA run is already active');
      const job = { id: crypto.randomUUID(), state: 'running', results: [] };
      for (const [index, exploration] of explorations.entries()) {
        // Leave a discovery slot at the end of each batch that still has replays.
        const slot = (index + 1) * callBatchSize - 1;
        work.splice(slot, 0, { ...exploration, position: suite.length + index });
      }
      if (!await claimCalls(job.id)) return reply(response, 409,
        { error: 'Phone QA has an active or unresolved call. Check Twilio before clearing the call hold.' });
      if (jobs.size >= 20) jobs.delete(jobs.keys().next().value);
      jobs.set(job.id, job);
      void runJob(phone, job, work, coverage);
      return reply(response, 202, { id: job.id });
    }
    if (url.pathname === '/api/trajectory') return reply(response, 200, await changeTrajectory(phone, body));
    return reply(response, 404, { error: 'Page not found' });
  }

  return createServer((request, response) => serve(request, response).catch(error => {
    if (response.headersSent) return response.end();
    reply(response, 400, { error: String(error.message).split('\n')[0].slice(0, 180) });
  }));
}
