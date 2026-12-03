import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemRuntimeIdentitySchema } from '../../../../packages/core/src/system-run.ts';
import { readBounded, SystemWorkerError } from './registry.mjs';

export const systemRuntimeIdentityPath = '/v1/runtime-identity';

const manifestName = 'SHA256SUMS';
const maximumManifestBytes = 128 * 1024;
const maximumSourceBytes = 8 * 1024 * 1024;
const requiredFiles = [
  'open-evals',
  'package.json',
  'apps/cli/bin/open-evals.mjs',
  'apps/cli/src/system/command.mjs',
  'apps/cli/src/system/runtime-identity.mjs',
  'apps/cli/src/system/server.mjs',
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function readSource(root, relativePath, maximum) {
  const path = join(root, relativePath);
  if (await realpath(path) !== path) throw new Error('Expected a regular archive member');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Expected a regular archive member');
    return await readBounded(handle.createReadStream({ autoClose: false }), maximum);
  } finally {
    await handle.close();
  }
}

function readChecksums(bytes) {
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
  if (lines.pop() !== '') throw new Error('Malformed worker source manifest');
  const files = new Map();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)$/.exec(line);
    if (!match) throw new Error('Malformed worker source manifest');
    const [, sha256, path] = match;
    if (path === manifestName || files.has(path) || path.split('/').some(part => part === '.' || part === '..')) {
      throw new Error('Invalid archive member in worker source manifest');
    }
    files.set(path, sha256);
  }
  if (!requiredFiles.every(path => files.has(path))) throw new Error('Incomplete worker source manifest');
  return files;
}

export async function attestSystemWorkerSource(expectedSha256) {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new Error('Provide a SHA-256 digest for --worker-source-sha256');
  const root = await realpath(fileURLToPath(new URL('../../../../', import.meta.url)));
  async function verify() {
    try {
      const manifest = await readSource(root, manifestName, maximumManifestBytes);
      if (digest(manifest) !== expectedSha256) throw new Error('Worker source manifest digest changed');
      const files = readChecksums(manifest);
      let remaining = maximumSourceBytes;
      for (const [path, expected] of files) {
        const bytes = await readSource(root, path, remaining);
        if (digest(bytes) !== expected) throw new Error('Archive member digest changed');
        remaining -= bytes.length;
      }
      return files.size;
    } catch {
      throw new SystemWorkerError(503, 'system_worker_source_mismatch');
    }
  }
  const fileCount = await verify();
  const identity = {
    schema: systemRuntimeIdentitySchema,
    sourceManifestSha256: expectedSha256,
    fileCount,
    nodeVersion: process.version,
  };
  return { identity, verify };
}
