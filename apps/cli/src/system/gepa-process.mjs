import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

async function runOptimizerProcess({
  engine, variable, module, readWinner, pythonFlags = ['-I', '-B'], env = {},
}, config, callback, signal) {
  const executable = process.env[variable];
  if (!executable || !isAbsolute(executable)) {
    throw new Error(`Set ${variable} to the absolute path of a Python with the pinned ${engine} engine`);
  }
  signal.throwIfAborted();
  const child = spawn(executable, [...pythonFlags, '-m', module], {
    env, stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL',
  });
  let processError;
  child.once('error', error => { processError = error; });
  const completed = new Promise(resolve => child.once('close', resolve));
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  let pending = '';
  let winner;
  try {
    child.stdin.write(JSON.stringify(config) + '\n');
    for await (const chunk of child.stdout) {
      pending += chunk;
      if (Buffer.byteLength(pending) > 32 * 1024) throw new Error(`${engine} callback exceeds its transport limit`);
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const message = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (winner !== undefined) throw new Error(`${engine} output continues after completion`);
        if (message?.op === 'complete') {
          if (Object.keys(message).length !== 2 || (winner = readWinner(message)) === undefined) {
            throw new Error(`Invalid ${engine} completion`);
          }
          child.stdin.end();
        } else {
          const reply = await callback(message);
          signal.throwIfAborted();
          child.stdin.write(JSON.stringify(reply) + '\n');
        }
      }
    }
    const code = await completed;
    signal.throwIfAborted();
    if (code !== 0 || pending || winner === undefined) {
      throw new Error(`The pinned ${engine} Python worker did not complete`, { cause: processError });
    }
    return winner;
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await completed;
  }
}

export const runGepaProcess = (config, callback, signal) => runOptimizerProcess({
  engine: 'GEPA', variable: 'OPEN_EVALS_GEPA_PYTHON', module: 'open_evals_optimizers.gepa_worker',
  readWinner: message => typeof message.text === 'string' ? message.text : undefined,
}, config, callback, signal);

export const runTpeProcess = (config, callback, signal) => runOptimizerProcess({
  engine: 'Optuna', variable: 'OPEN_EVALS_TPE_PYTHON', module: 'open_evals_optimizers.tpe_worker',
  readWinner: message => Array.isArray(message.edits) ? message.edits : undefined,
}, config, callback, signal);

export async function runSmacProcess(config, callback, signal) {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-smac-'));
  try {
    return await runOptimizerProcess({
      engine: 'SMAC', variable: 'OPEN_EVALS_SMAC_PYTHON', module: 'open_evals_optimizers.smac_worker',
      readWinner: message => Array.isArray(message.edits) ? message.edits : undefined,
      // Isolated mode ignores PYTHONHASHSEED along with the other Python environment settings.
      pythonFlags: ['-P', '-s', '-B'],
      env: { TMPDIR: directory, PYTHONHASHSEED: String(config.seed) },
    }, config, callback, signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
