// End to end on LiteSVM (no network): open, pass, 402, pay over x402, burn, ledger; then every tamper case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getMintDecoder } from '@solana-program/token-2022';
import { makeWorld, litesvmMissing, REWARD } from './world.mjs';
import { readTokenAccount, ataFor, buyAndBurn, ledgerRow, spendEntry, ensureRecipientAta } from '../src/fund.mjs';
import { buildPayment, createPayoutAgent, memoryState, COMPUTE_UNIT_LIMIT } from '../src/agent.mjs';
import { requirementsFor, decodeHeader, encodeHeader, memoFor, signVerdict } from '../src/order.mjs';

const opts = { skip: litesvmMissing };
const PROOF = 'theorem t : 1 + 1 = 2 := rfl\n';
const supply = (w) => getMintDecoder().decode(w.svm.getAccount(w.mint).data).supply;
const balance = async (w, owner) => (await readTokenAccount(w.chain, await ataFor(owner, w.mint)))?.amount ?? 0n;
const refused = (re) => (e) => { assert.ok(e.refused, `expected a refusal, got: ${e.message}`); assert.match(e.message, re); return true; };
// Rewrite the 402 a (tampered) server returns, to show the agent checks every field itself.
const tamper402 = (w, edit) => async (u, init) => {
  const r = await w.worker(u, init);
  if (r.status !== 402) return r;
  const body = decodeHeader(r.headers.get('payment-required'));
  edit(body.accepts[0]);
  return new Response(JSON.stringify(body), { status: 402, headers: { 'PAYMENT-REQUIRED': encodeHeader(body) } });
};

test('happy path: open, pass, 402, pay once over x402 with memo, buy and burn the same amount, ledger rows', opts, async () => {
  const w = await makeWorld();
  const b = w.bounties['b-001'];
  const held = await readTokenAccount(w.chain, b.rewardAccount);
  assert.equal(held.amount, REWARD);
  assert.equal(held.owner, w.vault.address);
  assert.equal(held.delegate, w.payout.address);
  assert.equal(held.delegatedAmount, REWARD);

  const { verdict, url, proofSha256 } = await w.pass('b-001', PROOF);
  const r402 = await w.worker(url);
  assert.equal(r402.status, 402);
  const offer = decodeHeader(r402.headers.get('payment-required'));
  assert.equal(offer.x402Version, 2);
  assert.deepEqual(offer.accepts[0], requirementsFor(verdict, w.sponsor.address));
  assert.equal(offer.accepts[0].payTo, w.solver.address);
  assert.equal(offer.accepts[0].asset, w.mint);
  assert.equal(offer.accepts[0].amount, String(REWARD));

  const supplyBefore = supply(w);
  const out = await w.agent.pay({ url, verdict, payoutTxt: `${w.solver.address}\n` });
  assert.equal(out.proofOk, true);
  assert.equal(out.settle.success, true);
  assert.equal(await balance(w, w.solver.address), REWARD);
  const after = await readTokenAccount(w.chain, b.rewardAccount);
  assert.equal(after.amount, 0n);
  assert.equal(after.delegatedAmount, 0n);
  const meta = w.svm.getTransaction(out.sig);
  assert.ok(meta.logs().some((l) => l.includes(memoFor('b-001', proofSha256))), 'memo carries bounty id and proof hash');
  assert.ok(meta.computeUnitsConsumed() < BigInt(COMPUTE_UNIT_LIMIT), `payment fits the CU limit (${meta.computeUnitsConsumed()})`);
  // The sponsor paid the fee; it is never an account of the transfer.
  assert.equal(w.state.load().paid['b-001'].sig, out.sig);

  const { buySig, burnSig } = await buyAndBurn(w.chain, { vault: w.vault, mint: w.mint, amount: REWARD, buyer: w.buyer });
  assert.equal(supply(w), supplyBefore, 'the buy-and-burn removes exactly the paid amount again');
  assert.equal(await balance(w, w.vault.address), 0n);

  const rows = [
    ledgerRow({ sig: b.buySig, kind: 'reward_buy', tokens: REWARD, bounty: 'b-001', network: 'solana-devnet' }),
    ledgerRow({ sig: out.sig, kind: 'payout', tokens: REWARD, bounty: 'b-001', proofSha256, network: 'solana-devnet' }),
    ledgerRow({ sig: buySig, kind: 'buy', tokens: REWARD, bounty: 'b-001', proofSha256, network: 'solana-devnet' }),
    ledgerRow({ sig: burnSig, kind: 'burn', tokens: REWARD, bounty: 'b-001', proofSha256, network: 'solana-devnet' }),
  ];
  for (const r of rows) assert.deepEqual(Object.keys(r).slice(0, 5), ['sig', 'time', 'failed', 'kind', 'lamports']);
  assert.deepEqual(Object.keys(spendEntry(rows[1], 'x')), ['sig', 'date', 'kind', 'what', 'receipt']);
});

test('tamper: an unpassed hash is not served and not paid', opts, async () => {
  const w = await makeWorld();
  const { url } = await w.pass('b-001', PROOF);
  const other = url.replace(/[0-9a-f]{64}$/, 'f'.repeat(64));
  assert.equal((await w.worker(other)).status, 404);
  // A verdict signed by any key but the checker's is refused by the agent and ignored by the Worker.
  const forger = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const v = await signVerdict({ ...w.verdicts[0], proofSha256: 'f'.repeat(64) }, forger.privateKey);
  w.verdicts.push(v);
  assert.equal((await w.worker(other)).status, 404);
  await assert.rejects(w.agent.pay({ url: other, verdict: v, payoutTxt: w.solver.address }), refused(/verdict signature invalid/));
  assert.equal(await balance(w, w.solver.address), 0n);
});

test('tamper: a second payment for the same bounty is refused by the agent, then by the chain', opts, async () => {
  const w = await makeWorld();
  const { verdict, url } = await w.pass('b-001', PROOF);
  await w.agent.pay({ url, verdict, payoutTxt: w.solver.address });
  await assert.rejects(w.agent.pay({ url, verdict, payoutTxt: w.solver.address }), refused(/already paid/));
  // Same bounty, a second passing proof: still one payout.
  const second = await w.pass('b-001', 'theorem t2 : 2 = 2 := rfl\n');
  await assert.rejects(w.agent.pay({ url: second.url, verdict: second.verdict, payoutTxt: w.solver.address }), refused(/already paid/));
  // An agent with lost state: the on-chain allowance is spent, so it refuses before paying.
  const amnesiac = createPayoutAgent({ ...w.agentCfg, state: memoryState() });
  await assert.rejects(amnesiac.pay({ url, verdict, payoutTxt: w.solver.address }), refused(/allowance spent/));
  // Skipping the agent entirely: a fresh signed payment (new blockhash) to the Worker fails in the facilitator's simulation.
  w.svm.expireBlockhash();
  const p = await buildPayment({ chain: w.chain, payout: w.payout, rewardAccount: w.bounties['b-001'].rewardAccount, requirements: requirementsFor(verdict, w.sponsor.address), decimals: 6, resource: { url } });
  const r = await w.worker(url, { headers: { 'PAYMENT-SIGNATURE': encodeHeader(p) } });
  assert.equal(r.status, 402);
  assert.match(decodeHeader(r.headers.get('payment-required')).error, /simulation/);
  assert.equal(await balance(w, w.solver.address), REWARD);
});

test('tamper: amount mismatch is refused by the agent and by the facilitator', opts, async () => {
  const w = await makeWorld();
  const { verdict, url } = await w.pass('b-001', PROOF);
  const a = createPayoutAgent({ ...w.agentCfg, fetchImpl: tamper402(w, (q) => { q.amount = String(REWARD * 2n); }) });
  await assert.rejects(a.pay({ url, verdict, payoutTxt: w.solver.address }), refused(/amount mismatch/));
  assert.equal(w.state.load().pending['b-001'], undefined);
  // A verdict for a different amount than the bounty holds.
  const big = await signVerdict({ ...verdict, amount: String(REWARD + 1n) }, w.checker.privateKey);
  await assert.rejects(w.agent.pay({ url, verdict: big, payoutTxt: w.solver.address }), refused(/does not match the bounty reward/));
  // A payment whose transfer pays less than the order, sent straight to the Worker.
  const req = requirementsFor(verdict, w.sponsor.address);
  const p = await buildPayment({ chain: w.chain, payout: w.payout, rewardAccount: w.bounties['b-001'].rewardAccount, requirements: { ...req, amount: '1' }, decimals: 6, resource: { url } });
  p.accepted = req;
  const r = await w.worker(url, { headers: { 'PAYMENT-SIGNATURE': encodeHeader(p) } });
  assert.equal(r.status, 402);
  assert.match(decodeHeader(r.headers.get('payment-required')).error, /amount_mismatch/);
  assert.equal(await balance(w, w.solver.address), 0n);
});

test('tamper: payTo that does not match PAYOUT.txt is refused', opts, async () => {
  const w = await makeWorld();
  const { verdict, url } = await w.pass('b-001', PROOF);
  const attacker = (await import('@solana/kit')).address('Vote111111111111111111111111111111111111111');
  await assert.rejects(w.agent.pay({ url, verdict, payoutTxt: attacker }), refused(/PAYOUT.txt/));
  const a = createPayoutAgent({ ...w.agentCfg, fetchImpl: tamper402(w, (q) => { q.payTo = attacker; }) });
  await assert.rejects(a.pay({ url, verdict, payoutTxt: w.solver.address }), refused(/payTo in 402/));
  // Editing payTo inside a signed verdict breaks its signature.
  await assert.rejects(w.agent.pay({ url, verdict: { ...verdict, payTo: attacker }, payoutTxt: attacker }), refused(/verdict signature invalid/));
  // A payment to another ATA, sent straight to the Worker.
  const req = requirementsFor(verdict, w.sponsor.address);
  const p = await buildPayment({ chain: w.chain, payout: w.payout, rewardAccount: w.bounties['b-001'].rewardAccount, requirements: { ...req, payTo: attacker }, decimals: 6, resource: { url } });
  p.accepted = req;
  const r = await w.worker(url, { headers: { 'PAYMENT-SIGNATURE': encodeHeader(p) } });
  assert.match(decodeHeader(r.headers.get('payment-required')).error, /recipient_mismatch/);
  assert.equal(await balance(w, w.solver.address), 0n);
});

test('tamper: wrong mint is refused', opts, async () => {
  const w = await makeWorld();
  const { verdict, url } = await w.pass('b-001', PROOF);
  const usdc = (await import('@solana/kit')).address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
  const a = createPayoutAgent({ ...w.agentCfg, fetchImpl: tamper402(w, (q) => { q.asset = usdc; }) });
  await assert.rejects(a.pay({ url, verdict, payoutTxt: w.solver.address }), refused(/wrong mint in 402/));
  const other = await signVerdict({ ...verdict, mint: usdc }, w.checker.privateKey);
  await assert.rejects(w.agent.pay({ url, verdict: other, payoutTxt: w.solver.address }), refused(/wrong mint/));
  const req = requirementsFor(verdict, w.sponsor.address);
  const p = await buildPayment({ chain: w.chain, payout: w.payout, rewardAccount: w.bounties['b-001'].rewardAccount, requirements: { ...req, asset: usdc }, decimals: 6, resource: { url } });
  p.accepted = req;
  const r = await w.worker(url, { headers: { 'PAYMENT-SIGNATURE': encodeHeader(p) } });
  assert.match(decodeHeader(r.headers.get('payment-required')).error, /mint_mismatch/);
});

test('tamper: over the per-bounty cap, the monthly cap and the on-chain allowance', opts, async () => {
  const w = await makeWorld({ caps: { perBounty: REWARD - 1n, perMonth: 10n * REWARD } });
  const one = await w.pass('b-001', PROOF);
  await assert.rejects(w.agent.pay({ url: one.url, verdict: one.verdict, payoutTxt: w.solver.address }), refused(/per-bounty cap/));

  const m = await makeWorld({ caps: { perBounty: REWARD, perMonth: REWARD + REWARD / 2n } });
  const a = await m.pass('b-001', PROOF);
  const b = await m.pass('b-002', 'theorem u : 3 = 3 := rfl\n');
  await m.agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: m.solver.address });
  await assert.rejects(m.agent.pay({ url: b.url, verdict: b.verdict, payoutTxt: m.solver.address }), refused(/monthly cap/));
  // A new month opens the cap again.
  const next = createPayoutAgent({ ...m.agentCfg, now: () => '2027-01-02T00:00:00Z' });
  await next.pay({ url: b.url, verdict: b.verdict, payoutTxt: m.solver.address });
  assert.equal(await balance(m, m.solver.address), 2n * REWARD);

  // The chain caps the hot key at the approved reward, whatever the order says.
  const z = await makeWorld();
  const c = await z.pass('b-001', PROOF);
  const req = { ...requirementsFor(c.verdict, z.sponsor.address), amount: String(REWARD + 1n) };
  const p = await buildPayment({ chain: z.chain, payout: z.payout, rewardAccount: z.bounties['b-001'].rewardAccount, requirements: req, decimals: 6, resource: { url: c.url } });
  const res = await z.facilitator.settle(p, req);
  assert.equal(res.success, false);
  assert.match(res.errorReason, /simulation/);
  assert.equal(await balance(z, z.solver.address), 0n);
});

test('tamper: a replayed payment payload is refused and moves nothing', opts, async () => {
  const w = await makeWorld();
  const { verdict, url } = await w.pass('b-001', PROOF);
  await w.agent.pay({ url, verdict, payoutTxt: w.solver.address });
  const header = w.sent.find(Boolean);
  assert.ok(header);
  const r = await w.worker(url, { headers: { 'PAYMENT-SIGNATURE': header } });
  assert.equal(r.status, 402);
  assert.match(decodeHeader(r.headers.get('payment-required')).error, /duplicate_settlement|simulation_failed/);
  // After the facilitator's 120 s cache, the chain itself refuses the same transaction.
  const fresh = (await import('../src/facilitator.mjs')).createFacilitator((await import('../src/chain.mjs')).litesvmFacilitatorSigner(w.svm, w.sponsor), [verdict.network], { asset: w.mint, payer: w.payout.address, vault: w.vault.address });
  const again = await fresh.settle(decodeHeader(header), requirementsFor(verdict, w.sponsor.address));
  assert.equal(again.success, false);
  assert.equal(await balance(w, w.solver.address), REWARD);
});


test('tamper: the sponsor pays fees only for the fund payout key, in $LDR, without split legs', opts, async () => {
  const w = await makeWorld();
  const { verdict, url } = await w.pass('b-001', PROOF);
  await w.agent.pay({ url, verdict, payoutTxt: w.solver.address });
  // The solver now holds tokens and builds an otherwise valid exact payment from its own account.
  await ensureRecipientAta(w.chain, w.sponsor, w.vault.address, w.mint);
  w.svm.expireBlockhash();
  const req = { ...requirementsFor(verdict, w.sponsor.address), payTo: w.vault.address, amount: '1' };
  const p = await buildPayment({ chain: w.chain, payout: w.solver, rewardAccount: await ataFor(w.solver.address, w.mint), requirements: req, decimals: 6, resource: { url } });
  // its own account is not b-001's reward account: refused before the payer check (fix check FC03)
  assert.equal((await w.facilitator.settle(p, req)).errorReason, 'source_not_bounty_reward_account');
  assert.equal((await w.facilitator.settle(p, { ...req, asset: w.sponsor.address })).errorReason, 'outside_fund_policy');
  assert.equal((await w.facilitator.settle(p, { ...req, extra: { ...req.extra, splits: [] } })).errorReason, 'outside_fund_policy');
  assert.equal(await balance(w, w.solver.address), REWARD);
});

test('reconcile: a broadcast-but-unconfirmed payout stays pending, then is recorded from the chain once it lands', opts, async () => {
  const w = await makeWorld();
  const { litesvmFacilitatorSigner, decodeWire } = await import('../src/chain.mjs');
  const { createFacilitator, facilitatorHandler } = await import('../src/facilitator.mjs');
  const { handleX402Proof } = await import('../../../apps/workbench/src/x402-proofs.mjs');
  const { getSignatureFromTransaction } = await import('@solana/kit');
  const broadcast = [];
  const slow = { ...litesvmFacilitatorSigner(w.svm, w.sponsor), async sendTransaction(b64) { broadcast.push(b64); return getSignatureFromTransaction(decodeWire(b64)); }, async confirmTransaction() { throw new Error('confirmation timed out'); } };
  const facHttp = facilitatorHandler(createFacilitator(slow, [verdictNet(w)], { asset: w.mint, payer: w.payout.address, vault: w.vault.address }));
  const upstream = (u, init) => (u.startsWith(w.env.X402_FACILITATOR_URL) ? facHttp(new Request(u, init)) : w.upstream(u, init));
  const agent = createPayoutAgent({ ...w.agentCfg, fetchImpl: (u, init) => handleX402Proof(new Request(u, init), w.env, { fetchImpl: upstream }) });
  const a = await w.pass('b-001', PROOF);
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }), /pending kept/);
  const pending = w.state.load().pending['b-001'];
  assert.ok(pending.sig, 'the broadcast signature is kept');
  assert.equal(await agent.reconcile('b-001'), 'pending');
  w.svm.sendTransaction(decodeWire(broadcast[0]));
  assert.equal(await agent.reconcile('b-001'), 'paid');
  const s = w.state.load();
  assert.equal(s.pending['b-001'], undefined);
  assert.equal(s.paid['b-001'].sig, pending.sig);
  assert.equal(s.paid['b-001'].proofSha256, a.proofSha256);
});
const verdictNet = (w) => w.env.X402_NETWORK;
