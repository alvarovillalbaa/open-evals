"""Render a verified reference packet as an offline reviewer form."""

from base64 import b64encode
from hashlib import sha256
from typing import Any

from ..artifacts import encode_artifact
from .heldout import (
    REFERENCE_REVIEW_SUBMISSION_SCHEMA,
    verify_reference_review_packet,
)

_SCRIPT = (
    "'use strict';\n"
    f"const submissionSchema = '{REFERENCE_REVIEW_SUBMISSION_SCHEMA}';\n"
    r"""
const packet = JSON.parse(document.getElementById('packet').textContent);
const byId = Object.fromEntries(packet.views.map(view => [view.id, view]));
const controls = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const labels = ['pass', 'fail', 'input_missing'];
const roles = ['primary', 'adjudication'];
let decisions = new Map();
let index = 0;

function format(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function renderEvidence(view) {
  controls.objective.textContent = format(view.evidence.input);
  controls.rubric.textContent = format(view.evidence.rubric);
  controls['source-evidence'].textContent = format(view.evidence);
  try {
    const rubric = JSON.parse(view.evidence.rubric);
    if (Array.isArray(rubric?.success_criteria)) {
      controls.rubric.textContent = rubric.success_criteria.map(criterion => '• ' + criterion).join('\n');
      if (Array.isArray(rubric.expected_flow) && rubric.expected_flow.length) {
        controls.rubric.textContent += '\n\nExpected flow\n' + rubric.expected_flow.join('\n');
      }
      if (typeof rubric.severity === 'string') controls.rubric.textContent += '\n\nSeverity · ' + rubric.severity;
    }
  } catch { /* Plain-text rubrics are already visible. */ }
  const output = view.evidence.output;
  controls.conversation.replaceChildren();
  if (Array.isArray(output) && output.length && output.every(item => item && typeof item.role === 'string' &&
      (typeof item.content === 'string' || (Array.isArray(item.lines) &&
        item.lines.every(line => line && typeof line.text === 'string'))))) {
    for (const item of output) {
      const message = document.createElement('section');
      const role = document.createElement('strong');
      role.textContent = item.role;
      const content = document.createElement('p');
      content.textContent = item.content ?? item.lines.map(line => line.text).join('\n');
      message.append(role, content);
      controls.conversation.appendChild(message);
    }
  } else {
    controls.conversation.textContent = format(output);
  }
}

function showCase(next) {
  index = next;
  const view = packet.views[index];
  const receipt = decisions.get(view.id);
  controls['case-position'].textContent = 'Case ' + (index + 1) + ' of ' + packet.views.length;
  controls.progress.textContent = decisions.size + ' of ' + packet.views.length + ' saved';
  for (const [i, option] of [...controls.cases.options].entries()) {
    option.textContent = 'Case ' + (i + 1) + (decisions.has(packet.views[i].id) ? ' · saved' : '');
  }
  controls.cases.selectedIndex = index;
  controls.label.value = receipt?.label ?? '';
  controls.score.value = receipt?.score ?? '';
  controls.critical.checked = receipt?.critical_failure ?? false;
  controls.previous.disabled = index === 0;
  controls.next.disabled = index === packet.views.length - 1;
  controls.export.disabled = decisions.size === 0;
  controls.reviewer.disabled = decisions.size !== 0;
  controls.role.disabled = decisions.size !== 0;
  renderEvidence(view);
}

function status(message) { controls.status.textContent = message; }

controls.decision.addEventListener('submit', event => {
  event.preventDefault();
  const reviewer = controls.reviewer.value.trim();
  const label = controls.label.value;
  const role = controls.role.value;
  const score = controls.score.valueAsNumber;
  if (!identifier.test(reviewer) || !labels.includes(label) || !roles.includes(role) ||
      !Number.isFinite(score) || score < 0 || score > 1) {
    status('Enter the assigned reviewer ID, a decision and a score from 0 to 1.');
    return;
  }
  const view = packet.views[index];
  const id = decisions.get(view.id)?.id ?? 'review-' + crypto.randomUUID();
  decisions.set(view.id, { id, reviewer, role, label, score, critical_failure: controls.critical.checked,
    evidence_sha256: view.evidence_sha256 });
  showCase(index);
  status('Decision saved in this session. Export receipts to keep a copy.');
});

controls.export.addEventListener('click', () => {
  const reviews = Object.fromEntries([...decisions].map(([id, receipt]) => [id, [receipt]]));
  const submission = { schema: submissionSchema, plan_fingerprint: packet.plan_fingerprint,
    packet_fingerprint: packet.fingerprint, reviews };
  const url = URL.createObjectURL(new Blob([JSON.stringify(submission, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'review-receipts.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status('Receipts exported.');
});

controls.restore.addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 4_194_304) throw new Error();
    const saved = JSON.parse(await file.text());
    if (saved?.schema !== submissionSchema ||
        saved.plan_fingerprint !== packet.plan_fingerprint || saved.packet_fingerprint !== packet.fingerprint ||
        !saved.reviews || typeof saved.reviews !== 'object' || Array.isArray(saved.reviews)) throw new Error();
    const incoming = new Map();
    let reviewer, role;
    const ids = new Set();
    for (const [caseId, receipts] of Object.entries(saved.reviews)) {
      const view = Object.hasOwn(byId, caseId) && byId[caseId];
      const receipt = Array.isArray(receipts) && receipts.length === 1 && receipts[0];
      if (!view || !receipt || Object.keys(receipt).length !== 7 ||
          !['id','reviewer','role','label','score','critical_failure','evidence_sha256'].every(key => Object.hasOwn(receipt, key)) ||
          typeof receipt.id !== 'string' || !identifier.test(receipt.id) || ids.has(receipt.id) ||
          typeof receipt.reviewer !== 'string' || !identifier.test(receipt.reviewer) ||
          !roles.includes(receipt.role) || !labels.includes(receipt.label) ||
          !Number.isFinite(receipt.score) || receipt.score < 0 || receipt.score > 1 ||
          typeof receipt.critical_failure !== 'boolean' || receipt.evidence_sha256 !== view.evidence_sha256 ||
          (reviewer !== undefined && (reviewer !== receipt.reviewer || role !== receipt.role))) throw new Error();
      ids.add(receipt.id);
      reviewer = receipt.reviewer;
      role = receipt.role;
      incoming.set(caseId, receipt);
    }
    if (!incoming.size || decisions.size) throw new Error();
    decisions = incoming;
    controls.reviewer.value = reviewer;
    controls.role.value = role;
    showCase(index);
    status('Receipts restored.');
  } catch {
    status('Open a fresh copy of this packet and choose a matching receipt file.');
  } finally {
    event.target.value = '';
  }
});

for (const [i] of packet.views.entries()) controls.cases.add(new Option('Case ' + (i + 1)));
controls.cases.addEventListener('change', () => showCase(controls.cases.selectedIndex));
controls.previous.addEventListener('click', () => showCase(index - 1));
controls.next.addEventListener('click', () => showCase(index + 1));
showCase(0);
"""
)

_HTML = """<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-__CSP__'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Reference review</title>
<style>
:root{font:16px/1.55 system-ui,sans-serif;color:#18271f;background:#f1f5ef;color-scheme:light}
*{box-sizing:border-box}
body{margin:0}
header{background:#153c2b;color:#fff;padding:1.4rem max(1.2rem,calc((100% - 1120px)/2))}
header h1{margin:0;font-size:1.7rem;letter-spacing:-.035em}
header p{margin:.15rem 0 0;color:#d4e9dd}
main{max-width:1160px;margin:auto;padding:1.4rem 1.2rem 2.2rem}
nav{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;margin-bottom:1rem}
nav #case-position{font-weight:700;margin-right:.2rem}
.layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,350px);gap:1rem;align-items:start}
article,aside{background:#fff;border:1px solid #c9d6cb;border-radius:.85rem;padding:1.2rem;min-width:0}
h2{font-size:1.13rem;margin:0 0 .5rem}
p{margin:.4rem 0}
#objective,#conversation,#rubric,#source-evidence{white-space:pre-wrap;overflow-wrap:anywhere}
details{margin-top:1rem}
summary{cursor:pointer;color:#27543a}
#conversation section{padding:.65rem .8rem;border-radius:.55rem;background:#eef4ed;margin:.55rem 0}
#conversation strong{text-transform:capitalize;color:#27543a;font-size:.88rem}
#conversation p{margin:.2rem 0 0}
.evidence-heading{margin-top:1.25rem}
#rubric{background:#f7f9f5;border-left:3px solid #568264;margin:.5rem 0 1rem;padding:.55rem .75rem}
form>label,.restore-label{display:block;margin:.65rem 0 .22rem;font-weight:650}
input,select,button{font:inherit}
input,select{color:#18271f;border:1px solid #899c8d;background:#fff;padding:.4rem .58rem;border-radius:.3rem;max-width:100%}
form>input,form>select{width:100%}
button{cursor:pointer;background:#1d4732;color:white;border:1px solid #1d4732;padding:.43rem .7rem;border-radius:.4rem}
button.secondary{color:#20432e;background:#fff;border-color:#879d8c}
button:disabled{opacity:.48;cursor:default}
button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #bd710c;outline-offset:2px}
form .check{display:flex;align-items:center;gap:.45rem}
.actions{display:flex;gap:.55rem;flex-wrap:wrap;margin-top:1rem}
#status{min-height:2.8rem;color:#324a38;font-size:.9rem}
@media(max-width:720px){.layout{grid-template-columns:1fr}main{padding:.85rem}header{padding:1rem}}
</style>
<header><h1>Reference review</h1><p id="progress" aria-live="polite"></p></header>
<main>
  <nav aria-label="Review cases">
    <span id="case-position"></span>
    <button id="previous" class="secondary" type="button">Previous</button>
    <select id="cases" aria-label="Select a case"></select>
    <button id="next" class="secondary" type="button">Next</button>
  </nav>
  <div class="layout">
    <article>
      <h2>Objective</h2><p id="objective"></p>
      <h2 class="evidence-heading">Output</h2><div id="conversation"></div>
      <details><summary>Full case evidence</summary><pre id="source-evidence"></pre></details>
    </article>
    <aside>
      <h2>Rubric</h2><p id="rubric"></p>
      <h2>Record your judgment</h2>
      <form id="decision">
        <label for="reviewer">Reviewer ID</label>
        <input id="reviewer" type="text" maxlength="128" autocomplete="off" required>
        <label for="role">Review role</label>
        <select id="role"><option value="primary">Primary reviewer</option><option value="adjudication">Adjudicator</option></select>
        <label for="label">Decision</label>
        <select id="label" required><option value="">Choose a decision</option><option value="pass">Meets the criteria</option>
        <option value="fail">Fails the criteria</option><option value="input_missing">Insufficient evidence</option></select>
        <label for="score">Score from 0 to 1</label>
        <input id="score" type="number" min="0" max="1" step="any" required>
        <label class="check"><input id="critical" type="checkbox"> Critical failure</label>
        <div class="actions"><button type="submit">Save decision</button>
        <button id="export" class="secondary" type="button" disabled>Export receipts</button></div>
      </form>
      <label class="restore-label" for="restore">Resume from receipts</label>
      <input id="restore" type="file" accept="application/json,.json">
      <p id="status" role="status"></p>
    </aside>
  </div>
</main>
<script type="application/json" id="packet">__PACKET__</script>
<script>__SCRIPT__</script></html>"""


def render_reference_review_page(value: Any) -> bytes:
    verify_reference_review_packet(value)
    packet = encode_artifact(value["packet"]).decode("utf-8").replace("<", r"\u003c")
    csp = b64encode(sha256(_SCRIPT.encode("utf-8")).digest()).decode("ascii")
    template = _HTML.replace("__CSP__", csp).replace("__SCRIPT__", _SCRIPT)
    return template.replace("__PACKET__", packet).encode("utf-8")
