// External audit findings on the x402 rail (11 Dec 2026), one test each. LiteSVM tests skip on Windows like rail.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSigner, getSignatureFromTransaction } from '@solana/kit';
import { makeWorld, litesvmMissing, REWARD } from './world.mjs';
import { readTokenAccount, ataFor } from '../src/fund.mjs';
import { createPayoutAgent, memoryState } from '../src/agent.mjs';
import { litesvmFacilitatorSigner, decodeWire } from '../src/chain.mjs';
import { createFacilitator, facilitatorHandler, handleWorkerFacilitator } from '../src/facilitator.mjs';
import { MAINNET, DEVNET } from '../src/order.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';

const opts = { skip: litesvmMissing };
const PROOF = 'theorem t : 1 + 1 = 2 := rfl\n';
const PROOF2 = 'theorem t : 2 + 2 = 4 := rfl\n';
const balance = async (w, owner) => (await readTokenAccount(w.chain, await ataFor(owner, w.mint)))?.amount ?? 0n;
const refused = (re) => (e) => { assert.ok(e.refused, `expected a refusal, got: ${e.message}`); assert.match(e.message, re); return true; };

test('audit H2: an earlier proof from an account under 30 days old does not block the earliest eligible proof', opts, async () => {
  const w = await makeWorld();
  const young = await generateKeyPairSigner();
  const a = await w.pass('b-001', PROOF, young.address, { userId: 1, login: 'young', accountCreatedAt: '2026-12-01T00:00:00Z' });
  const b = await w.pass('b-001', PROOF2); // pushed a minute later, account from 2025
  await assert.rejects(w.agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: young.address }), refused(/not the policy winner|not eligible/));
  const out = await w.agent.pay({ url: b.url, verdict: b.verdict, payoutTxt: w.solver.address });
  assert.equal(out.amount, REWARD);
  assert.equal(await balance(w, young.address), 0n);
  assert.equal(w.state.load().paid['b-001'].userId, 4242, 'the paid record names the solver, for fair share');
});

test('audit H2: during the beta only the cohort is paid, and an outsider never blocks a cohort member', opts, async () => {
  const w = await makeWorld();
  const outsider = await generateKeyPairSigner();
  const a = await w.pass('b-001', PROOF, outsider.address, { userId: 99, login: 'outsider' });
  const b = await w.pass('b-001', PROOF2);
  const agent = createPayoutAgent({ ...w.agentCfg, cohort: new Set([4242]) });
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: outsider.address }), refused(/cohort/));
  assert.equal((await agent.pay({ url: b.url, verdict: b.verdict, payoutTxt: w.solver.address })).amount, REWARD);
});

test('audit H2: fair share queues a solver paid 3 times in 7 days', opts, async () => {
  const w = await makeWorld();
  const at = '2026-12-09T12:00:00Z';
  const paid = Object.fromEntries(['b-101', 'b-102', 'b-103'].map((id) => [id, { userId: 4242, payTo: 'x', amount: '1', at }]));
  const agent = createPayoutAgent({ ...w.agentCfg, state: memoryState({ paid, pending: {} }), caps: { perBounty: REWARD, perMonth: 100n * REWARD } });
  const a = await w.pass('b-001', PROOF);
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }), refused(/queued|fair share/));
  assert.equal(await balance(w, w.solver.address), 0n);
});

test('audit low: a payment that was broadcast and then failed with an unknown error stays pending until reconcile reads the chain', opts, async () => {
  const w = await makeWorld();
  const broadcast = [];
  const signer = { ...litesvmFacilitatorSigner(w.svm, w.sponsor), async sendTransaction(b64) { broadcast.push(b64); return getSignatureFromTransaction(decodeWire(b64)); } };
  const real = createFacilitator(signer, [DEVNET], { asset: w.mint, payer: w.payout.address, vault: w.vault.address });
  // The send went out, then the facilitator threw (a dropped RPC answer): its HTTP handler turns that into an error reason.
  const facHttp = facilitatorHandler({ ...real, async settle(p, r) { const out = await real.settle(p, r); if (out.success) throw new Error('socket hang up'); return out; } });
  const upstream = (u, init) => (u.startsWith(w.env.X402_FACILITATOR_URL) ? facHttp(new Request(u, init)) : w.upstream(u, init));
  const agent = createPayoutAgent({ ...w.agentCfg, fetchImpl: (u, init) => handleX402Proof(new Request(u, init), w.env, { fetchImpl: upstream }) });
  const a = await w.pass('b-001', PROOF);
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }));
  assert.equal(broadcast.length, 1);
  assert.ok(w.state.load().pending['b-001'], 'the payout may have been sent: it stays pending');
  w.svm.sendTransaction(decodeWire(broadcast[0])); // it lands after all
  assert.equal(await balance(w, w.solver.address), REWARD);
});

test('audit low: mainnet needs an explicit flag and a passing preflight, in the agent and in both Worker routes', async () => {
  const payout = await generateKeyPairSigner();
  const base = { chain: {}, payout, network: MAINNET, origin: 'https://lean.directory', mint: 'm', decimals: 6, sponsor: 's', checkerPubkey: 'k', loadVerdicts: async () => [], bounties: {}, caps: { perBounty: 1n, perMonth: 1n }, state: memoryState(), fetchImpl: fetch, ensureRecipientAta: async () => ({}) };
  assert.throws(() => createPayoutAgent(base), /mainnet/);
  assert.throws(() => createPayoutAgent({ ...base, mainnet: { enabled: true, preflight: [{ name: 'x', ok: false }] } }), /preflight/);
  assert.throws(() => createPayoutAgent({ ...base, mainnet: { enabled: true, preflight: [] } }), /preflight/);
  assert.ok(createPayoutAgent({ ...base, mainnet: { enabled: true, preflight: [{ name: 'x', ok: true }] } }));
  assert.ok(createPayoutAgent({ ...base, network: DEVNET }), 'devnet needs no flag');
  const env = { X402_NETWORK: MAINNET, X402_VERDICTS_URL: 'https://v', X402_CHECKER_PUBKEY: 'k', X402_FACILITATOR_URL: 'https://f', X402_FEE_PAYER: 's', X402_PAYOUT_PUBKEY: payout.address, X402_SPONSOR_KEY: '[]' };
  const proofs = await handleX402Proof(new Request(`https://lean.directory/x402/proofs/b-001/${'a'.repeat(64)}`), env, { fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.equal(proofs.status, 404);
  assert.match((await proofs.json()).error, /not enabled/);
  assert.equal((await handleWorkerFacilitator(new Request('https://lean.directory/x402/facilitator/supported'), env)).status, 404);
});
