import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { constants as osConstants, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../lean-ci.mjs', import.meta.url));
const POSIX_ONLY = process.platform === 'win32' && 'the fixture uses a POSIX executable';

function digest(content) {
  return { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
}

async function fixture(t, lakeSource) {
  const directory = await mkdtemp(join(tmpdir(), 'lean-ci-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, 'repo');
  const bin = join(directory, 'bin');
  await Promise.all([mkdir(repo), mkdir(bin)]);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'Fixture'], { cwd: repo });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const fakeLake = join(bin, 'lake');
  if (lakeSource !== undefined) await writeFile(fakeLake, `#!/usr/bin/env node\n${lakeSource}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter) };
  const run = (args, cwd = repo, runEnv = env) => spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd, env: runEnv, timeout: 30_000,
  });
  return { directory, repo, head, run, fakeLake, env };
}

test('capture preserves both byte streams, exit code, and changing pins', { skip: POSIX_ONLY }, async (t) => {
  const stdout = Buffer.from([0, 65, 255, 10]);
  const stderr = Buffer.concat([Buffer.alloc(150_000, 127), Buffer.from([255, 0, 13, 10])]);
  const toolchain = Buffer.from('leanprover/lean4:v4.36.0\n');
  const manifest = Buffer.from('{"packages":[]}\n');
  const { directory, repo, head, run, fakeLake } = await fixture(t, `
    if (process.argv.slice(2).join(' ') !== 'build') process.exit(99);
    require('node:fs').writeFileSync('lake-manifest.json', Buffer.from(${JSON.stringify([...manifest])}));
    process.stdout.write(Buffer.from(${JSON.stringify([...stdout])}));
    process.stderr.write(Buffer.concat([Buffer.alloc(150000, 127), Buffer.from([255, 0, 13, 10])]));
    process.exitCode = 37;
  `);
  const lakePackage = join(repo, 'package with spaces');
  await mkdir(lakePackage);
  await writeFile(join(lakePackage, 'lean-toolchain'), toolchain);
  const out = join(directory, 'capture');
  const result = run(['capture', 'build', '--out', out], lakePackage);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 37);
  assert.deepEqual(result.stdout, stdout);
  assert.deepEqual(result.stderr, stderr);
  assert.deepEqual((await readdir(out)).sort(), ['receipt.json', 'stderr.log', 'stdout.log']);
  assert.deepEqual(await readFile(join(out, 'stdout.log')), stdout);
  assert.deepEqual(await readFile(join(out, 'stderr.log')), stderr);

  const receipt = JSON.parse(await readFile(join(out, 'receipt.json'), 'utf8'));
  assert.deepEqual(receipt, {
    schemaVersion: 1,
    command: ['lake', 'build'],
    git: { head, packageDirectory: 'package with spaces' },
    pins: {
      before: { 'lean-toolchain': digest(toolchain), 'lake-manifest.json': null },
      after: { 'lean-toolchain': digest(toolchain), 'lake-manifest.json': digest(manifest) },
    },
    logs: { stdout: digest(stdout), stderr: digest(stderr) },
    result: { exitCode: 37, signal: null },
  });

  await rm(fakeLake);
  const verified = run(['verify', out], directory, { PATH: '' });
  assert.equal(verified.status, 0, verified.stderr.toString());
  assert.match(verified.stdout.toString(), /lake build \(exit 37\)/);

  await writeFile(join(out, 'stdout.log'), Buffer.from([0, 66, 255, 10]));
  const tampered = run(['verify', out]);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr.toString(), /stdout\.log does not match/);
});

test('real Lake build and test preserve success and the original compiler failure', {
  skip: process.env.LEAN_CI_REAL_LAKE !== '1' && 'set LEAN_CI_REAL_LAKE=1 with an installed Lean toolchain',
}, async (t) => {
  const { directory, repo, run } = await fixture(t);
  const leanSource = join(repo, 'CiCaptureSmoke.lean');
  await Promise.all([
    writeFile(leanSource, 'theorem onePlusOne : 1 + 1 = 2 := by decide\n'),
    writeFile(join(repo, 'Main.lean'), 'def main : IO Unit := IO.println "Lake test passed"\n'),
    writeFile(join(repo, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n'),
    writeFile(join(repo, 'lakefile.toml'), `name = "ci_capture_smoke"
defaultTargets = ["CiCaptureSmoke"]
testDriver = "testRunner"

[[lean_lib]]
name = "CiCaptureSmoke"

[[lean_exe]]
name = "testRunner"
root = "Main"
`),
  ]);

  for (const operation of ['build', 'test']) {
    const out = join(directory, operation);
    const captured = run(['capture', operation, '--out', out]);
    assert.equal(captured.error, undefined);
    assert.equal(captured.status, 0, captured.stderr.toString());
    assert.equal(run(['verify', out]).status, 0);
  }

  await writeFile(leanSource, 'theorem falseTrial : False := by decide\n');
  const failedOut = join(directory, 'failed-build');
  const failed = run(['capture', 'build', '--out', failedOut]);
  assert.equal(failed.error, undefined);
  assert.equal(failed.status, 1);
  assert.deepEqual(await readFile(join(failedOut, 'stdout.log')), failed.stdout);
  assert.deepEqual(await readFile(join(failedOut, 'stderr.log')), failed.stderr);
  assert.match(`${failed.stdout}${failed.stderr}`, /CiCaptureSmoke\.lean:[^\n]+\n[\s\S]*False/);
  assert.equal(run(['verify', failedOut]).status, 0);
});

test('test capture produces empty log files and refuses to reuse an output directory', { skip: POSIX_ONLY }, async (t) => {
  const { directory, run } = await fixture(t, `
    if (process.argv.slice(2).join(' ') !== 'test') process.exit(99);
  `);
  const out = join(directory, 'capture');
  assert.equal(run(['capture', 'test', '--out', out]).status, 0);
  const path = join(out, 'receipt.json');
  const original = await readFile(path);
  const receipt = JSON.parse(original);
  assert.deepEqual(receipt.logs, { stdout: digest(Buffer.alloc(0)), stderr: digest(Buffer.alloc(0)) });
  assert.deepEqual(receipt.result, { exitCode: 0, signal: null });
  assert.deepEqual(receipt.pins, {
    before: { 'lean-toolchain': null, 'lake-manifest.json': null },
    after: { 'lean-toolchain': null, 'lake-manifest.json': null },
  });
  assert.equal(run(['capture', 'test', '--out', out]).status, 1);
  assert.deepEqual(await readFile(path), original);
});

test('capture relays Lake output before Lake finishes', { skip: POSIX_ONLY, timeout: 8000 }, async (t) => {
  const { directory, repo, env } = await fixture(t, `
    const { existsSync } = require('node:fs');
    process.stdout.write('waiting for release\\n');
    const deadline = Date.now() + 4000;
    const timer = setInterval(() => {
      if (existsSync('release')) clearInterval(timer);
      else if (Date.now() > deadline) process.exit(99);
    }, 20);
  `);
  const out = join(directory, 'capture');
  const child = spawn(process.execPath, [SCRIPT, 'capture', 'build', '--out', out], { cwd: repo, env });
  t.after(() => child.kill());
  const settled = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let observed = '';
  const released = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      observed += chunk;
      if (observed.includes('waiting for release\n')) {
        child.stdout.removeAllListeners('data');
        writeFile(join(repo, 'release'), '').then(resolve, reject);
      }
    });
    child.once('close', (code) => {
      if (!observed.includes('waiting for release\n')) {
        reject(new Error(`capture exited before relaying stdout (exit ${code})`));
      }
    });
  });
  const [code] = await Promise.all([settled, released]);
  assert.equal(code, 0);
  assert.equal(await readFile(join(out, 'stdout.log'), 'utf8'), 'waiting for release\n');
});

test('capture records an actual signal and propagates its conventional exit status', { skip: POSIX_ONLY }, async (t) => {
  const { directory, run } = await fixture(t, `process.kill(process.pid, 'SIGTERM');`);
  const out = join(directory, 'capture');
  const result = run(['capture', 'build', '--out', out]);
  assert.equal(result.status, 128 + osConstants.signals.SIGTERM);
  const receipt = JSON.parse(await readFile(join(out, 'receipt.json')));
  assert.deepEqual(receipt.result, { exitCode: null, signal: 'SIGTERM' });
  assert.equal(run(['verify', out]).status, 0);
});

test('capture rejects extra arguments and an unavailable Lake emits no receipt', { skip: POSIX_ONLY }, async (t) => {
  const { directory, repo, run, fakeLake } = await fixture(t, `process.exit(99);`);
  const out = join(directory, 'capture');
  const badArgs = run(['capture', 'test', '--out', out, '--extra']);
  assert.equal(badArgs.status, 2);
  await assert.rejects(readdir(out), { code: 'ENOENT' });

  // Keep Git available while preventing a system Lake from taking over after the bad shebang.
  const gitExecutable = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = dirname(fakeLake);
  await symlink(gitExecutable, join(bin, 'git'));
  await writeFile(fakeLake, '#!/definitely-missing-lean-ci-test-interpreter\n');
  const missing = run(['capture', 'test', '--out', out], repo, { ...process.env, PATH: bin });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr.toString(), /spawn lake ENOENT/);
  await assert.rejects(readFile(join(out, 'receipt.json')), { code: 'ENOENT' });
});

test('verify rejects malformed receipts and symbolic log paths', { skip: POSIX_ONLY }, async (t) => {
  const { directory, run } = await fixture(t, `process.stdout.write('lake');`);
  const out = join(directory, 'capture');
  assert.equal(run(['capture', 'build', '--out', out]).status, 0);
  const path = join(out, 'receipt.json');
  const original = await readFile(path);
  await writeFile(path, '{"schemaVersion":1}');
  const malformed = run(['verify', out]);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr.toString(), /Invalid Lean CI receipt/);
  await writeFile(path, original);

  const log = join(out, 'stdout.log');
  const copy = join(directory, 'stdout-copy.log');
  await writeFile(copy, await readFile(log));
  await rm(log);
  await symlink(copy, log);
  assert.equal(run(['verify', out]).status, 1);
});
