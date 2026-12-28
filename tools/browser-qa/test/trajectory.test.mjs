import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createBrowserQaServer } from '../src/app.mjs';
import { approvedUrl, discover, modelChooser, normalizeSteps, replay, routeLabel, withChatTarget } from '../src/qa.mjs';

const target = new URL('https://staging.qa.test/search');

test('a trajectory preserves an exact accessible scope through normalization', () => {
  const within = { role: 'form', name: 'Reading room preferences' };
  const steps = [
    { action: 'click', role: 'button', name: 'Save', within },
    { action: 'assert-text', text: 'Saved', within },
  ];
  assert.deepEqual(normalizeSteps(steps), steps);
  for (const invalid of [null, 'form#preferences', { role: 'button', name: 'Save' }, { role: 'form', name: ' ' }]) {
    assert.throws(() => normalizeSteps([{ ...steps[1], within: invalid }]), /accessible container role and name/);
  }
  assert.throws(() => normalizeSteps([{ action: 'assert-path', path: '/preferences', within }]), /Path checks apply to the page/);
});

function requestTo(server, url, body, host = '127.0.0.1:4173') {
  const request = Readable.from(body ? [Buffer.from(JSON.stringify({ url: target.href, ...body }))] : []);
  Object.assign(request, { url, method: body ? 'POST' : 'GET', headers: { host, origin: `http://${host}`, 'content-type': 'application/json' } });
  const { promise, resolve } = Promise.withResolvers();
  const response = Object.assign(new EventEmitter(), {
    headersSent: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(body) { resolve({ status: this.status, body: JSON.parse(body) }); },
  });
  server.emit('request', request, response);
  return { response, completed: promise };
}

function instrumentBrowser(renderResult = query => `Results for ${query}`, inputRole = 'textbox', duplicateButton) {
  const counts = { contexts: 0, closes: 0, searches: 0 };
  return { counts, async newContext() {
    const contextIndex = ++counts.contexts;
    let query = '';
    let result = '';
    return {
      async route() {}, async routeWebSocket() {}, async close() { counts.closes++; },
      async newPage() {
        return {
          goto: async () => {}, setDefaultTimeout() {}, url: () => target.href,
          waitForURL: async predicate => assert.ok(predicate(target)),
          locator: () => ({ ariaSnapshot: async () => `- ${inputRole} "Query"\n- button "Search"` }),
          getByRole(role, { name }) {
            if (role === inputRole && name === 'Query') return { count: async () => 1, getAttribute: async () => inputRole === 'searchbox' ? 'search' : 'text',
              fill: async value => { query = value; } };
            if (role === 'button' && name === 'Search') return { count: async () => 1,
              click: async () => { counts.searches++; result = renderResult(query, contextIndex); } };
            return { count: async () => role === 'button' && name === duplicateButton ? 2 : 0,
              click: async () => assert.fail('An unavailable control must not be clicked') };
          },
          getByText(expected) {
            return { filter: () => ({ first: () => ({ waitFor: async () => { assert.equal(result, expected); } }) }) };
          },
        };
      },
    };
  } };
}

test('approved URL and assertion checks reject out-of-scope input', () => {
  assert.throws(() => approvedUrl('https://staging.qa.test.evil.test/search', new Set([target.origin])));
  assert.throws(() => normalizeSteps([{ action: 'click', role: 'button', name: 'Link' }]));
  assert.throws(() => normalizeSteps([{ action: 'assert-path', path: '//outside.test' }]));
});

test('value checks accept bounded textbox values and wait for one visible field with the exact live value', async () => {
  const step = { action: 'assert-value', role: 'textbox', name: 'Reading room alias', value: 'Cobalt Annex ' };
  assert.deepEqual(normalizeSteps([{ ...step, role: 'searchbox', value: '' }]),
    [{ ...step, role: 'searchbox', value: '' }]);
  for (const invalid of [{ ...step, role: 'button' }, { ...step, value: 12 }, { ...step, value: 'x'.repeat(251) }]) {
    assert.throws(() => normalizeSteps([invalid]), /bounded test value/);
  }

  const nativeSelector = 'input:not([type="password" i]), textarea';
  const native = value => ({ value, matches: selector => selector === nativeSelector });
  const custom = { value: step.value, matches: () => false };
  const correct = native(step.value);
  const visibleElements = [[correct, correct], [correct, custom], [custom], [native(step.value.trimEnd())], [correct]];
  let reads = 0;
  let closed = false;
  const browser = { async newContext() {
    return {
      async route() {}, async routeWebSocket() {}, async close() { closed = true; },
      async newPage() {
        return {
          goto: async () => {}, setDefaultTimeout() {}, url: () => target.href,
          locator: query => query,
          getByRole(role, options) {
            assert.equal(role, step.role);
            assert.deepEqual(options, { name: step.name, exact: true });
            function locator(selector) {
              return { and: locator, filter(options) {
                assert.deepEqual(options, { visible: true });
                return { async evaluateAll(check, value) {
                  const controls = visibleElements[reads++];
                  assert.ok(controls, 'The assertion should finish when one native field has the expected value');
                  return check(selector ? controls.filter(control => control.matches(selector)) : controls, value);
                } };
              } };
            }
            return locator();
          },
        };
      },
    };
  } };
  assert.deepEqual(await replay(browser, target, [step]), { passed: true, checkedSteps: 1 });
  assert.equal(reads, visibleElements.length, 'An additional same-name control makes the assertion ambiguous');
  assert.equal(closed, true);
});

test('a scoped value check waits through a second visible container with no matching field', async () => {
  const within = { role: 'form', name: 'Reading room preferences' };
  const step = { action: 'assert-value', role: 'textbox', name: 'Reading room alias', value: 'Cobalt Annex', within };
  const field = value => ({ value, matches: selector => selector === 'input:not([type="password" i]), textarea' });
  const panels = [
    [{ fields: [field('Restoring…')] }],
    [{ fields: [field(step.value)] }, { fields: [] }],
    [{ fields: [field(step.value)] }],
  ];
  let reads = 0;
  function locator(resolve) {
    return {
      filter: ({ visible }) => { assert.equal(visible, true); return locator(resolve); },
      first: () => locator(() => resolve().slice(0, 1)),
      last: () => locator(() => resolve().slice(-1)),
      and: other => locator(() => {
        const candidates = other.resolve();
        return resolve().filter(item => candidates.includes(item));
      }),
      getByRole: (role, options) => {
        assert.equal(role, step.role);
        assert.deepEqual(options, { name: step.name, exact: true });
        return locator(() => resolve().flatMap(panel => panel.fields));
      },
      async waitFor(options) {
        assert.deepEqual(options, { state: 'visible' });
        assert.equal(resolve().length, 1);
      },
      async evaluateAll(compare, expected) {
        const elements = resolve();
        reads++;
        return compare(elements, expected);
      },
      resolve,
    };
  }
  const browser = { async newContext() {
    return { async route() {}, async routeWebSocket() {}, async close() {}, async newPage() {
      return { goto: async () => {}, setDefaultTimeout() {}, url: () => target.href, getByRole(role, options) {
        assert.equal(role, within.role);
        assert.deepEqual(options, { name: within.name, exact: true });
        return locator(() => {
          assert.ok(panels[reads], 'Replay should stop after the last fixture observation');
          return panels[reads];
        });
      } };
    } };
  } };
  assert.deepEqual(await replay(browser, target, [step]), { passed: true, checkedSteps: 1 });
  assert.equal(reads, 3, 'The other visible container makes the second observation ambiguous');
});

test('discovery stores only a fresh replay that passes and replay needs no chooser', async () => {
  const browser = instrumentBrowser();
  const actions = [{ action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' }, { action: 'click', role: 'button', name: 'Search' },
    { action: 'assert-text', text: 'Results for lighting' }, { finish: true }];
  const draft = await discover(browser, target, 'Shopping search', async () => actions.shift());
  assert.equal(draft.state, 'draft');
  assert.deepEqual(browser.counts, { contexts: 2, closes: 2, searches: 2 });
  assert.deepEqual(await replay(browser, target, draft.steps), { passed: true, checkedSteps: 3 });
  const bad = draft.steps.map(step => step.action === 'assert-text' ? { ...step, text: 'Wrong' } : step);
  assert.deepEqual(await replay(browser, target, bad), { passed: false, failedStep: 3, action: 'assert-text' });
});

test('an exact text check uses the visible copy and fails if only hidden or partial copies remain', async () => {
  const text = 'Preferences saved';
  const step = { action: 'assert-text', text };
  let visibleDuplicate = true;
  let contexts = 0;
  let closed = 0;
  const browser = { async newContext() {
    contexts++;
    return { route() {}, routeWebSocket() {}, close() { closed++; }, newPage() {
      const entries = [{ text, visible: false }, { text: `${text} successfully`, visible: true }];
      const rendered = setImmediate().then(() => { if (visibleDuplicate) entries.push({ text, visible: true }); });
      return { goto() {}, setDefaultTimeout() {}, url: () => target.href, locator: () => ({ ariaSnapshot: () => '- status: Preferences' }),
        getByText(expected, options) {
          assert.deepEqual(options, { exact: true });
          const locator = visibleOnly => ({
            filter(settings) { assert.deepEqual(settings, { visible: true }); return locator(true); },
            first: () => ({ async waitFor(settings) {
              assert.deepEqual(settings, { state: 'visible' });
              await rendered;
              const first = entries.find(entry => entry.text === expected && (!visibleOnly || entry.visible));
              if (!first?.visible) throw new Error('The first matching text is hidden or absent');
            } }),
          });
          return locator(false);
        },
      };
    } };
  } };
  assert.deepEqual(await replay(browser, target, [step]), { passed: true, checkedSteps: 1 });
  const draft = await discover(browser, target, 'Verify confirmation text', ({ history }) => history.length ? { finish: true } : step);
  assert.deepEqual(draft.steps, [step]);
  visibleDuplicate = false;
  assert.deepEqual(await replay(browser, target, draft.steps), { passed: false, failedStep: 1, action: 'assert-text' });
  assert.equal(contexts, 4);
  assert.equal(closed, contexts);
});

test('discovery and replay can fill a native search input by its accessible role', async () => {
  const browser = instrumentBrowser(undefined, 'searchbox');
  const steps = [{ action: 'fill', role: 'searchbox', name: 'Query', value: 'cobalt' }, { action: 'click', role: 'button', name: 'Search' },
    { action: 'assert-text', text: 'Results for cobalt' }];
  const draft = await discover(browser, target, 'Verify search', async ({ snapshot, history }) => {
    assert.match(snapshot, /searchbox "Query"/);
    return steps[history.length] ?? { finish: true };
  });
  assert.deepEqual(draft.steps, steps);
  assert.deepEqual(await replay(browser, target, draft.steps), { passed: true, checkedSteps: 3 });
  assert.deepEqual(browser.counts, { contexts: 3, closes: 3, searches: 3 });
});

// T2. A fictional filter updates the route after the control change returns.
test('a native filter can produce a trajectory and replay waits for the approved URL', async () => {
  const filtered = new URL('/search?collection=cobalt', target);
  const steps = [{ action: 'select', role: 'combobox', name: 'Collection', label: 'Cobalt' },
    { action: 'assert-path', path: '/search?collection=cobalt' }];
  assert.throws(() => normalizeSteps([{ ...steps[0], label: ' ' }, steps[1]]), /exact option label/);
  assert.throws(() => normalizeSteps([{ ...steps[0], role: 'button' }, steps[1]]), /native dropdown or list/);
  let opens = 0;
  let closes = 0;
  let waits = 0;
  let selections = 0;
  const browser = { async newContext() {
    opens++;
    return {
      async route() {}, async routeWebSocket() {}, async close() { closes++; },
      async newPage() {
        let current = target;
        let navigation;
        return {
          goto: async () => {}, setDefaultTimeout() {}, url: () => current.href,
          locator: () => ({ ariaSnapshot: async () => '- combobox "Collection":\n  - option "Cobalt"' }),
          getByRole(role, options) {
            assert.equal(role, 'combobox');
            assert.deepEqual(options, { name: 'Collection', exact: true });
            return { count: async () => 1, async selectOption(option) {
              assert.deepEqual(option, { label: 'Cobalt' });
              selections++;
              navigation = setImmediate().then(() => { current = filtered; });
            } };
          },
          async waitForURL(matches, options) {
            waits++;
            assert.equal(current, target);
            assert.deepEqual(options, { waitUntil: 'domcontentloaded' });
            assert.equal(matches(new URL(filtered.pathname + filtered.search, 'https://unapproved.test')), false);
            await navigation;
            if (!matches(current)) throw new Error('URL did not match');
          },
        };
      },
    };
  } };
  const draft = await discover(browser, target, 'Filter by collection', async ({ snapshot, history }) => {
    assert.match(snapshot, /option "Cobalt"/);
    return steps[history.length] ?? { finish: true };
  });
  assert.deepEqual(draft.steps, steps);
  assert.deepEqual(await replay(browser, target, steps), { passed: true, checkedSteps: 2 });
  assert.deepEqual(await replay(browser, target, [steps[0], { ...steps[1], path: '/search?collection=olive' }]),
    { passed: false, failedStep: 2, action: 'assert-path' });
  assert.deepEqual({ opens, closes, waits, selections }, { opens: 4, closes: 4, waits: 4, selections: 4 });
});

// T2. The fictional settings page reloads the saved selection after submitting.
test('discovery and stored replay check the selected option after a form rerender', { timeout: 3000 }, async t => {
  const control = { role: 'combobox', name: 'Collection' };
  const expected = { action: 'assert-selected', ...control, label: 'Cobalt' };
  const steps = [{ action: 'select', ...control, label: 'Cobalt' },
    { action: 'click', role: 'button', name: 'Save' }, expected];
  assert.deepEqual(normalizeSteps([{ ...expected, role: 'listbox' }]), [{ ...expected, role: 'listbox' }]);
  assert.throws(() => normalizeSteps([{ ...expected, role: 'option' }]), /native dropdown or list/);
  assert.throws(() => normalizeSteps([{ ...expected, label: ' ' }]), /exact option label/);

  const root = await mkdtemp(join(tmpdir(), 'browser-qa-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outbound = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const { instructions, input } = JSON.parse(options.body);
    assert.match(instructions, /Use assert-selected with the native control and exact accessible option name/);
    const { history, snapshot } = JSON.parse(input.slice(input.indexOf('\n') + 1));
    assert.match(snapshot, /combobox "Collection"/);
    const action = steps[history.length] ?? { finish: true };
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(action) }] }] });
  });
  let persists = true;
  let contexts = 0;
  let closes = 0;
  let waits = 0;
  let absentReads = 0;
  const browser = { async close() {}, async newContext() {
    contexts++;
    return { async route() {}, async routeWebSocket() {}, async close() { closes++; }, async newPage() {
      let selected = 'Olive';
      let available = true;
      let reopened;
      return { async goto() {}, setDefaultTimeout() {}, url: () => target.href,
        locator: selector => selector === 'body' ? { ariaSnapshot: async () => '- combobox "Collection"' } : selector,
        getByRole(role, options) {
          if (role === 'button') {
            assert.deepEqual(options, { name: 'Save', exact: true });
            return { count: async () => 1, async click() {
              assert.equal(selected, 'Cobalt');
              selected = 'Olive';
              available = false;
              reopened = setImmediate().then(() => {
                if (persists) selected = 'Cobalt';
                available = true;
              });
            } };
          }
          if (role === 'option') {
            assert.equal(options.exact, true);
            assert.equal(options.includeHidden, true);
            assert.ok(['Cobalt', 'Olive'].includes(options.name));
            return { and(selector) { assert.equal(selector, 'option:checked'); return { checkedLabel: options.name }; } };
          }
          assert.equal(role, control.role);
          assert.deepEqual(options, { name: control.name, exact: true });
          return {
            count: async () => 1,
            async selectOption({ label }) { selected = label; },
            filter({ visible }) {
              assert.equal(visible, true);
              return { count: async () => {
                if (!available) absentReads++;
                return Number(available);
              }, and(selector) {
                assert.equal(selector, 'select');
                return { filter({ has }) { return { async waitFor(waitOptions) {
                  assert.deepEqual(waitOptions, { state: 'visible' });
                  assert.equal(selected, 'Olive');
                  waits++;
                  await reopened;
                  assert.equal(selected, has.checkedLabel);
                } }; } };
              } };
            },
          };
        },
      };
    } };
  } };
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]),
    dataDirectory: pathToFileURL(root + '/'), launch: async () => browser, choose: () => modelChooser('synthetic-fixture-key') });
  const request = (url, body) => requestTo(server, url, body).completed;
  const found = await request('/api/run', { discover: 1 });
  assert.equal(found.status, 200);
  const [draft] = found.body.drafts;
  assert.deepEqual(draft.steps, steps);
  assert.deepEqual({ contexts, closes, waits }, { contexts: 2, closes: 2, waits: 2 });

  const wrong = await request('/api/trajectory', { action: 'refine', id: draft.id,
    steps: [...steps.slice(0, -1), { ...expected, label: 'Olive' }] });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error, /failed verification at step 3/);
  const [retained] = (await request(`/api/suite?url=${encodeURIComponent(target.href)}`)).body;
  assert.deepEqual(retained, draft);
  const saved = await request('/api/trajectory', { action: 'store', id: draft.id, steps });
  assert.equal(saved.body.state, 'stored');
  assert.deepEqual(saved.body.steps, steps);
  const [passed] = (await request('/api/run', { discover: 0 })).body.replayed;
  assert.equal(passed.passed, true);
  assert.equal(passed.checkedSteps, 3);

  persists = false;
  const [failed] = (await request('/api/run', { discover: 0 })).body.replayed;
  assert.deepEqual(failed, { id: draft.id, title: draft.title, passed: false, failedStep: 3, action: 'assert-selected' });
  assert.equal(outbound.mock.callCount(), 4);
  assert.deepEqual({ contexts, closes, waits }, { contexts: 6, closes: 6, waits: 6 });
  assert.equal(absentReads, 6);
});

// T2. A fictional preferences form changes checkbox and switch state in place.
test('discovery and stored replay verify checked and unchecked control states', { timeout: 3000 }, async t => {
  const notifications = { role: 'checkbox', name: 'Show previews' };
  const compactMode = { role: 'switch', name: 'Compact display' };
  const steps = [{ action: 'check', ...notifications }, { action: 'assert-checked', ...notifications, checked: true },
    { action: 'uncheck', ...notifications }, { action: 'assert-checked', ...notifications, checked: false },
    { action: 'click', ...compactMode }, { action: 'assert-checked', ...compactMode, checked: true }];
  assert.throws(() => normalizeSteps([{ ...steps[1], checked: 'true' }]), /boolean checked state/);
  assert.throws(() => normalizeSteps([{ ...steps[1], role: 'button' }]), /checkbox, radio or switch/);
  assert.throws(() => normalizeSteps([{ ...steps[2], role: 'radio' }, steps[3]]), /Uncheck applies to a checkbox/);
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-preferences-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let updates = true;
  let duplicateSwitch = false;
  let modelCalls = 0;
  let contexts = 0;
  let closes = 0;
  let waits = 0;
  const browser = { async close() {}, async newContext() {
    contexts++;
    return { async route() {}, async routeWebSocket() {}, async close() { closes++; }, async newPage() {
      const checked = new Map([[notifications.name, false], [compactMode.name, false]]);
      let changed;
      return { async goto() {}, setDefaultTimeout() {}, url: () => target.href,
        locator: () => ({ ariaSnapshot: async () => '- checkbox "Show previews"\n- switch "Compact display"' }),
        getByRole(role, options) {
          const { name, exact } = options;
          assert.equal(role, name === notifications.name ? 'checkbox' : 'switch');
          assert.equal(exact, true);
          if ('checked' in options) return { expectedState: options.checked };
          return { count: async () => 1, async check() { checked.set(name, true); }, async uncheck() { checked.set(name, false); },
            async click() { changed = setImmediate().then(() => { if (updates) checked.set(name, true); }); },
            filter({ visible }) {
              assert.equal(visible, true);
              return { count: async () => duplicateSwitch && name === compactMode.name ? 2 : 1,
                and({ expectedState }) {
                  return { async waitFor(waitOptions) {
                    assert.deepEqual(waitOptions, { state: 'visible' });
                    waits++;
                    await changed;
                    assert.equal(checked.get(name), expectedState);
                  } };
                },
              };
            },
          };
        },
      };
    } };
  } };
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]),
    dataDirectory: pathToFileURL(root + '/'), launch: async () => browser, choose: () => async ({ history }) => {
      modelCalls++;
      return steps[history.length] ?? { finish: true };
    },
  });
  const { body: found } = await requestTo(server, '/api/run', { discover: 1 }).completed;
  const [draft] = found.drafts;
  assert.deepEqual(draft.steps, steps);
  assert.deepEqual({ contexts, closes, waits }, { contexts: 2, closes: 2, waits: 6 });
  const saved = await requestTo(server, '/api/trajectory', { action: 'store', id: draft.id, steps }).completed;
  assert.equal(saved.body.state, 'stored');
  assert.deepEqual(saved.body.steps, steps);
  const passing = (await requestTo(server, '/api/run', { discover: 0 }).completed).body.replayed[0];
  assert.equal(passing.passed, true);
  assert.equal(passing.checkedSteps, 6);
  updates = false;
  const failing = (await requestTo(server, '/api/run', { discover: 0 }).completed).body.replayed[0];
  assert.equal(failing.passed, false);
  assert.equal(failing.failedStep, 6);
  assert.equal(failing.action, 'assert-checked');
  updates = true;
  duplicateSwitch = true;
  const ambiguous = (await requestTo(server, '/api/run', { discover: 0 }).completed).body.replayed[0];
  assert.deepEqual(ambiguous, failing);
  assert.equal(modelCalls, 7);
  assert.deepEqual({ contexts, closes, waits }, { contexts: 6, closes: 6, waits: 17 });
});

// T2. Each simulated context serves the same fictional hash-routed settings page.
test('hash routes inform discovery and replay can match them explicitly', async () => {
  const start = new URL('/search#/home?fixture_parameter=excluded', target);
  const destination = new URL('/search?layout=compact#/settings?panel=theme', target);
  const steps = [{ action: 'click', role: 'link', name: 'Settings' },
    { action: 'assert-path', path: '/search?layout=compact#/settings?panel=theme' }];
  assert.equal(routeLabel(new URL('/search?layout=compact#fixture=excluded', target)), '/search');
  const browser = { async newContext() {
    return {
      async route() {}, async routeWebSocket() {}, async close() {},
      async newPage() {
        let current = start;
        return {
          goto: async () => {}, setDefaultTimeout() {}, url: () => current.href,
          locator: () => ({ ariaSnapshot: async () => '- link "Settings"' }),
          getByRole: () => ({ count: async () => 1, async click() { current = destination; } }),
          async waitForURL(matches) {
            if (!matches(current)) throw new Error('URL did not match');
            assert.equal(matches(new URL(steps[1].path, 'https://unapproved.test')), false);
          },
        };
      },
    };
  } };
  const routes = [];
  const draft = await discover(browser, start, 'Open settings', ({ path, history }) => {
    routes.push(path);
    return steps[history.length] ?? { finish: true };
  });
  assert.deepEqual(routes, ['/search#/home', '/search#/settings', '/search#/settings']);
  assert.deepEqual(draft.steps, steps);
  assert.deepEqual(await replay(browser, start, steps), { passed: true, checkedSteps: 2 });
  assert.deepEqual(await replay(browser, start, [steps[0], { action: 'assert-path', path: '/search?layout=compact' }]),
    { passed: true, checkedSteps: 2 });
  assert.deepEqual(await replay(browser, start, [steps[0], { action: 'assert-path', path: '/search?layout=compact#/billing?panel=theme' }]),
    { passed: false, failedStep: 2, action: 'assert-path' });
});

test('discovery requests JSON explicitly and uses Sol by default while honoring the model override', async t => {
  const context = { goal: 'Verify search', path: '/', snapshot: '- searchbox "Query"', history: [] };
  const action = { action: 'fill', role: 'searchbox', name: 'Query', value: 'cobalt' };
  const models = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const payload = JSON.parse(request.body);
    models.push(payload.model);
    assert.equal(payload.store, false);
    assert.equal(payload.text.format.type, 'json_object');
    const separator = payload.input.indexOf('\n');
    assert.match(payload.input.slice(0, separator), /\bJSON\b/i);
    assert.deepEqual(JSON.parse(payload.input.slice(separator + 1)), context);
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(action) }] }] });
  });
  assert.deepEqual(await modelChooser('fixture-key')(context), action);
  assert.deepEqual(await modelChooser('fixture-key', 'gpt-5-mini-2025-08-07')(context), action);
  assert.deepEqual(models, ['gpt-6.2-sol', 'gpt-5-mini-2025-08-07']);
});

test('cancellation closes a context with a pending replay assertion exactly once', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const assertion = Promise.withResolvers();
  let closes = 0;
  const browser = { async newContext() {
    return {
      async route() {}, async routeWebSocket() {},
      async close() { closes++; assertion.reject(new Error('Fixture context closed')); },
      async newPage() {
        return { async goto() {}, setDefaultTimeout() {}, url: () => target.href,
          getByText: () => ({ filter: () => ({ first: () => ({ waitFor: () => { started.resolve(); return assertion.promise; } }) }) }),
        };
      },
    };
  } };
  const result = replay(browser, target, [{ action: 'assert-text', text: 'Fictional result' }], controller.signal);
  await started.promise;
  controller.abort();
  assert.deepEqual(await result, { passed: false, failedStep: 1, action: 'assert-text' });
  assert.equal(closes, 1);
});

// T2. The chooser and the page both use synthetic test data.
test('discovery can recover from an invalid proposal and a failed read-only assertion', async () => {
  const browser = instrumentBrowser();
  const tried = [];
  const wrongText = { action: 'assert-text', text: 'No results' };
  const correct = [{ action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' },
    { action: 'click', role: 'button', name: 'Search' }, { action: 'assert-text', text: 'Results for lighting' }];
  const choices = [{ finish: true }, { action: 'unknown' }, ...correct.slice(0, 2), wrongText, correct[2], { finish: true }];
  const result = await discover(browser, target, 'Recover a search', async context => {
    tried.push({ feedback: context.feedback, history: [...context.history] });
    return choices.shift();
  });
  assert.deepEqual(tried.slice(0, 3).map(attempt => attempt.feedback?.reason), [undefined, 'assertion-required', 'invalid-action']);
  assert.deepEqual(tried[5], { feedback: { reason: 'assertion-failed', step: wrongText }, history: correct.slice(0, 2) });
  assert.deepEqual(result.steps, correct);
  assert.deepEqual(browser.counts, { contexts: 2, closes: 2, searches: 2 });
});

test('discovery replaces absent and ambiguous controls before any action is sent', async () => {
  const browser = instrumentBrowser(undefined, 'textbox', 'Filter');
  const attempted = [];
  const missing = { action: 'click', role: 'button', name: 'Old search' };
  const ambiguous = { action: 'click', role: 'button', name: 'Filter' };
  const correct = [{ action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' },
    { action: 'click', role: 'button', name: 'Search' }, { action: 'assert-text', text: 'Results for lighting' }];
  const choices = [correct[0], missing, ambiguous, ...correct.slice(1), { finish: true }];
  const draft = await discover(browser, target, 'Recover a renamed control', async context => {
    attempted.push({ feedback: context.feedback, history: [...context.history] });
    return choices.shift();
  });
  assert.deepEqual(attempted.slice(2, 4), [
    { feedback: { reason: 'control-unavailable', step: missing, matches: 0 }, history: [correct[0]] },
    { feedback: { reason: 'control-unavailable', step: ambiguous, matches: 2 }, history: [correct[0]] },
  ]);
  assert.deepEqual(draft.steps, correct);
  assert.deepEqual(browser.counts, { contexts: 2, closes: 2, searches: 2 });
});

test('cancelling while locating the control prevents dispatch', async () => {
  const abort = new AbortController();
  const located = Promise.withResolvers();
  const counting = Promise.withResolvers();
  let closes = 0;
  const browser = { async newContext() {
    return { async route() {}, async routeWebSocket() {}, async close() { closes++; }, async newPage() {
      return { async goto() {}, setDefaultTimeout() {}, url: () => target.href,
        locator: () => ({ ariaSnapshot: async () => '- button "Save"' }),
        getByRole: () => ({ count() { counting.resolve(); return located.promise; },
          click() { assert.fail('A cancelled discovery cannot send an interaction'); } }),
      };
    } };
  } };
  let proposals = 0;
  const run = discover(browser, target, 'Check the save button', async () => {
    proposals++;
    return { action: 'click', role: 'button', name: 'Save' };
  }, [], abort.signal);
  await counting.promise;
  abort.abort(new Error('Cancelled while locating the control'));
  located.resolve(1);
  await assert.rejects(run, error => error === abort.signal.reason);
  assert.equal(proposals, 1);
  assert.equal(closes, 1);
});

test('discovery rejects a path that passed during exploration but fails in a fresh context', async () => {
  const browser = instrumentBrowser((query, contextIndex) => contextIndex === 1 ? `Results for ${query}` : 'Changed results');
  const choices = [{ action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' }, { action: 'click', role: 'button', name: 'Search' },
    { action: 'assert-text', text: 'Incorrect result' }, { action: 'assert-text', text: 'Results for lighting' }, { finish: true }];
  await assert.rejects(discover(browser, target, 'Verify search', async () => choices.shift()), /could not be replayed cleanly/);
  assert.deepEqual(browser.counts, { contexts: 2, closes: 2, searches: 2 });
});

test('discovery requires a passing assertion after its last interaction', async () => {
  const start = { action: 'assert-path', path: '/search' };
  const fill = { action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' };
  const click = { action: 'click', role: 'button', name: 'Search' };
  const outcome = { action: 'assert-text', text: 'Results for lighting' };
  const finish = { finish: true };
  const legacy = [start, fill, click];
  const browser = instrumentBrowser();

  const choices = [...legacy, finish, outcome, finish];
  const feedback = [];
  const draft = await discover(browser, target, 'Check search results', async context => {
    feedback.push(context.feedback);
    return choices.shift();
  });
  assert.deepEqual(feedback[4], { reason: 'outcome-assertion-required' });
  assert.deepEqual(draft.steps, [...legacy, outcome]);
  assert.deepEqual(browser.counts, { contexts: 2, closes: 2, searches: 2 });

  const noOutcome = [...legacy];
  await assert.rejects(discover(browser, target, 'Check search results', async () => noOutcome.shift() ?? finish), /action limit/);
  assert.deepEqual(browser.counts, { contexts: 3, closes: 3, searches: 3 });

  assert.deepEqual(await replay(browser, target, legacy), { passed: true, checkedSteps: 3 });
  const readOnly = await discover(browser, target, 'Check the landing path', async ({ history }) => history.length ? finish : start);
  assert.deepEqual(readOnly.steps, [start]);
});

test('unproductive exploration stays within its proposal limit', async () => {
  const browser = instrumentBrowser();
  let proposals = 0;
  await assert.rejects(discover(browser, target, 'Verify search', async () => {
    proposals++;
    return { finish: true };
  }), /reached its action limit/);
  assert.equal(proposals, 12);
  assert.deepEqual(browser.counts, { contexts: 1, closes: 1, searches: 0 });
});

test('a mixed run reports incomplete explorations in goal order and retains a passing stored replay', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-incomplete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = pathToFileURL(root + '/');
  const stored = { id: 'stored-route', title: 'Landing route', state: 'stored', steps: [{ action: 'assert-path', path: '/search' }] };
  await writeFile(new URL('suite.json', dataDirectory), JSON.stringify({ [target.href]: [stored] }));
  let searches = 0;
  const fixture = instrumentBrowser(query => ++searches === 1 ? `Results for ${query}` : 'Result changed during replay');
  const attempts = new Map();
  const third = [
    { action: 'fill', role: 'textbox', name: 'Query', value: 'test query' },
    { action: 'click', role: 'button', name: 'Search' },
    { action: 'assert-text', text: 'Results for test query' },
    { finish: true },
  ];
  const provider = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const request = JSON.parse(options.body);
    const context = JSON.parse(request.input.slice(request.input.indexOf('\n') + 1));
    const { goal, history } = context;
    attempts.set(goal, (attempts.get(goal) ?? 0) + 1);
    if (goal.includes('distinctive search')) return Response.json({ error: 'fixture-private-provider-detail' }, { status: 503 });
    const missing = { action: 'click', role: 'button', name: 'Old control' };
    if (goal.includes('primary navigation') && attempts.get(goal) > 1) {
      assert.deepEqual(context.feedback, { reason: 'control-unavailable', step: missing, matches: 0 });
    }
    const action = goal.includes('alternate route') ? third[history.length] : missing;
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(action) }] }] });
  });
  const server = await createBrowserQaServer({ port: 4173, dataDirectory, allowedOrigins: new Set([target.origin]),
    launch: async () => ({ ...fixture, close: async () => {} }), choose: () => modelChooser('fixture-key') });
  class Element {
    value = '';
    textContent = '';
    disabled = false;
    handlers = new Map();
    children = [];
    setAttribute() {}
    addEventListener(name, handler) { this.handlers.set(name, handler); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
  }
  const elements = new Map();
  const document = { createElement: () => new Element(), querySelector(selector) {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  } };
  document.querySelector('#url').value = target.href;
  document.querySelector('#discover').value = '3';
  let run;
  runInNewContext(await readFile(new URL('../web/app.js', import.meta.url), 'utf8'), { document, crypto, async fetch(path, options) {
    const response = await requestTo(server, path, options?.body ? JSON.parse(options.body) : undefined).completed;
    if (path === '/api/run') run = response;
    return { ok: response.status < 400, json: async () => response.body };
  } }, { filename: 'web/app.js' });
  await document.querySelector('#run').handlers.get('submit')({ preventDefault() {} });
  assert.equal(run.status, 200);
  const failures = run.body.incompleteDiscoveries;
  assert.deepEqual(failures.map(({ title, ...failure }) => failure), [
    { reason: 'proposal-limit', proposals: 12, completedSteps: 0, lastFeedback: 'control-unavailable' },
    { reason: 'provider', proposals: 1, completedSteps: 0 },
    { reason: 'fresh-replay', proposals: 4, completedSteps: 3, failedStep: 3 },
  ]);
  assert.match(failures[0].title, /primary navigation/);
  assert.match(failures[1].title, /distinctive search/);
  assert.match(failures[2].title, /alternate route/);
  assert.equal(run.body.failedDiscoveries, 3);
  assert.deepEqual(run.body.drafts, []);
  assert.ok(!JSON.stringify(run.body).includes('fixture-private-provider-detail'));
  assert.ok(!JSON.stringify(run.body).includes('test query'));
  assert.deepEqual(run.body.replayed, [{ id: stored.id, title: stored.title, checkedSteps: 1, passed: true }]);
  const lines = document.querySelector('#results').children.map(child => child.textContent);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /Landing route passed/);
  assert.match(lines[1], /Proposal limit reached.*12 proposals requested.*Last control had no unique match/);
  assert.match(lines[2], /Discovery model interrupted.*1 proposal requested.*0 steps completed/);
  assert.match(lines[3], /Fresh replay failed at step 3.*4 proposals requested.*3 steps completed/);
  assert.equal(provider.mock.callCount(), 17);
  assert.deepEqual([...attempts.values()].sort((a, b) => a - b), [1, 4, 12]);
  const replayOnly = await requestTo(server, '/api/run', { discover: 0 }).completed;
  assert.deepEqual(replayOnly.body.replayed, run.body.replayed);
  assert.deepEqual(replayOnly.body.incompleteDiscoveries, []);
  assert.equal(provider.mock.callCount(), 17);
  const suite = await requestTo(server, `/api/suite?url=${encodeURIComponent(target.href)}`).completed;
  assert.deepEqual(suite.body, [stored]);
  assert.equal(fixture.counts.contexts, fixture.counts.closes);
});

test('discovery stops after a failed dispatched interaction and distinguishes browser startup failure', async () => {
  const browser = { async newContext() { throw new Error('fixture-private-browser-detail'); } };
  await assert.rejects(discover(browser, target, 'Check the path', () => assert.fail('No proposal should be requested')), error => {
    assert.deepEqual(error.details, { reason: 'browser', proposals: 0, completedSteps: 0 });
    assert.ok(!error.message.includes('fixture-private-browser-detail'));
    return true;
  });
  const dispatched = instrumentBrowser(() => { throw new Error('Dispatch result is uncertain'); });
  await assert.rejects(discover(dispatched, target, 'Check the path', async () => ({
    action: 'click', role: 'button', name: 'Search',
  })), error => {
    assert.deepEqual(error.details, { reason: 'interaction', proposals: 1, completedSteps: 0, failedStep: 1 });
    return true;
  });
  assert.equal(dispatched.counts.searches, 1);
});

// T2. The instrumented browser serves synthetic streamed chatbot replies.
test('the browser chat target waits for completed replies and releases the context on cancellation', { timeout: 2000 }, async () => {
  const responseSelector = '.reply';
  const completionSelector = '[data-state="complete"]';
  const completionLocator = {};
  const messages = ['Opening hours?', 'How about Saturday?', 'Is there parking?'];
  const answers = ['Weekdays, nine to five.', 'Saturday, ten to noon.'];
  const replies = [{ text: 'A pre-existing welcome message.' }];
  const markerPlacements = ['reply', 'child', 'reply'];
  const cancellation = new AbortController();
  const cancelled = new Error('Cancelled while streaming');
  const waitingForCompletion = Promise.withResolvers();
  let input;
  let contextCount = 0;
  let closes = 0;
  const browser = { async newContext() {
    contextCount++;
    return {
      async route() {}, async routeWebSocket() {}, async close() { closes++; },
      async newPage() {
        return {
          async goto() {}, setDefaultTimeout() {}, url: () => target.href,
          getByRole(role, { name, exact }) {
            assert.equal(exact, true);
            if (role === 'textbox' && name === 'Message') {
              return { getAttribute: async () => 'text', fill: async text => { input = text; } };
            }
            assert.deepEqual([role, name], ['button', 'Send']);
            return { async click() {
              const turn = replies.length - 1;
              assert.equal(input, messages[turn]);
              replies.push({ text: 'Partial reply', answer: answers[turn], placement: markerPlacements[turn] });
            } };
          },
          locator(selector) {
            if (selector === completionSelector) return completionLocator;
            assert.equal(selector, responseSelector);
            return { count: async () => replies.length, nth(index) {
              const reply = replies[index];
              const waitForCompletion = (...placements) => async ({ state, signal }) => {
                assert.equal(state, 'attached');
                assert.ok(placements.includes(reply.placement), `Expected completion marker on ${reply.placement}`);
                if (reply.answer === undefined) {
                  waitingForCompletion.resolve();
                  assert.equal(signal, cancellation.signal);
                  await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
                }
                reply.text = reply.answer;
              };
              const childLocator = { waitFor: waitForCompletion('child') };
              return {
                async waitFor({ state }) { assert.equal(state, 'visible'); assert.equal(reply.text, 'Partial reply'); },
                async innerText() { return reply.text; },
                locator(marker) { assert.equal(marker, completionSelector); return childLocator; },
                and(marker) {
                  assert.equal(marker, completionLocator);
                  return { or(child) {
                    assert.equal(child, childLocator);
                    return { first: () => ({ waitFor: waitForCompletion('reply', 'child') }) };
                  } };
                },
              };
            } };
          },
        };
      },
    };
  } };
  const config = { inputName: 'Message', submitName: 'Send', responseSelector, completionSelector };
  const expectedCancellation = assert.rejects(withChatTarget(browser, target, config, async exchange => {
    for (const [turn, answer] of answers.entries()) assert.equal(await exchange(messages[turn]), answer);
    await exchange(messages.at(-1), { signal: cancellation.signal });
  }), error => error === cancelled);
  await waitingForCompletion.promise;
  cancellation.abort(cancelled);
  await expectedCancellation;
  assert.equal(contextCount, 1);
  assert.equal(closes, 1);
});

test('the HTTP handler runs parallel discovery and preserves a full suite through refinement, storage, replay and discard', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = pathToFileURL(root + '/');
  const steps = [{ action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' }, { action: 'click', role: 'button', name: 'Search' },
    { action: 'assert-text', text: 'Results for lighting' }];
  const newSteps = [{ action: 'fill', role: 'textbox', name: 'Query', value: 'shades' }, steps[1], { action: 'assert-text', text: 'Results for shades' }];
  const saved = Array.from({ length: 100 }, (_, index) => ({ id: `stored-${index}`, title: `Search ${index}`, state: 'stored', steps }));
  await writeFile(new URL('suite.json', dataDirectory), JSON.stringify({ [target.href]: saved }));
  const firstProposals = new Set();
  const allStarted = Promise.withResolvers();
  const firstReplaySearched = Promise.withResolvers();
  let firstStoredSearchAt;
  const fixture = instrumentBrowser(query => {
    firstStoredSearchAt ??= firstProposals.size;
    firstReplaySearched.resolve();
    return `Results for ${query}`;
  });
  let contextCount = 0;
  let peak = 0;
  const browser = { ...fixture, async newContext() {
    const context = await fixture.newContext();
    peak = Math.max(peak, ++contextCount);
    return { ...context, async close() { await context.close(); contextCount--; } };
  } };
  const replayCountsAtFirstProposal = [];
  let discoveries = 0;
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]), dataDirectory,
    launch: async () => ({ ...browser, close: async () => {} }), choose: () => {
      discoveries++;
      const firstGoal = 'Verify one primary navigation journey and its destination.';
      return async ({ goal, history, coverage }) => {
        if (!history.length) {
          firstProposals.add(goal);
          replayCountsAtFirstProposal.push(browser.counts.searches);
          if (firstProposals.size === 3) allStarted.resolve();
          await Promise.all([allStarted.promise, firstReplaySearched.promise]);
        }
        assert.deepEqual(coverage.slice(0, 2), ['fill textbox Query', 'click button Search']);
        assert.ok(coverage.every(entry => !entry.includes('lighting')));
        const actions = goal === firstGoal ? steps : newSteps;
        return actions[history.length] ?? { finish: true };
      };
    } });
  const request = (url, body, host) => requestTo(server, url, body, host).completed;
  const listing = `/api/suite?url=${encodeURIComponent(target.href)}`;
  assert.equal((await request(listing, undefined, 'unapproved.test')).status, 404);
  const discovery = (await request('/api/run', { discover: 3 })).body;
  assert.equal(discovery.replayed.length, 100);
  assert.deepEqual(discovery.replayed.map(item => item.id), saved.map(item => item.id));
  assert.ok(replayCountsAtFirstProposal.every(count => count < saved.length),
    `Discovery waited for ${replayCountsAtFirstProposal.join(', ')} stored replays`);
  assert.ok(firstStoredSearchAt > 0, 'A stored replay should make progress while discovery proposals are pending');
  assert.equal(peak, 4);
  assert.equal(contextCount, 0);
  assert.equal(firstProposals.size, 3);
  assert.equal(discovery.failedDiscoveries, 0);
  assert.equal(discovery.duplicateDiscoveries, 2);
  assert.equal(discovery.drafts.length, 1);
  assert.deepEqual(browser.counts, { contexts: 105, closes: 105, searches: 105 });
  const [draft] = discovery.drafts;
  assert.deepEqual(draft.steps, newSteps);
  const catalog = (await request(listing)).body;
  assert.equal(catalog.length, 101);
  assert.equal(catalog[0].id, 'stored-0');
  const edited = newSteps.map(step => step.action === 'assert-text' ? { ...step, text: 'Unexpected results' } : step);
  assert.equal((await request('/api/trajectory', { action: 'refine', id: draft.id, steps: edited })).status, 400);
  const verified = [{ ...newSteps[0], value: 'outdoor shades' }, newSteps[1], { action: 'assert-text', text: 'Results for outdoor shades' }];
  const refinement = await request('/api/trajectory', { action: 'refine', id: draft.id, steps: verified });
  assert.equal(refinement.status, 200);
  assert.deepEqual(refinement.body.steps, verified);
  const invalidStore = await request('/api/trajectory', { action: 'store', id: draft.id, steps: edited });
  assert.equal(invalidStore.status, 400);
  assert.match(invalidStore.body.error, /failed verification at step 3/);
  assert.deepEqual((await request(listing)).body.find(item => item.id === draft.id), refinement.body);
  const finalEdit = [{ ...verified[0], value: 'indoor shades' }, verified[1], { action: 'assert-text', text: 'Results for indoor shades' }];
  const stored = await request('/api/trajectory', { action: 'store', id: draft.id, steps: finalEdit });
  assert.equal(stored.status, 200);
  assert.equal(stored.body.state, 'stored');
  assert.deepEqual(stored.body.steps, finalEdit);
  assert.deepEqual((await request('/api/trajectory', { action: 'store', id: draft.id })).body, stored.body);
  const replayRun = (await request('/api/run', { discover: 0 })).body;
  assert.equal(replayRun.replayed.length, 101);
  assert.ok(replayRun.replayed.every(item => item.passed));
  assert.equal(discoveries, 1);
  assert.equal((await request('/api/trajectory', { action: 'discard', id: draft.id })).body.state, 'discarded');
  assert.equal((await request('/api/run', { discover: 0 })).body.replayed.length, 100);
});

// T2. Identical fictional discoveries share a fresh result within one run.
test('identical discoveries share one failed confirmation and retry in a new run', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-discovery-confirmation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = pathToFileURL(root + '/');
  const steps = [
    { action: 'fill', role: 'textbox', name: 'Query', value: 'fixture result' },
    { action: 'click', role: 'button', name: 'Search' },
    { action: 'assert-text', text: 'Results for fixture result' },
  ];
  const flaky = instrumentBrowser((query, context) => context <= 3 ? `Results for ${query}` : 'Result unavailable');
  const stable = instrumentBrowser();
  const launches = [flaky, stable];
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]), dataDirectory,
    launch: async () => ({ ...launches.shift(), close: async () => {} }),
    choose: () => async ({ history }) => steps[history.length] ?? { finish: true },
  });
  const listing = `/api/suite?url=${encodeURIComponent(target.href)}`;
  const failure = await requestTo(server, '/api/run', { discover: 3 }).completed;
  assert.equal(failure.status, 200);
  assert.equal(failure.body.failedDiscoveries, 3);
  assert.equal(failure.body.duplicateDiscoveries, 0);
  assert.deepEqual(failure.body.incompleteDiscoveries.map(({ title, ...item }) => item),
    Array(3).fill({ reason: 'fresh-replay', proposals: 4, completedSteps: 3, failedStep: 3 }));
  assert.deepEqual(failure.body.drafts, []);
  assert.deepEqual((await requestTo(server, listing).completed).body, []);
  assert.deepEqual(flaky.counts, { contexts: 4, closes: 4, searches: 4 });

  const success = await requestTo(server, '/api/run', { discover: 3 }).completed;
  assert.equal(success.status, 200);
  assert.equal(success.body.failedDiscoveries, 0);
  assert.equal(success.body.duplicateDiscoveries, 2);
  assert.equal(success.body.drafts.length, 1);
  assert.equal(success.body.drafts[0].title, failure.body.incompleteDiscoveries[0].title);
  assert.deepEqual(success.body.drafts[0].steps, steps);
  assert.deepEqual((await requestTo(server, listing).completed).body, success.body.drafts);
  assert.deepEqual(stable.counts, { contexts: 4, closes: 4, searches: 4 });
});

// T2. Simulate a client disconnect while multiple discoveries await the same confirmation.
test('disconnecting a shared confirmation closes its context and saves no draft', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-confirmation-abort-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = instrumentBrowser();
  const verifying = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const browser = { ...fixture, async newContext() {
    const isConfirmation = fixture.counts.contexts >= 3;
    const context = await fixture.newContext();
    if (!isConfirmation) return context;
    return { ...context, async newPage() {
      const page = await context.newPage();
      return { ...page, async waitForURL() { verifying.resolve(); await pending.promise; } };
    }, async close() {
      pending.reject(new Error('Confirmation context closed'));
      await context.close();
    } };
  }, async close() { closed.resolve(); } };
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]),
    dataDirectory: pathToFileURL(root + '/'), launch: async () => browser,
    choose: () => async ({ history }) => history.length ? { finish: true } : { action: 'assert-path', path: '/search' },
  });
  const { response } = requestTo(server, '/api/run', { discover: 3 });
  try {
    await verifying.promise;
    await setImmediate();
    assert.deepEqual(fixture.counts, { contexts: 4, closes: 3, searches: 0 });
  } finally {
    response.destroyed = true;
    response.emit('close');
  }
  await closed.promise;
  assert.deepEqual(fixture.counts, { contexts: 4, closes: 4, searches: 0 });
  assert.deepEqual((await requestTo(server, `/api/suite?url=${encodeURIComponent(target.href)}`).completed).body, []);
});

// T2. Exercise the editor's API against a fictional search form and a pre-rule suite.
test('refine and store require a final assertion without breaking stored legacy replays', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-final-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = pathToFileURL(root + '/');
  const legacy = [
    { action: 'assert-path', path: '/search' },
    { action: 'fill', role: 'textbox', name: 'Query', value: 'lighting' },
    { action: 'click', role: 'button', name: 'Search' },
  ];
  const confirmed = [...legacy, { action: 'assert-text', text: 'Results for lighting' }];
  const items = [
    { id: 'current-draft', state: 'draft', title: 'Current draft', steps: confirmed },
    { id: 'legacy-draft', state: 'draft', title: 'Older draft', steps: legacy },
    { id: 'legacy-stored', state: 'stored', title: 'Older stored trajectory', steps: legacy },
  ];
  await writeFile(new URL('suite.json', dataDirectory), JSON.stringify({ [target.href]: items }));
  const browser = instrumentBrowser();
  let launches = 0;
  const server = await createBrowserQaServer({
    port: 4173, dataDirectory, allowedOrigins: new Set([target.origin]),
    choose: () => assert.fail('Trajectory review and replay require no model'),
    launch: async () => {
      launches++;
      return { ...browser, close: async () => {} };
    },
  });
  const request = (url, body) => requestTo(server, url, body).completed;
  for (const edit of [
    { id: 'current-draft', action: 'refine', steps: legacy },
    { id: 'current-draft', action: 'store', steps: legacy },
    { id: 'legacy-draft', action: 'store' },
    { id: 'legacy-stored', action: 'store', steps: legacy },
  ]) {
    const rejected = await request('/api/trajectory', edit);
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /End with a passing assertion/);
  }
  assert.equal(launches, 0);
  assert.deepEqual((await request(`/api/suite?url=${encodeURIComponent(target.href)}`)).body, items);

  const repeatedStore = await request('/api/trajectory', { id: 'legacy-stored', action: 'store' });
  assert.equal(repeatedStore.status, 200);
  assert.deepEqual(repeatedStore.body, items[2]);
  const correctedStore = await request('/api/trajectory', { id: 'legacy-draft', action: 'store', steps: confirmed });
  assert.equal(correctedStore.status, 200);
  assert.equal(correctedStore.body.state, 'stored');
  assert.deepEqual(correctedStore.body.steps, confirmed);
  const replayed = await request('/api/run', { discover: 0 });
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.body.replayed.map(item => [item.id, item.passed, item.checkedSteps]),
    [['legacy-draft', true, 4], ['legacy-stored', true, 3]]);
  assert.equal(launches, 3);
  assert.deepEqual(browser.counts, { contexts: 4, closes: 4, searches: 4 });
});

// T2. The real request handler and chooser use fictional browser and provider responses.
test('stopping a run requires its ID and target and acknowledges cancellation after cleanup', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-operator-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = pathToFileURL(root + '/');
  const before = [{ id: 'stored', title: 'Stored path', state: 'stored', steps: [{ action: 'assert-path', path: '/search' }] }];
  await writeFile(new URL('suite.json', dataDirectory), JSON.stringify({ [target.href]: before }));
  const fixture = instrumentBrowser();
  const started = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  t.after(closed.resolve);
  const signals = [];
  let launches = 0;
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]), dataDirectory,
    choose: () => (_context, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      signals.push(signal);
      if (signals.length === 3) started.resolve();
    }),
    async launch() {
      const index = ++launches;
      return { ...fixture, async close() {
        if (index === 1) {
          closing.resolve();
          await closed.promise;
        }
      } };
    },
  });
  const runId = crypto.randomUUID();
  const run = requestTo(server, '/api/run', { runId, discover: 3 });
  t.after(() => run.response.emit('close'));
  await started.promise;
  const cancel = data => requestTo(server, '/api/run/cancel', data).completed;
  assert.equal((await cancel({ runId: crypto.randomUUID() })).status, 409);
  assert.equal((await cancel({ runId, url: new URL('/different', target).href })).status, 409);
  assert.ok(signals.every(signal => !signal.aborted));
  assert.equal((await cancel({ runId })).status, 202);
  await closing.promise;
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(fixture.counts.contexts, fixture.counts.closes);
  assert.equal((await requestTo(server, '/api/run', { discover: 0 }).completed).status, 409);
  closed.resolve();
  assert.deepEqual(await run.completed, { status: 200, body: { cancelled: true } });
  assert.deepEqual((await requestTo(server, `/api/suite?url=${encodeURIComponent(target.href)}`).completed).body, before);
  assert.equal((await cancel({ runId })).status, 409);
  const retry = await requestTo(server, '/api/run', { discover: 0 }).completed;
  assert.equal(retry.body.replayed[0].passed, true);
  assert.equal(launches, 2);
});

test('disconnecting a mixed run cancels active contexts and stops queued replays', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-qa-abort-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = pathToFileURL(root + '/');
  const stored = ['first', 'queued'].map(id => ({ id, title: id, state: 'stored', steps: [{ action: 'assert-path', path: '/search' }] }));
  await writeFile(new URL('suite.json', dataDirectory), JSON.stringify({ [target.href]: stored }));
  const fixture = instrumentBrowser();
  const replayStarted = Promise.withResolvers();
  const replayWait = Promise.withResolvers();
  let holdReplay = true;
  const browser = { ...fixture, async newContext() {
    const context = await fixture.newContext();
    let waiting = false;
    return { ...context,
      async newPage() {
        const page = await context.newPage();
        return { ...page, async waitForURL(predicate) {
          if (!holdReplay) return page.waitForURL(predicate);
          holdReplay = false;
          waiting = true;
          replayStarted.resolve();
          return replayWait.promise;
        } };
      },
      async close() {
        if (waiting) replayWait.reject(new Error('Replay context closed'));
        await context.close();
      },
    };
  } };
  const pending = [];
  const allStarted = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let browserCloses = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const { signal } = request;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      pending.push(signal);
      if (pending.length === 3) allStarted.resolve();
    });
  });
  const server = await createBrowserQaServer({ port: 4173, allowedOrigins: new Set([target.origin]),
    dataDirectory, choose: () => modelChooser('fixture-key'),
    launch: async () => ({ ...browser, async close() { browserCloses++; closed.resolve(); } }),
  });
  let sentBytes = 0;
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) { sentBytes += chunk.length; done(); },
  });
  socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
  t.after(() => socket.destroy());
  server.emit('connection', socket);
  const body = JSON.stringify({ url: target.href, discover: 3 });
  socket.push(Buffer.from([
    'POST /api/run HTTP/1.1',
    'Host: 127.0.0.1:4173',
    'Origin: http://127.0.0.1:4173',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '', body,
  ].join('\r\n')));
  await Promise.all([allStarted.promise, replayStarted.promise]);
  assert.equal(browser.counts.contexts, 4);
  socket.destroy();
  await closed.promise;
  await setImmediate();
  assert.ok(pending.every(signal => signal.aborted));
  assert.equal(sentBytes, 0);
  assert.deepEqual(browser.counts, { contexts: 4, closes: 4, searches: 0 });
  assert.equal(browserCloses, 1);
  assert.deepEqual((await requestTo(server, `/api/suite?url=${encodeURIComponent(target.href)}`).completed).body, stored);
  const retry = await requestTo(server, '/api/run', { discover: 0 }).completed;
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body.replayed.map(result => [result.id, result.passed]), [['first', true], ['queued', true]]);
  assert.equal(pending.length, 3);
  assert.equal(browserCloses, 2);
});
