// Fund policy rule 11 at payment time: preflight (and the agent behind it) never picks the author of the bounty's
// target repository. Fake chain and stubbed HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSigner } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { preflight, VAULT } from '../src/mainnet.mjs';
import { rewardAccountFor } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, signVerdict, sha256Hex, paymentRequiredFor, encodeHeader } from '../src/order.mjs';

const REWARD = 1_000_000_000n;
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };

async function world() {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const [payout, sponsor, solver, author] = await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()));
  accounts.set(await rewardAccountFor(VAULT, 'b-001'), { owner: TOKEN_2022_PROGRAM_ADDRESS, data: getTokenEncoder().encode({ mint: LDR_MINT, owner: VAULT, amount: REWARD, delegate: { __option: 'Some', value: payout.address }, state: 1, isNative: none, delegatedAmount: REWARD, closeAuthority: none, extensions: none }) });
  const chain = { async getAccount(a) { return accounts.get(a) ?? null; }, async getBalance(a) { return a === sponsor.address ? 50_000_000n : 0n; } };
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = new TextEncoder().encode('theorem r : True := trivial\n');
  const base = { bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://raw.test/Proof.lean', mint: LDR_MINT, network: MAINNET, amount: String(REWARD), decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z' };
  const byAuthor = await signVerdict({ ...base, payTo: author.address, pushedAt: '2026-12-12T00:00:00Z', login: 'augustesirois', pr: 5, userId: 11 }, k.privateKey);
  const bySolver = await signVerdict({ ...base, payTo: solver.address, pushedAt: '2026-12-12T01:00:00Z', login: 'solver', pr: 7, userId: 4242 }, k.privateKey);
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey,
    verdictsUrl: 'https://v.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(REWARD), perMonth: String(3n * REWARD) },
    state: 'Z:/nonexistent/agent-state.json', bounties: [{ id: 'b-001', status: 'open', reward_ldr: '1000', repo: 'https://github.com/augustesirois/token-swap-lean' }], rehearsal: null,
  };
  const fetchImpl = (verdicts) => async (u) => {
    if (u === s.verdictsUrl) return Response.json({ verdicts });
    if (u === `${s.facilitatorUrl}/supported`) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: MAINNET, extra: { feePayer: sponsor.address } }] });
    if (u === base.proofUrl) return new Response(proof);
    const v = verdicts.find((x) => u.endsWith(`/${x.pr}`));
    if (v) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encodeHeader(paymentRequiredFor(v, sponsor.address, u)) } });
    return new Response('', { status: 404 });
  };
  return { chain, s, byAuthor, bySolver, fetchImpl, solver };
}
const run = (w, verdicts) => preflight({ chain: w.chain, fetchImpl: w.fetchImpl(verdicts), s: w.s, bounty: 'b-001', github: () => [] });

test('rule 11: preflight refuses a verdict whose solver is the target repository author', async () => {
  const w = await world();
  const pf = await run(w, [w.byAuthor]);
  assert.match(pf.checks.find((c) => c.name === 'verdict').detail, /author/);
});

test('rule 11: with the author earliest, preflight picks the next eligible verdict', async () => {
  const w = await world();
  const pf = await run(w, [w.byAuthor, w.bySolver]);
  assert.deepEqual(pf.checks.filter((c) => !c.ok).map((c) => c.name), []);
  assert.equal(pf.verdict.payTo, w.solver.address);
});
