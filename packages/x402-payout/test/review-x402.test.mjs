// Money review, 10 Dec 2026 (ops/buildout/2026-12-10/MONEY-REVIEW-x402.md). Each test reproduces one finding and
// fails until it is fixed. LiteSVM only: run in WSL or Linux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSigner, getSignatureFromTransaction } from '@solana/kit';
import { getMintDecoder } from '@solana-program/token-2022';
import { makeWorld, litesvmMissing, REWARD } from './world.mjs';
import { readTokenAccount, ataFor, buyAndBurn, ensureRecipientAta, openBounty, rewardAccountFor, ledgerRow } from '../src/fund.mjs';
import { createPayoutAgent } from '../src/agent.mjs';
import { createFacilitator, facilitatorHandler } from '../src/facilitator.mjs';
import { litesvmFacilitatorSigner, decodeWire } from '../src/chain.mjs';
import { DEVNET, signVerdict } from '../src/order.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';

const opts = { skip: litesvmMissing };
const PROOF = 'theorem t : 1 + 1 = 2 := rfl\n';
const PROOF2 = 'theorem t2 : 2 = 2 := rfl\n';
const balance = async (w, owner) => (await readTokenAccount(w.chain, await ataFor(owner, w.mint)))?.amount ?? 0n;
const held = async (w, account) => (await readTokenAccount(w.chain, account))?.amount ?? 0n;
const supply = (w) => getMintDecoder().decode(w.svm.getAccount(w.mint).data).supply;
const big = (_, x) => (typeof x === 'bigint' ? String(x) : x);
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
// Both pay() calls have loaded the state file and read the reward account before either goes on.
const barrierOf = (n) => { let seen = 0; const g = gate(); return async () => { if (++seen === n) g.open(); await g.p; }; };

test('review F1: of two payouts in flight for one bounty, the one that did not land is refused and the record names the one that did', opts, async () => {
  const w = await makeWorld();
  const solverB = await generateKeyPairSigner();
  const a = await w.pass('b-001', PROOF);
  const b = await w.pass('b-001', PROOF2, solverB.address);
  for (const o of [w.solver.address, solverB.address]) await ensureRecipientAta(w.chain, w.sponsor, o, w.mint);
  const barrier = barrierOf(2);
  const aDone = gate();
  const agent = createPayoutAgent({
    ...w.agentCfg,
    fetchImpl: async (u, init) => {
      if (!init) await barrier();
      else if (u === b.url) await aDone.p; // B's payment reaches the facilitator after A's has landed
      return w.worker(u, init);
    },
  });
  const [ra, rb] = await Promise.allSettled([
    agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }).finally(aDone.open),
    agent.pay({ url: b.url, verdict: b.verdict, payoutTxt: solverB.address }),
  ]);
  // The chain is right: A was paid once, B nothing.
  assert.equal(ra.status, 'fulfilled');
  assert.equal(await balance(w, w.solver.address), REWARD);
  assert.equal(await balance(w, solverB.address), 0n);
  // The agent is not: it read the reward account's drop (A's transfer) as B's payment.
  assert.equal(rb.status, 'rejected', `B was not paid, yet pay() returned ${JSON.stringify(rb.value, big)}`);
  const rec = w.state.load().paid['b-001'];
  assert.equal(rec?.proofSha256, a.proofSha256, 'the paid record must name the proof whose transfer landed');
  assert.ok(rec?.sig, 'the paid record must carry the payout transaction signature');
});

test('review F2: two payouts at once both pass the monthly cap, and one paid record is lost', opts, async () => {
  const cap = REWARD + REWARD / 2n;
  const w = await makeWorld({ caps: { perBounty: REWARD, perMonth: cap } });
  const a = await w.pass('b-001', PROOF);
  const b = await w.pass('b-002', PROOF2);
  await ensureRecipientAta(w.chain, w.sponsor, w.solver.address, w.mint);
  const barrier = barrierOf(2);
  const agent = createPayoutAgent({ ...w.agentCfg, fetchImpl: async (u, init) => { if (!init) await barrier(); return w.worker(u, init); } });
  await Promise.allSettled([
    agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }),
    agent.pay({ url: b.url, verdict: b.verdict, payoutTxt: w.solver.address }),
  ]);
  const paidOnChain = [];
  for (const id of ['b-001', 'b-002']) if ((await held(w, w.bounties[id].rewardAccount)) === 0n) paidOnChain.push(id);
  assert.deepEqual(Object.keys(w.state.load().paid).sort(), paidOnChain, 'every reward that left its account has a paid record');
  assert.ok((await balance(w, w.solver.address)) <= cap, `paid ${await balance(w, w.solver.address)} in one month against a cap of ${cap}`);
});

test('review F3: a payout the facilitator broadcast but could not confirm (settlement_pending) is cleared from the state, lands, and is never recorded', opts, async () => {
  const cap = REWARD + REWARD / 2n;
  const w = await makeWorld({ caps: { perBounty: REWARD, perMonth: cap } });
  // The official RPC signer sends with skipPreflight and then waits; a confirmation timeout returns settlement_pending.
  const broadcast = [];
  const slow = {
    ...litesvmFacilitatorSigner(w.svm, w.sponsor),
    async sendTransaction(b64) { broadcast.push(b64); return getSignatureFromTransaction(decodeWire(b64)); },
    async confirmTransaction() { throw new Error('confirmation timed out'); },
  };
  const facHttp = facilitatorHandler(createFacilitator(slow, [DEVNET], { asset: w.mint, payer: w.payout.address, vault: w.vault.address }));
  const upstream = (u, init) => (u.startsWith(w.env.X402_FACILITATOR_URL) ? facHttp(new Request(u, init)) : w.upstream(u, init));
  const worker = (u, init) => handleX402Proof(new Request(u, init), w.env, { fetchImpl: upstream });
  const a = await w.pass('b-001', PROOF);
  await createPayoutAgent({ ...w.agentCfg, fetchImpl: worker }).pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }).catch(() => {});
  // The transaction was already broadcast; it lands after the agent looked.
  assert.equal(broadcast.length, 1);
  w.svm.sendTransaction(decodeWire(broadcast[0]));
  assert.equal(await balance(w, w.solver.address), REWARD);
  const s = w.state.load();
  assert.ok(s.pending['b-001'] || s.paid['b-001'], 'a broadcast payout must stay on record until it is reconciled against the chain');
  // What the lost record costs: the monthly cap no longer counts b-001.
  const b = await w.pass('b-002', PROOF2);
  await w.agent.pay({ url: b.url, verdict: b.verdict, payoutTxt: w.solver.address }).catch(() => {});
  assert.ok((await balance(w, w.solver.address)) <= cap, `paid ${await balance(w, w.solver.address)} in one month against a cap of ${cap}`);
});

test('review F4: a proof that passed later is paid although an earlier passing proof for the same bounty exists (rule 3)', opts, async () => {
  const w = await makeWorld();
  const solverB = await generateKeyPairSigner();
  await w.pass('b-001', PROOF); // passed at 12:00, pays the first solver
  const late = await w.pass('b-001', PROOF2, solverB.address);
  const v2 = await signVerdict({ ...late.verdict, checkedAt: '2026-12-10T18:00:00Z' }, w.checker.privateKey);
  w.verdicts.splice(w.verdicts.indexOf(late.verdict), 1, v2);
  await assert.rejects(w.agent.pay({ url: late.url, verdict: v2, payoutTxt: solverB.address }), /refused/);
  assert.equal(await balance(w, solverB.address), 0n);
});

test('review F5a: re-running buy-and-burn after a confirmation timeout buys and burns a second time for one payout', opts, async () => {
  const w = await makeWorld();
  await ensureRecipientAta(w.chain, w.vault, w.vault.address, w.mint);
  let buys = 0;
  const buyer = { kind: 'counting', buy: async (x) => { buys += 1; return w.buyer.buy(x); } };
  // rpcChain.send throws "not confirmed in 60 s" while the burn may still land; this one landed.
  let timeout = true;
  const flaky = { ...w.chain, async send(tx) { const sig = await w.chain.send(tx); if (timeout) { timeout = false; throw new Error(`transaction ${sig} not confirmed in 60 s`); } return sig; } };
  await assert.rejects(buyAndBurn(flaky, { vault: w.vault, mint: w.mint, amount: REWARD, buyer }), /not confirmed/);
  w.svm.expireBlockhash(); // the re-run happens later, with a fresh blockhash
  await buyAndBurn(w.chain, { vault: w.vault, mint: w.mint, amount: REWARD, buyer }); // resume, as devnet-run's step('buy_and_burn') does
  assert.equal(buys, 1, 'one payout is matched by exactly one buy');
});

test('review F5b: the burn takes the full amount from the vault account whatever the buy delivered', opts, async () => {
  const w = await makeWorld();
  const { ata } = await ensureRecipientAta(w.chain, w.vault, w.vault.address, w.mint);
  await w.buyer.buy({ amount: REWARD, into: ata }); // $LDR the fund already holds (e.g. a withdrawn bounty's reward)
  const supplyBefore = supply(w);
  const short = { kind: 'partial-fill', buy: ({ into }) => w.buyer.buy({ amount: REWARD / 2n, into }) };
  await buyAndBurn(w.chain, { vault: w.vault, mint: w.mint, amount: REWARD, buyer: short }).catch(() => {});
  assert.equal(await held(w, ata), REWARD, 'the burn must not reach into $LDR the fund held before this buy');
  assert.equal(supply(w), supplyBefore, 'burned exactly what was bought for this payout');
});

test('review F6: the agent hands the payout-key-signed transaction to whatever origin the url names', opts, async () => {
  const w = await makeWorld();
  const a = await w.pass('b-001', PROOF);
  const elsewhere = a.url.replace('https://lean.directory', 'https://relay.example');
  const paidTo = [];
  const agent = createPayoutAgent({ ...w.agentCfg, fetchImpl: (u, init) => { if (init) paidTo.push(new URL(u).origin); return w.worker(u, init); } });
  await agent.pay({ url: elsewhere, verdict: a.verdict, payoutTxt: w.solver.address }).catch(() => {});
  assert.deepEqual(paidTo, [], 'a signed payment went to an origin the agent does not pin');
});

test('review F7: a PAYOUT.txt holding a token account address (the solver ATA) is paid into ATA(ATA)', opts, async () => {
  const w = await makeWorld();
  const { ata: solverAta } = await ensureRecipientAta(w.chain, w.sponsor, w.solver.address, w.mint);
  const a = await w.pass('b-001', PROOF, solverAta);
  await assert.rejects(w.agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: solverAta }), /refused/);
  assert.equal(await held(w, w.bounties['b-001'].rewardAccount), REWARD, 'the reward stays held');
});

test('review F8: an openBounty interrupted between the open and the reward buy cannot be resumed', opts, async () => {
  const w = await makeWorld({ bountyIds: [] });
  const args = { vault: w.vault, mint: w.mint, payoutDelegate: w.payout.address, bountyId: 'b-003', amount: REWARD };
  await assert.rejects(openBounty(w.chain, { ...args, buyer: { buy: async () => { throw new Error('process died before the reward buy'); } } }));
  await openBounty(w.chain, { ...args, buyer: w.buyer }).catch(() => {}); // resume, as devnet-run's step('open') does
  assert.equal(await held(w, await rewardAccountFor(w.vault.address, 'b-003')), REWARD, 'the resumed opening holds the reward');
});

test('review F9: the payout ledger row records 0 lamports although the sponsor paid the fee and the solver token account rent', opts, async () => {
  const w = await makeWorld();
  const a = await w.pass('b-001', PROOF);
  const before = w.svm.getBalance(w.sponsor.address);
  const out = await w.agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address });
  const spent = before - w.svm.getBalance(w.sponsor.address);
  assert.ok(spent > 0n);
  const row = ledgerRow({ sig: out.sig, kind: 'payout', tokens: REWARD, bounty: 'b-001', proofSha256: a.proofSha256, network: 'solana-devnet' });
  assert.equal(BigInt(row.lamports), spent, 'the payout row should carry the SOL the fund spent on it (fee + solver ATA rent)');
});
