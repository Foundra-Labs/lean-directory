// Money review 2 of the x402 bounty rail (ops/buildout/2026-12-11/MONEY-REVIEW-x402-2.md): agent, mainnet steps, Worker.
// Each test is one finding and fails until it is fixed. The fake-chain tests run anywhere; the LiteSVM ones skip on
// Windows like the other rail tests (run them in WSL or Linux).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner, getSignatureFromTransaction, partiallySignTransaction, lamports, getAddressDecoder } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { makeWorld, litesvmMissing, REWARD } from './world.mjs';
import { createPayoutAgent } from '../src/agent.mjs';
import { ataFor, readTokenAccount, rewardAccountFor, burnAccountFor, ensureRecipientAta } from '../src/fund.mjs';
import { stepInstructions, unsignedTx, preflight, VAULT } from '../src/mainnet.mjs';
import { litesvmFacilitatorSigner, decodeWire } from '../src/chain.mjs';
import { createFacilitator, facilitatorHandler, LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, DEVNET, signVerdict, sha256Hex, requirementsFor, paymentRequiredFor, encodeHeader, decodeHeader, proofPath } from '../src/order.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';
import worker from '../../../apps/workbench/src/worker.mjs';

const opts = { skip: litesvmMissing };
const PROOF = 'theorem review2 : True := trivial\n';

// ---------------------------------------------------------------- fake mainnet (as in mainnet-cli.test.mjs)

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
function fakeChain() {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const balances = new Map();
  const token = (addr, { owner = VAULT, amount = 0n, delegate = null, delegatedAmount = 0n, closeAuthority = null } = {}) => accounts.set(addr, {
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner, amount, delegate: delegate ? some(delegate) : none, state: 1, isNative: none, delegatedAmount, closeAuthority: closeAuthority ? some(closeAuthority) : none, extensions: none }),
  });
  return {
    token, accounts, balances,
    async getAccount(a) { return accounts.get(a) ?? null; },
    async getBalance(a) { return balances.get(a) ?? 0n; },
    async rentExempt() { return 2_074_080n; },
    async blockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n }; },
  };
}
async function readyWorld() {
  const chain = fakeChain();
  const [payout, sponsor, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = new TextEncoder().encode(PROOF);
  const v = await signVerdict({ bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://raw.test/Proof.lean', payTo: solver.address, mint: LDR_MINT, network: MAINNET, amount: String(REWARD), decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', pushedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 7, userId: 4242 }, k.privateKey);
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
  return { chain, s, v, fetchImpl, payout };
}
const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);

// ---------------------------------------------------------------- X1 (P1, loses money: a bounty paid twice)

test('review2 X1a: tx open re-arms a reward account a payout already emptied, undoing the on-chain once-per-bounty limit', async () => {
  const chain = fakeChain();
  const payout = (await generateKeyPairSigner()).address;
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: REWARD });
  // After the payout: balance 0, and Token-2022 cleared the delegate when the allowance reached 0. Mainnet `tx open`
  // creates, funds and approves in one transaction, so an existing empty account without a delegate was spent.
  chain.token(await rewardAccountFor(VAULT, 'b-001'), { amount: 0n });
  const r = await stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: REWARD }).catch((e) => e);
  assert.ok(r instanceof Error || r.instructions.length === 0, `built ${r.instructions?.length} instructions: move the reward in again and approve the payout key again`);
});

/** A facilitator whose confirmation times out after broadcast (settlement_pending), as on devnet run b-904. */
async function pendingAgent(w) {
  const broadcast = [];
  const slow = { ...litesvmFacilitatorSigner(w.svm, w.sponsor), async sendTransaction(b64) { broadcast.push(b64); return getSignatureFromTransaction(decodeWire(b64)); }, async confirmTransaction() { throw new Error('confirmation timed out'); } };
  const facHttp = facilitatorHandler(createFacilitator(slow, [w.env.X402_NETWORK], { asset: w.mint, payer: w.payout.address, vault: w.vault.address }));
  const upstream = (u, init) => (u.startsWith(w.env.X402_FACILITATOR_URL) ? facHttp(new Request(u, init)) : w.upstream(u, init));
  return { broadcast, agent: createPayoutAgent({ ...w.agentCfg, fetchImpl: (u, init) => handleX402Proof(new Request(u, init), w.env, { fetchImpl: upstream }) }) };
}
// getTransaction answers null (an RPC without transaction history, or one that lags) and the blockhash has expired.
const blindChain = (w) => ({ ...w.chain, txStatus: async () => ({ found: false }), blockHeight: async () => (1n << 62n) + 1n });

test('review2 X1b: a payout that landed is paid again: reconcile drops it, plan says "tx open", the open re-arms, pay pays', opts, async () => {
  const w = await makeWorld();
  const { agent, broadcast } = await pendingAgent(w);
  const a = await w.pass('b-001', PROOF);
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }), /pending kept/);
  w.svm.sendTransaction(decodeWire(broadcast[0])); // the broadcast payment lands
  const solverAta = await ataFor(w.solver.address, w.mint);
  assert.equal((await readTokenAccount(w.chain, solverAta)).amount, REWARD);
  const said = await createPayoutAgent({ ...w.agentCfg, chain: blindChain(w) }).reconcile('b-001');
  // plan() prints "next: tx open b-001" for any reward account that is not full; Kay signs what tx open prints.
  const vaultAta = (await ensureRecipientAta(w.chain, w.vault, w.vault.address, w.mint)).ata;
  await w.buyer.buy({ amount: REWARD, into: vaultAta });
  const step = await stepInstructions(w.chain, { step: 'open', bounty: 'b-001', vault: w.vault.address, mint: w.mint, payout: w.payout.address, amount: REWARD }).catch((e) => e);
  if (!(step instanceof Error) && step.instructions.length) {
    w.svm.sendTransaction(await partiallySignTransaction([w.vault.keyPair], decodeWire(unsignedTx(w.vault.address, step.instructions, await w.chain.blockhash()).base64)));
    w.svm.expireBlockhash();
    await createPayoutAgent(w.agentCfg).pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }).catch(() => {});
  }
  const got = (await readTokenAccount(w.chain, solverAta)).amount;
  assert.equal(got, REWARD, `the solver holds ${got} for one bounty of ${REWARD} (reconcile answered "${said}")`);
});

// ---------------------------------------------------------------- X2 (P2, unrecorded payout; feeds X1)

test('review2 X2: reconcile clears a payout that landed when getTransaction finds nothing after expiry, without reading the allowance', opts, async () => {
  const w = await makeWorld();
  const { agent, broadcast } = await pendingAgent(w);
  const a = await w.pass('b-001', PROOF);
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }), /pending kept/);
  w.svm.sendTransaction(decodeWire(broadcast[0]));
  const said = await createPayoutAgent({ ...w.agentCfg, chain: blindChain(w) }).reconcile('b-001');
  const s = w.state.load();
  const allowance = (await readTokenAccount(w.chain, w.bounties['b-001'].rewardAccount)).delegatedAmount;
  assert.ok(s.pending['b-001'] || s.paid['b-001'], `reconcile answered "${said}" and dropped the record; the allowance on chain is ${allowance}, so the payout landed`);
});

// ---------------------------------------------------------------- A (P2, stuck: every later payout blocked)

test('review2 A: one raw unit sent to the solver token account as the payout lands leaves it pending for good', opts, async () => {
  const w = await makeWorld();
  const ata = await ataFor(w.solver.address, w.mint);
  // Anyone holding $LDR can do this, or the solver can sell at once: confirm() reads the balance now, not the transaction's.
  const fetchImpl = async (u, init) => { const res = await w.worker(u, init); if (res.status === 200) await w.buyer.buy({ amount: 1n, into: ata }); return res; };
  const agent = createPayoutAgent({ ...w.agentCfg, fetchImpl });
  const a = await w.pass('b-001', PROOF);
  const paid = await agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }).then(() => 'paid', (e) => e.message);
  assert.equal((await readTokenAccount(w.chain, ata)).amount, REWARD + 1n, 'the reward landed');
  const later = await agent.reconcile('b-001').catch((e) => `throws "${e.message}"`);
  assert.equal(later, 'paid', `pay: "${paid}"; reconcile ${later}; pending ${JSON.stringify(Object.keys(w.state.load().pending))} (preflight then fails for every bounty)`);
});

// ---------------------------------------------------------------- L (P3, wrong number)

test('review2 L: a sponsor top-up between broadcast and reconcile is recorded as the payout spending negative SOL', opts, async () => {
  const w = await makeWorld();
  const { agent, broadcast } = await pendingAgent(w);
  const a = await w.pass('b-001', PROOF);
  await assert.rejects(agent.pay({ url: a.url, verdict: a.verdict, payoutTxt: w.solver.address }), /pending kept/);
  w.svm.airdrop(w.sponsor.address, lamports(100_000_000n)); // Kay tops the sponsor up with 0.1 SOL
  w.svm.sendTransaction(decodeWire(broadcast[0]));
  assert.equal(await agent.reconcile('b-001'), 'paid');
  const spent = BigInt(w.state.load().paid['b-001'].lamports);
  assert.ok(spent > 0n, `recorded sponsor spend for the payout: ${spent} lamports`);
});

// ---------------------------------------------------------------- E (P3, stuck until the vault signs)

test('review2 E: one raw unit sent to a reward or burn account blocks the payout preflight and the burn', async () => {
  const w = await readyWorld();
  w.chain.token(await rewardAccountFor(VAULT, 'b-001'), { amount: REWARD + 1n, delegate: w.payout.address, delegatedAmount: REWARD });
  const pf = failed(await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: () => [] }));
  w.chain.token(await burnAccountFor(VAULT, 'b-001'), { amount: REWARD + 1n });
  const spends = join(mkdtempSync(join(tmpdir(), 'spends-')), 'fund-spends.json');
  writeFileSync(spends, JSON.stringify({ entries: [] }));
  const chain = { ...w.chain, txStatus: async () => ({ found: true, err: null, logs: ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]'], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: await ataFor(VAULT, LDR_MINT), mint: LDR_MINT, pre: 0n, post: REWARD }] }) };
  const burn = await stepInstructions(chain, { step: 'burn', bounty: 'b-001', amount: REWARD, bought: ['fill'], spends }).then(() => 'built', (e) => e.message);
  assert.deepEqual({ pf, burn }, { pf: [], burn: 'built' });
});

// ---------------------------------------------------------------- G (P3, cost)

test('review2 G: GET /x402/proofs with a payment runs the facilitator in process and never meets the rate limiter that guards /x402/facilitator', async () => {
  const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']); // a throwaway sponsor key made here
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const seed = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)).slice(-32);
  const sponsor = getAddressDecoder().decode(pub);
  const ck = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const proof = new TextEncoder().encode(PROOF);
  const [payTo, mint, payer] = (await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))).map((x) => x.address);
  const v = await signVerdict({ bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://proofs.test/p', payTo, mint, network: DEVNET, amount: '1000', decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', pushedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'x', pr: 1, userId: 1 }, ck.privateKey);
  const keys = [];
  const env = {
    X402_NETWORK: DEVNET, X402_ASSET: mint, X402_FEE_PAYER: sponsor, X402_PAYOUT_PUBKEY: payer, X402_SPONSOR_KEY: JSON.stringify([...seed, ...pub]),
    X402_CHECKER_PUBKEY: Buffer.from(await crypto.subtle.exportKey('raw', ck.publicKey)).toString('base64'), X402_VERDICTS_URL: 'https://verdicts.test/v.json',
    X402_FACILITATOR_URL: 'https://lean.directory/x402/facilitator', SOLANA_RPC_URL: 'http://127.0.0.1:9', RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) },
  };
  const saved = globalThis.fetch;
  globalThis.fetch = async (u) => (String(u) === env.X402_VERDICTS_URL ? Response.json({ verdicts: [v] }) : String(u) === v.proofUrl ? new Response(proof) : new Response('', { status: 404 }));
  try {
    const body = JSON.stringify({ paymentPayload: { x402Version: 2, accepted: requirementsFor(v, sponsor), payload: { transaction: 'AAAA' } }, paymentRequirements: requirementsFor(v, sponsor) });
    const direct = await worker.fetch(new Request('https://lean.directory/x402/facilitator/verify', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9' }, body }), env);
    assert.equal(direct.status, 429, 'the facilitator route is rate limited');
    const payment = encodeHeader({ x402Version: 2, accepted: requirementsFor(v, sponsor), payload: { transaction: 'AAAA' } });
    const res = await worker.fetch(new Request(`https://lean.directory${proofPath('b-001', v.proofSha256)}`, { headers: { 'PAYMENT-SIGNATURE': payment, 'cf-connecting-ip': '203.0.113.9' } }), env);
    const reason = res.status === 402 ? decodeHeader(res.headers.get('payment-required')).error : null;
    assert.equal(res.status, 429, `the same caller reached the in-process facilitator through /x402/proofs (answer ${res.status}, facilitator reason "${reason}"); limiter asked ${keys.length} time(s)`);
  } finally { globalThis.fetch = saved; }
});
