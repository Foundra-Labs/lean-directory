// Fix check 3 of the x402 rail (ops/buildout/2026-12-11/FIXCHECK-x402-gpt-6.1-sol.md), triaged in TRIAGE-x402-3.md:
// signing and the ledger. GitHub and the chain are stubbed; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordFromGitHub, earlierOpen } from '../sign-verdict.mjs';
import { classify, unexplained, totals, sponsorsFrom, FUND, seededAddress, bountyAccounts } from '../fund-ledger.mjs';
import { ledgerKind } from '../../apps/workbench/src/fund-page.mjs';

const REPO = 'kaylum54/lean-directory';
const REPO_BOUNTIES = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'bounties.json'), 'utf8'));
const B1 = REPO_BOUNTIES.bounties.find((b) => b.id === 'b-001');
const PROOF = B1.statement.replace(/sorry\s*$/, 'exact trivial_proof_placeholder\n');
const PAY_TO = '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu';
const SHA = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const FILES = ['bounties/b-001/PAYOUT.txt', 'bounties/b-001/Proof.lean'];
const AUDIT = { name: 'audit', path: '.github/workflows/verify-bounty.yml', event: 'pull_request', conclusion: 'success' };
const GATE = { name: 'gate', path: '.github/workflows/verify-bounty-gate.yml', event: 'pull_request_target', conclusion: 'success' };

function gitHub({ jobs = [AUDIT, GATE], suite = '2026-12-12T10:00:00Z', created = '2026-12-12T09:00:00Z' } = {}) {
  return (p) => {
    if (p === `repos/${REPO}/pulls/7`) return { state: 'open', base: { ref: 'main', sha: BASE }, head: { sha: SHA }, user: { id: 4242, login: 'solver' }, created_at: created };
    if (p === `repos/${REPO}/compare/${BASE}...${SHA}`) return { files: FILES.map((filename) => ({ filename, status: 'added' })) };
    if (p.includes('/compare/')) return { files: [...FILES, 'bounties/b-001/Extra.lean'].map((filename) => ({ filename, status: 'added' })) };
    if (p === 'user/4242') return { created_at: '2025-01-01T00:00:00Z' };
    if (p.includes('/check-suites')) return { check_suites: [{ head_sha: SHA, created_at: suite }] };
    if (p.startsWith(`repos/${REPO}/actions/runs?head_sha=${SHA}`)) return { workflow_runs: jobs.map((j, i) => ({ path: j.path, event: j.event, head_sha: SHA, check_suite_id: 100 + i })) };
    if (p.includes('/check-runs')) return { check_runs: jobs.map((j, i) => ({ name: j.name, app: { slug: 'github-actions' }, status: j.conclusion ? 'completed' : 'in_progress', conclusion: j.conclusion, started_at: `2026-12-12T10:0${i}:00Z`, completed_at: '2026-12-12T10:40:00Z', check_suite: { id: 100 + i } })) };
    throw new Error(`unexpected ${p}`);
  };
}
const fetchImpl = async (u) => new Response(u.endsWith('/Proof.lean') ? PROOF : `${PAY_TO}\n`);
const record = (api, bounty = {}) => recordFromGitHub({ pr: 7, bounties: { bounties: [{ ...B1, reward_ldr: '1000', ...bounty }] }, api, fetchImpl, payToCheck: async () => ({ ok: true }) });

// ---------------------------------------------------------------- FC01 (P1)

test('FC01a: an earlier passing pull request on the second page of open pull requests still blocks signing', () => {
  const later = { bounty: 'b-001', pr: 300, pushedAt: '2026-12-12T12:00:00Z' };
  const api = (p) => {
    const page = Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1);
    if (p.startsWith(`repos/${REPO}/pulls?`)) return page === 1 ? Array.from({ length: 100 }, (_, i) => ({ number: 1000 + i, head: { sha: 'f'.repeat(40) } })) : page === 2 ? [{ number: 7, head: { sha: SHA } }] : [];
    if (p.endsWith('/pulls/7/files?per_page=100')) return FILES.map((filename) => ({ filename }));
    if (/\/pulls\/\d+\/files/.test(p)) return [{ filename: 'registry/ecosystem.json' }];
    return gitHub({ suite: '2026-12-12T10:00:00Z' })(p);
  };
  assert.deepEqual(earlierOpen({ record: later, api }), [7]);
});

// ---------------------------------------------------------------- FC08, FC09 (P2)

test('FC08: a listing audit run on the same commit is not the bounty audit, and the diff is taken from the PR base sha', async () => {
  const listing = { name: 'audit', path: '.github/workflows/verify-listing.yml', event: 'workflow_dispatch', conclusion: 'success' };
  await assert.rejects(record(gitHub({ jobs: [{ ...AUDIT, conclusion: 'failure' }, GATE, listing] })), /audit/);
  await assert.rejects(record(gitHub({ jobs: [AUDIT, { ...GATE, event: 'pull_request' }] })), /gate/, 'a gate job outside pull_request_target is not the trusted gate');
  const r = await record(gitHub());
  assert.equal(r.commit, SHA, 'the compare against the captured base sha has exactly the two files');
});

test('FC09: a submission ranks no earlier than its own pull request', async () => {
  const r = await record(gitHub({ suite: '2026-12-12T10:00:00Z', created: '2026-12-13T08:00:00Z' }), { opened: '2026-12-10T00:00:00Z' });
  assert.equal(r.pushedAt, '2026-12-13T08:00:00Z');
});

// ---------------------------------------------------------------- the ledger (FC04, FC05, FC06, P3)

const txOf = (keys, pre, post, { logs = [], err = null, fee = 5000, preT = [], postT = [], ixs = [], inner = [] } = {}) => ({
  blockTime: 1796810000,
  transaction: { signatures: ['sig'], message: { accountKeys: keys.map((pubkey) => ({ pubkey })), instructions: ixs } },
  meta: { preBalances: pre, postBalances: post, logMessages: logs, err, fee, preTokenBalances: preT, postTokenBalances: postT, innerInstructions: inner },
});
const OTHER = 'Other111111111111111111111111111111111111111';
const PUMP_FEES = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
const tb = (accountIndex, owner, amount) => ({ accountIndex, owner, mint: FUND.mint, uiTokenAmount: { amount: String(amount) } });
const pumpLogs = (name) => [`Program ${PUMP_FEES} invoke [1]`, `Program log: Instruction: ${name}`, `Program ${PUMP_FEES} success`];

test('FC04: a genuine fee distribution does not hide $LDR leaving the fund wallet', () => {
  const VAULT_ATA = 'VaultAta111111111111111111111111111111111111';
  const r = classify(txOf([OTHER, FUND.wallet, VAULT_ATA, FUND.feePda], [1e9, 1e9, 2e6, 1e8], [1e9 - 5000, 1e9, 2e6, 1e8 + 1e6], { logs: pumpLogs('DistributeCreatorFees'), preT: [tb(2, FUND.wallet, 1000)], postT: [tb(2, FUND.wallet, 0)] }));
  assert.notEqual(r.kind, 'fees-in');
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig']);
});

test('FC05a: a failed transaction the sponsor paid for records its fee and needs an entry', () => {
  const SPONSOR = 'Sponsor1111111111111111111111111111111111111';
  const r = classify(txOf([SPONSOR, OTHER], [1e8, 0], [1e8 - 5000, 0], { err: { InstructionError: [0, 'Custom'] } }), { ...FUND, sponsors: [SPONSOR] });
  assert.equal(r.lamports, 5000);
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig']);
});

test('FC05b: a failed transaction the wallet paid for counts in spentOut; one the sponsor paid for does not', () => {
  assert.equal(totals([{ kind: 'failed', lamports: 5000 }]).spentOut, 5000);
  assert.equal(totals([{ kind: 'failed', lamports: 5000, payer: 'Sponsor1111111111111111111111111111111111111' }]).spentOut, 0);
});

test('FC05c: a previous sponsor stays in the scan and its transactions are sponsor rows', () => {
  const [OLD, NEW] = ['OldSponsor111111111111111111111111111111111', 'NewSponsor111111111111111111111111111111111'];
  assert.deepEqual(sponsorsFrom(`"X402_FEE_PAYER": "${NEW}"`, [OLD]), [OLD, NEW]);
  const r = classify(txOf([OLD, OTHER], [1e8, 0], [1e8 - 2_079_080, 2_074_080]), { ...FUND, sponsors: [OLD, NEW] });
  assert.equal(r.kind, 'sponsor');
});

test('FC06a: one entry naming one bounty does not explain a second bounty leg in the same transaction', () => {
  const row = { sig: 'sig', kind: 'out', legs: [{ kind: 'out', bounty: 'b-001', tokens: '1' }, { kind: 'out', bounty: 'b-003', tokens: '1' }] };
  assert.deepEqual(unexplained([row], [{ sig: 'sig', bounty: 'b-001' }]).map((x) => x.sig), ['sig']);
  assert.deepEqual(unexplained([row], [{ sig: 'sig', bounty: 'b-001' }, { sig: 'sig', bounty: 'b-003' }]), []);
});

test('FC06b: a claim that also empties two reward accounts keeps each bounty as its own leg', () => {
  const f = { ...FUND, accounts: bountyAccounts(['b-001', 'b-003']) };
  const [R1, R3] = [seededAddress(FUND.wallet, 'lean-bounty:b-001'), seededAddress(FUND.wallet, 'lean-bounty:b-003')];
  const r = classify(txOf([FUND.wallet, FUND.feePda, R1, R3, OTHER], [1e9, 1e9, 2e6, 2e6, 2e6], [2e9 - 5000, 0, 2e6, 2e6, 2e6], {
    logs: pumpLogs('ClaimSocialFeePda'), preT: [tb(2, FUND.wallet, 100), tb(3, FUND.wallet, 200), tb(4, OTHER, 0)], postT: [tb(2, FUND.wallet, 0), tb(3, FUND.wallet, 0), tb(4, OTHER, 300)] }), f);
  assert.equal(r.kind, 'claim_and_out');
  assert.deepEqual((r.legs ?? []).map((l) => `${l.bounty}:${l.tokens}`).sort(), ['b-001:100', 'b-003:200']);
});

test('FC06c: /fund lists every leg of a row', () => {
  const label = ledgerKind({ kind: 'out', legs: [{ kind: 'out', bounty: 'b-001', tokens: '1' }, { kind: 'burn', bounty: 'b-003', tokens: '1' }] });
  assert.match(label, /b-001/);
  assert.match(label, /b-003/);
});

test('FC06d (P3): two genuine burns in one transaction are both burns; SOL is on the row once', () => {
  const f = { ...FUND, accounts: bountyAccounts(['b-001', 'b-003']) };
  const [B1a, B3] = [seededAddress(FUND.wallet, 'lean-burn:b-001'), seededAddress(FUND.wallet, 'lean-burn:b-003')];
  const burn = (account) => ({ programId: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', parsed: { type: 'burnChecked', info: { account, mint: FUND.mint, authority: FUND.wallet, tokenAmount: { amount: '100' } } } });
  const r = classify(txOf([FUND.wallet, B1a, B3], [1e9, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6], { preT: [tb(1, FUND.wallet, 100), tb(2, FUND.wallet, 100)], postT: [tb(1, FUND.wallet, 0), tb(2, FUND.wallet, 0)], ixs: [burn(B1a), burn(B3)] }), f);
  assert.deepEqual(r.legs.map((l) => l.kind), ['burn', 'burn']);
  assert.equal(totals([r]).spentOut, 5000);
  // the same debits without burn instructions (a transfer out, the mint total unchanged elsewhere) are not burns
  const moved = classify(txOf([FUND.wallet, B1a, B3, OTHER], [1e9, 2e6, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6, 2e6], { preT: [tb(1, FUND.wallet, 100), tb(2, FUND.wallet, 100), tb(3, OTHER, 0)], postT: [tb(1, FUND.wallet, 0), tb(2, FUND.wallet, 0), tb(3, OTHER, 200)] }), f);
  assert.deepEqual(moved.legs.map((l) => l.kind), ['out', 'out']);
});
