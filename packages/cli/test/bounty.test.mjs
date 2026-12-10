// lean-solana bounty: list, check and submit paths that need no Lean. The Lean path is scripts/test/check-bounty-lean.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prBody, writeSubmission } from '../bin/bounty.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const CLI = resolve(import.meta.dirname, '..', 'bin', 'leansvm.mjs');
const BOUNTIES = JSON.parse(readFileSync(join(ROOT, 'registry', 'bounties.json'), 'utf8'));
const B1 = BOUNTIES.bounties.find((b) => b.id === 'b-001');
const DEAD = 'http://127.0.0.1:9';
// A public key generated for this test (its secret key was discarded), and a PDA derived from it.
const WALLET = 'Dr3sc6VkT42NUMcYvG25LTiyEbncxEAP9o5qoeb32AHt';

const cli = (args, opts = {}) => new Promise((done) => {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env: { ...process.env, SOLANA_RPC_URL: DEAD } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => done({ status, stdout, stderr }));
});

async function serve(body) {
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/v1/bounties' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('bounty list reads /v1/bounties, filters by status and prints tier, build time and open PRs', async () => {
  const api = await serve({ ok: true, bounties: [{ ...B1, tier: 'M', ci_build_seconds: 29, open_prs: [{ url: 'x' }] }, { ...BOUNTIES.bounties.find((b) => b.id === 'b-007') }] });
  try {
    const r = await cli(['bounty', 'list', '--api', api.url]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^b-001 +1\.5 SOL +token-swap-lean +tier M +build 29s +1 PRs/m);
    assert.doesNotMatch(r.stdout, /b-007/);
    const up = JSON.parse((await cli(['bounty', 'list', '--status', 'upcoming', '--json', '--api', api.url])).stdout);
    assert.deepEqual(up.map((b) => b.id), ['b-007']);
    assert.equal(r.stderr, '');
  } finally { api.close(); }
});

test('bounty list falls back to the bundled list, and says so, when the API is unreachable', async () => {
  const r = await cli(['bounty', 'list', '--api', DEAD]);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /bundled with lean-solana/);
  assert.match(r.stdout, /^b-001 /m);
});

test('bounty check fails fast on text checks, before any clone, with a JSON verdict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ldb-cli-'));
  try {
    writeFileSync(join(dir, 'Proof.lean'), `${B1.statement}\n`);
    const r = await cli(['bounty', 'check', 'b-001', join(dir, 'Proof.lean'), '--json', '--api', DEAD]);
    assert.equal(r.status, 1);
    const v = JSON.parse(r.stdout);
    assert.equal(v.ok, false);
    assert.equal(v.checks.find((c) => c.name === 'forbidden').ok, false);
    assert.equal(v.checks.find((c) => c.name === 'payout').skipped, true);
    assert.ok(!v.checks.some((c) => c.name === 'build'), 'no build after a failed text check');
    writeFileSync(join(dir, 'PAYOUT.txt'), 'not-an-address\n');
    const w = JSON.parse((await cli(['bounty', 'check', 'b-001', join(dir, 'Proof.lean'), '--json', '--api', DEAD])).stdout);
    assert.match(w.checks.find((c) => c.name === 'payout').reason, /base58/);
    const missing = await cli(['bounty', 'check', 'b-001', join(dir, 'Nope.lean'), '--api', DEAD]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /No Proof\.lean/);
    assert.match((await cli(['bounty', 'check', 'b-007', '--api', DEAD])).stderr, /upcoming/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bounty submit refuses a missing, malformed or off-curve payout address before anything else', async () => {
  const r1 = await cli(['bounty', 'submit', 'b-001', '--repo', '.', '--api', DEAD]);
  assert.match(r1.stderr, /needs --payout/);
  const r2 = await cli(['bounty', 'submit', 'b-001', '--payout', 'xyz', '--repo', '.', '--api', DEAD]);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /FAIL payout: .*base58/);
  // An off-curve address (a PDA).
  const r3 = await cli(['bounty', 'submit', 'b-001', '--payout', 'Eryni2ZRTLQvtcxRiyXmFcMxF9TkvtrpjRUsJkMKWHRy', '--repo', '.', '--api', DEAD]);
  assert.equal(r3.status, 1);
  assert.match(r3.stderr, /FAIL payout: .*off the ed25519 curve/);
  // A valid key, but the RPC is unreachable: refuse rather than guess.
  const r4 = await cli(['bounty', 'submit', 'b-001', '--payout', WALLET, '--repo', '.', '--api', DEAD]);
  assert.equal(r4.status, 1);
  assert.match(r4.stderr, /could not read the address/);
});

const git = (cwd, args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
test('writeSubmission commits exactly the two files on bounty/<id>, and refuses a dirty clone or an existing branch', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ldb-fork-'));
  try {
    assert.throws(() => writeSubmission(repo, B1, 'x', WALLET), /not a git clone/);
    git(repo, ['init', '-q']);
    writeFileSync(join(repo, 'README.md'), 'fork\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'init']);
    writeFileSync(join(repo, 'README.md'), 'dirty\n');
    assert.throws(() => writeSubmission(repo, B1, 'x', WALLET), /uncommitted changes/);
    git(repo, ['checkout', '-q', '--', 'README.md']);
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const old = { ...process.env };
    Object.assign(process.env, env);
    try {
      assert.equal(writeSubmission(repo, B1, 'proof text\n', WALLET), 'bounty/b-001');
    } finally { process.env = old; }
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), 'bounty/b-001');
    assert.deepEqual(git(repo, ['show', '--name-only', '--format=%s', 'HEAD']).stdout.trim().split('\n'),
      [`bounty b-001: ${B1.title}`, '', 'bounties/b-001/PAYOUT.txt', 'bounties/b-001/Proof.lean']);
    assert.equal(readFileSync(join(repo, 'bounties/b-001/PAYOUT.txt'), 'utf8'), `${WALLET}\n`);
    git(repo, ['checkout', '-q', '-']);
    assert.throws(() => writeSubmission(repo, B1, 'x', WALLET), /already exists/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('the pull request body follows the template and names the theorem, target and payout', () => {
  const body = prBody(B1, WALLET, '0.7.0');
  assert.equal(body, [
    'Bounty: b-001',
    'Theorem: TokenSwap.step_lp_share_value_nondecreasing',
    'Target: augustesirois/token-swap-lean@7249bfd',
    `Payout address: ${WALLET}`,
    'Local check: lean-solana bounty check b-001 passed (lean-solana 0.7.0, Lean v4.36.0)',
    'Prepared with: <optional: the agent and model, or "by hand">',
  ].join('\n'));
  assert.match(prBody(BOUNTIES.bounties.find((b) => b.id === 'b-003'), WALLET, '1').split('\n')[2], /@4e44fb2 \(lean\/\)$/);
});

test('the npm bundle carries the checker, its Lean audit and the bundled bounty list', () => {
  const pack = readFileSync(join(ROOT, 'packages/cli/pack.mjs'), 'utf8');
  for (const f of ['scripts/check-bounty.mjs', 'scripts/bounty-audit.lean', 'scripts/audit-listing.mjs', 'registry/bounties.json', 'packages/cli/bin/bounty.mjs']) assert.ok(pack.includes(`'${f}'`), f);
  assert.ok(existsSync(join(ROOT, 'scripts/bounty-audit.lean')));
  // npm publishes only package.json "files": 0.7.0's first pack left scripts/ out and `bounty` failed on import.
  const files = JSON.parse(pack.match(/files: (\[[^\]]*\])/)[1].replace(/'/g, '"'));
  const bundled = [...pack.matchAll(/'((?:packages|registry|scripts)\/[^']+)'/g)].map((m) => m[1].split('/')[0]);
  for (const top of new Set(bundled)) assert.ok(files.includes(top), `npm "files" leaves out ${top}/`);
});
