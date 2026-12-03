const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
const score = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

function evidenceLinks(caseId, turns) {
  return turns.map(turn => `<a href="#${caseId}-message-${turn}">Message ${turn}</a>`).join(', ');
}

function renderSystemChecks(evaluations) {
  if (!evaluations?.length) return '';
  return `<details><summary>System checks</summary>${evaluations.map(({ checks }, index) =>
    `<h4>Target turn ${index + 1}</h4><ul>${checks.map(check => `<li>${escape(check.id)} · ${escape(check.severity)} ·
      ${escape(check.status)}${check.eventIndices.length ? ` · Graph events ${escape(check.eventIndices.join(', '))}` : ''}</li>`).join('')}</ul>`).join('')}</details>`;
}

function renderCase({ id, scenario, result, verified, grade, steps }) {
  const heading = `<h2 id="${id}">${escape(result.scenarioId)}</h2>
    <p class="meta">${escape(result.model)} · ${grade}</p>`;
  const systemChecks = result.replay === 'verified' || result.replay === 'verified_failure'
    ? renderSystemChecks(result.systemEvaluations) : '';
  if (!verified) return `<article>${heading}<p>Replay status <code>${escape(result.replay)}</code></p>${systemChecks}</article>`;
  const { transcript, verdict, calibration, council } = result;
  const messages = transcript.map(({ role, content }, index) => `
    <li id="${id}-message-${index + 1}"><h4>${index + 1} · ${role === 'user' ? 'Navigator' : 'Target'}</h4>
    <p class="message">${escape(content)}</p></li>`).join('');
  const criteria = verdict.criteria ? `<ol>${verdict.criteria.map(item => {
    const rubric = scenario.evaluation.success_criteria[item.criterion - 1];
    const citations = item.evidence?.map(citation => `<li><a href="#${id}-message-${citation.messageIndex}">${
      citation.lineId ? `Line ${escape(citation.lineId)}` : `Message ${citation.messageIndex}`}</a><blockquote>${escape(citation.quote)}</blockquote></li>`).join('');
    return `<li><strong>${escape(rubric)}</strong> · ${escape(item.status.replaceAll('_', ' '))}<p>${escape(item.rationale)}</p>
      ${citations ? `<ul class="citations">${citations}</ul>` : evidenceLinks(id, item.evidenceTurns)}</li>`;
  }).join('')}</ol>` : `<p>${evidenceLinks(id, verdict.evidenceTurns)}</p>`;
  const repeatStatus = calibration?.replay === 'verified' ? (calibration.stable ? 'Stable' : 'Unstable') :
    (calibration ? 'Replay unavailable' : 'Unrecorded');
  const councilVotes = council ? `<details><summary>Council votes</summary><ul>${council.votes.map(vote =>
    `<li><strong>${escape(vote.memberId)}</strong> · ${escape(vote.model)} ·
      ${vote.verdict.passed ? 'Pass' : 'Fail'} · ${score.format(vote.verdict.score)}/100
      <p>${escape(vote.verdict.rationale)}</p><p>${evidenceLinks(id, vote.verdict.evidenceTurns)}</p></li>`).join('')}</ul></details>` : '';
  const trace = steps.map(step => `<tr><td>${escape(step.sequence)}</td><td>${escape(step.stage)}</td><td>${escape(step.provider)}</td>
    <td>${escape(step.model)}</td><td><code>${escape(step.requestId ?? '—')}</code></td></tr>`).join('');
  return `<article>${heading}<p>${escape(scenario.objective)}</p>
    <h3>Conversation</h3><ol class="messages" role="list">${messages}</ol>
    <h3>Judgment</h3><p>${escape(verdict.rationale)}</p>${criteria}${councilVotes}${systemChecks}
    <p>Repeat judgments · ${repeatStatus}</p>
    <details><summary>Execution trace</summary><p>Run ID <code>${escape(result.runId)}</code></p>
      <div class="scroll"><table aria-label="Completed stages"><thead><tr><th>Event</th><th>Stage</th><th>Provider</th><th>Model</th><th>Response ID</th></tr></thead>
      <tbody>${trace}</tbody></table></div></details>
    <p><a href="#case-index">Back to cases</a></p></article>`;
}

export function renderReplay({ plan, events, fingerprints }, results, journalPath) {
  const stepsByRun = new Map();
  for (const event of events) {
    if (event.type !== 'completed' || !event.runId) continue;
    if (!stepsByRun.has(event.runId)) stepsByRun.set(event.runId, []);
    stepsByRun.get(event.runId).push(event);
  }
  const cases = results.map((result, index) => {
    const verified = result.replay === 'verified';
    return { id: `case-${index + 1}`, result, verified, scenario: plan.scenarios.find(item => item.id === result.scenarioId),
      grade: verified ? `${result.passed ? 'Pass' : 'Fail'} · ${result.systemEvaluations ? 'Transcript ' : ''}${score.format(result.verdict.score)}/100` :
        result.replay === 'verified_failure' ? 'Execution failed · trace verified' : 'Replay unavailable',
      steps: stepsByRun.get(result.runId) ?? [] };
  });
  const indexRows = cases.map(({ id, result, grade }) => `<tr><th scope="row"><a href="#${id}">${escape(result.scenarioId)}</a></th>
    <td>${escape(result.model)}</td><td>${grade}</td></tr>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Open Evals scenario replay</title>
<style>
:root { color-scheme: light; font: 16px/1.55 system-ui, sans-serif; color: #192430; background: #f1f4f7; }
* { box-sizing: border-box; }
body { max-width: 72rem; margin: 0 auto; padding: clamp(1rem, 3vw, 2.5rem); }
h1, h2, h3, h4 { line-height: 1.25; overflow-wrap: anywhere; }
header, article, section { background: white; border: 1px solid #cfdae5; border-radius: .6rem; margin: 0 0 1rem; padding: clamp(1rem, 3vw, 1.8rem); }
h1, article h2, section h2 { margin-top: 0; }
a { color: #174c89; text-underline-offset: .15em; }
.meta { color: #43576b; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
td, th { padding: .65rem .8rem; border-bottom: 1px solid #dbe3ec; vertical-align: top; }
code { overflow-wrap: anywhere; }
.messages { list-style: none; padding: 0; }
.messages li { padding: .7rem 1rem; margin: .55rem 0; background: #f2f5fa; border-left: .2rem solid #6288b1; }
.messages li:nth-child(even) { background: #f1f6f4; border-color: #528978; }
.messages h4, .messages p { margin: .25rem 0; }
.message, blockquote { white-space: pre-wrap; overflow-wrap: anywhere; }
.citations { margin-bottom: .85rem; }
blockquote { margin: .3rem 0 .7rem; padding-left: .8rem; border-left: 1px solid #a9b7c6; }
summary { cursor: pointer; font-weight: 650; }
:target { scroll-margin-top: 1rem; outline: 2px solid #386b9f; outline-offset: 2px; }
</style></head><body><main>
<header><h1>Open Evals scenario replay</h1>
<p>${cases.filter(item => item.verified).length} of ${cases.length} cases verified · Judge <code>${escape(plan.judgeModel)}</code></p>
<details><summary>Archive provenance</summary>
<p>Plan SHA-256 <code>${escape(plan.sha256)}</code></p>
<p><a href="${escape(journalPath)}">Source event journal</a> SHA-256 <code>${escape(fingerprints.journalSha256)}</code></p>
</details></header>
<section><h2 id="case-index">Cases</h2><div class="scroll"><table aria-label="Case results">
<thead><tr><th>Scenario</th><th>Target model</th><th>Replay result</th></tr></thead><tbody>${indexRows}</tbody>
</table></div></section>
${cases.map(renderCase).join('\n')}
</main></body></html>
`;
}
