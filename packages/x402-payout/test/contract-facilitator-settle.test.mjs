// Contract: the official @x402/svm facilitator's real settle outcomes (send throws, confirm times out, fails on chain,
// simulation fails, success) pass through the fund's facilitator, the Worker proof route and the payout agent, and the
// agent keeps a payout pending whenever the official code may have broadcast it. Also: the fund's /verify, /settle and
// /supported answers parse through the official @x402/core HTTPFacilitatorClient schemas.
// Runs anywhere (no LiteSVM): the chain and the facilitator signer are fakes at the edge; everything between is real.
//   node --test --test-concurrency=1 packages/x402-payout/test/contract-facilitator-settle.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSigner } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { TransactionOnchainFailureError } from '@x402/svm';
import { HTTPFacilitatorClient } from '@x402/core/http';
import { createFacilitator, facilitatorHandler } from '../src/facilitator.mjs';
import { createPayoutAgent, memoryState } from '../src/agent.mjs';
import { DEVNET, signVerdict, sha256Hex, proofPath, memoFor } from '../src/order.mjs';
import { rewardAccountFor, ataFor } from '../src/fund.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';

const REWARD = 1_000_000_000n;
const ORIGIN = 'https://lean.directory';
const SIG = '5'.repeat(88);
const none = { __option: 'None' };

async function world(mode, { spentBefore = false } = {}) {
  const [vault, sponsor, payout, solver, mintKey] = await Promise.all([1, 2, 3, 4, 5].map(() => generateKeyPairSigner()));
  const mint = mintKey.address;
  const rewardAccount = await rewardAccountFor(vault.address, 'b-001');
  const recipientAta = await ataFor(solver.address, mint);
  let landed = spentBefore; // whether the fake chain shows the reward moved
  const ctl = { height: 0n };
  const tokenAccount = () => ({
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint, owner: vault.address, amount: landed ? 0n : REWARD, delegate: landed ? none : { __option: 'Some', value: payout.address }, state: 1, isNative: none, delegatedAmount: landed ? 0n : REWARD, closeAuthority: none, extensions: none }),
  });
  const chain = {
    async blockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100n }; },
    async blockHeight() { return ctl.height; },
    async getAccount(a) { return a === rewardAccount ? tokenAccount() : null; },
    async txStatus(sig) {
      if (sig !== SIG || mode === 'send-throws') return { found: false };
      if (mode === 'onchain-fails') return { found: true, err: '{"InstructionError":[1,"Custom"]}', logs: [] };
      return { found: true, err: null, logs: [`Program log: Memo (len 74): "${memoFor('b-001', proofSha)}"`], feePayerDelta: 5000n,
        tokenBalances: [...(mode === 'other-source' ? [] : [{ address: rewardAccount, mint, pre: REWARD, post: 0n }]), { address: recipientAta, mint, pre: 0n, post: REWARD }] };
    },
  };
  const sent = [];
  const signer = {
    getAddresses: () => [sponsor.address],
    signTransaction: async (b64) => b64,
    async simulateTransaction() { if (mode === 'simulation-fails-after-landing') { landed = true; throw new Error('simulation failed: insufficient delegated amount'); } if (mode === 'simulation-fails') throw new Error('simulation failed: custom program error 0x1'); },
    async sendTransaction(b64) { sent.push(b64); if (mode === 'send-throws') throw new Error('fetch failed (RPC timeout after the node may have received it)'); landed = true; return SIG; },
    async confirmTransaction() {
      if (mode === 'confirm-times-out') throw new Error('confirmation timed out');
      if (mode === 'onchain-fails') { landed = false; throw new TransactionOnchainFailureError('InstructionError'); }
    },
  };
  const facilitator = createFacilitator(signer, [DEVNET], { asset: mint, payer: payout.address, vault: vault.address });
  const facHttp = facilitatorHandler(facilitator);

  const checker = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', checker.publicKey)).toString('base64');
  const proof = new TextEncoder().encode('theorem t : True := trivial\n');
  const proofSha = await sha256Hex(proof);
  const proofUrl = `https://proofs.test/b-001/${proofSha}/Proof.lean`;
  const verdict = await signVerdict({ bounty: 'b-001', proofSha256: proofSha, proofUrl, payTo: solver.address, mint, network: DEVNET, amount: String(REWARD), decimals: 6, commit: 'a'.repeat(40), checkedAt: '2026-12-10T12:00:00Z', pushedAt: '2026-12-10T12:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 1, userId: 4242 }, checker.privateKey);
  const env = { X402_VERDICTS_URL: 'https://verdicts.test/v.json', X402_CHECKER_PUBKEY: checkerPubkey, X402_FACILITATOR_URL: 'https://facilitator.test', X402_FEE_PAYER: sponsor.address, X402_NETWORK: DEVNET };
  const upstream = async (u, init) => {
    if (u === env.X402_VERDICTS_URL) return Response.json({ version: 2, verdicts: [verdict] });
    if (u === proofUrl) return new Response(proof);
    if (u.startsWith(env.X402_FACILITATOR_URL)) return facHttp(new Request(u, init));
    return new Response('not found', { status: 404 });
  };
  const state = memoryState();
  const agent = createPayoutAgent({
    chain, payout, network: DEVNET, origin: ORIGIN, loadVerdicts: async () => [verdict], mint, decimals: 6, sponsor: sponsor.address, checkerPubkey,
    bounties: { 'b-001': { amount: REWARD, rewardAccount } }, caps: { perBounty: REWARD, perMonth: 10n * REWARD }, state,
    fetchImpl: (u, init) => handleX402Proof(new Request(u, init), env, { fetchImpl: upstream }),
    ensureRecipientAta: async (owner) => ({ ata: await ataFor(owner, mint), sig: null }), now: () => '2026-12-10T13:00:00Z',
  });
  const order = { url: `${ORIGIN}${proofPath('b-001', proofSha)}`, verdict, payoutTxt: solver.address };
  return { agent, state, order, sent, facHttp, facilitator, verdict, sponsor, payout, mint, ctl, env, upstream, checker, proofSha, proofUrl };
}

// Bug caught: an official settle reason that follows a broadcast (send threw after the node may have it) read as a
// refusal before broadcast, so the agent drops the pending record while the payout can still land.
test('send throws: invalid_exact_svm_transaction_failed with no signature keeps the payout pending (may have been sent)', async () => {
  const w = await world('send-throws');
  await assert.rejects(w.agent.pay(w.order), (e) => e.pending === true && /invalid_exact_svm_transaction_failed/.test(e.message));
  assert.equal(w.sent.length, 1, 'the official facilitator did call sendTransaction');
  assert.deepEqual(Object.keys(w.state.load().pending), ['b-001'], 'pending kept for reconcile');
  assert.equal(w.state.load().pending['b-001'].sig, null);
});

// Bug caught: settlement_pending's broadcast signature not carried from the facilitator through the Worker to the
// agent's state, so reconcile cannot find the payout.
test('confirm times out: settlement_pending carries the broadcast signature into the agent state; reconcile records it paid', async () => {
  const w = await world('confirm-times-out');
  await assert.rejects(w.agent.pay(w.order), (e) => e.pending === true && /settlement_pending/.test(e.message));
  assert.equal(w.state.load().pending['b-001'].sig, SIG);
  assert.equal(await w.agent.reconcile('b-001'), 'paid');
  assert.equal(w.state.load().paid['b-001'].sig, SIG);
});

// Bug caught: a transaction that failed on chain is either dropped without a signature or recorded as paid.
test('fails on chain: the official reason with a signature stays pending, and reconcile clears it from the chain', async () => {
  const w = await world('onchain-fails');
  await assert.rejects(w.agent.pay(w.order), (e) => e.pending === true);
  assert.equal(w.state.load().pending['b-001'].sig, SIG);
  assert.equal(await w.agent.reconcile('b-001'), 'cleared');
  assert.deepEqual(w.state.load(), { paid: {}, pending: {} });
});

// Bug caught: a simulation failure (certainly before broadcast) leaves a pending record that blocks every later payout.
test('simulation fails: refused before broadcast, nothing sent, pending cleared because the allowance is intact', async () => {
  const w = await world('simulation-fails');
  await assert.rejects(w.agent.pay(w.order), (e) => e.refused === 'payment not settled: invalid_exact_svm_transaction_simulation_failed');
  assert.equal(w.sent.length, 0);
  assert.deepEqual(w.state.load(), { paid: {}, pending: {} });
});

// Bug caught: a successful official settle that the agent cannot confirm from the transaction's own balances.
test('success: paid once, from the transaction itself', async () => {
  const w = await world('ok');
  const out = await w.agent.pay(w.order);
  assert.equal(out.sig, SIG);
  assert.equal(out.proofOk, true);
  assert.equal(w.state.load().paid['b-001'].lamports, '5000');
  await assert.rejects(w.agent.pay(w.order), /already paid/);
  assert.equal(w.sent.length, 1);
});

// Bug caught: the fund facilitator's HTTP answers (policy refusals included) do not match the official response schemas,
// so a standard x402 client or resource server cannot read them.
test('the fund facilitator HTTP API parses through the official HTTPFacilitatorClient (supported, verify, settle refusals)', async () => {
  const w = await world('ok');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (u, init) => w.facHttp(new Request(u, init));
  try {
    const client = new HTTPFacilitatorClient({ url: 'https://fac.test/x402/facilitator' });
    const sup = await client.getSupported();
    const kind = sup.kinds.find((k) => k.network === DEVNET && k.scheme === 'exact' && k.x402Version === 2);
    assert.equal(kind?.extra?.feePayer, w.sponsor.address);
    const req = { scheme: 'exact', network: DEVNET, amount: String(REWARD), asset: 'So11111111111111111111111111111111111111112', payTo: w.payout.address, maxTimeoutSeconds: 60, extra: { feePayer: w.sponsor.address } };
    const payload = { x402Version: 2, resource: { url: 'https://x.test', description: '', mimeType: '' }, accepted: req, payload: { transaction: 'AA==' } };
    const v = await client.verify(payload, req);
    assert.deepEqual([v.isValid, v.invalidReason], [false, 'outside_fund_policy']);
    const s = await client.settle(payload, req);
    assert.deepEqual([s.success, s.errorReason, s.transaction, s.network], [false, 'outside_fund_policy', '', DEVNET]);
  } finally { globalThis.fetch = realFetch; }
});

// Bug caught: a "settled" signature whose transaction pays the solver from somewhere else (same memo) recorded as this
// bounty's payout while the reward account still holds the reward.
test('success claimed, but the transaction did not take the reward from the reward account: not recorded paid', async () => {
  const w = await world('other-source');
  await assert.rejects(w.agent.pay(w.order), /did not move exactly .* left pending for a human/);
  assert.deepEqual(Object.keys(w.state.load().paid), []);
  assert.equal(w.state.load().pending['b-001'].sig, SIG);
  await assert.rejects(w.agent.reconcile('b-001'), /did not move exactly/);
});

// Bug caught: reconcile clearing a payout (no signature saved) at the last valid block height, where it can still land.
test('reconcile: at lastValidBlockHeight the payment can still land (pending); one block later, with the allowance intact, cleared', async () => {
  const w = await world('send-throws');
  await assert.rejects(w.agent.pay(w.order), (e) => e.pending === true);
  w.ctl.height = 100n;
  assert.equal(await w.agent.reconcile('b-001'), 'pending');
  w.ctl.height = 101n;
  assert.equal(await w.agent.reconcile('b-001'), 'cleared');
});

// Bug caught: a refusal before broadcast clearing the pending record although the chain shows the reward moved in the
// meantime (an earlier payment of the same order landed), so the bounty looks unpaid.
test('refused before broadcast, but the allowance is spent on chain by then: pending kept for a human', async () => {
  const w = await world('simulation-fails-after-landing');
  await assert.rejects(w.agent.pay(w.order), (e) => e.pending === true && /invalid_exact_svm_transaction_simulation_failed/.test(e.message));
  assert.deepEqual(Object.keys(w.state.load().pending), ['b-001']);
});

// Bug caught: of two verdicts for the same proof bytes (a copy), the Worker offering the later solver's payTo (rule 3).
test('Worker: a byte-identical copy signed for a later push is not the order; the earliest push is', async () => {
  const w = await world('ok');
  const other = (await generateKeyPairSigner()).address;
  const copy = await signVerdict({ ...w.verdict, payTo: other, pr: 2, userId: 5151, login: 'copier', pushedAt: '2026-12-10T13:00:00Z' }, w.checker.privateKey);
  const early = await signVerdict({ ...w.verdict, pr: 3, pushedAt: '2026-12-10T11:00:00Z' }, w.checker.privateKey);
  for (const list of [[copy, w.verdict], [w.verdict, copy], [copy, early, w.verdict]]) {
    const up = (u, init) => (u === w.env.X402_VERDICTS_URL ? Response.json({ version: 2, verdicts: list }) : w.upstream(u, init));
    const r = await handleX402Proof(new Request(w.order.url), w.env, { fetchImpl: up });
    assert.equal(r.status, 402);
    const offer = JSON.parse(Buffer.from(r.headers.get('payment-required'), 'base64').toString()).accepts[0];
    assert.equal(offer.payTo, w.verdict.payTo, 'the earliest push is paid, never the copy');
  }
});
