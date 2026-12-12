// GPT-6 Astra's money review of the x402 rail (ops/buildout/2026-12-11/MONEY-REVIEW-x402-gpt-6-astra.md), triaged in
// TRIAGE-x402-2.md. One test per REAL finding that had none; fake chain and stubbed HTTP, so they run anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner, getAddressDecoder } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { stepInstructions, preflight, keyFile, runAgent, VAULT } from '../src/mainnet.mjs';
import { ataFor, rewardAccountFor, burnAccountFor, jupiterSwapBuyer } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, DEVNET, signVerdict, sha256Hex, requirementsFor, paymentRequiredFor, encodeHeader, proofPath } from '../src/order.mjs';
import worker from '../../../apps/workbench/src/worker.mjs';

const REWARD = 1_000_000_000n;
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
function fakeChain() {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const balances = new Map();
  const txs = new Map();
  const token = (addr, { owner = VAULT, amount = 0n, delegate = null, delegatedAmount = 0n } = {}) => accounts.set(addr, {
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner, amount, delegate: delegate ? some(delegate) : none, state: 1, isNative: none, delegatedAmount, closeAuthority: none, extensions: none }),
  });
  return {
    token, accounts, balances, txs,
    async getAccount(a) { return accounts.get(a) ?? null; },
    async getBalance(a) { return balances.get(a) ?? 0n; },
    async rentExempt() { return 2_074_080n; },
    async blockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n }; },
    async txStatus(sig) { return txs.get(sig) ?? { found: false }; },
  };
}
const tmp = (fn) => { const dir = mkdtempSync(join(tmpdir(), 'review-astra-')); return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true })); };

async function readyWorld() {
  const chain = fakeChain();
  const [payout, sponsor, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = new TextEncoder().encode('theorem astra : True := trivial\n');
  const fields = { bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://raw.test/Proof.lean', payTo: solver.address, mint: LDR_MINT, network: MAINNET, amount: String(REWARD), decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', pushedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 7, userId: 4242 };
  const v = await signVerdict(fields, k.privateKey);
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey,
    verdictsUrl: 'https://v.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(REWARD), perMonth: String(3n * REWARD) },
    state: 'Z:/nonexistent/agent-state.json', bounties: [{ id: 'b-001', status: 'open', reward_ldr: '1000' }], rehearsal: null,
  };
  chain.token(await rewardAccountFor(VAULT, 'b-001'), { amount: REWARD, delegate: payout.address, delegatedAmount: REWARD });
  chain.balances.set(sponsor.address, 50_000_000n);
  const offer = paymentRequiredFor(v, sponsor.address, `https://lean.directory${proofPath('b-001', v.proofSha256)}`);
  const fetchImpl = async (u) => {
    if (u === s.verdictsUrl) return Response.json({ verdicts: [v] });
    if (u === `${s.facilitatorUrl}/supported`) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: MAINNET, extra: { feePayer: sponsor.address } }] });
    if (u === v.proofUrl) return new Response(proof);
    if (u.startsWith('https://lean.directory/x402/proofs/')) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encodeHeader(offer) } });
    return new Response('', { status: 404 });
  };
  return { chain, s, v, k, fields, fetchImpl, payout, sponsor };
}
const failed = async (w) => (await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: () => [] })).checks.filter((c) => !c.ok).map((c) => c.name);

test('astra F02: SOL someone sends to the payout key does not stop payouts (it is never a fee payer)', async () => {
  const w = await readyWorld();
  w.chain.balances.set(w.s.payout, 1n);
  assert.deepEqual(await failed(w), []);
});

test('astra F03: preflight refuses while the local verdict file holds a verdict for the bounty that the served file lacks', async () => {
  const w = await readyWorld();
  const earlier = await signVerdict({ ...w.fields, proofSha256: 'e'.repeat(64), pushedAt: '2026-12-11T00:00:00Z', pr: 6, userId: 99, login: 'earlier' }, w.k.privateKey);
  w.s.localVerdicts = [earlier, w.v];
  assert.ok((await failed(w)).includes('verdict'), 'an earlier signed verdict not yet released can change the winner');
});

test('astra F06: a withdrawn bounty is not payable even with a valid verdict and allowance', async () => {
  const w = await readyWorld();
  w.s.bounties[0].status = 'withdrawn';
  assert.ok((await failed(w)).includes('reward'));
});

test('astra F07: preflight refuses when the chain shows a bounty paid that the agent state does not record', () => tmp(async (dir) => {
  const w = await readyWorld();
  w.s.bounties.push({ id: 'b-002', status: 'open', reward_ldr: '1000' });
  w.chain.token(await rewardAccountFor(VAULT, 'b-002'), { amount: 0n }); // paid: empty, delegate cleared
  for (const state of [join(dir, 'missing.json'), join(dir, 'stale.json')]) {
    if (state.endsWith('stale.json')) writeFileSync(state, JSON.stringify({ paid: {}, pending: {} }));
    w.s.state = state;
    assert.ok((await failed(w)).includes('agent_state'), `${state}: caps and fair share would restart from nothing`);
  }
}));

const emptyLedger = () => { const p = join(mkdtempSync(join(tmpdir(), 'spends-')), 'fund-spends.json'); writeFileSync(p, JSON.stringify({ entries: [] })); return p; };

test('astra F10: tx fund-burn does not spend existing vault $LDR without a matching buy', async () => {
  const chain = fakeChain();
  const spends = emptyLedger();
  const vaultAta = await ataFor(VAULT, LDR_MINT);
  chain.token(vaultAta, { amount: REWARD });
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, spends }), /--bought/);
  chain.txs.set('fill1', { found: true, err: null, logs: ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]'], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: vaultAta, mint: LDR_MINT, pre: 0n, post: REWARD / 2n }] });
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['fill1'], spends }), /--bought/);
  chain.txs.set('fill2', { found: true, err: null, logs: ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]'], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: vaultAta, mint: LDR_MINT, pre: REWARD / 2n, post: REWARD }] });
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['fill1', 'fill1'], spends }), /--bought/, 'one fill counted once');
  const ok = await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['fill1', 'fill2', 'fill1'], spends });
  assert.equal(ok.account, await burnAccountFor(VAULT, 'b-001'));
});

// Bug caught (x402-rail finding 1, fund policy rule 5): one fill backing two bounties' burns, an old buy (Kay's own, or a
// reward buy) passed off as a burn's matching buy, or a spare fill swept into one bounty and lost to the next.
test('tx fund-burn: a fill backs one bounty only, is recorded before signing, and every fill named is needed', async () => {
  const chain = fakeChain();
  const vaultAta = await ataFor(VAULT, LDR_MINT);
  chain.token(vaultAta, { amount: 4n * REWARD });
  const fill = (sig, n) => chain.txs.set(sig, { found: true, err: null, logs: ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]'], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: vaultAta, mint: LDR_MINT, pre: 0n, post: n }] });
  fill('big', REWARD); fill('half1', REWARD / 2n); fill('half2', REWARD / 2n); fill('old', 2n * REWARD); fill('spare', REWARD);
  const spends = emptyLedger();
  const ledger = () => JSON.parse(readFileSync(spends, 'utf8')).entries;
  writeFileSync(spends, JSON.stringify({ entries: [{ sig: 'old', date: '2026-12-09', kind: 'buy', what: 'Kay bought $LDR, not for sale.', receipt: null }] }));
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['big'] }), /fund-spends ledger/, 'no ledger, no build');
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['old'], spends }), /old is already used: .* as buy,/);
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['big', 'spare'], spends }), /(big|spare) is not needed/);
  assert.equal(ledger().length, 1, 'a refused build records nothing');

  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['half1', 'half2'], spends });
  assert.deepEqual(ledger().slice(1).map((e) => [e.sig, e.kind, e.bounty, e.receipt]), [['half1', 'buy', 'b-001', null], ['half2', 'buy', 'b-001', null]]);
  // Built but never signed (a crash, an expired blockhash): the same bounty rebuilds with its own fills, nothing new written.
  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['half2', 'half1'], spends });
  assert.equal(ledger().length, 3);
  for (const reused of [['half1', 'big'], ['half2'], ['big', 'half1']]) {
    await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-002', amount: REWARD, bought: reused, spends }), /already used: .* as buy for b-001/, reused.join());
  }
  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-002', amount: REWARD, bought: ['big'], spends });
  assert.deepEqual(ledger().map((e) => e.bounty ?? null), [null, 'b-001', 'b-001', 'b-002']);
});

// Bug caught (fix check FC07): --bought proved only that $LDR arrived, not that the fund bought it. A transfer in, a
// swap someone else paid for, or a swap outside a swap program is not a matching buy; nor is a full burn account.
test('tx fund-burn and burn: only a real buy counts (SOL or USDC out of the fund wallet, $LDR in, through a swap program)', async () => {
  const chain = fakeChain();
  const vaultAta = await ataFor(VAULT, LDR_MINT);
  chain.token(vaultAta, { amount: 4n * REWARD });
  const ldrIn = { address: vaultAta, mint: LDR_MINT, owner: VAULT, pre: 0n, post: REWARD };
  const swap = ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]'];
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const tx = (o) => ({ found: true, err: null, logs: swap, fee: 5000n, balances: [{ address: VAULT, pre: 10n ** 9n, post: 10n ** 9n - 5000n }], tokenBalances: [ldrIn], ...o });
  chain.txs.set('transfer-in', tx({ logs: ['Program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb invoke [1]'] })); // vault paid only its fee
  chain.txs.set('fee-only-swap', tx({})); // a swap, but the vault paid only the fee: someone else bought
  chain.txs.set('no-swap-program', tx({ logs: ['Program 11111111111111111111111111111111 invoke [1]'], balances: [{ address: VAULT, pre: 10n ** 9n, post: 1n }] }));
  chain.txs.set('sol-buy', tx({ balances: [{ address: VAULT, pre: 10n ** 9n, post: 10n ** 8n }] }));
  chain.txs.set('usdc-buy', tx({ tokenBalances: [ldrIn, { address: 'usdc-ata', mint: USDC, owner: VAULT, pre: 50n, post: 0n }] }));
  chain.txs.set('other-pays-usdc', tx({ tokenBalances: [ldrIn, { address: 'usdc-ata', mint: USDC, owner: 'someone', pre: 50n, post: 0n }] }));
  const spends = emptyLedger();
  for (const sig of ['transfer-in', 'fee-only-swap', 'no-swap-program', 'other-pays-usdc']) {
    await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: [sig], spends }), /is not a buy of \$LDR by the fund wallet/, sig);
  }
  assert.deepEqual(JSON.parse(readFileSync(spends, 'utf8')).entries, []);
  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['sol-buy'], spends });
  await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-002', amount: REWARD, bought: ['usdc-buy'], spends });

  // A burn account someone filled (dust) is not a buy: fund-burn and burn both still need b-003's own fill.
  const ba = await burnAccountFor(VAULT, 'b-003');
  chain.token(ba, { amount: REWARD });
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-003', amount: REWARD, spends }), /matching buy comes first/);
  await assert.rejects(stepInstructions(chain, { step: 'burn', bounty: 'b-003', amount: REWARD, spends }), /matching buy comes first/);
  await assert.rejects(stepInstructions(chain, { step: 'burn', bounty: 'b-003', amount: REWARD, bought: ['sol-buy'], spends }), /already used: .* for b-001/);
  // 99% of the burn already in the account still needs a buy of the whole burn.
  chain.token(ba, { amount: REWARD - 1n });
  chain.txs.set('tiny-buy', tx({ tokenBalances: [{ ...ldrIn, post: 1n }], balances: [{ address: VAULT, pre: 10n ** 9n, post: 10n ** 8n }] }));
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-003', amount: REWARD, bought: ['tiny-buy'], spends }), /matching buy comes first.*given: 1\)/);
});

test('astra F12: the printed reward step is a command the CLI has (tx open)', async () => {
  await assert.rejects(jupiterSwapBuyer({ vault: VAULT, mint: LDR_MINT }).buy({ amount: REWARD, into: 'x', bountyId: 'b-001' }), /tx open b-001/);
});

test('review K: a key file that is not JSON is refused without echoing its contents', () => tmp(async (dir) => {
  const f = join(dir, 'k.json');
  writeFileSync(f, '4Zr9SecretBase58KeyMaterialNotJson');
  await assert.rejects(keyFile(f), (e) => !e.message.includes('Secret') && /key file/.test(e.message));
}));

test('astra N1: reconcile runs while mainnet payouts are switched off (it signs nothing)', () => tmp(async (dir) => {
  const w = await readyWorld();
  const keys = {};
  for (const name of ['payout', 'sponsor']) {
    const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const seed = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)).slice(-32);
    keys[name] = { file: join(dir, `${name}.json`), address: getAddressDecoder().decode(pub) };
    writeFileSync(keys[name].file, JSON.stringify([...seed, ...pub]));
  }
  const s = { ...w.s, payout: keys.payout.address, sponsor: keys.sponsor.address, state: join(dir, 'state.json'), mainnetEnabled: false };
  assert.equal(await runAgent('reconcile', s, w.chain, 'b-001', { 'payout-key': keys.payout.file, 'sponsor-key': keys.sponsor.file }, null), 0);
}));

test('astra F11: outside callers cannot reach the sponsor through /x402/facilitator/settle (only the verdict-bound proof route settles)', async () => {
  const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']); // a throwaway sponsor key made here
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const seed = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)).slice(-32);
  const sponsor = getAddressDecoder().decode(pub);
  const [payTo, mint, payer] = (await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))).map((x) => x.address);
  const env = { X402_NETWORK: DEVNET, X402_ASSET: mint, X402_VAULT: payTo, X402_FEE_PAYER: sponsor, X402_PAYOUT_PUBKEY: payer, X402_SPONSOR_KEY: JSON.stringify([...seed, ...pub]), SOLANA_RPC_URL: 'http://127.0.0.1:9', RATE_LIMITER: { limit: async () => ({ success: true }) } };
  const reqs = requirementsFor({ bounty: 'b-001', proofSha256: 'a'.repeat(64), payTo, mint, network: DEVNET, amount: '1', decimals: 6 }, sponsor);
  const body = JSON.stringify({ paymentPayload: { x402Version: 2, accepted: reqs, payload: { transaction: 'AAAA' } }, paymentRequirements: reqs });
  for (const op of ['settle', 'verify']) {
    const res = await worker.fetch(new Request(`https://lean.directory/x402/facilitator/${op}`, { method: 'POST', body }), env);
    assert.equal(res.status, 404, `${op} answered ${res.status}`);
  }
  assert.equal((await worker.fetch(new Request('https://lean.directory/x402/facilitator/supported'), env)).status, 200, '/supported stays public');
});
