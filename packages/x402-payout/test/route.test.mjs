// The Worker route and the signed verdict, without a chain (runs on Windows too).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';
import { DEVNET, MAINNET, signVerdict, verifyVerdict, sha256Hex, decodeHeader, encodeHeader, requirementsFor, paymentRequiredFor } from '../src/order.mjs';

const ADDR = '11111111111111111111111111111112';
const MINT = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const FEE = 'Vote111111111111111111111111111111111111111';

async function setup({ proofText = 'theorem t : True := trivial\n', served = proofText, settle = { success: true, transaction: 'sig', network: DEVNET, payer: ADDR } } = {}) {
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const sha = await sha256Hex(new TextEncoder().encode(proofText));
  const v = await signVerdict({ bounty: 'b-001', proofSha256: sha, proofUrl: 'https://p.test/Proof.lean', payTo: ADDR, mint: MINT, network: DEVNET, amount: '5000000', decimals: 6, commit: 'b'.repeat(40), checkedAt: '2026-12-10T00:00:00Z', pushedAt: '2026-12-09T23:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'solver', pr: 7, userId: 4242 }, k.privateKey);
  const calls = [];
  const env = { X402_VERDICTS_URL: 'https://v.test/v.json', X402_CHECKER_PUBKEY: pub, X402_FACILITATOR_URL: 'https://f.test/', X402_FEE_PAYER: FEE, X402_NETWORK: DEVNET };
  const fetchImpl = async (u, init) => {
    calls.push(u);
    if (u === env.X402_VERDICTS_URL) return Response.json({ verdicts: [v] });
    if (u === v.proofUrl) return new Response(served);
    if (u === 'https://f.test/settle') return Response.json(settle);
    return new Response('', { status: 404 });
  };
  const get = (path, headers = {}, e = env) => handleX402Proof(new Request(`https://lean.directory${path}`, { headers }), e, { fetchImpl });
  return { v, k, pub, sha, env, get, calls, path: `/x402/proofs/b-001/${sha}` };
}

test('verdict: signature binds every field; another key or an edited field fails', async () => {
  const s = await setup();
  assert.equal(await verifyVerdict(s.v, s.pub), true);
  for (const [f, val] of [['userId', 4243], ['login', 'other'], ['pr', 8], ['accountCreatedAt', '2026-12-01T00:00:00Z'], ['amount', '5000001'], ['payTo', FEE], ['mint', ADDR], ['network', MAINNET], ['bounty', 'b-002'], ['proofUrl', 'https://evil.test/x']]) {
    assert.equal(await verifyVerdict({ ...s.v, [f]: val }, s.pub), false, f);
  }
  const other = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  assert.equal(await verifyVerdict(s.v, Buffer.from(await crypto.subtle.exportKey('raw', other.publicKey)).toString('base64')), false);
  await assert.rejects(signVerdict({ ...s.v, amount: '0' }, s.k.privateKey), /amount/);
  await assert.rejects(signVerdict({ ...s.v, amount: '1.5' }, s.k.privateKey), /amount/);
});

test('route: off until configured, GET only, unknown hash 404', async () => {
  const s = await setup();
  assert.equal((await s.get(s.path, {}, {})).status, 404);
  assert.equal((await handleX402Proof(new Request(`https://lean.directory${s.path}`, { method: 'POST' }), s.env)).status, 404);
  assert.equal((await s.get(`/x402/proofs/b-001/${'0'.repeat(64)}`)).status, 404);
  assert.equal((await s.get(s.path, {}, { ...s.env, X402_NETWORK: MAINNET })).status, 404, 'a devnet verdict is never served as mainnet');
});

test('route: 402 carries the x402 v2 exact requirements from the verdict', async () => {
  const s = await setup();
  const r = await s.get(s.path);
  assert.equal(r.status, 402);
  const pr = decodeHeader(r.headers.get('payment-required'));
  assert.deepEqual(pr, await r.json());
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.resource.url, `https://lean.directory${s.path}`);
  assert.deepEqual(pr.accepts, [{ scheme: 'exact', network: DEVNET, amount: '5000000', asset: MINT, payTo: ADDR, maxTimeoutSeconds: 60, extra: { feePayer: FEE, memo: `ldr:b-001:${s.sha}` } }]);
});

test('402 description: a bounty offers its Lean proof; b-rehearsal says it is a self-test with a stand-in hash, not a proof', () => {
  // Catches: public audit P1-3 (12 Dec 2026): the rehearsal's 402 called the LICENSE file "Lean proof for bounty b-rehearsal".
  const h = '077d2116cc8bf4f717e2bcf0ab2c075bd4abfa27bfbbb34d2c66312e65f1b98e';
  assert.equal(paymentRequiredFor({ bounty: 'b-001', proofSha256: h, payTo: ADDR, mint: MINT, network: MAINNET, amount: '1' }, FEE, 'u').resource.description, `Lean proof for bounty b-001 (sha256 ${h})`);
  const d = paymentRequiredFor({ bounty: 'b-rehearsal', proofSha256: h, payTo: ADDR, mint: MINT, network: MAINNET, amount: '1' }, FEE, 'u').resource.description;
  assert.match(d, /operational self-test of the payout rail, not a bounty/);
  assert.match(d, /stand-in, not a Lean proof/);
  assert.ok(d.includes(h));
});

test('route: proof bytes must hash to the passed sha256', async () => {
  const s = await setup({ served: 'something else' });
  assert.equal((await s.get(s.path)).status, 502);
});

test('route: a payment for other requirements never reaches the facilitator; a settled one returns the proof', async () => {
  const s = await setup();
  const req = requirementsFor(s.v, FEE);
  const bad = encodeHeader({ x402Version: 2, accepted: { ...req, amount: '1' }, payload: { transaction: 'AA==' } });
  const r = await s.get(s.path, { 'PAYMENT-SIGNATURE': bad });
  assert.equal(r.status, 402);
  assert.equal((await r.json()).error, 'payment_does_not_match_requirements');
  assert.ok(!s.calls.includes('https://f.test/settle'));
  const ok = await s.get(s.path, { 'PAYMENT-SIGNATURE': encodeHeader({ x402Version: 2, accepted: req, payload: { transaction: 'AA==' } }) });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'theorem t : True := trivial\n');
  assert.equal(decodeHeader(ok.headers.get('payment-response')).transaction, 'sig');
});

test('route: a failed settlement answers 402 with the facilitator reason and no proof', async () => {
  const s = await setup({ settle: { success: false, errorReason: 'invalid_exact_svm_payload_amount_mismatch', transaction: '' } });
  const r = await s.get(s.path, { 'PAYMENT-SIGNATURE': encodeHeader({ x402Version: 2, accepted: requirementsFor(s.v, FEE), payload: { transaction: 'AA==' } }) });
  assert.equal(r.status, 402);
  assert.equal((await r.json()).error, 'invalid_exact_svm_payload_amount_mismatch');
});

test('fileState: withLock serialises callers and waits for a lock file held by another process', async () => {
  const { fileState } = await import('../src/agent.mjs');
  const { mkdtempSync, writeFileSync, rmSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'x402-state-'));
  const path = join(dir, 'state.json');
  const st = fileState(path);
  const order = [];
  writeFileSync(`${path}.lock`, 'other process');
  setTimeout(() => rmSync(`${path}.lock`), 250);
  const job = (n) => st.withLock(async () => { order.push(`in${n}`); await new Promise((r) => setTimeout(r, 20)); order.push(`out${n}`); });
  await Promise.all([job(1), job(2)]);
  assert.deepEqual(order, ['in1', 'out1', 'in2', 'out2']);
  assert.equal(existsSync(`${path}.lock`), false);
  rmSync(dir, { recursive: true, force: true });
});
