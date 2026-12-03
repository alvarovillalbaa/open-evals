import { open, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { campaignSpend, caseKey, requireUndispatchedGraphCases, verifiedRecoveryCases, verifyCampaignCases, verifyCampaignPlan }
  from '../../../../packages/core/src/scenario-campaign-replay.mjs';
import { PromptFileError, readBytes, writePrivateBytes } from '../private-files.ts';
export { caseKey, replayCampaign } from '../../../../packages/core/src/scenario-campaign-replay.mjs';

const digest = input => createHash('sha256').update(input).digest('hex');
const claimName = '.graph-recovery.claim';

function graphClaim(parent, child) {
  return Buffer.from(JSON.stringify({ child: relative(parent.root, child), ...parent.fingerprints }));
}

export async function claimGraphRecovery(parent, child) {
  if (parent?.plan.externalTarget?.kind !== 'system') return;
  const current = await readCampaign(parent.root, new Set(), true);
  if (!isDeepStrictEqual(current.fingerprints, parent.fingerprints)) {
    throw new Error('Graph recovery source changed before dispatch');
  }
  const conflict = () => new Error('This graph campaign already reserved a recovery attempt');
  try {
    const claim = graphClaim(parent, child);
    if (await writePrivateBytes(join(parent.root, claimName), claim) !== 'created') throw conflict();
  } catch (error) {
    if (error instanceof PromptFileError && error.code === 'prompt_file_exists') throw conflict();
    throw error;
  }
  const directory = await open(parent.root, 'r');
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function readCampaign(directory, visited = new Set(), liveRecovery = false) {
  const root = await realpath(directory);
  if (visited.has(root)) throw new Error('Campaign recovery references itself');
  visited.add(root);
  const [planText, resultText, rawJournal] = await Promise.all([
    readFile(join(root, 'plan.json'), 'utf8'),
    readFile(join(root, 'results.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; }),
    readFile(join(root, 'events.jsonl'), 'utf8'),
  ]);
  const plan = JSON.parse(planText);
  if (resultText === null && !plan.seal?.version) throw new Error('Legacy campaign needs its results.json');
  verifyCampaignPlan(plan);
  const fingerprints = { planFileSha256: digest(planText), resultFileSha256: resultText === null ? null : digest(resultText), journalSha256: digest(rawJournal) };
  const events = rawJournal.trim().split('\n').filter(Boolean).map(JSON.parse);
  let inherited;
  if (plan.recovery) {
    const { source, ...expected } = plan.recovery;
    inherited = await readCampaign(resolve(root, source), visited, liveRecovery);
    if (!isDeepStrictEqual(inherited.fingerprints, expected) || inherited.plan.sha256 !== plan.sha256) {
      throw new Error('Archived recovery source no longer matches its receipt');
    }
    if (plan.externalTarget?.kind === 'system') {
      const started = new Set(events.filter(event => event.type === 'case-started')
        .map(event => caseKey(event.model, event.scenarioId)));
      requireUndispatchedGraphCases(plan, inherited.events, started);
      if (liveRecovery) {
        const expected = graphClaim(inherited, root);
        const claim = await readBytes(join(inherited.root, claimName), expected.length, true)
          .catch(() => { throw new Error('Graph recovery is missing its original parent reservation'); });
        if (!claim.equals(expected)) throw new Error('Graph recovery differs from its original parent reservation');
      }
    }
  }
  let original;
  if (resultText !== null) original = JSON.parse(resultText);
  else {
    const started = events.filter(event => event.type === 'case-started').map(({ runId, model, scenarioId }) => ({
      runId, model, scenarioId, status: 'infrastructure_error',
    }));
    const keys = new Set(started.map(item => caseKey(item.model, item.scenarioId)));
    original = [...(inherited?.original ?? []).filter(item => !keys.has(caseKey(item.model, item.scenarioId))), ...started];
  }
  const allEvents = inherited ? [...inherited.events, ...events] : events;
  if (plan.seal) verifyCampaignCases(plan, original, allEvents, resultText !== null);
  return { root, plan, original, events: allEvents, fingerprints };
}

export async function recoverCampaign(directory, plan, work) {
  const archive = await readCampaign(directory, new Set(), true);
  const { recovery, ...archivedPlan } = archive.plan;
  if (!isDeepStrictEqual(archivedPlan, JSON.parse(JSON.stringify(plan)))) {
    throw new Error('Recovery requires the same sealed campaign plan');
  }
  const planned = new Map(work.map(({ model, scenario }) => [caseKey(model, scenario.id), scenario]));
  const cases = await verifiedRecoveryCases(archive, planned);
  requireUndispatchedGraphCases(plan, archive.events, new Set([...planned.keys()].filter(key => !cases.get(key))));
  return { ...archive, cases, spendByModel: campaignSpend(plan, archive.events).spend };
}
