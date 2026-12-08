import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, rename, writeFile } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const PIN_NAMES = ['lean-toolchain', 'lake-manifest.json'];
const LOG_NAMES = { stdout: 'stdout.log', stderr: 'stderr.log' };
const RECEIPT_NAME = 'receipt.json';
const MAX_RECEIPT_BYTES = 8192;
const USAGE = 'Usage: node scripts/lean-ci.mjs capture <build|test> --out <new-directory>\n'
  + '       node scripts/lean-ci.mjs verify <directory>';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .replace(/\r?\n$/, '');
}

async function openRegularFile(path, followSymlinks = false) {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
    | (followSymlinks ? 0 : (constants.O_NOFOLLOW ?? 0));
  const file = await open(path, flags);
  try {
    if (!(await file.stat()).isFile()) throw new Error(`${path} is not a regular file`);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function fingerprint(path, { optional = false } = {}) {
  const file = await openRegularFile(path, optional).catch((error) => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return null;
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

async function pins() {
  return Object.fromEntries(await Promise.all(PIN_NAMES.map(async (name) => [
    name, await fingerprint(name, { optional: true }),
  ])));
}

async function captureLog(source, consoleStream, path) {
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(source, async function* (chunks) {
    for await (const chunk of chunks) {
      await new Promise((resolve, reject) => {
        consoleStream.write(chunk, (error) => error ? reject(error) : resolve());
      });
      hash.update(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  return { bytes, sha256: hash.digest('hex') };
}

async function capture(operation, directory) {
  const head = git(['rev-parse', '--verify', 'HEAD']);
  const packageDirectory = git(['rev-parse', '--show-prefix']).replace(/\/$/, '') || '.';
  const before = await pins();
  await mkdir(directory, { mode: 0o700 });

  const child = spawn('lake', [operation], { stdio: ['ignore', 'pipe', 'pipe'] });
  const outcome = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  const tasks = [
    outcome,
    captureLog(child.stdout, process.stdout, join(directory, LOG_NAMES.stdout)),
    captureLog(child.stderr, process.stderr, join(directory, LOG_NAMES.stderr)),
  ];
  let result, stdout, stderr;
  try {
    [result, stdout, stderr] = await Promise.all(tasks);
  } catch (error) {
    child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
    await Promise.allSettled(tasks);
    throw error;
  }

  const receipt = {
    schemaVersion: 1,
    command: ['lake', operation],
    git: { head, packageDirectory },
    pins: { before, after: await pins() },
    logs: { stdout, stderr },
    result,
  };
  const stagedReceipt = join(directory, `${RECEIPT_NAME}.tmp`);
  await writeFile(stagedReceipt, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(stagedReceipt, join(directory, RECEIPT_NAME));
  return result.exitCode ?? (128 + (osConstants.signals[result.signal] ?? 0));
}

function isFingerprint(value) {
  return value !== null && typeof value === 'object'
    && Number.isSafeInteger(value.bytes) && value.bytes >= 0
    && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256);
}

function validateReceipt(receipt) {
  const code = receipt?.result?.exitCode;
  const signal = receipt?.result?.signal;
  const exited = Number.isInteger(code) && code >= 0 && code <= 255 && signal === null;
  const signaled = code === null && typeof signal === 'string' && /^SIG[A-Z0-9]+$/.test(signal);
  const validPins = ['before', 'after'].every((when) => PIN_NAMES.every((name) => {
    const value = receipt?.pins?.[when]?.[name];
    return value === null || isFingerprint(value);
  }));
  if (receipt?.schemaVersion !== 1 || !Array.isArray(receipt.command) || receipt.command.length !== 2
      || receipt.command[0] !== 'lake' || !['build', 'test'].includes(receipt.command[1])
      || typeof receipt.git?.head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.git.head)
      || typeof receipt.git.packageDirectory !== 'string' || receipt.git.packageDirectory.length === 0
      || !validPins || !(exited || signaled)
      || !Object.keys(LOG_NAMES).every((name) => isFingerprint(receipt.logs?.[name]))) {
    throw new Error('Invalid Lean CI receipt');
  }
}

async function readReceipt(directory) {
  const file = await openRegularFile(join(directory, RECEIPT_NAME));
  try {
    const buffer = Buffer.alloc(MAX_RECEIPT_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_RECEIPT_BYTES) throw new Error('Lean CI receipt is too large');
    return JSON.parse(buffer.toString('utf8', 0, offset));
  } finally {
    await file.close();
  }
}

async function verify(directory) {
  const receipt = await readReceipt(directory);
  validateReceipt(receipt);
  for (const [name, path] of Object.entries(LOG_NAMES)) {
    const expected = receipt.logs[name];
    const actual = await fingerprint(join(directory, path));
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) {
      throw new Error(`${path} does not match the Lean CI receipt`);
    }
  }
  const status = receipt.result.signal ?? `exit ${receipt.result.exitCode}`;
  process.stdout.write(`Verified stdout.log and stderr.log for ${receipt.command.join(' ')} (${status}).\n`);
  return 0;
}

async function main(args) {
  const [action, operation, option, directory] = args;
  if (args.length === 4 && action === 'capture' && ['build', 'test'].includes(operation)
      && option === '--out' && directory) return capture(operation, directory);
  if (args.length === 2 && action === 'verify' && operation) return verify(operation);
  if (args.length === 1 && ['-h', '--help'].includes(action)) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`lean-ci: ${error.message}\n`);
  process.exitCode = 1;
}
