import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PromptFileError, readBytes, writePrivateBytes } from '../private-files.ts';
import { SystemWorkerError } from './registry.mjs';

const sha256 = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

async function readOptional(path, maximum) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return info ? readBytes(path, maximum, true) : undefined;
}

export async function openSystemStudyJournal(path, maximumResultBytes, kind = 'system_study') {
  const conflict = () => new SystemWorkerError(409, `${kind}_idempotency_conflict`);
  const maximumReceiptBytes = 2 * maximumResultBytes + 1024;
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())) {
    throw new Error('Study journal must be a private directory owned by the worker');
  }
  const directory = await realpath(path);

  async function sync() {
    const handle = await open(directory, 'r');
    try { await handle.sync(); }
    finally { await handle.close(); }
  }

  const probe = join(directory, `.journal-probe-${randomUUID()}`);
  try {
    if (await writePrivateBytes(probe, Buffer.alloc(0)) !== 'created') {
      throw new Error('Study journal probe already exists');
    }
    try { await sync(); }
    finally { await unlink(probe); await sync(); }
  } catch (cause) {
    throw new Error('Study journal directory must support durable private writes', { cause });
  }

  function operation(key, inputBytes) {
    if (typeof key !== 'string' || !sha256.test(key)) {
      throw new SystemWorkerError(422, `invalid_${kind}_idempotency_key`);
    }
    const entry = kind === 'system_study' ? key : `${kind}-${key}`;
    const claim = join(directory, `${entry}.claim`);
    const result = join(directory, `${entry}.result.json`);
    const inputHash = digest(inputBytes);
    const reservation = Buffer.from(inputHash);

    async function lookup() {
      const stored = await readOptional(claim, 64);
      if (!stored) return undefined;
      if (!stored.equals(reservation)) throw conflict();
      const bytes = await readOptional(result, maximumReceiptBytes);
      if (!bytes) return {};
      const receipt = JSON.parse(bytes);
      if (receipt?.inputSha256 !== inputHash || typeof receipt.artifactJson !== 'string' ||
          Buffer.byteLength(receipt.artifactJson) > maximumResultBytes ||
          receipt.artifactSha256 !== digest(receipt.artifactJson)) {
        throw new SystemWorkerError(500, `invalid_${kind}_journal_receipt`);
      }
      await sync();
      return { artifactJson: receipt.artifactJson };
    }

    async function read() {
      const state = await lookup();
      if (state && state.artifactJson === undefined) {
        throw new SystemWorkerError(409, `${kind}_outcome_unavailable`);
      }
      return state?.artifactJson;
    }

    async function reserve() {
      let owner;
      try { owner = await writePrivateBytes(claim, reservation); }
      catch (error) {
        if (!(error instanceof PromptFileError) || error.code !== 'prompt_file_exists') throw error;
        throw conflict();
      }
      await sync();
      return owner === 'created';
    }

    async function commit(artifact) {
      const artifactJson = JSON.stringify(artifact);
      if (Buffer.byteLength(artifactJson) > maximumResultBytes) {
        throw new SystemWorkerError(500, 'system_artifact_too_large');
      }
      const receipt = { inputSha256: inputHash, artifactSha256: digest(artifactJson), artifactJson };
      await writePrivateBytes(result, Buffer.from(JSON.stringify(receipt)), maximumReceiptBytes);
      await sync();
      return artifactJson;
    }

    async function dispatch(run) {
      return await reserve() ? commit(await run()) : read();
    }

    return { lookup, read, commit, dispatch };
  }

  return { operation };
}
