// GPT-6 Astra's money review of the x402 rail (ops/buildout/2026-12-11/MONEY-REVIEW-x402-gpt-6-astra.md), triaged in
// TRIAGE-x402-2.md: signing and the ledger. GitHub and the chain are stubbed; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordFromGitHub } from '../sign-verdict.mjs';
import { classify, unexplained, FUND, seededAddress, bountyAccounts } from '../fund-ledger.mjs';

const REPO_BOUNTIES = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'bounties.json'), 'utf8'));
const B1 = REPO_BOUNTIES.bounties.find((b) => b.id === 'b-001');
const PROOF = B1.statement.replace(/sorry\s*$/, 'exact trivial_proof_placeholder\n');
const PAY_TO = '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu';
const SHA = 'c'.repeat(40);
const FILES = ['bounties/b-001/PAYOUT.txt', 'bounties/b-001/Proof.lean'];
const okPayTo = async () => ({ ok: true });

function gitHub({ runs = ['audit', 'gate'], suite = '2026-12-12T10:00:00Z' } = {}) {
  return (p) => {
    if (p === 'repos/kaylum54/lean-directory/pulls/7') return { state: 'open', base: { ref: 'main', sha: 'b'.repeat(40) }, head: { sha: SHA }, user: { id: 4242, login: 'solver' }, created_at: '2026-12-01T00:00:00Z' };
    if (p.endsWith('/pulls/7/files?per_page=100') || p.includes('/compare/')) { const f = FILES.map((filename) => ({ filename, status: 'added' })); return p.includes('/compare/') ? { files: f } : f; }
    if (p === 'user/4242') return { created_at: '2025-01-01T00:00:00Z' };
    if (p.includes('/check-suites')) return { check_suites: [{ head_sha: SHA, created_at: suite }] };
    if (p.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: SHA, check_suite_id: 1 }, { path: '.github/workflows/verify-bounty-gate.yml', event: 'pull_request_target', head_sha: SHA, check_suite_id: 2 }] };
    if (p.includes('/check-runs')) return { check_runs: runs.map((name) => ({ name, check_suite: { id: name === 'audit' ? 1 : 2 }, app: { slug: 'github-actions' }, conclusion: 'success', started_at: '2026-12-12T10:01:00Z', completed_at: '2026-12-12T10:40:00Z' })) };
    if (/\/pulls\?/.test(p)) return [];
    throw new Error(`unexpected ${p}`);
  };
}
const fetchImpl = async (u) => new Response(u.endsWith('/Proof.lean') ? PROOF : `${PAY_TO}\n`);
const record = (bounty, api) => recordFromGitHub({ pr: 7, bounties: { bounties: [{ ...B1, reward_ldr: '1000', ...bounty }] }, api, fetchImpl, payToCheck: okPayTo });

test('astra F04: a commit pushed before the bounty opened ranks from the opening, not from its first check suite', async () => {
  const r = await record({ opened: '2026-12-10T18:00:00Z' }, gitHub({ suite: '2026-12-09T08:00:00Z' }));
  assert.equal(r.pushedAt, '2026-12-10T18:00:00Z');
});

test('astra F05: a passed audit without the trusted gate on the same commit is not signed', async () => {
  await assert.rejects(record({}, gitHub({ runs: ['audit'] })), /gate/);
  assert.equal((await record({}, gitHub())).commit, SHA);
});

const txOf = (keys, pre, post, { logs = [], err = null, fee = 5000, preT = [], postT = [] } = {}) => ({
  blockTime: 1796810000,
  transaction: { signatures: ['sig'], message: { accountKeys: keys.map((pubkey) => ({ pubkey })) } },
  meta: { preBalances: pre, postBalances: post, logMessages: logs, err, fee, preTokenBalances: preT, postTokenBalances: postT },
});
const OTHER = 'Other111111111111111111111111111111111111111';
const tb = (accountIndex, owner, amount) => ({ accountIndex, owner, mint: FUND.mint, uiTokenAmount: { amount: String(amount) } });

test('astra F08a: a failed transaction the wallet paid a fee for is a row that needs an entry', () => {
  const r = classify(txOf([FUND.wallet, OTHER], [1e9, 0], [1e9 - 5000, 0], { err: { InstructionError: [0, 'Custom'] } }));
  assert.equal(r.lamports, 5000);
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig']);
});

test('astra F08b: the sponsor creating a solver token account is a row that needs an entry', () => {
  const SPONSOR = 'Sponsor1111111111111111111111111111111111111';
  const r = classify(txOf([SPONSOR, OTHER], [1e8, 0], [1e8 - 2_079_080, 2_074_080]), { ...FUND, sponsors: [SPONSOR] });
  assert.equal(r.kind, 'sponsor');
  assert.equal(r.lamports, 2_079_080);
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig']);
});

test('astra F09a: $LDR moved out of a burn account to another account is not a burn', () => {
  const f = { ...FUND, accounts: bountyAccounts(['b-001']) };
  const B = seededAddress(FUND.wallet, 'lean-burn:b-001');
  const r = classify(txOf([FUND.wallet, B, OTHER], [1e9, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6], { preT: [tb(1, FUND.wallet, 1e9), tb(2, OTHER, 0)], postT: [tb(1, FUND.wallet, 0), tb(2, OTHER, 1e9)] }), f);
  assert.notEqual(r.kind, 'burn');
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig']);
});

test('astra F09b: a transaction touching two bounty accounts lists both legs', () => {
  const f = { ...FUND, accounts: bountyAccounts(['b-001', 'b-003']) };
  const [R1, R3] = [seededAddress(FUND.wallet, 'lean-bounty:b-001'), seededAddress(FUND.wallet, 'lean-bounty:b-003')];
  const r = classify(txOf([FUND.wallet, R1, R3, OTHER], [1e9, 2e6, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6, 2e6], { preT: [tb(1, FUND.wallet, 1e9), tb(2, FUND.wallet, 1e9), tb(3, OTHER, 0)], postT: [tb(1, FUND.wallet, 0), tb(2, FUND.wallet, 0), tb(3, OTHER, 2e9)] }), f);
  assert.deepEqual((r.legs ?? []).map((l) => l.bounty).sort(), ['b-001', 'b-003']);
});
