// scripts/sign-verdict.mjs: Kay's signature between a passing pull request and a payout. GitHub, the raw files and the
// chain are stubbed; nothing here touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keygen, loadCheckerKey, signRecord, recordFromGitHub, writeVerdicts, main, REHEARSAL_MAX } from '../sign-verdict.mjs';
import { verifyVerdict, sha256Hex, FIELDS, MAINNET } from '../../packages/x402-payout/src/order.mjs';
import { LDR_MINT } from '../check-bounty.mjs';
import { encodeBase58 } from '../../packages/mint-proof/src/index.mjs';

const REPO_BOUNTIES = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'bounties.json'), 'utf8'));
const B1 = REPO_BOUNTIES.bounties.find((b) => b.id === 'b-001');
const bounties = { bounties: [{ ...B1, reward_ldr: '1500.25' }] };
const PROOF = B1.statement.replace(/sorry\s*$/, 'exact trivial_proof_placeholder\n');
const PAY_TO = '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu';
const SHA = 'c'.repeat(40);
const okPayTo = async () => ({ ok: true });

/** A GitHub that answers the read-only calls recordFromGitHub makes. */
function fakeGitHub({ files = ['bounties/b-001/Proof.lean', 'bounties/b-001/PAYOUT.txt'], audit = 'success', created = '2025-01-01T00:00:00Z', state = 'open', cohort = [4242] } = {}) {
  const calls = [];
  const api = (path) => {
    calls.push(path);
    if (path === 'repos/kaylum54/lean-directory/pulls/7') return { state, base: { ref: 'main', sha: 'b'.repeat(40) }, head: { sha: SHA }, user: { id: 4242, login: 'solver' }, created_at: '2026-12-12T09:00:00Z' };
    if (path.endsWith('/pulls/7/files?per_page=100')) return files.map((filename) => ({ filename, status: 'added' }));
    if (path === `repos/kaylum54/lean-directory/compare/${'b'.repeat(40)}...${SHA}`) return { files: files.map((filename) => ({ filename, status: 'added' })) };
    if (path.startsWith('repos/kaylum54/lean-directory/pulls?')) return [{ number: 7, head: { sha: SHA } }];
    if (path === 'user/4242') return { created_at: created };
    if (path.includes('/check-suites')) return { check_suites: [{ head_sha: SHA, created_at: '2026-12-12T10:00:00Z' }] };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: SHA, check_suite_id: 1 }, { path: '.github/workflows/verify-bounty-gate.yml', event: 'pull_request_target', head_sha: SHA, check_suite_id: 2 }] };
    if (path.includes('/check-runs')) return { check_runs: audit ? ['audit', 'gate'].map((name, i) => ({ name, check_suite: { id: i + 1 }, app: { slug: 'github-actions' }, conclusion: name === 'gate' ? 'success' : audit, started_at: '2026-12-12T10:01:00Z', completed_at: '2026-12-12T10:40:00Z' })) : [] };
    if (path.startsWith('repos/kaylum54/lean-beta-cohort/collaborators')) return cohort.map((id) => ({ id }));
    throw new Error(`unexpected ${path}`);
  };
  const fetchImpl = async (u) => (u.endsWith('/Proof.lean') ? new Response(PROOF) : u.endsWith('/PAYOUT.txt') ? new Response(`${PAY_TO}\n`) : new Response('', { status: 404 }));
  return { api, fetchImpl, calls };
}

async function withKey(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sign-verdict-'));
  try { const path = join(dir, 'checker.key'); const pub = await keygen(path); return await fn({ dir, path, pub, key: await loadCheckerKey(path) }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('keygen writes a key once and loadCheckerKey gives back the same public key; the private key is not extractable', () => withKey(async ({ path, pub, key }) => {
  assert.equal(key.publicKey, pub);
  assert.equal(key.privateKey.extractable, false);
  await assert.rejects(keygen(path), /exists/);
}));

test('the record comes from GitHub and the raw files, never from CI artifacts; the verdict signs the solver too', () => withKey(async ({ key }) => {
  const gh = fakeGitHub();
  const record = await recordFromGitHub({ pr: 7, bounties, api: gh.api, fetchImpl: gh.fetchImpl, payToCheck: okPayTo });
  assert.equal(record.proofSha256, await sha256Hex(new TextEncoder().encode(PROOF)));
  assert.equal(record.proofUrl, `https://raw.githubusercontent.com/kaylum54/lean-directory/${SHA}/bounties/b-001/Proof.lean`);
  assert.equal(record.pushedAt, '2026-12-12T10:00:00Z');
  const signed = await signRecord({ record, bounties, key, reviewed: '7', cohort: new Set([4242]), payToCheck: okPayTo });
  assert.deepEqual(Object.keys(signed), [...FIELDS, 'sig']);
  assert.deepEqual([signed.userId, signed.login, signed.pr, signed.amount, signed.mint], [4242, 'solver', 7, '1500250000', LDR_MINT]);
  assert.equal(await verifyVerdict(signed, key.publicKey), true);
}));

test('recordFromGitHub refuses: extra files, a failed or missing audit, a closed pull request, a token-account payTo', async () => {
  const rec = (over, extra = {}) => { const gh = fakeGitHub(over); return recordFromGitHub({ pr: 7, bounties, api: gh.api, fetchImpl: gh.fetchImpl, payToCheck: okPayTo, ...extra }); };
  await assert.rejects(rec({ files: ['bounties/b-001/Proof.lean', 'bounties/b-001/PAYOUT.txt', '.github/workflows/x.yml'] }), /exactly/);
  await assert.rejects(rec({ audit: 'failure' }), /audit job .* failure/);
  await assert.rejects(rec({ audit: null }), /audit job .* missing/);
  await assert.rejects(rec({ state: 'closed' }), /only open pull requests/);
  await assert.rejects(rec({}, { payToCheck: async () => ({ ok: false, reason: 'the address is an account owned by Tokenz… (a mint, token account or program account), not a wallet' }) }), /payTo: .*not a wallet/);
});

test('refusals at signing: no review, another PR, a young account, outside the cohort, a changed reward, a repeat', () => withKey(async ({ key }) => {
  const gh = fakeGitHub();
  const record = await recordFromGitHub({ pr: 7, bounties, api: gh.api, fetchImpl: gh.fetchImpl, payToCheck: okPayTo });
  const sign = (over) => signRecord({ record, bounties, key, reviewed: '7', cohort: new Set([4242]), payToCheck: okPayTo, ...over });
  await assert.rejects(sign({ reviewed: undefined }), /--reviewed must name the pull request/);
  await assert.rejects(sign({ reviewed: '8' }), /--reviewed must name/);
  await assert.rejects(sign({ record: { ...record, accountCreatedAt: '2026-11-20T00:00:00Z' } }), /under 30 days old/);
  await assert.rejects(sign({ cohort: new Set([1]) }), /not in the beta cohort/);
  await assert.rejects(sign({ bounties: { bounties: [{ ...bounties.bounties[0], status: 'paid' }] } }), /not an open bounty/);
  await assert.rejects(sign({ bounties: { bounties: [{ ...bounties.bounties[0], reward_ldr: null }] } }), /reward_ldr/);
  await assert.rejects(sign({ record: { ...record, payTo: encodeBase58(Buffer.alloc(32, 255)) } }), /payTo/);
  const first = await sign();
  await assert.rejects(sign({ existing: [first] }), /already signed/);
  assert.ok(await sign({ cohort: null }), 'after the beta (--open) the cohort is not checked');
}));

test('b-rehearsal: only from a rehearsal record, --reviewed rehearsal, at most 1,000 $LDR', () => withKey(async ({ key }) => {
  const v = { accountCreatedAt: '2000-01-01T00:00:00Z', amount: '1000000', bounty: 'b-rehearsal', checkedAt: '2026-12-12T00:00:00Z', commit: SHA, decimals: 6, login: 'rehearsal', mint: LDR_MINT, network: MAINNET, payTo: PAY_TO, pr: 0, proofSha256: 'a'.repeat(64), proofUrl: 'https://p.test/x', pushedAt: '2026-12-12T00:00:00Z', userId: 0 };
  const sign = (over) => signRecord({ record: { rehearsal: true, verdict: v }, bounties, key, reviewed: 'rehearsal', payToCheck: okPayTo, ...over });
  assert.equal((await sign()).bounty, 'b-rehearsal');
  await assert.rejects(sign({ reviewed: '7' }), /--reviewed rehearsal/);
  await assert.rejects(sign({ record: { verdict: v } }), /rehearsal record/);
  await assert.rejects(sign({ record: { rehearsal: true, verdict: { ...v, amount: String(REHEARSAL_MAX + 1n) } } }), /over/);
}));

test('CLI: signs into the verdict file and never prints the key file', () => withKey(async ({ dir, path }) => {
  const out = join(dir, 'verdicts.json');
  const bfile = join(dir, 'bounties.json');
  writeFileSync(bfile, JSON.stringify(bounties));
  writeVerdicts(out, []);
  const gh = fakeGitHub();
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    assert.equal(await main(['pr', '7', '--key', path, '--reviewed', '7', '--verdicts', out, '--bounties', bfile, '--no-rpc'], gh), 0);
    await assert.rejects(main(['pr', '7', '--key', path, '--reviewed', '7', '--verdicts', out, '--bounties', bfile, '--no-rpc'], gh), /already signed/);
    assert.equal(await main(['pr', '7', '--key', path, '--verdicts', out, '--bounties', bfile, '--no-rpc'], gh), 1, 'no --reviewed, no signature');
  } finally { console.log = orig; }
  const secret = readFileSync(path, 'utf8').trim();
  assert.ok(!logs.join('\n').includes(secret.slice(16, 56)));
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).verdicts.length, 1);
  assert.ok(gh.calls.some((c) => c.startsWith('repos/kaylum54/lean-beta-cohort/collaborators')), 'the beta cohort is checked by default');
}));
