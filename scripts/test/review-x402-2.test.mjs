// Money review 2 of the x402 bounty rail (ops/buildout/2026-12-11/MONEY-REVIEW-x402-2.md): signing and the ledger.
// Each test is one finding and fails until it is fixed. GitHub, raw files and the chain are stubbed; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keygen, loadCheckerKey, signRecord, recordFromGitHub, main } from '../sign-verdict.mjs';
import { pickWinner, LDR_MINT } from '../check-bounty.mjs';
import { sha256Hex, MAINNET } from '../../packages/x402-payout/src/order.mjs';
import { encodeBase58 } from '../../packages/mint-proof/src/index.mjs';
import { classify, unexplained, FUND, seededAddress, bountyAccounts } from '../fund-ledger.mjs';

const REPO_BOUNTIES = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'bounties.json'), 'utf8'));
const B1 = REPO_BOUNTIES.bounties.find((b) => b.id === 'b-001');
const bounties = { bounties: [{ ...B1, reward_ldr: '1000' }] };
const PROOF = B1.statement.replace(/sorry\s*$/, 'exact trivial_proof_placeholder\n');
const okPayTo = async () => ({ ok: true });
const REPO = 'kaylum54/lean-directory';
const FILES = ['bounties/b-001/PAYOUT.txt', 'bounties/b-001/Proof.lean'];

/** A fresh wallet address (an Ed25519 public key: on the curve, prime order), as a solver's PAYOUT.txt holds. */
const wallet = async () => encodeBase58(new Uint8Array(await crypto.subtle.exportKey('raw', (await crypto.subtle.generateKey('Ed25519', true, ['sign'])).publicKey)));

async function withKey(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'review-x402-2-'));
  try { const path = join(dir, 'checker.key'); await keygen(path); return await fn({ dir, path, key: await loadCheckerKey(path) }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const recordFor = async ({ pr, userId, login, payTo, pushedAt, commit }) => ({
  bounty: 'b-001', proofSha256: await sha256Hex(new TextEncoder().encode(PROOF)), proofUrl: `https://raw.githubusercontent.com/${REPO}/${commit}/bounties/b-001/Proof.lean`,
  commit, pushedAt, pr, userId, login, accountCreatedAt: '2025-01-01T00:00:00Z', payTo, network: MAINNET, checkedAt: pushedAt,
});

// ---------------------------------------------------------------- C1 (P1, wrong recipient)

test('review2 C1: a byte-identical copy of an earlier proof, signed first, locks the earlier solver out and is the one paid', () => withKey(async ({ key }) => {
  // A pushed a passing proof at 10:00. B copied A's Proof.lean byte for byte with B's own PAYOUT.txt and pushed at 10:20.
  // Both pass CI. Kay reviews B's pull request first and signs it.
  const [payA, payB] = [await wallet(), await wallet()];
  const recA = await recordFor({ pr: 7, userId: 4242, login: 'first', payTo: payA, pushedAt: '2026-12-12T10:00:00Z', commit: 'a'.repeat(40) });
  const recB = await recordFor({ pr: 8, userId: 5151, login: 'copier', payTo: payB, pushedAt: '2026-12-12T10:20:00Z', commit: 'b'.repeat(40) });
  const sign = (record, existing = []) => signRecord({ record, bounties, key, reviewed: String(record.pr), existing, cohort: new Set([4242, 5151]), payToCheck: okPayTo });
  const signedB = await sign(recB);
  const signedA = await sign(recA, [signedB]).catch((e) => e);
  assert.ok(!(signedA instanceof Error), `the rule-3 winner cannot be signed once the copy is: "${signedA.message}"`);
  const { winner } = pickWinner({ submissions: [signedA, signedB].map((v) => ({ ...v, ok: true, verdict: v })), now: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(winner.verdict.payTo, payA, 'the earlier push wins');
}));

// ---------------------------------------------------------------- C2 (P2, later solver paid)

test('review2 C2: sign-verdict signs a later pull request while an earlier passing one for the same bounty is open and unsigned', () => withKey(async ({ dir, path }) => {
  const prs = {
    7: { sha: '7'.repeat(40), user: { id: 4242, login: 'first' }, pushed: '2026-12-12T10:00:00Z' },
    8: { sha: '8'.repeat(40), user: { id: 5151, login: 'later' }, pushed: '2026-12-12T11:00:00Z' },
  };
  const bySha = (p) => Object.values(prs).find((x) => p.includes(x.sha));
  const api = (p) => {
    const m = p.match(/^repos\/kaylum54\/lean-directory\/pulls\/(\d+)$/);
    if (m) return { number: Number(m[1]), state: 'open', base: { ref: 'main', sha: 'b'.repeat(40) }, head: { sha: prs[m[1]].sha }, user: prs[m[1]].user, created_at: '2026-12-12T09:00:00Z' };
    if (/^repos\/kaylum54\/lean-directory\/pulls\/\d+\/files/.test(p)) return FILES.map((filename) => ({ filename, status: 'added' }));
    if (p.includes('/compare/')) return { files: FILES.map((filename) => ({ filename, status: 'added' })) };
    if (/^repos\/kaylum54\/lean-directory\/pulls(\?|$)/.test(p)) return Object.entries(prs).map(([n, x]) => ({ number: Number(n), state: 'open', base: { ref: 'main' }, head: { sha: x.sha }, user: x.user }));
    if (/^user\/\d+$/.test(p)) return { created_at: '2025-01-01T00:00:00Z' };
    if (p.includes('/check-suites')) return { check_suites: [{ head_sha: bySha(p).sha, created_at: bySha(p).pushed }] };
    if (p.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: bySha(p).sha, check_suite_id: 1 }, { path: '.github/workflows/verify-bounty-gate.yml', event: 'pull_request_target', head_sha: bySha(p).sha, check_suite_id: 2 }] };
    if (p.includes('/check-runs')) return { check_runs: ['audit', 'gate'].map((name, i) => ({ name, check_suite: { id: i + 1 }, app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', started_at: bySha(p).pushed, completed_at: bySha(p).pushed })) };
    if (p.startsWith('repos/kaylum54/lean-beta-cohort/collaborators')) return [{ id: 4242 }, { id: 5151 }];
    throw new Error(`unexpected ${p}`);
  };
  const fetchImpl = async (u) => new Response(u.endsWith('/Proof.lean') ? PROOF : `${await wallet()}\n`);
  const verdicts = join(dir, 'verdicts.json');
  const bfile = join(dir, 'bounties.json');
  writeFileSync(bfile, JSON.stringify(bounties));
  const code = await main(['pr', '8', '--key', path, '--reviewed', '8', '--verdicts', verdicts, '--bounties', bfile, '--no-rpc'], { api, fetchImpl }).catch(() => 1);
  const signed = code === 0 ? JSON.parse(readFileSync(verdicts, 'utf8')).verdicts.map((v) => v.pr) : [];
  assert.deepEqual(signed, [], 'PR 8 pushed an hour after PR 7, which passed the same checks, yet it was signed (and, alone in the file, is the payout winner)');
  // The stub answers every call the signer makes: with PR 7 ruled out, PR 8 signs.
  assert.equal(await main(['pr', '8', '--key', path, '--reviewed', '8', '--verdicts', verdicts, '--bounties', bfile, '--no-rpc', '--over', '7'], { api, fetchImpl }), 0);
}));

// ---------------------------------------------------------------- H (P3, unchecked proof signed)

test('review2 H: the files check reads the pull request as it is now, the bytes and the audit come from the head read a moment earlier', async () => {
  // X1 changes a workflow so that its own `audit` job passes at once; X2 is the clean two-file version. The solver
  // force-pushes X2 just after sign-verdict reads the head (X1). The files list then shows X2; the record signs X1.
  const [X1, X2] = ['1'.repeat(40), '2'.repeat(40)];
  let head = X1;
  const api = (p) => {
    if (p === `repos/${REPO}/pulls/7`) { const sha = head; head = X2; return { state: 'open', base: { ref: 'main', sha: 'f'.repeat(40) }, head: { sha }, user: { id: 4242, login: 'solver' }, created_at: '2026-12-12T09:00:00Z' }; }
    if (p.endsWith('/pulls/7/files?per_page=100')) return FILES.map((filename) => ({ filename, status: 'added' })); // X2's diff
    if (p.includes('/compare/') || (p.includes(`/commits/${X1}`) && !p.includes('/check-'))) return { files: [...FILES, '.github/workflows/verify-bounty.yml'].map((filename) => ({ filename, status: 'modified' })) };
    if (p === 'user/4242') return { created_at: '2025-01-01T00:00:00Z' };
    if (p.includes(`/commits/${X1}/check-suites`)) return { check_suites: [{ head_sha: X1, created_at: '2026-12-12T10:00:00Z' }] };
    if (p.includes(`/commits/${X1}/check-runs`)) return { check_runs: [{ name: 'audit', app: { slug: 'github-actions' }, conclusion: 'success', started_at: '2026-12-12T10:00:05Z', completed_at: '2026-12-12T10:00:09Z' }] };
    if (p.includes(X2)) return { check_runs: [], check_suites: [] };
    throw new Error(`unexpected ${p}`);
  };
  const fetchImpl = async (u) => new Response(u.endsWith('/Proof.lean') ? PROOF : `${await wallet()}\n`);
  const rec = await recordFromGitHub({ pr: 7, bounties, api, fetchImpl, payToCheck: okPayTo }).catch((e) => e);
  assert.ok(rec instanceof Error, `signed commit ${rec.commit?.slice(0, 8)}, whose own diff edits a workflow, from a files list read after the head moved`);
});

// ---------------------------------------------------------------- R (P3, checks skipped)

test('review2 R: a record with bounty "b-rehearsal" on top and a b-001 verdict inside is signed through the rehearsal branch', () => withKey(async ({ key }) => {
  // The rehearsal branch skips --reviewed <pr>, the open-bounty check, the 30-day rule and the cohort.
  const rec = await recordFor({ pr: 9, userId: 777, login: 'young', payTo: await wallet(), pushedAt: '2026-12-12T10:00:00Z', commit: 'c'.repeat(40) });
  const v = { ...rec, accountCreatedAt: '2026-12-10T00:00:00Z', amount: '1000000000', decimals: 6, mint: LDR_MINT };
  const out = await signRecord({ record: { rehearsal: true, bounty: 'b-rehearsal', verdict: v }, bounties, key, reviewed: 'rehearsal', cohort: new Set([4242]), payToCheck: okPayTo }).catch((e) => e);
  assert.ok(out instanceof Error, `signed ${out.bounty} for a 2-day-old account outside the cohort, with --reviewed rehearsal`);
}));

// ---------------------------------------------------------------- F (P2, a spend the ledger does not show)

const txOf = (keys, pre, post, logs = []) => ({
  blockTime: 1796810000,
  transaction: { signatures: ['sig'], message: { accountKeys: keys.map((pubkey) => ({ pubkey })) } },
  meta: { preBalances: pre, postBalances: post, logMessages: logs, err: null, preTokenBalances: [], postTokenBalances: [] },
});
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const THIEF = 'Thief11111111111111111111111111111111111111';

test('review2 F1: 10 SOL out of the wallet is a fees-in row needing no entry when a memo in the same transaction reads "Instruction: DistributeCreatorFees"', () => {
  const r = classify(txOf([FUND.wallet, THIEF, MEMO], [20e9, 0, 1], [10e9 - 5000, 10e9, 1], [
    `Program ${MEMO} invoke [1]`, 'Program log: Memo (len 34): "Instruction: DistributeCreatorFees"', `Program ${MEMO} success`,
  ]));
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig'], `classified ${r.kind} with ${r.lamports} lamports: the wallet's 10 SOL out needs no written entry`);
});

test('review2 F2: a reward account emptied to an outside account inside a fee claim is a plain claim needing no entry', () => {
  const f = { ...FUND, accounts: bountyAccounts(['b-001']) };
  const R = seededAddress(FUND.wallet, 'lean-bounty:b-001');
  const t = txOf([FUND.wallet, FUND.feePda, R, THIEF], [1e9, 2e9, 2e6, 2e6], [3e9 - 5000, 0, 2e6, 2e6], ['Program log: Instruction: ClaimSocialFeePda']);
  t.meta.preTokenBalances = [{ accountIndex: 2, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: '1000000000' } }, { accountIndex: 3, owner: THIEF, mint: FUND.mint, uiTokenAmount: { amount: '0' } }];
  t.meta.postTokenBalances = [{ accountIndex: 2, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: '0' } }, { accountIndex: 3, owner: THIEF, mint: FUND.mint, uiTokenAmount: { amount: '1000000000' } }];
  const r = classify(t, f);
  assert.deepEqual(unexplained([r], []).map((x) => x.sig), ['sig'], `classified ${r.kind}: b-001's whole reward left for ${THIEF} with no row that needs an entry`);
});
