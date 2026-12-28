const input = document.querySelector('#url');
const status = document.querySelector('#status');
const suite = document.querySelector('#suite');
const results = document.querySelector('#results');
const stop = document.querySelector('#stop');
const edits = new Map();
let targetRevision = 0;
let suiteRequest = 0;
let activeRun;

input.addEventListener('input', () => {
  targetRevision++;
  edits.clear();
  suite.replaceChildren();
  results.replaceChildren();
  status.textContent = '';
});

async function api(path, payload) {
  const response = await fetch(path, payload ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) } : undefined);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function node(type, text) { const element = document.createElement(type); element.textContent = text; return element; }

async function showSuite(url, revision) {
  const request = ++suiteRequest;
  const records = (await api(`/api/suite?url=${encodeURIComponent(url)}`)).filter(record => record.state !== 'discarded');
  if (targetRevision !== revision || request !== suiteRequest) return;
  suite.replaceChildren();
  if (!records.length) suite.append(node('p', 'No trajectories yet. Explore paths to create a draft.'));
  for (const item of records) {
    const card = node('article', '');
    const state = item.state === 'stored' ? 'Stored' : 'Draft';
    const badge = node('small', state);
    card.append(node('h3', item.title), badge);
    const editor = node('textarea', '');
    const saved = JSON.stringify(item.steps, null, 2);
    editor.value = edits.get(item.id) ?? saved;
    function updateBadge() { badge.textContent = editor.value === saved ? state : `${state} · unsaved edits`; }
    updateBadge();
    editor.addEventListener('input', () => { edits.set(item.id, editor.value); updateBadge(); });
    editor.rows = Math.min(14, Math.max(5, item.steps.length * 3));
    editor.setAttribute('aria-label', `Actions for ${item.title}`);
    card.append(editor);
    const actions = node('div', '');
    actions.className = 'actions';
    for (const action of ['refine', ...(item.state === 'draft' ? ['store'] : []), 'discard']) {
      const button = node('button', action[0].toUpperCase() + action.slice(1));
      button.addEventListener('click', async () => {
        button.disabled = true;
        const submitted = editor.value;
        try {
          const steps = action === 'discard' ? undefined : JSON.parse(submitted);
          await api('/api/trajectory', { url, action, id: item.id, steps });
          if (targetRevision === revision) {
            if (action === 'discard' || edits.get(item.id) === submitted) edits.delete(item.id);
            status.textContent = { refine: 'Changes verified and saved.', store: 'Trajectory stored.', discard: 'Trajectory discarded.' }[action];
            await showSuite(url, revision);
          }
        } catch (error) {
          if (targetRevision === revision) status.textContent = error.message;
        }
        finally { button.disabled = false; }
      });
      actions.append(button);
    }
    card.append(actions);
    suite.append(card);
  }
}

document.querySelector('#load').addEventListener('click', async () => {
  if (!input.reportValidity()) return;
  const revision = targetRevision;
  try {
    await showSuite(input.value, revision);
    if (targetRevision === revision) status.textContent = 'Suite loaded.';
  } catch (error) {
    if (targetRevision === revision) status.textContent = error.message;
  }
});

stop.addEventListener('click', async () => {
  const run = activeRun;
  if (!run || stop.disabled) return;
  stop.disabled = true;
  status.textContent = 'Stopping trajectories…';
  try { await api('/api/run/cancel', run); }
  catch (error) {
    if (activeRun === run) {
      status.textContent = error.message;
      stop.disabled = false;
    }
  }
});

document.querySelector('#run').addEventListener('submit', async event => {
  event.preventDefault();
  const url = input.value;
  const revision = targetRevision;
  const trigger = document.querySelector('#execute');
  if (trigger.disabled) return;
  activeRun = { url, runId: crypto.randomUUID() };
  trigger.disabled = true;
  input.disabled = true;
  stop.hidden = false;
  stop.disabled = false;
  results.replaceChildren();
  status.textContent = 'Running trajectories…';
  try {
    const run = await api('/api/run', { ...activeRun, discover: Number(document.querySelector('#discover').value) });
    activeRun = undefined;
    stop.hidden = true;
    if (run.cancelled) {
      status.textContent = 'Run stopped.';
      return;
    }
    const reasons = { browser: 'Browser interrupted', provider: 'Discovery model interrupted', interaction: 'Interaction failed',
      'proposal-limit': 'Proposal limit reached', 'fresh-replay': 'Fresh replay failed' };
    const explanations = { 'invalid-action': 'Last proposal was invalid', 'assertion-failed': 'Last check failed',
      'control-unavailable': 'Last control had no unique match', 'scope-unavailable': 'Last container had no unique match',
      'assertion-required': 'No passing check',
      'outcome-assertion-required': 'No passing check after the last interaction' };
    const discoveries = (run.incompleteDiscoveries ?? []).map(entry => {
      const reason = reasons[entry.reason] ?? 'Discovery incomplete';
      const step = entry.failedStep === 0 ? ' while opening the page' : entry.failedStep ? ` at step ${entry.failedStep}` : '';
      const note = explanations[entry.lastFeedback];
      const proposals = `${entry.proposals} proposal${entry.proposals === 1 ? '' : 's'} requested`;
      const completed = `${entry.completedSteps} step${entry.completedSteps === 1 ? '' : 's'} completed`;
      return node('li', `${entry.title} ${reason}${step} · ${proposals} · ${completed}${note ? ` · ${note}` : ''}`);
    });
    const replays = run.replayed.map(entry => {
      const outcome = entry.passed ? 'passed' : entry.failedStep === 0 ? 'failed while opening the page' : `failed at step ${entry.failedStep}`;
      return node('li', `${entry.title} ${outcome}.`);
    });
    results.replaceChildren(...replays, ...discoveries);
    const duplicates = run.duplicateDiscoveries ? ` · ${run.duplicateDiscoveries} duplicates skipped` : '';
    status.textContent = `${run.replayed.length} replayed · ${run.drafts.length} drafts · ${run.failedDiscoveries} incomplete explorations${duplicates}`;
    await showSuite(url, revision);
  } catch (error) { status.textContent = error.message; }
  finally {
    activeRun = undefined;
    stop.hidden = true;
    input.disabled = false;
    trigger.disabled = false;
  }
});
