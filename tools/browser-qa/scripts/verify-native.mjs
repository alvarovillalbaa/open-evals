import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createBrowserQaServer } from '../src/app.mjs';
import { modelChooser, replay } from '../src/qa.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'browser-qa-native-'));
const servers = new Set();
const browsers = new Set();
const counts = { appBrowsers: 0, openedContexts: 0, closedContexts: 0, peakContexts: 0 };
const feedback = [];
const modelRequests = [];
const nativeFetch = globalThis.fetch;
let showExactResult = true;
let preserveAlias = true;
let showScopedOutcome = true;
let duplicateScope = false;
let showDuplicateSearchField = false;
let unavailablePage;
let widgetResponses = 0;
let showUnavailableWidget = false;
let holdProposals = false;
const pendingProposals = [];
const discoveryWaiting = Promise.withResolvers();
const preferences = { role: 'form', name: 'Reading room preferences' };
const savedAlias = 'Cobalt Annex ';

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  servers.add(server);
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function launch() {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 10_000,
    ...(process.env.QA_CHROME_PATH ? { executablePath: process.env.QA_CHROME_PATH } : {}) });
  browsers.add(browser);
  browser.once('disconnected', () => browsers.delete(browser));
  return browser;
}

const fixture = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const query = url.searchParams.get('q') === 'amber' ? 'amber' : 'cobalt';
  const pages = {
    '/': `<h1>Fictional library</h1><a href="/library">Library</a>
      ${showUnavailableWidget ? '<iframe title="Optional widget" src="/widget"></iframe>' : ''}
      <form action="/search"><label>Search collection <input type="search" name="q"></label><button>Search</button></form>
      <div role="searchbox" aria-label="Search collection" contenteditable ${showDuplicateSearchField ? '' : 'hidden'}></div>
      <button>Apply</button><button>Apply</button>
      <form aria-label="Reading room preferences" hidden><button>Save collection</button></form>
      <form aria-label="${duplicateScope ? 'Reading room preferences' : 'Member preferences'}">
        <label>Collection <select><option>Amber</option><option selected>Cobalt</option></select></label>
        <label><input type="checkbox" checked> Show previews</label>
        <label>Reading room alias <textarea>${savedAlias}</textarea></label>
        <button type="button">Save collection</button><p>Preferences saved.</p>
      </form>
      <form id="preferences" aria-label="Reading room preferences"><label>Collection <select><option>Amber</option><option>Cobalt</option></select></label>
      <label><input type="checkbox"> Show previews</label>
      <label id="alias">Reading room alias <textarea>Old annex</textarea></label>
      <button>Save collection</button><p id="save-status"></p></form>
      <script>document.querySelector('#preferences').onsubmit = event => {
        event.preventDefault();
        const label = event.currentTarget.querySelector('label');
        const select = label.querySelector('select');
        const chosen = select.selectedIndex;
        select.remove();
        setTimeout(() => { select.selectedIndex = chosen; label.append(select); }, 50);
        document.querySelector('#save-status').textContent = ${JSON.stringify(showScopedOutcome ? 'Preferences saved.' : 'Saving…')};
        const field = document.querySelector('#alias textarea');
        const alias = field.value;
        const restored = document.createElement('textarea');
        restored.defaultValue = ${JSON.stringify(savedAlias)};
        restored.value = 'Restoring…';
        field.replaceWith(restored);
        setTimeout(() => { restored.value = ${preserveAlias} ? alias : 'Old annex'; }, 200);
      };</script>`,
    '/library': '<h1>Library catalogue</h1>',
    '/search': `<p hidden>Results for ${query}</p><p>Results for ${query}${showExactResult ? '' : ' temporarily unavailable'}</p>`,
    '/scope-rerender': `<form aria-label="Reading room preferences">
      <textarea id="rerendered-alias" aria-label="Reading room alias">Restoring…</textarea></form>
      <script>
        const field = document.querySelector('#rerendered-alias');
        const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
        Object.defineProperty(field, 'value', { configurable: true, get() {
          const previous = nativeValue.get.call(this);
          delete this.value;
          const duplicate = document.createElement('form');
          duplicate.setAttribute('aria-label', 'Reading room preferences');
          duplicate.textContent = 'Mirrored details';
          document.body.append(duplicate);
          nativeValue.set.call(this, ${JSON.stringify(savedAlias)});
          return previous;
        } });
      </script>`,
    '/widget': '<p>Widget unavailable</p>',
  };
  if (url.pathname === '/widget') widgetResponses++;
  const unavailable = url.pathname === unavailablePage || url.pathname === '/widget';
  response.writeHead(unavailable ? 503 : Object.hasOwn(pages, url.pathname) ? 200 : 404, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; form-action 'self'; frame-src 'self'",
  });
  response.end(`<!doctype html><html lang="en"><title>Fictional library</title>${pages[url.pathname] ?? ''}</html>`);
});

const click = (role, name) => ({ action: 'click', role, name });
const exact = text => ({ action: 'assert-text', text });
function proposal({ goal, history, feedback: previous, snapshot }) {
  if (previous) feedback.push({ reason: previous.reason, step: previous.step, matches: previous.matches, snapshot });
  const index = history.length;
  if (goal.includes('primary navigation')) {
    if (!index && !previous) return click('link', 'Missing library');
    return [click('link', 'Library'), { action: 'assert-path', path: '/library' }, exact('Library catalogue')][index] ?? { finish: true };
  }
  if (goal.includes('distinctive search')) {
    if (index === 1 && !previous) return click('button', 'Apply');
    return [{ action: 'fill', role: 'searchbox', name: 'Search collection', value: 'cobalt' }, click('button', 'Search'),
      exact('Results for cobalt')][index] ?? { finish: true };
  }
  assert.match(goal, /alternate route/);
  const select = { role: 'combobox', name: 'Collection', label: 'Cobalt' };
  const alias = { role: 'textbox', name: 'Reading room alias', value: savedAlias };
  if (!index && !previous) return { action: 'select', ...select };
  if (!index && previous.reason === 'control-unavailable') {
    return { action: 'select', ...select, within: { ...preferences, name: 'Missing preferences' } };
  }
  if (index === 4 && !previous) return { action: 'assert-selected', ...select };
  const step = [{ action: 'select', ...select }, { action: 'fill', ...alias }, click('button', 'Save collection'),
    exact('Preferences saved.'), { action: 'assert-selected', ...select }, { action: 'assert-value', ...alias }][index];
  return step ? { ...step, within: preferences } : { finish: true };
}

let receipt;
try {
  const target = await listen(fixture);
  const portProbe = createServer();
  const port = Number(new URL(await listen(portProbe)).port);
  await close(portProbe);
  servers.delete(portProbe);
  const server = await createBrowserQaServer({ port, allowedOrigins: new Set([target]),
    dataDirectory: pathToFileURL(join(scratch, 'suite') + '/'), choose: () => modelChooser('native-fixture-key'),
    async launch() {
      const browser = await launch();
      counts.appBrowsers++;
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async options => {
        const context = await newContext(options);
        counts.openedContexts++;
        counts.peakContexts = Math.max(counts.peakContexts, counts.openedContexts - counts.closedContexts);
        context.once('close', () => { counts.closedContexts++; });
        return context;
      };
      return browser;
    },
  });
  const app = await listen(server, port);
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses', 'The fixture must never fetch an external service');
    assert.equal(options.headers.authorization, 'Bearer native-fixture-key');
    const request = JSON.parse(options.body);
    assert.equal(request.store, false);
    assert.match(request.instructions, /add within:.*named visible container/);
    modelRequests.push(request.model);
    if (holdProposals) {
      const { signal } = options;
      return new Promise((_, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        pendingProposals.push(signal);
        if (pendingProposals.length === 3) discoveryWaiting.resolve();
      });
    }
    const context = JSON.parse(request.input.slice(request.input.indexOf('\n') + 1));
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(proposal(context)) }] }] });
  };

  const ui = await launch();
  const page = await ui.newPage();
  await page.route('**/*', route => new URL(route.request().url()).origin === app ? route.continue() : route.abort());
  await page.goto(app);
  await page.getByRole('heading', { name: 'Browser QA' }).waitFor();
  const runButton = page.getByRole('button', { name: 'Run QA', exact: true });
  const chooseCount = count => page.getByLabel('New paths to explore').selectOption(String(count));
  const status = async text => page.getByRole('status').filter({ hasText: text }).waitFor();
  async function submit(button, path) {
    const pending = page.waitForResponse(response => response.url() === app + path && response.request().method() === 'POST');
    await button.click();
    const response = await pending;
    return { status: response.status(), body: await response.json() };
  }
  await page.getByLabel('Staging URL').fill(target + '/');
  await page.getByRole('button', { name: 'Open suite' }).click();
  await status('Suite loaded.');

  const first = await submit(runButton, '/api/run');
  assert.equal(first.status, 200);
  assert.equal(first.body.failedDiscoveries, 0, JSON.stringify(first.body.incompleteDiscoveries));
  assert.equal(first.body.drafts.length, 3);
  assert.equal(counts.peakContexts, 3);
  assert.deepEqual(feedback.map(item => item.matches).sort(), [0, 0, 2, 2, 2]);
  assert.ok(feedback.some(item => item.matches === 0 && item.snapshot.includes('link "Library"')));
  assert.ok(feedback.some(item => item.matches === 2 && item.snapshot.split('button "Apply"').length === 3));
  assert.ok(feedback.some(item => item.matches === 2 && item.step?.name === 'Collection' &&
    item.snapshot.includes('form "Reading room preferences"') && item.snapshot.includes('form "Member preferences"')));
  assert.ok(feedback.some(item => item.reason === 'scope-unavailable' && item.matches === 0 &&
    item.step.within.name === 'Missing preferences'));
  assert.ok(feedback.some(item => item.reason === 'control-unavailable' && item.matches === 2 &&
    item.step.action === 'assert-selected'));
  assert.deepEqual(first.body.drafts.map(draft => draft.steps.at(-1).action), ['assert-text', 'assert-text', 'assert-value']);
  const discoveryRequests = modelRequests.length;

  const search = page.locator('#suite article').filter({ hasText: 'Verify a distinctive search' });
  const editor = search.getByRole('textbox');
  const searchSteps = JSON.parse(await editor.inputValue());
  const wrongEdit = [...searchSteps.slice(0, -1), exact('Unexpected result')];
  await editor.fill(JSON.stringify(wrongEdit));
  const refused = await submit(search.getByRole('button', { name: 'Refine' }), '/api/trajectory');
  assert.deepEqual(refused, { status: 400, body: { error: 'Trajectory failed verification at step 3' } });
  await status('Trajectory failed verification at step 3');
  const saved = JSON.parse(JSON.stringify(searchSteps).replaceAll('cobalt', 'amber'));
  await editor.fill(JSON.stringify(saved));
  assert.equal((await submit(search.getByRole('button', { name: 'Refine' }), '/api/trajectory')).status, 200);
  await status('Changes verified and saved.');
  const stored = await submit(search.getByRole('button', { name: 'Store' }), '/api/trajectory');
  assert.equal(stored.status, 200);
  assert.equal(stored.body.state, 'stored');
  assert.deepEqual(stored.body.steps, saved);
  await status('Trajectory stored.');
  assert.equal(modelRequests.length, discoveryRequests);

  await chooseCount(1);
  const mixed = await submit(runButton, '/api/run');
  assert.equal(mixed.status, 200);
  assert.equal(mixed.body.duplicateDiscoveries, 1);
  assert.equal(mixed.body.replayed[0]?.passed, true);
  assert.equal(mixed.body.drafts.length, 0);
  await status('1 duplicates skipped');

  unavailablePage = '/search';
  const mixedUnavailable = await submit(runButton, '/api/run');
  assert.equal(mixedUnavailable.status, 200);
  assert.equal(mixedUnavailable.body.failedDiscoveries, 0);
  assert.equal(mixedUnavailable.body.duplicateDiscoveries, 1);
  assert.deepEqual(mixedUnavailable.body.replayed.map(({ passed, failedStep, action }) => [passed, failedStep, action]),
    [[false, 2, 'click']]);
  await page.getByRole('list', { name: 'Latest run results' }).getByText(/failed at step 2/).waitFor();

  unavailablePage = '/';
  const priorModelRequests = modelRequests.length;
  const unavailableStart = await submit(runButton, '/api/run');
  assert.equal(unavailableStart.status, 200);
  assert.deepEqual(unavailableStart.body.replayed.map(({ passed, failedStep, action }) => [passed, failedStep, action]),
    [[false, 0, 'open page']]);
  assert.deepEqual(unavailableStart.body.incompleteDiscoveries.map(({ title, ...failure }) => failure),
    [{ reason: 'browser', proposals: 0, completedSteps: 0 }]);
  assert.equal(modelRequests.length, priorModelRequests);
  await page.getByRole('list', { name: 'Latest run results' }).getByText(/failed while opening the page/).waitFor();
  unavailablePage = undefined;

  const afterMixed = modelRequests.length;
  await chooseCount(0);
  showUnavailableWidget = true;
  const pass = await submit(runButton, '/api/run');
  assert.equal(pass.body.replayed[0]?.passed, true);
  assert.ok(widgetResponses > 0);
  showUnavailableWidget = false;
  showExactResult = false;
  const fail = await submit(runButton, '/api/run');
  assert.deepEqual(fail.body.replayed.map(({ passed, failedStep, action }) => [passed, failedStep, action]), [[false, 3, 'assert-text']]);
  await page.getByRole('list', { name: 'Latest run results' }).getByText(/failed at step 3/).waitFor();
  assert.equal((await submit(search.getByRole('button', { name: 'Discard' }), '/api/trajectory')).status, 200);
  await search.waitFor({ state: 'detached' });
  assert.equal((await submit(runButton, '/api/run')).body.replayed.length, 0);

  const settings = page.locator('#suite article').filter({ hasText: 'reached from an alternate route' });
  const settingsEditor = settings.getByRole('textbox');
  const settingsSteps = await settingsEditor.inputValue();
  const ambiguousFields = [
    { action: 'assert-checked', role: 'checkbox', name: 'Show previews', checked: true },
    { action: 'assert-selected', role: 'combobox', name: 'Collection', label: 'Cobalt' },
  ];
  const ambiguousStateResults = [];
  for (const step of ambiguousFields) {
    await settingsEditor.fill(JSON.stringify([step]));
    const rejected = await submit(settings.getByRole('button', { name: 'Refine' }), '/api/trajectory');
    ambiguousStateResults.push({ action: step.action, ...rejected });
  }
  assert.deepEqual(ambiguousStateResults, ambiguousFields.map(({ action }) => ({
    action, status: 400, body: { error: 'Trajectory failed verification at step 1' },
  })));
  for (const step of ambiguousFields) {
    const scopedSteps = [{ ...step, within: { role: 'form', name: 'Member preferences' } }];
    await settingsEditor.fill(JSON.stringify(scopedSteps));
    const accepted = await submit(settings.getByRole('button', { name: 'Refine' }), '/api/trajectory');
    assert.equal(accepted.status, 200);
    await status('Changes verified and saved.');
    await page.waitForFunction(expected => [...document.querySelectorAll('#suite textarea')].some(editor => editor.value === expected),
      JSON.stringify(scopedSteps, null, 2));
  }
  const emptySearch = [{ action: 'assert-value', role: 'searchbox', name: 'Search collection', value: '' }];
  await settingsEditor.fill(JSON.stringify(emptySearch));
  assert.equal((await submit(settings.getByRole('button', { name: 'Refine' }), '/api/trajectory')).status, 200);
  await status('Changes verified and saved.');
  showDuplicateSearchField = true;
  const ambiguousValue = await submit(settings.getByRole('button', { name: 'Refine' }), '/api/trajectory');
  assert.deepEqual(ambiguousValue, { status: 400, body: { error: 'Trajectory failed verification at step 1' } });
  showDuplicateSearchField = false;
  await settingsEditor.fill(settingsSteps);
  const storedSettings = await submit(settings.getByRole('button', { name: 'Store' }), '/api/trajectory');
  assert.equal(storedSettings.status, 200);
  assert.equal(storedSettings.body.steps.at(-1).value, savedAlias);
  assert.ok(storedSettings.body.steps.every(step => JSON.stringify(step.within) === JSON.stringify(preferences)));
  await status('Trajectory stored.');
  const settingsPass = await submit(runButton, '/api/run');
  assert.equal(settingsPass.body.replayed[0]?.passed, true);
  duplicateScope = true;
  const ambiguous = await submit(runButton, '/api/run');
  assert.deepEqual(ambiguous.body.replayed.map(({ passed, failedStep, action }) => [passed, failedStep, action]), [[false, 1, 'select']]);
  duplicateScope = false;
  showScopedOutcome = false;
  const wrongForm = await submit(runButton, '/api/run');
  assert.deepEqual(wrongForm.body.replayed.map(({ passed, failedStep, action }) => [passed, failedStep, action]), [[false, 4, 'assert-text']]);
  showScopedOutcome = true;
  preserveAlias = false;
  const settingsFail = await submit(runButton, '/api/run');
  assert.deepEqual(settingsFail.body.replayed.map(({ passed, failedStep, action }) => [passed, failedStep, action]),
    [[false, 6, 'assert-value']]);
  await page.getByRole('list', { name: 'Latest run results' }).getByText(/failed at step 6/).waitFor();
  const rerenderedScope = await replay(ui, new URL('/scope-rerender', target), [
    { action: 'assert-value', role: 'textbox', name: 'Reading room alias', value: savedAlias, within: preferences },
  ]);
  assert.deepEqual(rerenderedScope, { passed: false, failedStep: 1, action: 'assert-value' });
  assert.equal(modelRequests.length, afterMixed);
  const suiteBeforeStop = await page.locator('#suite article').allTextContents();
  preserveAlias = true;
  await chooseCount(3);
  holdProposals = true;
  const stopping = submit(runButton, '/api/run');
  await Promise.race([discoveryWaiting.promise, new Promise((_, reject) => {
    const timeout = setTimeout(() => reject(new Error('Discovery did not reach the stop fixture')), 5000);
    timeout.unref();
  })]);
  const stopButton = page.getByRole('button', { name: 'Stop run' });
  assert.equal(await runButton.isDisabled(), true);
  assert.equal(await page.getByLabel('Staging URL').isDisabled(), true);
  assert.deepEqual(await submit(stopButton, '/api/run/cancel'), { status: 202, body: { stopping: true } });
  assert.deepEqual(await stopping, { status: 200, body: { cancelled: true } });
  await status('Run stopped.');
  await stopButton.waitFor({ state: 'hidden' });
  assert.ok(pendingProposals.every(signal => signal.aborted));
  assert.equal(counts.closedContexts, counts.openedContexts);
  assert.deepEqual(await page.locator('#suite article').allTextContents(), suiteBeforeStop);
  assert.equal(await page.getByLabel('Staging URL').isEnabled(), true);
  holdProposals = false;
  await chooseCount(0);
  const nextReplay = await submit(runButton, '/api/run');
  assert.equal(nextReplay.body.replayed[0]?.passed, true);
  assert.equal(modelRequests.length, afterMixed + 3);
  assert.equal(counts.closedContexts, counts.openedContexts);
  receipt = { chromium: ui.version(), discoveredDrafts: first.body.drafts.length, modelRequests: modelRequests.length,
    initialDiscoveryModelRequests: discoveryRequests, recoveredMatchCounts: [0, 0, 2, 2, 2], mixedDuplicateCount: mixed.body.duplicateDiscoveries,
    serverErrorNavigationFailureStep: mixedUnavailable.body.replayed[0].failedStep,
    healthyDiscoveryCompletedAlongsideServerError: mixedUnavailable.body.duplicateDiscoveries === 1,
    serverErrorOpeningStoppedBeforeDiscovery: unavailableStart.body.incompleteDiscoveries[0].proposals === 0,
    iframeServerErrorResponses: widgetResponses,
    exactTextFailureStep: fail.body.replayed[0].failedStep, savedValueReplayPassed: true,
    scopedActionsRetainedInStoredTrajectory: true, ambiguousScopeFailureStep: ambiguous.body.replayed[0].failedStep,
    ambiguousStateActionsRejected: ambiguousStateResults.map(({ action }) => action),
    hiddenSearchDuplicateAllowed: true, visibleSearchDuplicateRejected: ambiguousValue.status === 400,
    wrongFormOutcomeFailureStep: wrongForm.body.replayed[0].failedStep,
    rerenderedScopeValueFailureStep: rerenderedScope.failedStep,
    resetValueFailureStep: settingsFail.body.replayed[0].failedStep, replayAndReviewProviderRequests: 0,
    stoppedProposals: pendingProposals.length, cancelledDraftsSaved: 0, replayPassedAfterStop: true, ...counts };
} finally {
  globalThis.fetch = nativeFetch;
  await Promise.allSettled([...browsers].map(browser => browser.close()));
  await Promise.allSettled([...servers].map(close));
  await rm(scratch, { recursive: true, force: true });
  await assert.rejects(access(scratch), { code: 'ENOENT' });
}
assert.equal(browsers.size, 0);
console.log(JSON.stringify({ ...receipt, disposableDataRemoved: true }, null, 2));
