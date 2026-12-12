// scripts/x402-mainnet.mjs (src/mainnet.mjs) against a fake mainnet: the unsigned vault transactions and preflight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTransactionDecoder, getBase64Encoder, getCompiledTransactionMessageDecoder, generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { parseJsonc, loadSettings, stepInstructions, unsignedTx, preflight, rewardOf, VAULT } from '../src/mainnet.mjs';
import { rewardAccountFor, burnAccountFor, ataFor, BURNED_MARK } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, signVerdict, sha256Hex, requirementsFor, paymentRequiredFor, encodeHeader, proofPath } from '../src/order.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const REWARD = 1_500_000_000n;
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
const decode = (b64) => {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  return { tx, msg: getCompiledTransactionMessageDecoder().decode(tx.messageBytes) };
};
const programOf = (msg, ix) => msg.staticAccounts[ix.programAddressIndex];

test('parseJsonc reads the real wrangler.jsonc (comments dropped, URLs kept) and settings report what Kay must still set', () => {
  const vars = parseJsonc(readFileSync(new URL('../../../apps/workbench/wrangler.jsonc', import.meta.url), 'utf8')).vars;
  assert.equal(vars.X402_NETWORK, MAINNET);
  assert.equal(vars.X402_FACILITATOR_URL, 'https://lean.directory/x402/facilitator');
  const s = loadSettings();
  assert.equal(s.vault, '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu');
  assert.equal(s.network, MAINNET);
  assert.equal(parseJsonc('{ "a": "x // y", /* c */ "b": [1,], }').a, 'x // y');
});

test('tx open: one unsigned vault transaction creates the reward account, moves exactly the reward in and approves exactly that', async () => {
  const chain = fakeChain();
  const payout = (await generateKeyPairSigner()).address;
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: REWARD + 7n });
  const { account, instructions } = await stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: REWARD });
  assert.equal(account, await rewardAccountFor(VAULT, 'b-001'));
  const { tx, msg } = decode(unsignedTx(VAULT, instructions, await chain.blockhash()).base64);
  assert.equal(msg.staticAccounts[0], VAULT, 'the vault is the fee payer');
  assert.equal(msg.header.numSignerAccounts, 1, 'the vault is the only signer');
  assert.ok(Object.values(tx.signatures).every((sig) => sig === null), 'nothing is signed');
  assert.deepEqual(msg.instructions.map((ix) => [programOf(msg, ix), ix.data[0]]), [
    ['11111111111111111111111111111111', 3], [TOKEN_2022_PROGRAM_ADDRESS, 18], [TOKEN_2022_PROGRAM_ADDRESS, 12], [TOKEN_2022_PROGRAM_ADDRESS, 13],
  ]);
  const u64 = (d) => new DataView(d.buffer, d.byteOffset).getBigUint64(1, true);
  assert.equal(u64(msg.instructions[2].data), REWARD, 'TransferChecked of exactly the reward');
  assert.equal(u64(msg.instructions[3].data), REWARD, 'ApproveChecked for exactly the reward');
  assert.equal(msg.staticAccounts[msg.instructions[3].accountIndices[2]], payout, 'delegate = payout key');
});

test('tx open is done once open (dust tolerated), refuses a spent account, and names the Jupiter order when the vault is short', async () => {
  const chain = fakeChain();
  const payout = (await generateKeyPairSigner()).address;
  const ra = await rewardAccountFor(VAULT, 'b-003');
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: REWARD });
  chain.token(ra, { amount: 500n }); // no delegate: mainnet open approves in the same transaction, so this was spent
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-003', payout, amount: REWARD }), /was spent/);
  chain.token(ra, { amount: REWARD, delegate: payout, delegatedAmount: REWARD });
  assert.equal((await stepInstructions(chain, { step: 'open', bounty: 'b-003', payout, amount: REWARD })).done, true);
  chain.token(ra, { amount: REWARD + 1n, delegate: payout, delegatedAmount: REWARD });
  assert.equal((await stepInstructions(chain, { step: 'open', bounty: 'b-003', payout, amount: REWARD })).done, true, 'dust does not block');
  chain.token(await ataFor(VAULT, LDR_MINT), { amount: 10n });
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-004', payout, amount: REWARD }), (e) => /holds 10, needs 1500000000/.test(e.message) && /jup\.ag > Swap/.test(e.message) && e.message.includes(LDR_MINT));
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-004', payout: null, amount: REWARD }), /X402_PAYOUT_PUBKEY/);
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-004', payout, amount: null }), /no reward_ldr/);
});

test('tx fund-burn then tx burn: exact amounts, the burned mark, and nothing twice', async () => {
  const chain = fakeChain();
  const vaultAta = await ataFor(VAULT, LDR_MINT);
  chain.token(vaultAta, { amount: REWARD });
  chain.txStatus = async () => ({ found: true, err: null, logs: ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]'], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: vaultAta, mint: LDR_MINT, pre: 0n, post: REWARD }] });
  const spends = join(mkdtempSync(join(tmpdir(), 'spends-')), 'fund-spends.json');
  writeFileSync(spends, JSON.stringify({ entries: [] }));
  const fb = await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, bought: ['fill'], spends });
  assert.equal(fb.account, await burnAccountFor(VAULT, 'b-001'));
  assert.equal(fb.instructions.length, 3);
  await assert.rejects(stepInstructions(chain, { step: 'burn', bounty: 'b-001', amount: REWARD }), /run tx fund-burn first/);
  chain.token(fb.account, { amount: REWARD });
  assert.equal((await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, spends })).done, true);
  const burn = await stepInstructions(chain, { step: 'burn', bounty: 'b-001', amount: REWARD, spends });
  const { msg } = decode(unsignedTx(VAULT, burn.instructions, await chain.blockhash()).base64);
  assert.deepEqual(msg.instructions.map((ix) => ix.data[0]), [15, 6], 'BurnChecked, SetAuthority');
  assert.deepEqual([...msg.instructions[1].data.slice(3)], [...getAddressEncoder().encode(BURNED_MARK)], 'new close authority = the burned mark');
  chain.token(fb.account, { amount: 0n, closeAuthority: BURNED_MARK });
  assert.equal((await stepInstructions(chain, { step: 'burn', bounty: 'b-001', amount: REWARD })).done, true);
  assert.equal((await stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', amount: REWARD, spends })).done, true, 'never refilled after the burn');
});

async function readyWorld() {
  const chain = fakeChain();
  const [payout, sponsor, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = new TextEncoder().encode('theorem t : True := trivial\n');
  const v = await signVerdict({ bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://raw.test/Proof.lean', payTo: solver.address, mint: LDR_MINT, network: MAINNET, amount: String(REWARD), decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', pushedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 7, userId: 4242 }, k.privateKey);
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey,
    verdictsUrl: 'https://v.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(REWARD), perMonth: String(3n * REWARD) },
    state: 'Z:/nonexistent/agent-state.json', bounties: [{ id: 'b-001', status: 'open', reward_ldr: '1500' }], rehearsal: null,
  };
  chain.token(await rewardAccountFor(VAULT, 'b-001'), { amount: REWARD, delegate: payout.address, delegatedAmount: REWARD });
  chain.balances.set(sponsor.address, 50_000_000n);
  const offer = paymentRequiredFor(v, sponsor.address, `https://lean.directory${proofPath('b-001', v.proofSha256)}`);
  const world = { verdicts: [v], offer, supportedFeePayer: sponsor.address, proof };
  const fetchImpl = async (u) => {
    if (u === s.verdictsUrl) return Response.json({ verdicts: world.verdicts });
    if (u === `${s.facilitatorUrl}/supported`) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: MAINNET, extra: { feePayer: world.supportedFeePayer } }] });
    if (u === v.proofUrl) return new Response(world.proof);
    if (u.startsWith('https://lean.directory/x402/proofs/')) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encodeHeader(world.offer) } });
    return new Response('', { status: 404 });
  };
  return { chain, s, v, k, world, fetchImpl, payout, sponsor };
}
test('preflight picks the policy winner: an earlier proof from a young account is skipped, not paid and not blocking', async () => {
  const w = await readyWorld();
  const young = await signVerdict({ ...w.v, sig: undefined, proofSha256: 'e'.repeat(64), pushedAt: '2026-12-11T00:00:00Z', accountCreatedAt: '2026-12-01T00:00:00Z', userId: 1, login: 'young', pr: 6 }, w.k.privateKey);
  w.world.verdicts = [young, w.v];
  const r = await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: () => [] });
  assert.equal(r.verdict.proofSha256, w.v.proofSha256);
  w.world.verdicts = [young];
  assert.ok(failed(await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: () => [] })).includes('verdict'));
});
const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.name);

test('preflight passes on a ready bounty and names each thing that is not ready', async () => {
  const w = await readyWorld();
  const ok = await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: () => [] });
  assert.deepEqual(failed(ok), [], JSON.stringify(ok.checks.filter((c) => !c.ok)));
  assert.equal(ok.verdict.proofSha256, w.v.proofSha256);
  assert.equal(rewardOf(w.s, 'b-001'), REWARD);

  const ra = await rewardAccountFor(VAULT, 'b-001');
  const cases = [
    ['reward_account', () => w.chain.token(ra, { amount: REWARD, delegate: w.payout.address, delegatedAmount: REWARD + 1n })],
    ['reward_account', () => w.chain.token(ra, { amount: REWARD - 1n, delegate: w.payout.address, delegatedAmount: REWARD })],
    ['sponsor', () => w.chain.balances.set(w.sponsor.address, 1_000n)],
    ['facilitator', () => { w.world.supportedFeePayer = w.payout.address; }],
    ['verdict', () => { w.world.verdicts = [{ ...w.v, sig: Buffer.alloc(64).toString('base64') }]; }],
    ['proof_bytes', () => { w.world.proof = new TextEncoder().encode('other'); }],
    ['worker_402', () => { w.world.offer = { ...w.world.offer, accepts: [{ ...requirementsFor(w.v, w.sponsor.address), payTo: w.payout.address }] }; }],
    ['pay_to', () => w.chain.token(w.v.payTo, { amount: 0n })],
    ['settings', () => { w.s.caps.perMonth = null; }],
    ['verdict', () => { w.world.verdicts = []; }],
  ];
  for (const [name, mutate] of cases) {
    const fresh = await readyWorld();
    Object.assign(w, fresh);
    mutate();
    assert.ok(failed(await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: () => [] })).includes(name), name);
  }
});
