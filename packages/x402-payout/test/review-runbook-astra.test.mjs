// GPT-6 Astra's mainnet runbook review (ops/buildout/2026-12-12/RUNBOOK-REVIEW-gpt-6-astra.md): one test per code
// finding. F1, F4 and F10 run anywhere (fake chain); F8 needs LiteSVM (WSL or Linux). F6 and F7 are in
// ops/x402/sign/page.test.mjs.
//   node --test --test-concurrency=1 test/review-runbook-astra.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import * as mainnet from '../src/mainnet.mjs';
import { rewardAccountFor, ataFor } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { memoFor } from '../src/order.mjs';
import { createPayoutAgent } from '../src/agent.mjs';
import { makeWorld, litesvmMissing } from './world.mjs';
import { buildStep } from '../../../ops/x402/sign/serve.mjs';

const { VAULT, stepInstructions, rewardOf } = mainnet;
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
const PAID = 1_000_000n; // the rehearsal's R: 1 $LDR
const PROOF = 'a'.repeat(64);
const SWAP_LOG = 'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]';

function fakeChain({ delay = 0 } = {}) {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const txs = new Map();
  const token = (addr, { amount = 0n, delegate = null, delegatedAmount = 0n } = {}) => accounts.set(addr, {
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner: VAULT, amount, delegate: delegate ? some(delegate) : none, state: 1, isNative: none, delegatedAmount, closeAuthority: none, extensions: none }),
  });
  return {
    token, txs,
    async getAccount(a) { return accounts.get(a) ?? null; },
    async getBalance() { return 0n; },
    async rentExempt() { return 754_475n; },
    async blockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n }; },
    async txStatus(sig) { if (delay) await new Promise((r) => setTimeout(r, delay)); return txs.get(sig) ?? { found: false }; },
  };
}
const fill = async (chain, sig, n) => chain.txs.set(sig, { found: true, err: null, logs: [SWAP_LOG], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: await ataFor(VAULT, LDR_MINT), mint: LDR_MINT, pre: 0n, post: n }] });
const tmp = () => mkdtempSync(join(tmpdir(), 'astra-runbook-'));
const ledgerIn = (dir) => { const p = join(dir, 'fund-spends.json'); writeFileSync(p, JSON.stringify({ entries: [] })); return p; };

async function rehearsalWorld(recordAmount) {
  const dir = tmp();
  const payout = (await generateKeyPairSigner()).address;
  const s = {
    vault: VAULT, mint: LDR_MINT, payout, bounties: [], localVerdicts: null, spends: ledgerIn(dir), state: join(dir, 'agent-state.json'),
    rehearsal: { rehearsal: true, verdict: { bounty: 'b-rehearsal', amount: String(recordAmount), payTo: payout, proofSha256: PROOF } },
  };
  const chain = fakeChain();
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: 10n * PAID });
  await fill(chain, 'fill', PAID);
  return { dir, s, chain };
}
const payoutTx = async (amount, { memo = memoFor('b-rehearsal', PROOF), err = null } = {}) => ({
  found: true, err, logs: [`Program log: Memo (len 86): "${memo}"`],
  tokenBalances: [{ address: await rewardAccountFor(VAULT, 'b-rehearsal'), mint: LDR_MINT, pre: amount, post: 0n }],
});

// Bug caught: burn preparation reading a mutable rehearsal record instead of what was paid; a burn prepared before any
// payout (CLI and signing page).
test('astra-runbook F1: fund-burn and burn need a confirmed payout and burn exactly what it paid', async () => {
  const { s, chain } = await rehearsalWorld(5n * PAID); // the record was regenerated with 5x after paying R
  for (const step of ['fund-burn', 'burn']) {
    await assert.rejects(buildStep(chain, s, { step, bounty: 'b-rehearsal', wallet: VAULT, bought: ['fill'] }), /no confirmed payout/, `signing page ${step}`);
    await assert.rejects(mainnet.stepAmount(chain, s, step, 'b-rehearsal'), /no confirmed payout/, `${step} before any payout`);
  }
  writeFileSync(s.state, JSON.stringify({ paid: { 'b-rehearsal': { amount: String(PAID), sig: 'paysig', proofSha256: PROOF, payTo: s.payout } }, pending: {} }));
  await assert.rejects(mainnet.stepAmount(chain, s, 'fund-burn', 'b-rehearsal'), /paysig/, 'a paid record whose transaction is not on chain');
  chain.txs.set('paysig', await payoutTx(PAID, { err: '{"InstructionError":[0,"Custom"]}' }));
  await assert.rejects(mainnet.stepAmount(chain, s, 'fund-burn', 'b-rehearsal'), /paysig/, 'a failed transaction');
  chain.txs.set('paysig', await payoutTx(2n * PAID));
  await assert.rejects(mainnet.stepAmount(chain, s, 'fund-burn', 'b-rehearsal'), /paysig/, 'moved another amount');
  chain.txs.set('paysig', await payoutTx(PAID, { memo: memoFor('b-rehearsal', 'b'.repeat(64)) }));
  await assert.rejects(mainnet.stepAmount(chain, s, 'fund-burn', 'b-rehearsal'), /paysig/, 'another memo');
  chain.txs.set('paysig', await payoutTx(PAID));
  assert.equal(await mainnet.stepAmount(chain, s, 'fund-burn', 'b-rehearsal'), PAID, 'the paid amount, not the record');
  assert.equal(await mainnet.stepAmount(chain, s, 'open', 'b-rehearsal'), 5n * PAID, 'open still takes the reward');
  const fb = await buildStep(chain, s, { step: 'fund-burn', bounty: 'b-rehearsal', wallet: VAULT, bought: ['fill'] });
  assert.deepEqual(fb.review.problems, []);
  assert.match(fb.review.instructions.at(-1).text, /\(1000000 raw\)/, 'moves exactly the paid R into the burn account');
});

// Bug caught: `rehearsal` overwriting a record that was already signed or opened, and accepting 1000000001.
test('astra-runbook F1+F4: the rehearsal record is checked 1..1000000000 before anything, frozen once signed or opened, replaced only with --reset', async () => {
  // Before open: a hand-edited record over the limit is refused by every step that reads the reward.
  assert.throws(() => rewardOf({ rehearsal: { verdict: { amount: '1000000001' } } }, 'b-rehearsal'), /1000000000/);
  assert.throws(() => rewardOf({ rehearsal: { verdict: { amount: '0' } } }, 'b-rehearsal'), /1000000000/);
  assert.equal(typeof mainnet.rehearsal, 'function');
  const dir = tmp();
  const file = join(dir, 'rehearsal-record.json');
  const chain = fakeChain();
  let fetched = 0;
  const fetchImpl = async () => { fetched++; return new Response('MIT License\n'); };
  const payTo = (await generateKeyPairSigner()).address;
  const s = { vault: VAULT, mint: LDR_MINT, rehearsal: null, localVerdicts: null };
  const run = (f) => mainnet.rehearsal(s, { 'pay-to': payTo, ...f }, { chain, fetchImpl, file });
  const log = console.log; console.log = () => {};
  try {
    for (const amount of ['1000000001', '0', '-1', '9999999999']) await assert.rejects(run({ amount }), /1 to 1000000000/, amount);
    assert.equal(fetched, 0, 'refused before fetching the proof');
    assert.equal(existsSync(file), false, 'refused before writing a record');
    await run({ amount: '1000000' });
    s.rehearsal = JSON.parse(readFileSync(file, 'utf8'));
    await assert.rejects(run({ amount: '2000000' }), /--reset/, 'an existing record is not replaced silently');
    await run({ amount: '2000000', reset: true });
    s.rehearsal = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(s.rehearsal.verdict.amount, '2000000');
    s.localVerdicts = [{ ...s.rehearsal.verdict, sig: 'x' }];
    await assert.rejects(run({ amount: '3000000', reset: true }), /frozen/, 'signed');
    s.localVerdicts = null;
    chain.token(await rewardAccountFor(VAULT, 'b-rehearsal'), { amount: 2_000_000n });
    await assert.rejects(run({ amount: '3000000', reset: true }), /frozen/, 'opened');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).verdict.amount, '2000000');
  } finally { console.log = log; }
});

// Bug caught: two builders (CLI and signing page) recording fills at once, one write losing the other's reservation.
test('astra-runbook F10: concurrent fund-burn builds both keep their ledger reservations', async () => {
  const dir = tmp();
  const spends = ledgerIn(dir);
  const chain = fakeChain({ delay: 30 });
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: 10n * PAID });
  await fill(chain, 'f1', PAID); await fill(chain, 'f2', PAID);
  await Promise.all([
    stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: PAID, bought: ['f1'], spends }),
    stepInstructions(chain, { step: 'fund-burn', bounty: 'b-002', amount: PAID, bought: ['f2'], spends }),
  ]);
  const entries = JSON.parse(readFileSync(spends, 'utf8')).entries.map((e) => [e.sig, e.bounty]).sort();
  assert.deepEqual(entries, [['f1', 'b-001'], ['f2', 'b-002']]);
  assert.equal(existsSync(`${spends}.lock`), false, 'the lock is released');
});

// Bug caught: a payout that landed while its settlement response was lost (no signature saved) stays pending forever.
test('astra-runbook F8: reconcile finds a landed payout with a lost signature from the reward account history', { skip: litesvmMissing }, async () => {
  const w = await makeWorld();
  let expired = false;
  const chain = { ...w.chain, blockHeight: async () => (expired ? (1n << 62n) + 1n : 0n) };
  const fetchImpl = async (u, init) => { const r = await w.worker(u, init); if (init?.headers?.['PAYMENT-SIGNATURE']) throw new Error('connection reset'); return r; };
  const agent = createPayoutAgent({ ...w.agentCfg, chain, fetchImpl });
  const a = await w.pass('b-001', 'theorem t : 1 = 1 := rfl\n');
  const order = { url: a.url, verdict: a.verdict, payoutTxt: w.solver.address };
  await assert.rejects(agent.pay(order), (e) => e.pending === true);
  assert.equal(w.state.load().pending['b-001'].sig, null, 'the signature was lost');
  expired = true;
  assert.equal(await agent.reconcile('b-001'), 'paid');
  const rec = w.state.load().paid['b-001'];
  assert.ok((await w.chain.txStatus(rec.sig)).logs.some((l) => l.includes(memoFor('b-001', a.proofSha256))), 'the recovered signature carries the memo');
  assert.deepEqual(w.state.load().pending, {});
  await assert.rejects(agent.pay(order), (e) => e.refused === 'bounty already paid');
});
