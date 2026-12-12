// Fix check 3 of the x402 rail (ops/buildout/2026-12-11/FIXCHECK-x402-gpt-6.1-sol.md), triaged in TRIAGE-x402-3.md:
// preflight, the Worker route and the sponsor policy. Fake chain and stubbed HTTP, so they run anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateKeyPairSigner, pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, partiallySignTransactionMessageWithSigners, getBase64EncodedWireTransaction,
} from '@solana/kit';
import { getTokenEncoder, getTransferCheckedInstruction, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { computeBudgetInstructions, MEMO_PROGRAM_ADDRESS } from '@x402/svm';
import { preflight, VAULT } from '../src/mainnet.mjs';
import { ataFor, rewardAccountFor } from '../src/fund.mjs';
import { LDR_MINT, createFacilitator } from '../src/facilitator.mjs';
import { MAINNET, signVerdict, sha256Hex, paymentRequiredFor, encodeHeader, decodeHeader, proofPath } from '../src/order.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';

const REWARD = 1_000_000_000n;
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
function fakeChain() {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const balances = new Map();
  const token = (addr, { owner = VAULT, amount = 0n, delegate = null, delegatedAmount = 0n } = {}) => accounts.set(addr, {
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner, amount, delegate: delegate ? some(delegate) : none, state: 1, isNative: none, delegatedAmount, closeAuthority: none, extensions: none }),
  });
  return { token, balances, async getAccount(a) { return accounts.get(a) ?? null; }, async getBalance(a) { return balances.get(a) ?? 0n; } };
}

async function readyWorld() {
  const chain = fakeChain();
  const [payout, sponsor, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = new TextEncoder().encode('theorem fc : True := trivial\n');
  const fields = { bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://raw.test/Proof.lean', payTo: solver.address, mint: LDR_MINT, network: MAINNET, amount: String(REWARD), decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', pushedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 7, userId: 4242 };
  const v = await signVerdict(fields, k.privateKey);
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey,
    verdictsUrl: 'https://v.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(REWARD), perMonth: String(3n * REWARD) },
    state: 'Z:/nonexistent/agent-state.json', bounties: [{ id: 'b-001', status: 'open', reward_ldr: '1000' }], rehearsal: null,
  };
  chain.token(await rewardAccountFor(VAULT, 'b-001'), { amount: REWARD, delegate: payout.address, delegatedAmount: REWARD });
  chain.balances.set(sponsor.address, 50_000_000n);
  const served = { verdicts: [v] };
  const asked = [];
  const fetchImpl = async (u) => {
    asked.push(u);
    if (u === s.verdictsUrl) return Response.json(served);
    if (u === `${s.facilitatorUrl}/supported`) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: MAINNET, extra: { feePayer: sponsor.address } }] });
    if (u === v.proofUrl) return new Response(proof);
    if (u.startsWith('https://lean.directory/x402/proofs/')) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encodeHeader(paymentRequiredFor(v, sponsor.address, u)) } });
    return new Response('', { status: 404 });
  };
  return { chain, s, v, k, fields, fetchImpl, served, asked, sponsor, payout, solver };
}
const noGitHub = () => [];
const failed = async (w, extra = {}) => (await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: noGitHub, ...extra })).checks.filter((c) => !c.ok).map((c) => c.name);
const tmp = (fn) => { const dir = mkdtempSync(join(tmpdir(), 'review-x402-3-')); return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true })); };

test('FC01b: a served copy of a local verdict with an altered field (same sig) counts as not released', async () => {
  const w = await readyWorld();
  const earlier = await signVerdict({ ...w.fields, proofSha256: 'e'.repeat(64), pushedAt: '2026-12-11T00:00:00Z', pr: 6, userId: 99, login: 'earlier' }, w.k.privateKey);
  w.s.localVerdicts = [earlier, w.v];
  w.served.verdicts = [{ ...earlier, pushedAt: '2026-12-13T00:00:00Z' }, w.v];
  assert.ok((await failed(w)).includes('verdict'), 'the earlier verdict is not served intact');
  w.served.verdicts = [earlier, w.v];
  assert.ok(!(await failed(w)).includes('verdict'));
});

test('FC01c: preflight re-reads open pull requests: an earlier passing PR seen at payment time blocks it unless ruled out with --over', async () => {
  const w = await readyWorld();
  const SHA6 = '6'.repeat(40);
  const github = (p) => {
    if (p.startsWith('repos/kaylum54/lean-directory/pulls?')) return /[?&]page=1(&|$)/.test(p) || !/page=/.test(p) ? [{ number: 6, head: { sha: SHA6 } }] : [];
    if (p.endsWith('/pulls/6/files?per_page=100')) return [{ filename: 'bounties/b-001/Proof.lean' }];
    if (p.includes('/check-suites')) return { check_suites: [{ head_sha: SHA6, created_at: '2026-12-11T00:00:00Z' }] };
    if (p.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: SHA6, check_suite_id: 1 }] };
    if (p.includes('/check-runs')) return { check_runs: [{ name: 'audit', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', started_at: '2026-12-11T00:01:00Z', check_suite: { id: 1 } }] };
    throw new Error(`unexpected ${p}`);
  };
  assert.ok((await failed(w, { github })).includes('candidates'));
  assert.ok(!(await failed(w, { github, over: ['6'] })).includes('candidates'));
});

test('FC02: the Worker offers the order of the pull request the URL names, so a fair-share winner with a copied hash can be paid', async () => {
  const w = await readyWorld();
  const later = await signVerdict({ ...w.fields, payTo: w.payout.address, pushedAt: '2026-12-12T01:00:00Z', pr: 8, userId: 5151, login: 'later' }, w.k.privateKey);
  const env = { X402_VERDICTS_URL: w.s.verdictsUrl, X402_CHECKER_PUBKEY: w.s.checkerPubkey, X402_FACILITATOR_URL: 'https://f.test', X402_FEE_PAYER: w.s.sponsor, X402_NETWORK: MAINNET, X402_MAINNET: 'enabled' };
  w.served.verdicts = [w.v, later];
  const offer = async (path) => decodeHeader((await handleX402Proof(new Request(`https://lean.directory${path}`), env, { fetchImpl: w.fetchImpl })).headers.get('payment-required')).accepts[0].payTo;
  assert.equal(await offer(proofPath('b-001', w.v.proofSha256, 8)), later.payTo);
  assert.equal(await offer(proofPath('b-001', w.v.proofSha256, 7)), w.v.payTo);
  assert.equal(await offer(proofPath('b-001', w.v.proofSha256)), w.v.payTo, 'no PR: the earliest push');
  const tie = await signVerdict({ ...w.fields, payTo: w.payout.address, pr: 5, userId: 5151, login: 'later' }, w.k.privateKey);
  w.served.verdicts = [w.v, tie];
  assert.equal(await offer(proofPath('b-001', w.v.proofSha256)), tie.payTo, 'equal push times: the lower PR, as pickWinner orders them');
  // preflight checks the 402 at the winner's own URL
  w.served.verdicts = [w.v];
  await failed(w);
  assert.ok(w.asked.includes(`https://lean.directory${proofPath('b-001', w.v.proofSha256, 7)}`));
});

// A payout-shaped transaction from `source`, memo for b-001.
async function payment(source, payout, sponsor, solver) {
  const ixs = [
    ...computeBudgetInstructions(0, { computeUnitLimit: 60_000, computeUnitPriceMicroLamports: 1 }),
    getTransferCheckedInstruction({ source, mint: LDR_MINT, destination: await ataFor(solver.address, LDR_MINT), authority: payout, amount: REWARD, decimals: 6 }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    { programAddress: MEMO_PROGRAM_ADDRESS, accounts: [], data: new TextEncoder().encode(`ldr:b-001:${'a'.repeat(64)}`) },
  ];
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsor.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(ixs, m));
  const req = { scheme: 'exact', network: MAINNET, amount: String(REWARD), asset: LDR_MINT, payTo: solver.address, maxTimeoutSeconds: 60, extra: { feePayer: sponsor.address, memo: `ldr:b-001:${'a'.repeat(64)}` } };
  return { req, p: { x402Version: 2, accepted: req, payload: { transaction: getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(msg)) } } };
}

test("FC03: the sponsor refuses a b-001 order paid from any account but b-001's reward account", async () => {
  const [sponsor, payout, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  let reachedVerify = 0;
  const signer = { getAddresses: () => [sponsor.address], async simulateTransaction() { reachedVerify++; throw new Error('stop here'); } };
  const f = createFacilitator(signer, [MAINNET], { asset: LDR_MINT, payer: payout.address, vault: VAULT });
  const wrong = await payment(await rewardAccountFor(VAULT, 'b-002'), payout, sponsor, solver);
  assert.equal((await f.verify(wrong.p, wrong.req)).invalidReason, 'source_not_bounty_reward_account');
  assert.equal((await f.settle(wrong.p, wrong.req)).errorReason, 'source_not_bounty_reward_account');
  const right = await payment(await rewardAccountFor(VAULT, 'b-001'), payout, sponsor, solver);
  assert.notEqual((await f.verify(right.p, right.req)).invalidReason, 'source_not_bounty_reward_account');
});

test('FC10: a revoked, unpaid bounty recorded in the fund ledger does not stop another payout; an unrecorded one still does', () => tmp(async (dir) => {
  const w = await readyWorld();
  w.s.bounties.push({ id: 'b-003', status: 'withdrawn', reward_ldr: '1000' });
  w.chain.token(await rewardAccountFor(VAULT, 'b-003'), { amount: REWARD }); // delegate revoked, tokens kept
  w.s.state = join(dir, 'state.json');
  w.s.spends = join(dir, 'fund-spends.json');
  writeFileSync(w.s.spends, JSON.stringify({ entries: [] }));
  assert.ok((await failed(w)).includes('agent_state'), 'no record of the revoke: still treated as a possible lost payout');
  writeFileSync(w.s.spends, JSON.stringify({ entries: [{ sig: 'revokeSig', date: '2026-12-11', kind: 'revoke', bounty: 'b-003', what: 'b-003 withdrawn: payout delegate revoked' }] }));
  assert.deepEqual(await failed(w), []);
}));
