import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { executeHarbor, HARBOR_MAX_TRIALS, HARBOR_SOURCE_BYTES } from './harbor.mjs';
import { parseSystemJson, readBounded, SystemWorkerError } from './registry.mjs';

const invalid = code => new SystemWorkerError(422, 'harbor_archive_' + code);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function readHarborJobArchive(directory) {
  try {
    const requested = resolve(directory);
    if (!(await lstat(requested)).isDirectory()) throw invalid('directory_invalid');
    const root = await realpath(requested);
    let remaining = HARBOR_SOURCE_BYTES;
    async function readFile(parent, name) {
      if (await realpath(parent) !== parent) throw invalid('directory_invalid');
      const path = join(parent, name);
      if (!(await lstat(path)).isFile()) throw invalid('file_invalid');
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await file.stat({ bigint: true });
        if (!before.isFile()) throw invalid('file_invalid');
        if (before.size > BigInt(remaining)) throw new SystemWorkerError(413, 'harbor_sources_too_large');
        const body = await readBounded(file.createReadStream({ autoClose: false }), remaining);
        const after = await file.stat({ bigint: true });
        if (BigInt(body.length) !== before.size || after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw invalid('file_changed');
        remaining -= body.length;
        return decoder.decode(body);
      } finally { await file.close(); }
    }

    const job = await readFile(root, 'result.json');
    const jobLock = await readFile(root, 'lock.json');
    const trialNames = [];
    let entries = 0;
    for await (const entry of await opendir(root)) {
      if (++entries > 512 || entry.isSymbolicLink()) throw invalid('directory_entries_invalid');
      // Harbor may retain a hidden cache of inputs used by regrade jobs.
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      if (trialNames.length >= HARBOR_MAX_TRIALS) throw invalid('trial_limit_exceeded');
      trialNames.push(entry.name);
    }

    const trials = [];
    const trialLocks = {};
    for (const name of trialNames.sort()) {
      const parent = join(root, name);
      const result = await readFile(parent, 'result.json');
      const trial = parseSystemJson(Buffer.from(result));
      if (trial?.trial_name !== name || typeof trial.id !== 'string' ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(trial.id) ||
          Object.hasOwn(trialLocks, trial.id)) throw invalid('trial_identity_invalid');
      trials.push(result);
      trialLocks[trial.id] = await readFile(parent, 'lock.json');
    }
    const sources = { job, trials, jobLock, trialLocks };
    await executeHarbor('source-pin', sources);
    return sources;
  } catch (error) {
    if (error instanceof SystemWorkerError) throw error;
    throw invalid('file_unreadable');
  }
}
