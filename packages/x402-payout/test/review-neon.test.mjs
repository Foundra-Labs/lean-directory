// Neon's rehearsal review (12 Dec 2026), the findings with code fixes in the payout package. Fake chain: runs anywhere.
//   node --test --test-concurrency=1 test/review-neon.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { VAULT, stepInstructions } from '../src/mainnet.mjs';
import { ataFor } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
const PAID = 1_000_000n; // the rehearsal's R: 1 $LDR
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
const tmp = () => mkdtempSync(join(tmpdir(), 'neon-'));

// Bug caught (Neon rehearsal review F1, 12 Dec 2026): a reward buy recorded in the spends ledger as kind "buy" with the
// bounty (as the runbook said to) was picked up as an already-reserved matched fill, so the burn used $LDR bought before
// the payout and no matching buy was made.
test('neon F1: a reward buy recorded for the bounty is never a matched fill; reserved fills carry purpose "burn"', async () => {
  const dir = tmp();
  const spends = join(dir, 'fund-spends.json');
  writeFileSync(spends, JSON.stringify({ entries: [{ sig: 'rewardbuy', date: '2026-12-12', kind: 'buy', bounty: 'b-001', what: 'Reward buy for b-001.', receipt: null }] }));
  const chain = fakeChain();
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: 10n * PAID });
  await fill(chain, 'rewardbuy', PAID); await fill(chain, 'f1', PAID);
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: PAID, bought: [], spends }), /the matching buy comes first/);
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: PAID, bought: ['rewardbuy'], spends }), /already used/);
  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: PAID, bought: ['f1'], spends });
  const f1 = JSON.parse(readFileSync(spends, 'utf8')).entries.find((e) => e.sig === 'f1');
  assert.equal(f1.purpose, 'burn');
  assert.doesNotMatch(f1.what, /tx fund-burn/, 'the fill is the swap, not the fund-burn transaction (Neon F10)');
  // a re-run reuses the reserved fill without --bought
  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: PAID, bought: [], spends });
});

