// Mainnet pieces that need no chain (run on Windows too): the real $LDR mint, the buyer stub, the facilitator's
// compute policy and the Worker facilitator route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions,
  partiallySignTransactionMessageWithSigners, getBase64EncodedWireTransaction, generateKeyPairSigner,
} from '@solana/kit';
import { getMintEncoder as mintEncoder, getTransferCheckedInstruction, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { computeBudgetInstructions, MEMO_PROGRAM_ADDRESS } from '@x402/svm';
import { checkMintForRail, jupiterSwapBuyer, rewardAccountFor, ataFor } from '../src/fund.mjs';
import { createFacilitator, computeUnitLimitOf, handleWorkerFacilitator, LDR_MINT, MAX_SPONSORED_COMPUTE_UNITS } from '../src/facilitator.mjs';
import { COMPUTE_UNIT_LIMIT } from '../src/agent.mjs';
import { MAINNET, DEVNET, signVerdict, verifyVerdict, requirementsFor } from '../src/order.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const ldrAccount = { owner: fixture.owner, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) };

test('the real $LDR mint passes the rail check: Token-2022, 6 decimals, MetadataPointer + TokenMetadata, 165-byte accounts', () => {
  const m = checkMintForRail(ldrAccount);
  assert.equal(fixture.address, LDR_MINT);
  assert.deepEqual(m.extensions, ['MetadataPointer', 'TokenMetadata']);
  assert.equal(m.decimals, 6);
  assert.equal(m.accountSize, 165);
  assert.equal(m.mintAuthority, null);
  assert.equal(m.freezeAuthority, null);
});

test('a mint with a transfer fee, the wrong decimals or the wrong program is refused', () => {
  const base = { mintAuthority: { __option: 'None' }, supply: 1n, decimals: 6, isInitialized: true, freezeAuthority: { __option: 'None' } };
  const fee = { epoch: 0n, maximumFee: 0n, transferFeeBasisPoints: 100 };
  const withFee = mintEncoder().encode({ ...base, extensions: { __option: 'Some', value: [{ __kind: 'TransferFeeConfig', transferFeeConfigAuthority: LDR_MINT, withdrawWithheldAuthority: LDR_MINT, withheldAmount: 0n, olderTransferFee: fee, newerTransferFee: fee }] } });
  assert.throws(() => checkMintForRail({ owner: TOKEN_2022_PROGRAM_ADDRESS, data: withFee }), /TransferFeeConfig/);
  assert.throws(() => checkMintForRail(ldrAccount, { decimals: 9 }), /6 decimals, expected 9/);
  assert.throws(() => checkMintForRail({ ...ldrAccount, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }), /not Token-2022/);
  assert.throws(() => checkMintForRail(null), /not found/);
});

test('the mainnet buyer never trades: it throws the exact order and the account it must end in', async () => {
  const vault = '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu';
  const into = await rewardAccountFor(vault, 'b-001');
  const buyer = jupiterSwapBuyer({ vault, mint: LDR_MINT });
  await assert.rejects(buyer.buy({ amount: 1_234_567_890n, into, bountyId: 'b-001' }), (e) => {
    assert.match(e.message, /1234\.567890 \$LDR \(1234567890 raw units\)/);
    assert.ok(e.message.includes(into) && e.message.includes(vault) && e.message.includes(LDR_MINT));
    assert.match(e.message, /tx open b-001/);
    assert.deepEqual(e.manualOrder, { amount: '1234567890', into, mint: LDR_MINT, hours: '12 to 24' });
    return true;
  });
});

test('a b-rehearsal verdict signs, verifies and has its own memo', async () => {
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const v = await signVerdict({ bounty: 'b-rehearsal', proofSha256: 'a'.repeat(64), proofUrl: 'https://p.test/x', payTo: LDR_MINT, mint: LDR_MINT, network: MAINNET, amount: '1000000', decimals: 6, commit: 'b'.repeat(40), checkedAt: '2026-12-11T00:00:00Z', pushedAt: '2026-12-11T00:00:00Z', accountCreatedAt: '2000-01-01T00:00:00Z', login: 'rehearsal', pr: 0, userId: 0 }, k.privateKey);
  assert.equal(await verifyVerdict(v, pub), true);
  await assert.rejects(signVerdict({ ...v, bounty: 'b-001' }, k.privateKey), /pr/, 'pr 0 and userId 0 only for the rehearsal');
  assert.equal(requirementsFor(v, LDR_MINT).extra.memo, `ldr:b-rehearsal:${'a'.repeat(64)}`);
  await assert.rejects(signVerdict({ ...v, bounty: 'b-rehearsal2' }, k.privateKey), /bounty/);
});

// A payout-shaped transaction (compute limit, price, TransferChecked by the payout key, memo) with a chosen limit.
async function payment(limit, { withLimit = true } = {}) {
  const [sponsor, payout, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const source = await rewardAccountFor(sponsor.address, 'b-001');
  const ixs = [
    ...computeBudgetInstructions(0, { computeUnitLimit: limit, computeUnitPriceMicroLamports: 1 }).slice(withLimit ? 0 : 1),
    getTransferCheckedInstruction({ source, mint: LDR_MINT, destination: await ataFor(solver.address, LDR_MINT), authority: payout, amount: 1n, decimals: 6 }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    { programAddress: MEMO_PROGRAM_ADDRESS, accounts: [], data: new TextEncoder().encode('ldr:b-001:x') },
  ];
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsor.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(ixs, m));
  const tx = getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(msg));
  const req = { scheme: 'exact', network: MAINNET, amount: '1', asset: LDR_MINT, payTo: solver.address, maxTimeoutSeconds: 60, extra: { feePayer: sponsor.address, memo: 'ldr:b-001:x' } };
  return { sponsor, payout, tx, req, p: { x402Version: 2, accepted: req, payload: { transaction: tx } } };
}

test('facilitator policy: the sponsor pays for at most 60,000 compute units, and only with a limit set', async () => {
  assert.equal(MAX_SPONSORED_COMPUTE_UNITS, COMPUTE_UNIT_LIMIT, 'the agent limit and the sponsor limit agree');
  const verified = [];
  for (const [limit, opts, want] of [[60_001, {}, 'compute_limit_outside_fund_policy'], [400_000, {}, 'compute_limit_outside_fund_policy'], [60_000, { withLimit: false }, 'compute_limit_outside_fund_policy']]) {
    const { sponsor, payout, tx, req, p } = await payment(limit, opts);
    assert.equal(computeUnitLimitOf(tx), opts.withLimit === false ? null : limit);
    const signer = { getAddresses: () => [sponsor.address] };
    const f = createFacilitator(signer, [MAINNET], { asset: LDR_MINT, payer: payout.address, vault: sponsor.address });
    // the official verify is never reached for these: the policy refuses first
    const r = await f.verify(p, req);
    assert.deepEqual(r, { isValid: false, invalidReason: want, payer: '' }, String(limit));
    const s = await f.settle(p, req);
    assert.equal(s.success, false);
    assert.equal(s.errorReason, want);
    verified.push(limit);
  }
  assert.equal(verified.length, 3);
  const ok = await payment(60_000);
  assert.equal(computeUnitLimitOf(ok.tx), 60_000);
});

test('worker facilitator: off until configured, refuses a sponsor key that is not X402_FEE_PAYER, serves /supported on mainnet', async () => {
  const sponsorSeed = crypto.getRandomValues(new Uint8Array(32));
  const { createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder: enc } = await import('@solana/kit');
  const sponsor = await createKeyPairSignerFromPrivateKeyBytes(sponsorSeed);
  const secret = JSON.stringify([...sponsorSeed, ...enc().encode(sponsor.address)]);
  const payout = await generateKeyPairSigner();
  const env = { X402_NETWORK: MAINNET, X402_MAINNET: 'enabled', X402_FEE_PAYER: sponsor.address, X402_PAYOUT_PUBKEY: payout.address, X402_SPONSOR_KEY: secret };
  const req = (path, init) => new Request(`https://lean.directory/x402/facilitator${path}`, init);
  assert.equal((await handleWorkerFacilitator(req('/supported'), {})).status, 404);
  assert.equal((await handleWorkerFacilitator(req('/supported'), { ...env, X402_SPONSOR_KEY: undefined })).status, 404);
  const wrong = await handleWorkerFacilitator(req('/supported'), { ...env, X402_FEE_PAYER: payout.address });
  assert.equal(wrong.status, 503);
  assert.doesNotMatch(await wrong.text(), /\d+,\d+,\d+/, 'never echoes key bytes');
  assert.equal((await handleWorkerFacilitator(req('/supported'), { ...env, X402_SPONSOR_KEY: '[1,2,3]' })).status, 503);
  assert.equal((await handleWorkerFacilitator(req('/supported'), { ...env, X402_NETWORK: 'solana:other' })).status, 503);
  assert.equal((await handleWorkerFacilitator(req('/supported'), { ...env, X402_NETWORK: DEVNET })).status, 503, 'devnet needs X402_ASSET');
  const sup = await handleWorkerFacilitator(req('/supported'), env);
  assert.equal(sup.status, 200);
  const body = await sup.json();
  const kind = body.kinds.find((k) => k.network === MAINNET && k.scheme === 'exact' && k.x402Version === 2);
  assert.equal(kind.extra.feePayer, sponsor.address);
  // a payment above the compute policy is refused through the HTTP route as well, before any RPC call
  const { p, req: r } = await payment(70_000);
  const settle = await handleWorkerFacilitator(req('/settle', { method: 'POST', body: JSON.stringify({ paymentPayload: p, paymentRequirements: { ...r } }) }), env);
  assert.equal((await settle.json()).errorReason, 'compute_limit_outside_fund_policy');
  // the policy asset on mainnet is always $LDR: a payment in another mint is outside the policy
  const other = await handleWorkerFacilitator(req('/verify', { method: 'POST', body: JSON.stringify({ paymentPayload: p, paymentRequirements: { ...r, asset: payout.address } }) }), { ...env, X402_ASSET: payout.address });
  assert.equal((await other.json()).invalidReason, 'outside_fund_policy');
});

test('lean.directory Worker: /x402/facilitator is routed, and the proof route calls its own-origin facilitator in-process', async () => {
  const { default: worker } = await import('../../../apps/workbench/src/worker.mjs');
  const { createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder: enc } = await import('@solana/kit');
  const { sha256Hex, encodeHeader, decodeHeader, proofPath } = await import('../src/order.mjs');
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const sponsor = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const { p, payout } = await payment(70_000);
  const proof = new TextEncoder().encode('theorem t : True := trivial\n');
  const sha = await sha256Hex(proof);
  const v = await signVerdict({ bounty: 'b-001', proofSha256: sha, proofUrl: 'https://p.test/Proof.lean', payTo: p.accepted.payTo, mint: LDR_MINT, network: MAINNET, amount: '1', decimals: 6, commit: 'b'.repeat(40), checkedAt: '2026-12-11T00:00:00Z', pushedAt: '2026-12-11T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 7, userId: 4242 }, k.privateKey);
  const env = {
    X402_NETWORK: MAINNET, X402_MAINNET: 'enabled', X402_FEE_PAYER: sponsor.address, X402_PAYOUT_PUBKEY: payout.address, X402_SPONSOR_KEY: JSON.stringify([...seed, ...enc().encode(sponsor.address)]),
    X402_VERDICTS_URL: 'https://v.test/v.json', X402_CHECKER_PUBKEY: Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64'), X402_FACILITATOR_URL: 'https://lean.directory/x402/facilitator',
  };
  const realFetch = globalThis.fetch;
  const outbound = [];
  globalThis.fetch = async (u) => { outbound.push(String(u)); return String(u) === env.X402_VERDICTS_URL ? Response.json({ verdicts: [v] }) : String(u) === v.proofUrl ? new Response(proof) : new Response('', { status: 404 }); };
  try {
    assert.equal((await worker.fetch(new Request('https://lean.directory/x402/facilitator/supported'), {})).status, 404);
    assert.equal((await worker.fetch(new Request('https://lean.directory/x402/facilitator/supported'), env)).status, 200);
    const accepted = requirementsFor(v, sponsor.address);
    const r = await worker.fetch(new Request(`https://lean.directory${proofPath('b-001', sha)}`, { headers: { 'PAYMENT-SIGNATURE': encodeHeader({ x402Version: 2, accepted, payload: p.payload }) } }), env);
    assert.equal(r.status, 402);
    assert.equal(decodeHeader(r.headers.get('payment-response')).errorReason, 'compute_limit_outside_fund_policy');
    assert.ok(!outbound.some((u) => u.includes('/x402/facilitator')), 'the facilitator was not fetched over the network');
  } finally { globalThis.fetch = realFetch; }
});
