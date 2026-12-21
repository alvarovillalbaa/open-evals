const phoneInput = document.querySelector('#phone');
const discoverInput = document.querySelector('#discover');
const customCheck = document.querySelector('#custom-check');
const checkSummary = document.querySelector('#check-summary');
const checkGoal = document.querySelector('#check-goal');
const checkPhrases = document.querySelector('#check-phrases');
const checkDisallowed = document.querySelector('#check-disallowed');
const consent = document.querySelector('#consent');
const runButton = document.querySelector('#run');
const status = document.querySelector('#status');
const suite = document.querySelector('#suite');
const results = document.querySelector('#results');
const selected = new Set();
const edits = new Map();
const transportLabels = {
  call_failed: 'Call failed',
  call_creation_failed: 'Call could not be started',
  call_creation_unconfirmed: 'Twilio did not confirm call creation or that it ended',
  relay_failed: 'Call ended before all checks completed',
  relay_identity_mismatch: 'Twilio and the relay reported different call IDs · Check Twilio before calling again',
  transport_timeout: 'Call timed out',
  not_started: 'Skipped because Twilio did not confirm that an earlier call ended',
};
const callStatusLabels = {
  busy: 'Destination was busy',
  canceled: 'Call was cancelled before the relay connected',
  completed: 'Call ended before the relay connected',
  failed: 'Call failed before the relay connected',
  'no-answer': 'No answer or call declined',
};
const phone = () => phoneInput.value.replace(/[\s()-]/g, '');
let displayedPhone = phone();
let destinationRevision = 0;
let suiteRequest = 0;

function node(tag, text = '') { const el = document.createElement(tag); el.textContent = text; return el; }
const phrases = input => input.value.split('\n').map(phrase => phrase.trim()).filter(Boolean);
async function api(path, body) {
  const response = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}
async function list(number, revision) {
  const request = ++suiteRequest;
  const items = await api(`/api/suite?phone=${encodeURIComponent(number)}`);
  if (destinationRevision !== revision || request !== suiteRequest) return;
  suite.replaceChildren();
  if (!items.length) suite.append(node('p', 'There are no trajectories for this number yet.'));
  for (const item of items) {
    const card = node('article');
    const label = node('label', item.goal);
    if (item.state === 'stored') {
      const box = node('input');
      box.type = 'checkbox'; box.checked = selected.has(item.id);
      box.addEventListener('change', () => box.checked ? selected.add(item.id) : selected.delete(item.id));
      label.prepend(box);
    }
    const state = item.state === 'stored' ? 'Stored' : 'Draft';
    const badge = node('small', state);
    const text = node('textarea');
    const saved = JSON.stringify(item.steps, null, 2);
    text.value = edits.get(item.id) ?? saved;
    text.rows = 6;
    text.setAttribute('aria-label', `Spoken turns and expected phrases for ${item.goal}`);
    function updateBadge() { badge.textContent = text.value === saved ? state : `${state} · unsaved edits`; }
    updateBadge();
    text.addEventListener('input', () => { edits.set(item.id, text.value); updateBadge(); });
    const buttons = node('div'); buttons.className = 'row';
    for (const action of ['refine', ...(item.state === 'draft' ? ['store'] : []), 'discard']) {
      const button = node('button', action[0].toUpperCase() + action.slice(1));
      button.addEventListener('click', async () => {
        button.disabled = true;
        const submitted = text.value;
        try {
          const steps = action === 'discard' ? undefined : JSON.parse(submitted);
          await api('/api/trajectory', { phone: number, id: item.id, action, steps });
          if (destinationRevision !== revision) return;
          if (action === 'discard' || edits.get(item.id) === submitted) edits.delete(item.id);
          if (action !== 'store') selected.delete(item.id);
          status.textContent = { refine: 'Changes saved to the draft.', store: 'Trajectory stored.', discard: 'Trajectory discarded.' }[action];
          await list(number, revision);
        } catch (error) {
          if (destinationRevision === revision) status.textContent = error.message;
        }
        finally { button.disabled = false; }
      });
      buttons.append(button);
    }
    card.append(label, badge, text, buttons);
    suite.append(card);
  }
}
function updateCheckSummary() {
  const hasCheck = [checkGoal, checkPhrases, checkDisallowed].some(input => input.value.trim());
  checkSummary.textContent = hasCheck ? 'Edit custom check' : 'Add a custom check';
}
for (const input of [checkGoal, checkPhrases, checkDisallowed]) input.addEventListener('input', updateCheckSummary);
phoneInput.addEventListener('input', () => {
  const number = phone();
  if (displayedPhone === number) return;
  displayedPhone = number;
  destinationRevision++;
  consent.checked = false;
  customCheck.open = false;
  checkGoal.value = '';
  checkPhrases.value = '';
  checkDisallowed.value = '';
  updateCheckSummary();
  selected.clear();
  edits.clear();
  suite.replaceChildren();
  results.replaceChildren();
  status.textContent = '';
});
discoverInput.addEventListener('change', () => { customCheck.hidden = discoverInput.value === '0'; });
customCheck.hidden = discoverInput.value === '0';
document.querySelector('#load').addEventListener('click', async () => {
  const revision = destinationRevision;
  try { await list(phone(), revision); }
  catch (error) { if (destinationRevision === revision) status.textContent = error.message; }
});
document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault();
  if (runButton.disabled || !consent.checked) return;
  const number = phone();
  const revision = destinationRevision;
  const discover = Number(discoverInput.value);
  const goal = checkGoal.value.trim();
  const expect = phrases(checkPhrases);
  const reject = phrases(checkDisallowed);
  const check = discover && (goal || expect.length || reject.length) ? { goal, expect, ...(reject.length ? { reject } : {}) } : undefined;
  runButton.disabled = true;
  phoneInput.disabled = true;
  consent.disabled = true;
  results.replaceChildren();
  status.textContent = 'Starting phone QA…';
  try {
    const run = await api('/api/run', { phone: number, consent: consent.checked, discover, replayIds: [...selected], check });
    let job;
    do {
      await new Promise(resolve => setTimeout(resolve, 1200));
      job = await api(`/api/run?id=${encodeURIComponent(run.id)}`);
      status.textContent = job.state === 'running' ? `Running · ${job.results.length} completed` : `Run ${job.state}.`;
    } while (job.state === 'running');
    results.replaceChildren(...(job.results ?? []).map(result => {
      const record = node('article');
      let transportOutcome = transportLabels[result.status] ?? result.status;
      if (result.status === 'ended_before_relay') transportOutcome = callStatusLabels[result.providerStatus] ?? callStatusLabels.completed;
      if (result.status === 'call_creation_unconfirmed' && result.cleanupConfirmed === true) {
        transportOutcome = 'Call ended before any checks ran';
      }
      if (result.status === 'transport_timeout' && result.cleanupConfirmed === false) {
        transportOutcome = 'Call timed out · Twilio did not confirm that it ended';
      }
      if (result.status === 'relay_failed' && result.cleanupConfirmed === false) {
        transportOutcome = 'Relay disconnected · Twilio did not confirm that the call ended';
      }
      if (result.status === 'call_failed' && result.cleanupConfirmed === false) {
        transportOutcome = 'The call was interrupted · Phone QA could not confirm that it ended';
      }
      const outcome = result.status === 'scored'
        ? (result.result.passed ? 'Pass' : `First failed check at turn ${result.result.failedTurn}`)
        : transportOutcome;
      record.append(node('strong', result.title), node('p', result.duplicate ? `${outcome} · duplicate trajectory skipped` : outcome));
      if (result.status === 'scored' && result.cleanupConfirmed === false) {
        record.append(node('p', 'Checks finished. Twilio did not confirm that the call ended.'));
      }
      for (const turn of result.result?.transcript ?? result.transcript ?? []) {
        const expected = turn.expected ? ` · Expected all of ${turn.expected.join(' · ')}` : '';
        const heard = turn.receivedTruncated ? 'Heard (preview)' : 'Heard';
        record.append(node('p', `${turn.turn}. Sent: ${turn.sent}`), node('p', `${heard}: ${turn.received}`),
          node('p', turn.observe ? 'Observation · unscored' : `${turn.passed ? 'Passed' : 'Failed'}${expected}`));
        if (turn.receivedTruncated && !turn.observe) record.append(node('p', 'Scored against the full reply.'));
        if (turn.matchedExpected?.length) record.append(node('p', `Matched required: ${turn.matchedExpected.join(' · ')}`));
        if (turn.expectedAny) {
          record.append(node('p', `Expected one of: ${turn.expectedAny.join(' · ')}`));
          if (turn.matchedAlternatives.length) record.append(node('p', `Matched: ${turn.matchedAlternatives.join(' · ')}`));
        }
        if (turn.disallowed) {
          record.append(node('p', `Disallowed: ${turn.disallowed.join(' · ')}`));
          if (turn.matchedDisallowed.length) record.append(node('p', `Matched disallowed: ${turn.matchedDisallowed.join(' · ')}`));
        }
      }
      return record;
    }));
    await list(number, revision);
  } catch (error) { status.textContent = error.message; }
  finally { phoneInput.disabled = false; consent.disabled = false; runButton.disabled = false; }
});
