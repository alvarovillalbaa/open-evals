import { realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { readCampaign, replayCampaign } from './archive.mjs';
import { renderReplay } from './replay-html.mjs';

const [directory, output, format, ...extra] = process.argv.slice(2);
if (!directory || !output || (format !== undefined && format !== '--html') || extra.length) {
  throw new Error('Pass existing-run-directory and new-output.json, or new-output.html --html');
}
const archive = await readCampaign(directory);
const results = await replayCampaign(archive);
const provenance = archive.plan.recovery ? { recovery: archive.plan.recovery } : {};
let content;
if (format === '--html') {
  const outputDirectory = await realpath(dirname(output));
  const journalPath = relative(outputDirectory, join(archive.root, 'events.jsonl')).split(sep).map(encodeURIComponent).join('/');
  content = renderReplay(archive, results, `./${journalPath}`);
} else {
  content = JSON.stringify({ planSha256: archive.plan.sha256, sourceJournalSha256: archive.fingerprints.journalSha256,
    ...provenance, results }, null, 2) + '\n';
}
await writeFile(output, content, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ verified: results.filter(entry => entry.replay === 'verified').length, total: archive.original.length }));
