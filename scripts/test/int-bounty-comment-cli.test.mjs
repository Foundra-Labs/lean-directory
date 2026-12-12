// Integration: the real scripts/bounty-comment.mjs CLI against a fake `gh` (a copy of node.exe named gh, answering
// from a route table and logging every call). Covers the parts render() tests cannot: skip rules, how the pull request
// is identified, the head re-checks around the write, the hostile verdict artifact zip (oversized, bomb, extra entries,
// junk), ranking failures, and that only one comment is ever created or edited.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { copyFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const ROOT = process.env.BITE_ROOT ?? join(import.meta.dirname, '..', '..'); // BITE_ROOT: a scratch copy, for break checks
const SCRIPT = join(ROOT, 'scripts', 'bounty-comment.mjs');
const MARKER = '<!-- lean-directory-bounty-result -->';
const SHA = 'a'.repeat(40);
const REG = JSON.parse(readFileSync(join(ROOT, 'registry', 'bounties.json'), 'utf8')).bounties.find((b) => b.status === 'open' && b.statement);
const ID = REG.id;
const STMT = createHash('sha256').update(REG.statement).digest('hex');
const ENTRY = createHash('sha256').update(JSON.stringify(REG)).digest('hex');
const AUDIT_CHECKS = ['target_artifact', 'payout', 'header', 'forbidden', 'axioms', 'type', 'replay'];

let dir, bin;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bcomment-'));
  bin = join(dir, 'bin');
  const exe = join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh');
  // Node's own binary under the name gh; --require runs first, answers the `api` call and exits before node reads "api" as a script.
  mkdirSync(bin);
  try { linkSync(process.execPath, exe); } catch { copyFileSync(process.execPath, exe); }
  chmodSync(exe, 0o755);
  writeFileSync(join(dir, 'fakegh.cjs'), `
const { readFileSync, writeFileSync, appendFileSync } = require('node:fs');
if (/(^|[\\\\/])api$/.test(process.argv[1] ?? '') && process.argv[2] !== undefined && process.env.FAKE_GH) {
  const a = process.argv.slice(2);
  const path = a.find((x) => /^(repos|user)\\//.test(x));
  const method = a.includes('--method') ? a[a.indexOf('--method') + 1] : 'GET';
  const body = a.includes('--input') ? readFileSync(0, 'utf8') : null;
  appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ method, path, body }) + '\\n');
  const routes = JSON.parse(readFileSync(process.env.FAKE_GH, 'utf8'));
  const key = path.split('?')[0];
  if (method !== 'GET') { process.stdout.write('{"id":4242}'); process.exit(0); }
  if (!(key in routes)) { process.stderr.write('fake gh: no route ' + key); process.exit(1); }
  let v = routes[key];
  // { __seq: [a, b] }: the nth GET of this path answers the nth value (the last one after that).
  if (v && v.__seq) { const sf = process.env.FAKE_GH_LOG + '.' + key.replace(/\\W/g, '_'); let i = 0; try { i = Number(readFileSync(sf, 'utf8')); } catch {} writeFileSync(sf, String(i + 1)); v = v.__seq[Math.min(i, v.__seq.length - 1)]; }
  if (v && v.__b64 !== undefined) { process.stdout.write(Buffer.from(v.__b64, 'base64')); process.exit(0); }
  process.stdout.write(JSON.stringify(a.includes('--slurp') ? [v] : v));
  process.exit(0);
}
`);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const RUN = { path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: SHA, head_branch: 'b1', head_repository: { full_name: 'solver/r', owner: { login: 'solver' } } };
const pr = (number, over = {}) => ({ number, state: 'open', head: { sha: SHA, ref: 'b1', repo: { full_name: 'solver/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } }, user: { id: 5, login: 'solver' }, ...over });
const PR7 = pr(7);
const baseRoutes = (over = {}) => ({
  'repos/o/r': { default_branch: 'main' },
  'repos/o/r/actions/runs/100': RUN,
  'repos/o/r/pulls': [PR7],
  'repos/o/r/pulls/7': PR7,
  'repos/o/r/pulls/7/files': [{ filename: `bounties/${ID}/PAYOUT.txt`, status: 'added' }, { filename: `bounties/${ID}/Proof.lean`, status: 'added' }],
  'repos/o/r/actions/runs/100/jobs': { jobs: [{ name: 'target', conclusion: 'success' }, { name: 'audit', conclusion: 'success' }] },
  [`repos/o/r/commits/${SHA}/check-runs`]: { check_runs: [{ name: 'gate', app: { slug: 'github-actions' }, started_at: '2026-12-11T10:00:00Z', conclusion: 'success' }, { name: 'audit', app: { slug: 'github-actions' }, started_at: '2026-12-11T10:00:00Z', conclusion: 'success' }] },
  [`repos/o/r/commits/${SHA}/check-suites`]: { check_suites: [{ head_sha: SHA, created_at: '2026-12-11T09:00:00Z' }] },
  'user/5': { created_at: '2020-01-01T00:00:00Z' },
  'repos/o/r/issues/7/comments': [],
  ...over,
});
const goodVerdict = () => ({ ok: true, id: ID, checks: AUDIT_CHECKS.map((name) => (name === 'axioms' ? { name, ok: true, axioms: ['propext'] } : { name, ok: true })), record: { statementSha256: STMT, bountySha256: ENTRY } });

/** A zip of [name, bytes] entries, deflated (CRCs left 0: the script does not read them). */
function zipOf(entries) {
  const locals = [], central = [];
  let off = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name), c = deflateRawSync(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(c.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(c.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, c); central.push(ch, n); off += 30 + n.length + c.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
const artifactRoutes = (zip, size = zip.length) => ({
  'repos/o/r/actions/runs/100/artifacts': { artifacts: [{ id: 55, name: 'bounty-verdict', size_in_bytes: size, expired: false }] },
  'repos/o/r/actions/artifacts/55/zip': { __b64: zip.toString('base64') },
});

let n = 0;
function run({ routes = baseRoutes(), verdict, rawVerdict, zip, args = [] } = {}) {
  const id = n++;
  const rf = join(dir, `routes${id}.json`);
  const log = join(dir, `log${id}.txt`);
  const raw = rawVerdict ?? (verdict !== undefined ? JSON.stringify(verdict) : undefined);
  const art = zip ? artifactRoutes(zip) : raw !== undefined ? artifactRoutes(zipOf([['verdict.json', Buffer.from(raw)]])) : { 'repos/o/r/actions/runs/100/artifacts': { artifacts: [] } };
  writeFileSync(rf, JSON.stringify({ ...art, ...routes }));
  writeFileSync(log, '');
  const env = { ...process.env };
  const pk = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  env[pk] = `${bin}${delimiter}${env[pk]}`;
  env.NODE_OPTIONS = `--require=${join(dir, 'fakegh.cjs').split('\\').join('/')}`;
  env.FAKE_GH = rf; env.FAKE_GH_LOG = log;
  const r = spawnSync(process.execPath, [SCRIPT, '--repo', 'o/r', '--run-id', '100', '--sha', SHA, ...args], { env, encoding: 'utf8' });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { ...r, calls, writes: calls.filter((c) => c.method !== 'GET') };
}

test('a passing run creates exactly one comment on the pull request, with the marker first', () => {
  // Catches: wrong endpoint, a second comment per run, or a body without the marker (it could never be found again).
  const r = run({ verdict: goodVerdict() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.writes.length, 1);
  assert.deepEqual([r.writes[0].method, r.writes[0].path], ['POST', 'repos/o/r/issues/7/comments']);
  const body = JSON.parse(r.writes[0].body).body;
  assert.ok(body.startsWith(`${MARKER}\n`));
  assert.match(body, /Bounty check: PASS/);
  assert.match(body, /currently the earliest passing eligible proof/);
});

test('a re-run edits the bot comment in place, ignores a pasted marker, and writes nothing when the body is unchanged', () => {
  // Catches: a duplicate comment on every push, editing someone else's comment, or a write on an identical body.
  const spoof = { id: 1, user: { login: 'solver' }, body: `${MARKER} mine` };
  const created = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/issues/7/comments': [spoof] }) });
  assert.deepEqual(created.writes.map((w) => w.method), ['POST']);
  const body = JSON.parse(run({ verdict: goodVerdict() }).writes[0].body).body;
  const bot = (b) => ({ id: 9, user: { login: 'github-actions[bot]' }, body: b });
  const edited = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/issues/7/comments': [spoof, bot(`${MARKER}\nold`)] }) });
  assert.deepEqual(edited.writes.map((w) => [w.method, w.path]), [['PATCH', 'repos/o/r/issues/comments/9']]);
  const same = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/issues/7/comments': [bot(body)] }) });
  assert.equal(same.writes.length, 0);
  assert.match(same.stdout, /#7: none/);
});

test('hostile verdict files inside the artifact (oversized, junk, null, array, nested, prototype keys) never crash the job and never pass', () => {
  // Catches: a verdict over the 1 MiB cap being parsed, or an odd JSON shape throwing or rendering as a pass.
  const big = JSON.stringify({ ...goodVerdict(), pad: 'x'.repeat(1024 * 1024 + 10) });
  const nested = { ...goodVerdict(), checks: [{ name: { a: [1, { b: 2 }] }, ok: false, reason: ['x', ['y']] }, { name: 'axioms', ok: true, axioms: [[['deep']], { k: 'v' }, null, 7] }], record: { statementSha256: { nested: STMT } } };
  const cases = { oversized: big, junk: '{not json', nullJson: 'null', array: '[]', nested: JSON.stringify(nested), proto: '{"__proto__":{"ok":true},"ok":true,"checks":"x","record":[]}', empty: '' };
  for (const [name, raw] of Object.entries(cases)) {
    const r = run({ rawVerdict: raw });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.writes.length, 1, name);
    const body = JSON.parse(r.writes[0].body).body;
    assert.match(body, /Bounty check: FAIL/, name);
    assert.ok(body.length < 3000, `${name}: ${body.length}`);
  }
});

test('a verdict exactly at the size cap is read, one byte over is not', () => {
  // Catches: the cap comparison flipped (> to >=) or removed.
  const at = (extra) => { const v = JSON.stringify({ ...goodVerdict(), pad: '' }); return JSON.stringify({ ...goodVerdict(), pad: 'x'.repeat(1024 * 1024 - Buffer.byteLength(v) + extra) }); };
  assert.equal(Buffer.byteLength(at(0)), 1024 * 1024);
  assert.match(JSON.parse(run({ rawVerdict: at(0) }).writes[0].body).body, /Bounty check: PASS/);
  assert.match(JSON.parse(run({ rawVerdict: at(1) }).writes[0].body).body, /Bounty check: FAIL/);
});

test('no comment is written for a stale run, another workflow, an ambiguous head, extra files or a removed file', () => {
  // Catches: commenting for a run whose workflow or checker could be the pull request's own.
  const skips = {
    staleHead: baseRoutes({ 'repos/o/r/pulls': [pr(7, { head: { ...PR7.head, sha: 'b'.repeat(40) } })] }),
    otherWorkflow: baseRoutes({ 'repos/o/r/actions/runs/100': { ...RUN, path: '.github/workflows/evil.yml' } }),
    notPullRequest: baseRoutes({ 'repos/o/r/actions/runs/100': { ...RUN, event: 'push' } }),
    runForOtherSha: baseRoutes({ 'repos/o/r/actions/runs/100': { ...RUN, head_sha: 'c'.repeat(40) } }),
    notDefaultBase: baseRoutes({ 'repos/o/r/pulls': [pr(7, { base: { ref: 'old-release', repo: { full_name: 'o/r' } } })] }),
    otherBaseRepo: baseRoutes({ 'repos/o/r/pulls': [pr(7, { base: { ref: 'main', repo: { full_name: 'x/r' } } })] }),
    extraFile: baseRoutes({ 'repos/o/r/pulls/7/files': [...baseRoutes()['repos/o/r/pulls/7/files'], { filename: '.github/workflows/verify-bounty.yml', status: 'modified' }] }),
    removedFile: baseRoutes({ 'repos/o/r/pulls/7/files': baseRoutes()['repos/o/r/pulls/7/files'].map((f) => ({ ...f, status: 'removed' })) }),
    otherBountyDir: baseRoutes({ 'repos/o/r/pulls/7/files': [{ filename: 'bounties/../x/Proof.lean', status: 'added' }, { filename: 'bounties/../x/PAYOUT.txt', status: 'added' }] }),
  };
  for (const [name, routes] of Object.entries(skips)) {
    const r = run({ routes, verdict: goodVerdict() });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.match(r.stdout, /no comment:/, name);
    assert.equal(r.writes.length, 0, name);
    // F5: nothing from the run's artifacts is listed or downloaded before the run and pull request checks pass.
    assert.equal(r.calls.some((c) => /artifacts/.test(c.path)), false, name);
  }
});

test('F1: the head is read again just before the write (moved: no write) and just after (moved: marked OUTDATED)', () => {
  // Catches: a slow run for an older commit posting PASS, or overwriting a newer result, after the pull request moved on.
  const moved = pr(7, { head: { ...PR7.head, sha: 'f'.repeat(40) } });
  const before = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls/7': { __seq: [moved] } }) });
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /no comment:.*head moved/);
  assert.equal(before.writes.length, 0);
  const closed = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls/7': { __seq: [{ ...PR7, state: 'closed' }] } }) });
  assert.equal(closed.writes.length, 0);
  const after = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls/7': { __seq: [PR7, moved] } }) });
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(after.writes.map((w) => [w.method, w.path]), [['POST', 'repos/o/r/issues/7/comments'], ['PATCH', 'repos/o/r/issues/comments/4242']]);
  assert.match(JSON.parse(after.writes[1].body).body, /Bounty check: OUTDATED at `aaaaaaa`[\s\S]*moved to `fffffff`/);
});

test('F2: the pull request is the run\'s own (head repository and branch), not any open pull request with the same commit', () => {
  // Catches: another fork pushing the same commit suppressing the real submitter's comment, or receiving it.
  const twin = pr(8, { head: { sha: SHA, ref: 'copy', repo: { full_name: 'other/r' } }, user: { id: 6, login: 'other' } });
  const both = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls': [twin, PR7], 'repos/o/r/pulls/8/files': baseRoutes()['repos/o/r/pulls/7/files'] }) });
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(both.writes.map((w) => w.path), ['repos/o/r/issues/7/comments']);
  assert.match(JSON.parse(both.writes[0].body).body, /Solver: `solver`/);
  // The run's pull request was closed; the twin from another fork is open with the same head: it gets nothing.
  const redirected = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls': [twin], 'repos/o/r/pulls/8': twin, 'repos/o/r/pulls/8/files': baseRoutes()['repos/o/r/pulls/7/files'], 'repos/o/r/issues/8/comments': [] }) });
  assert.equal(redirected.status, 0, redirected.stderr);
  assert.match(redirected.stdout, /no comment:/);
  assert.equal(redirected.writes.length, 0);
  // The lookup asks GitHub for the run's head owner and branch.
  assert.ok(both.calls.some((c) => c.path.startsWith('repos/o/r/pulls?') && c.path.includes(`head=${encodeURIComponent('solver:b1')}`)));
});

test('F4: a failing or oversized ranking leaves the result written, with standing unavailable', () => {
  // Catches: an unrelated pull request's API error, or a flood of open pull requests, stopping the current result.
  const broken = pr(8, { head: { sha: 'd'.repeat(40), ref: 'x', repo: { full_name: 'x/r' } } }); // no files route: gh fails
  const r = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls': [PR7, broken] }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.writes.length, 1);
  const body = JSON.parse(r.writes[0].body).body;
  assert.match(body, /Bounty check: PASS/);
  assert.match(body, /Standing unavailable this run/);
  const flood = Array.from({ length: 100 }, (_, i) => pr(1000 + i, { head: { sha: 'd'.repeat(40), ref: `x${i}`, repo: { full_name: 'x/r' } } }));
  const f = run({ verdict: goodVerdict(), routes: baseRoutes({ 'repos/o/r/pulls': [PR7, ...flood] }) });
  assert.equal(f.writes.length, 1);
  assert.match(JSON.parse(f.writes[0].body).body, /Standing unavailable this run/);
  assert.equal(f.calls.some((c) => /pulls\/10\d\d\/files/.test(c.path)), false, 'no per-PR file query once the page is full');
  // File lists are read as one small page: a bounty pull request has exactly two files.
  assert.ok(r.calls.filter((c) => /\/files/.test(c.path)).every((c) => c.path.endsWith('per_page=3')));
});

test('F5: the artifact zip is bounded: listed size, one verdict.json entry, inflated size; a bomb never crashes the job', () => {
  // Catches: a huge or highly expanding bounty-verdict artifact being downloaded or inflated without a bound.
  const good = Buffer.from(JSON.stringify(goodVerdict()));
  const bomb = zipOf([['verdict.json', Buffer.alloc(64 * 1024 * 1024, 0x20)]]); // 64 MiB of spaces, a small zip
  assert.ok(bomb.length < 1024 * 1024);
  const cases = {
    bomb: { zip: bomb },
    extraEntry: { zip: zipOf([['verdict.json', good], ['x.bin', Buffer.from('x')]]) },
    wrongName: { zip: zipOf([['other.json', good]]) },
    notAZip: { zip: Buffer.from('PK nonsense') },
  };
  for (const [name, c] of Object.entries(cases)) {
    const r = run(c);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.writes.length, 1, name);
    assert.match(JSON.parse(r.writes[0].body).body, /Bounty check: FAIL/, name);
  }
  // An artifact listed over the cap is never downloaded.
  const z = zipOf([['verdict.json', good]]);
  const big = run({ routes: baseRoutes(artifactRoutes(z, 1024 * 1024 + 1)) });
  assert.equal(big.calls.some((c) => /\/zip$/.test(c.path)), false);
  assert.match(JSON.parse(big.writes[0].body).body, /Bounty check: FAIL/);
  // The good zip passes through the same path.
  assert.match(JSON.parse(run({ zip: z }).writes[0].body).body, /Bounty check: PASS/);
});

test('--dry-run prints the body and writes nothing; bad arguments fail before any API call', () => {
  // Catches: a dry run that posts, and a malformed sha / repo reaching gh.
  const d = run({ verdict: goodVerdict(), args: ['--dry-run'] });
  assert.equal(d.writes.length, 0);
  assert.ok(d.stdout.startsWith(MARKER));
  const bad = spawnSync(process.execPath, [SCRIPT, '--repo', 'o/r', '--run-id', '100', '--sha', 'nothex'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /need --repo owner\/name/);
});

test('a missing audit verdict (the run stopped early) says FAIL with the stage that failed', () => {
  // Catches: a missing artifact being read as a pass or crashing the comment.
  const routes = baseRoutes({ 'repos/o/r/actions/runs/100/jobs': { jobs: [{ name: 'target', conclusion: 'failure' }, { name: 'audit', conclusion: 'skipped' }] } });
  const r = run({ routes });
  const body = JSON.parse(r.writes[0].body).body;
  assert.match(body, /Bounty check: FAIL/);
  assert.match(body, /Build at pinned commit `[0-9a-f]{7}`: fail \(`failure`\)/);
  assert.match(body, /Statement hash: not reached/);
});
