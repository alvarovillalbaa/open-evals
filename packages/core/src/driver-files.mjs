import { createHash } from 'node:crypto';
import { posix } from 'node:path';

const isSha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function fields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(property => Object.hasOwn(value, property));
}

function relativeDriverPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.includes('\\') ||
      posix.isAbsolute(value) || /^[a-z]:/i.test(value)) {
    throw new Error('Driver file paths must be relative to the registry');
  }
  const path = posix.normalize(value);
  if (path === '.' || path === '..' || path.startsWith('../') || path.endsWith('/')) {
    throw new Error('Driver file paths must name files inside the registry directory');
  }
  return path;
}

export function describeDriverFiles(driver) {
  const bundled = driver && Object.hasOwn(driver, 'dependencies');
  if (!fields(driver, bundled ? ['module', 'sha256', 'dependencies'] : ['module', 'sha256']) ||
      typeof driver.module !== 'string' || !driver.module.trim() || !isSha(driver.sha256)) {
    throw new Error('Specify a local driver module and SHA-256');
  }
  const entry = { path: bundled ? relativeDriverPath(driver.module) : driver.module, sha256: driver.sha256 };
  const dependencies = [];
  if (bundled) {
    if (!Array.isArray(driver.dependencies) || driver.dependencies.length < 1 || driver.dependencies.length > 256) {
      throw new Error('Provide 1–256 pinned driver dependencies');
    }
    for (const value of driver.dependencies) {
      if (!fields(value, ['path', 'sha256']) || !isSha(value.sha256)) {
        throw new Error('Specify a dependency path and SHA-256');
      }
      dependencies.push({ path: relativeDriverPath(value.path), sha256: value.sha256 });
    }
    dependencies.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (new Set([entry.path, ...dependencies.map(file => file.path)]).size !== dependencies.length + 1) {
      throw new Error('Duplicate pinned driver file');
    }
  }
  const fingerprint = bundled
    ? createHash('sha256').update(JSON.stringify({ schema: 'open-evals-system-driver-files-v1', entry, dependencies })).digest('hex')
    : entry.sha256;
  return { entry, dependencies, bundled, fingerprint };
}
