// The mainnet runbook end to end on LiteSVM, through the real code of every step: tx open (the unsigned vault transaction,
// checked by the signing page's reviewer, then executed against the real $LDR mint account) -> sign-verdict.mjs
// rehearsal -> preflight -> runAgent pay (the CLI's agent path: key files, Worker route, facilitator, chain) ->
// reconcile -> tx fund-burn (with a real fill) -> tx burn; then every refusal after it. Only the fund wallet's
// signature is faked (signature checks off for its transactions); the payout and sponsor keys sign for real.
// LiteSVM has no Windows build: these tests skip there; run them in WSL or Linux.
//   node --test --test-concurrency=1 test/int-mainnet-e2e.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder, generateKeyPairSigner, lamports, createNoopSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { getTokenEncoder, getMintDecoder, getTransferCheckedInstruction, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { litesvmChain, litesvmFacilitatorSigner, decodeWire, sendIxs } from '../src/chain.mjs';
import { readTokenAccount, rewardAccountFor, burnAccountFor, ataFor, BURNED_MARK } from '../src/fund.mjs';
import { createFacilitator, facilitatorHandler, LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, sha256Hex } from '../src/order.mjs';
import { VAULT, stepInstructions, stepAmount, unsignedTx, preflight, runAgent } from '../src/mainnet.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';
import { main as signVerdictMain, keygen } from '../../../scripts/sign-verdict.mjs';
import { reviewTx } from '../../../ops/x402/sign/review.mjs';

let LiteSVM = null;
try { ({ LiteSVM } = createRequire(import.meta.url)('litesvm')); } catch {}
const opts = { skip: LiteSVM ? false : 'litesvm has no native binding here (Windows); run in WSL or Linux' };

const fixture = JSON.parse(readFileSync(new URL('fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const AMOUNT = 250_000_000n; // the rehearsal: 250 $LDR
const ORIGIN = 'https://lean.directory';
const none = { __option: 'None' };
// LiteSVM has no Jupiter or pump.fun program; the memo program stands in as the one listed swap program here.
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

async function keyFileFor(dir, name) {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed, true);
  writeFileSync(join(dir, name), JSON.stringify([...seed, ...getAddressEncoder().encode(signer.address)]));
  return signer;
}
const tokenAccount = (address, mint, owner, amount) => ({
  address, executable: false, lamports: lamports(2_074_080n), programAddress: TOKEN_2022_PROGRAM_ADDRESS, space: 165n,
  data: getTokenEncoder().encode({ mint, owner, amount, delegate: none, state: 1, isNative: none, delegatedAmount: 0n, closeAuthority: none, extensions: none }),
});

const burnAccountExists = async (w, bounty) => !!(await readTokenAccount(w.chain, await burnAccountFor(VAULT, bounty)));

async function runbook() {
  const dir = mkdtempSync(join(tmpdir(), 'x402-e2e-'));
  const svm = new LiteSVM().withSigverify(false);
  const chain = litesvmChain(svm);
  const mintData = Uint8Array.from(Buffer.from(fixture.data, 'base64'));
  svm.setAccount({ address: LDR_MINT, executable: false, lamports: lamports(10_000_000n), programAddress: TOKEN_2022_PROGRAM_ADDRESS, space: BigInt(mintData.length), data: mintData });
  const payout = await keyFileFor(dir, 'payout.json');
  const sponsor = await keyFileFor(dir, 'sponsor.json');
  const market = await generateKeyPairSigner();
  const solver = await generateKeyPairSigner();
  for (const a of [VAULT, sponsor.address, market.address]) svm.airdrop(a, lamports(5_000_000_000n));
  const vaultAta = await ataFor(VAULT, LDR_MINT);
  svm.setAccount(tokenAccount(vaultAta, LDR_MINT, VAULT, AMOUNT)); // the reward, bought earlier
  const marketAta = await ataFor(market.address, LDR_MINT);
  svm.setAccount(tokenAccount(marketAta, LDR_MINT, market.address, 10n * AMOUNT));

  // The fund wallet signs in Phantom; here its signature is a placeholder and signature checks are off.
  const vaultSend = async (instructions) => {
    const { base64 } = unsignedTx(VAULT, instructions, await chain.blockhash());
    const tx = decodeWire(base64);
    return { base64, sig: await chain.send({ ...tx, signatures: { ...tx.signatures, [VAULT]: crypto.getRandomValues(new Uint8Array(64)) } }) };
  };
  const spends = join(dir, 'fund-spends.json'); // the public ledger the fills are recorded in
  writeFileSync(spends, JSON.stringify({ entries: [] }));
  // The burn steps take what was paid, as the CLI and the page do; `amount` builds straight from the builder instead.
  const step = async (name, bounty, bought = [], amount = null) => {
    amount ??= name === 'open' ? AMOUNT : await stepAmount(chain, s, name, bounty);
    const r = await stepInstructions(chain, { step: name, bounty, payout: payout.address, amount, bought, spends, swapPrograms: [MEMO] });
    if (r.done) return { done: true };
    const { base64, sig } = await vaultSend(r.instructions);
    const review = reviewTx(base64, { step: name, bounty, wallet: VAULT, vault: VAULT, mint: LDR_MINT, payout: payout.address, amount: AMOUNT, rewardAccount: await rewardAccountFor(VAULT, bounty), burnAccount: await burnAccountFor(VAULT, bounty), vaultAta });
    return { done: false, sig, problems: review.problems };
  };

  // The checker key, the rehearsal record and the real sign-verdict CLI.
  const checkerFile = join(dir, 'checker.key');
  const checkerPubkey = await keygen(checkerFile);
  const proof = new TextEncoder().encode('MIT License\n');
  const proofUrl = 'https://raw.githubusercontent.com/kaylum54/lean-directory/c9c1ec5cfde2fbe2616e056b944106e34d95c5a7/LICENSE';
  const record = { rehearsal: true, verdict: {
    amount: String(AMOUNT), bounty: 'b-rehearsal', checkedAt: '2026-12-11T10:00:00Z', commit: 'c9c1ec5cfde2fbe2616e056b944106e34d95c5a7', decimals: 6, mint: LDR_MINT,
    network: MAINNET, payTo: solver.address, proofSha256: await sha256Hex(proof), proofUrl, pushedAt: '2026-12-11T10:00:00Z',
    accountCreatedAt: '2000-01-01T00:00:00Z', login: 'rehearsal', pr: 0, userId: 0 } };
  writeFileSync(join(dir, 'record.json'), JSON.stringify(record));
  const verdictsFile = join(dir, 'bounty-verdicts.json');

  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: ORIGIN, sponsor: sponsor.address, payout: payout.address, checkerPubkey,
    verdictsUrl: 'https://verdicts.test/bounty-verdicts.json', facilitatorUrl: `${ORIGIN}/x402/facilitator`,
    caps: { perBounty: String(AMOUNT), perMonth: String(10n * AMOUNT) }, mainnetEnabled: true, state: join(dir, 'agent-state.json'),
    bounties: [{ id: 'b-001', reward_ldr: null, status: 'open' }], rehearsal: record, localVerdicts: null, spends,
  };
  const facHttp = facilitatorHandler(createFacilitator(litesvmFacilitatorSigner(svm, sponsor), [MAINNET], { asset: LDR_MINT, payer: payout.address, vault: VAULT }));
  const env = { X402_VERDICTS_URL: s.verdictsUrl, X402_CHECKER_PUBKEY: checkerPubkey, X402_FACILITATOR_URL: s.facilitatorUrl, X402_FEE_PAYER: sponsor.address, X402_NETWORK: MAINNET, X402_MAINNET: 'enabled' };
  const served = () => JSON.parse(readFileSync(verdictsFile, 'utf8'));
  const net = async (u, init) => {
    u = String(u);
    if (u === s.verdictsUrl) return Response.json(served());
    if (u === proofUrl) return new Response(proof);
    if (u.startsWith(s.facilitatorUrl)) return facHttp(new Request(u, init));
    if (u.startsWith(`${ORIGIN}/x402/proofs/`)) return handleX402Proof(new Request(u, init), env, { fetchImpl: net });
    return new Response('not found', { status: 404 });
  };
  const withNet = async (fn) => {
    const real = globalThis.fetch; const log = console.log; const lines = [];
    globalThis.fetch = net; console.log = (...a) => lines.push(a.join(' '));
    try { return { result: await fn(), lines }; } finally { globalThis.fetch = real; console.log = log; }
  };
  const buy = async (sol = 1_000_000_000n) => {
    const { base64 } = unsignedTx(VAULT, [
      getTransferSolInstruction({ source: createNoopSigner(VAULT), destination: market.address, amount: sol }),
      getTransferCheckedInstruction({ source: marketAta, mint: LDR_MINT, destination: vaultAta, authority: createNoopSigner(market.address), amount: AMOUNT, decimals: 6 }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
      { programAddress: MEMO, accounts: [], data: new TextEncoder().encode('swap') },
    ], await chain.blockhash());
    const tx = decodeWire(base64);
    return chain.send({ ...tx, signatures: Object.fromEntries(Object.keys(tx.signatures).map((k) => [k, crypto.getRandomValues(new Uint8Array(64))])) });
  };
  const files = { 'payout-key': join(dir, 'payout.json'), 'sponsor-key': join(dir, 'sponsor.json') };
  const fail = (pf) => pf.checks.filter((c) => !c.ok).map((c) => c.name);
  return { dir, svm, chain, s, env, step, vaultSend, buy, net, withNet, files, fail, solver, sponsor, payout, market, marketAta, vaultAta, verdictsFile, checkerFile, record };
}

// Bugs caught: any join of the runbook built separately (builder vs Token-2022 on the real mint, signing page vs builder,
// sign-verdict vs agent, preflight vs agent, CLI key files vs settings) that passes alone and breaks together.
test('runbook: tx open -> sign-verdict -> preflight -> pay -> reconcile -> fund-burn -> burn, once, with exact amounts', opts, async () => {
  const w = await runbook();
  try {
    const ra = await rewardAccountFor(VAULT, 'b-rehearsal');
    // Before anything: preflight names what is missing.
    let pf = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal', verdicts: [] }))).result;
    assert.deepEqual(w.fail(pf), ['reward_account', 'verdict', 'candidates', 'pay_to', 'proof_bytes', 'worker_402']);

    // 1. tx open: what the signing page passes is what executes.
    const open = await w.step('open', 'b-rehearsal');
    assert.deepEqual(open.problems, []);
    const r = await readTokenAccount(w.chain, ra);
    assert.deepEqual([r.amount, r.delegate, r.delegatedAmount, r.owner], [AMOUNT, w.payout.address, AMOUNT, VAULT]);
    assert.deepEqual(await w.step('open', 'b-rehearsal'), { done: true });

    // 2. sign-verdict rehearsal (the real CLI, no RPC).
    const signed = await w.withNet(() => signVerdictMain(['rehearsal', join(w.dir, 'record.json'), '--key', w.checkerFile, '--reviewed', 'rehearsal', '--verdicts', w.verdictsFile, '--no-rpc']));
    assert.equal(signed.result, 0);
    assert.ok(!signed.lines.join('\n').includes(readFileSync(w.checkerFile, 'utf8').trim()), 'the key is never printed');

    // 3. preflight passes on the served file.
    pf = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal' }))).result;
    assert.deepEqual(w.fail(pf), [], JSON.stringify(pf.checks.filter((c) => !c.ok)));

    // 4. pay through the CLI path: key files, the Worker 402, the facilitator, the chain.
    const sponsorBefore = w.svm.getBalance(w.sponsor.address);
    const paid = await w.withNet(() => runAgent('pay', w.s, w.chain, 'b-rehearsal', w.files, pf));
    const out = JSON.parse(paid.lines[0]);
    assert.equal(out.paid, String(AMOUNT));
    const paidSig = out.sig;
    assert.equal(out.proofOk, true);
    const solverAta = await readTokenAccount(w.chain, await ataFor(w.solver.address, LDR_MINT));
    assert.equal(solverAta.amount, AMOUNT);
    const after = await readTokenAccount(w.chain, ra);
    assert.deepEqual([after.amount, after.delegate, after.delegatedAmount], [0n, null, 0n], 'Token-2022 clears the spent delegate');
    const state = JSON.parse(readFileSync(w.s.state, 'utf8'));
    assert.equal(state.paid['b-rehearsal'].sig, out.sig);
    assert.equal(BigInt(state.paid['b-rehearsal'].lamports), sponsorBefore - w.svm.getBalance(w.sponsor.address), 'ledger SOL = what the sponsor actually spent (fee + solver ATA rent)');

    // 5. reconcile says paid and changes nothing.
    const rec = await w.withNet(() => runAgent('reconcile', w.s, w.chain, 'b-rehearsal', w.files, null));
    assert.deepEqual(rec.lines, ['b-rehearsal: paid']);

    // 6. the matching buy: a fill raises the vault's $LDR account, then fund-burn and burn.
    await assert.rejects(w.step('fund-burn', 'b-rehearsal'), /holds 0, needs 250000000[\s\S]*jup\.ag/, 'an empty vault names the Jupiter order');
    const gift = await sendIxs(w.chain, w.market, [getTransferCheckedInstruction({ source: w.marketAta, mint: LDR_MINT, destination: w.vaultAta, authority: w.market, amount: AMOUNT, decimals: 6 }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS })]);
    await assert.rejects(w.step('fund-burn', 'b-rehearsal'), /matching buy comes first/, 'vault $LDR alone is not a buy (rule 5)');
    await assert.rejects(w.step('fund-burn', 'b-rehearsal', [paidSig]), /is not a buy of \$LDR by the fund wallet/, 'the payout itself is not a buy');
    await assert.rejects(w.step('fund-burn', 'b-rehearsal', [gift]), /is not a buy of \$LDR by the fund wallet.*SOL out 0,.*swap program no/, '$LDR sent in is not a buy (FC07)');
    const fill = await w.buy();
    const fb = await w.step('fund-burn', 'b-rehearsal', [fill]);
    assert.deepEqual(fb.problems, []);
    const supplyBefore = getMintDecoder().decode(w.svm.getAccount(LDR_MINT).data).supply;
    const burn = await w.step('burn', 'b-rehearsal');
    assert.deepEqual(burn.problems, []);
    const ba = await readTokenAccount(w.chain, await burnAccountFor(VAULT, 'b-rehearsal'));
    assert.deepEqual([ba.amount, ba.closeAuthority], [0n, BURNED_MARK]);
    assert.equal(supplyBefore - getMintDecoder().decode(w.svm.getAccount(LDR_MINT).data).supply, AMOUNT, 'supply fell by the payout');
    assert.deepEqual(await w.step('burn', 'b-rehearsal'), { done: true });
    assert.deepEqual(await w.step('fund-burn', 'b-rehearsal', [fill]), { done: true });
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Bug caught: after a payout, some step of the runbook still lets the same bounty be paid or re-armed.
test('after the payout: tx open, preflight, pay and a second pay with the old preflight all refuse', opts, async () => {
  const w = await runbook();
  try {
    await w.step('open', 'b-rehearsal');
    await w.withNet(() => signVerdictMain(['rehearsal', join(w.dir, 'record.json'), '--key', w.checkerFile, '--reviewed', 'rehearsal', '--verdicts', w.verdictsFile, '--no-rpc']));
    const pf = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal' }))).result;
    await w.withNet(() => runAgent('pay', w.s, w.chain, 'b-rehearsal', w.files, pf));
    const solverAta = await ataFor(w.solver.address, LDR_MINT);

    await assert.rejects(w.step('open', 'b-rehearsal'), /was spent/);
    const again = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal' }))).result;
    assert.ok(w.fail(again).includes('reward_account') && w.fail(again).includes('agent_state'), JSON.stringify(w.fail(again)));
    await assert.rejects(w.withNet(() => runAgent('pay', w.s, w.chain, 'b-rehearsal', w.files, pf)), /already paid/);
    // The state file lost: preflight still refuses from the chain (F07), and the chain refuses the transfer.
    rmSync(w.s.state);
    const lost = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal' }))).result;
    assert.ok(w.fail(lost).includes('agent_state'));
    await assert.rejects(w.withNet(() => runAgent('pay', w.s, w.chain, 'b-rehearsal', w.files, pf)), /allowance spent/);
    assert.equal((await readTokenAccount(w.chain, solverAta)).amount, AMOUNT, 'paid exactly once');
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Bug caught: a runbook switch or setting that does not actually stop a payout before money moves.
test('before the payout: switch off, wrong key files, over the cap, unreleased verdict, Worker off: each refuses and nothing moves', opts, async () => {
  const w = await runbook();
  try {
    await w.step('open', 'b-rehearsal');
    await w.withNet(() => signVerdictMain(['rehearsal', join(w.dir, 'record.json'), '--key', w.checkerFile, '--reviewed', 'rehearsal', '--verdicts', w.verdictsFile, '--no-rpc']));
    const pf = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal' }))).result;
    assert.deepEqual(w.fail(pf), []);
    await assert.rejects(w.withNet(() => runAgent('pay', { ...w.s, mainnetEnabled: false }, w.chain, 'b-rehearsal', w.files, pf)), /payouts are off/);
    await assert.rejects(w.withNet(() => runAgent('pay', w.s, w.chain, 'b-rehearsal', { 'payout-key': w.files['sponsor-key'], 'sponsor-key': w.files['sponsor-key'] }, pf)), /--payout-key is .* not X402_PAYOUT_PUBKEY/);
    const capped = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: { ...w.s, caps: { ...w.s.caps, perBounty: String(AMOUNT - 1n) } }, bounty: 'b-rehearsal' }))).result;
    assert.ok(w.fail(capped).includes('reward'));
    const served = JSON.parse(readFileSync(w.verdictsFile, 'utf8')).verdicts;
    const unreleased = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: { ...w.s, localVerdicts: served }, bounty: 'b-rehearsal', verdicts: [] }))).result;
    assert.ok(w.fail(unreleased).includes('verdict'));
    delete w.env.X402_MAINNET; // Kay has not switched the Worker on
    const off = (await w.withNet(() => preflight({ chain: w.chain, fetchImpl: w.net, s: w.s, bounty: 'b-rehearsal' }))).result;
    assert.ok(w.fail(off).includes('worker_402'));
    await assert.rejects(w.withNet(() => runAgent('pay', w.s, w.chain, 'b-rehearsal', w.files, pf)), /expected 402, got 404/);
    const r = await readTokenAccount(w.chain, await rewardAccountFor(VAULT, 'b-rehearsal'));
    assert.deepEqual([r.amount, r.delegatedAmount], [AMOUNT, AMOUNT], 'nothing moved');
    assert.equal(existsSync(w.s.state), false, 'no payout was ever recorded');
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Bug caught (x402-rail finding 1): rule 5 says each payout is matched by its own buy, but `tx fund-burn --bought <sig>`
// only checked that the named fills raised the vault's $LDR account; it never recorded which fills were used. One fill
// could be named for two bounties' burns, so the second burn was funded from $LDR the vault already held.
test('a fill already used for one bounty\'s burn is refused for another bounty\'s burn', opts, async () => {
  const w = await runbook();
  try {
    const fill = await w.buy();
    await assert.rejects(w.step('fund-burn', 'b-rehearsal', [fill]), /no confirmed payout/, 'no burn before the payout (astra-runbook F1)');
    // The builder itself, as if both were paid: the vault holds enough $LDR for two burns, but one buy.
    assert.deepEqual((await w.step('fund-burn', 'b-rehearsal', [fill], AMOUNT)).problems, []);
    await assert.rejects(w.step('fund-burn', 'b-001', [fill], AMOUNT), /already used: registry\/fund-spends.json records it as buy for b-rehearsal/);
    const { entries } = JSON.parse(readFileSync(w.s.spends, 'utf8'));
    assert.deepEqual(entries.map((e) => [e.sig, e.kind, e.bounty]), [[fill, 'buy', 'b-rehearsal']], 'recorded before signing, once');
    assert.equal(await burnAccountExists(w, 'b-001'), false, 'nothing built for the second bounty');
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});
