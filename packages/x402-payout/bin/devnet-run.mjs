#!/usr/bin/env node
// One real devnet run of the payout rail. DEVNET ONLY: the RPC URL is fixed and every check pins the devnet CAIP-2 id.
//   node bin/devnet-run.mjs keys [dir]   create fresh keys (prints public keys only)
//   node bin/devnet-run.mjs run  [dir]   open a bounty, pass a proof, pay over x402, burn, tamper checks; writes devnet/run.json
// Secret keys stay in <dir> (default ~/x402-devnet, mode 600) and are never printed.
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder } from '@solana/kit';
import { rpcChain } from '../src/chain.mjs';
import { checkMintForRail, createStandInMint, openBounty, ensureRecipientAta, devnetMintBuyer, buyForBurn, burnBought, readTokenAccount, ataFor, ledgerRow, spendEntry } from '../src/fund.mjs';
import { workerFacilitator, handleWorkerFacilitator } from '../src/facilitator.mjs';
import { createPayoutAgent, fileState, buildPayment } from '../src/agent.mjs';
import { DEVNET, signVerdict, sha256Hex, proofPath, requirementsFor, encodeHeader, decodeHeader, memoFor } from '../src/order.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';

const RPC = 'https://api.devnet.solana.com';
const [mode = 'run', dirArg] = process.argv.slice(2);
const DIR = dirArg ?? join(homedir(), 'x402-devnet');
const ROLES = ['vault', 'sponsor', 'payout', 'solver'];
const BOUNTY = process.env.BOUNTY ?? 'b-901'; // devnet test bounty ids (b-9xx), outside the real b-0xx range
const REWARD = 1_000_000_000n; // 1,000 stand-in tokens at 6 decimals (devnet test value)
const OUT = fileURLToPath(new URL(`../devnet/run-${BOUNTY}.json`, import.meta.url));
const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

async function loadOrCreate(role) {
  const f = join(DIR, `${role}.json`);
  if (!existsSync(f)) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const s = await createKeyPairSignerFromPrivateKeyBytes(seed);
    writeFileSync(f, JSON.stringify([...seed, ...getAddressEncoder().encode(s.address)]), { mode: 0o600 });
    chmodSync(f, 0o600);
  }
  return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(f, 'utf8'))));
}
async function checkerKey() {
  const f = join(DIR, 'checker.pkcs8');
  if (!existsSync(f)) {
    const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    writeFileSync(f, Buffer.from(await crypto.subtle.exportKey('pkcs8', k.privateKey)).toString('base64'), { mode: 0o600 });
    writeFileSync(join(DIR, 'checker.pub'), Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64'));
  }
  return {
    privateKey: await crypto.subtle.importKey('pkcs8', Buffer.from(readFileSync(f, 'utf8'), 'base64'), 'Ed25519', false, ['sign']),
    pub: readFileSync(join(DIR, 'checker.pub'), 'utf8').trim(),
  };
}

mkdirSync(DIR, { recursive: true, mode: 0o700 });
const keys = Object.fromEntries(await Promise.all(ROLES.map(async (r) => [r, await loadOrCreate(r)])));
const checker = await checkerKey();
if (mode === 'keys') {
  for (const r of ROLES) console.log(`${r} ${keys[r].address}`);
  console.log(`checker-pubkey ${checker.pub}`);
  process.exit(0);
}

const chain = rpcChain(RPC);
const genesis = await chain.rpc.getGenesisHash().send();
if (`solana:${genesis.slice(0, 32)}` !== DEVNET) throw new Error(`RPC is not devnet (genesis ${genesis})`);
for (const r of ['vault', 'sponsor']) {
  const { value } = await chain.rpc.getBalance(keys[r].address).send();
  if (value < 50_000_000n) throw new Error(`${r} ${keys[r].address} needs devnet SOL (has ${value} lamports)`);
}

const runPath = join(DIR, `run-state-${BOUNTY}.json`);
const run = existsSync(runPath) ? JSON.parse(readFileSync(runPath, 'utf8')) : { steps: {} };
const save = () => writeFileSync(runPath, JSON.stringify(run, null, 2));
const step = async (name, fn) => { if (!run.steps[name]) { run.steps[name] = await fn(); save(); console.log(`${name}: done`); } return run.steps[name]; };

const { vault, sponsor, payout, solver } = keys;
const { mint, sig: mintSig } = await step('mint', () => createStandInMint(chain, vault));
const buyer = devnetMintBuyer(chain, vault, mint);
const opened = await step('open', async () => {
  const o = await openBounty(chain, { vault, mint, payoutDelegate: payout.address, bountyId: BOUNTY, amount: REWARD, buyer });
  return { rewardAccount: o.rewardAccount, openSig: o.openSig, buySig: o.buySig, time: new Date().toISOString() };
});

// The passing proof and the checker's signed verdict (in production the checker workflow writes the verdict file).
const proof = new TextEncoder().encode(`-- devnet test proof for ${BOUNTY}\ntheorem devnet_${BOUNTY.replace('-', '_')} : 1 + 1 = 2 := rfl\n`);
const proofSha256 = await sha256Hex(proof);
const commit = process.env.PROOF_COMMIT ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); // the commit the checker passed
const verdict = await signVerdict({
  bounty: BOUNTY, proofSha256, proofUrl: `https://proofs.devnet.invalid/${BOUNTY}/Proof.lean`, payTo: solver.address, mint, network: DEVNET,
  amount: String(REWARD), decimals: 6, commit, checkedAt: '2026-12-10T00:00:00Z', pushedAt: '2026-12-09T23:00:00Z', // devnet test times
  accountCreatedAt: '2025-01-01T00:00:00Z', login: 'devnet-solver', pr: 1, userId: 1, // a test solver
}, checker.privateKey);
// A second, later-pushed passing proof for the same bounty, to a different address: rule 3 says it must not be paid.
const lateProof = new TextEncoder().encode(`-- a later devnet proof for ${BOUNTY}
`);
const late = await signVerdict({ ...verdict, proofSha256: await sha256Hex(lateProof), proofUrl: `https://proofs.devnet.invalid/${BOUNTY}/late/Proof.lean`, payTo: payout.address, pushedAt: '2026-12-10T01:00:00Z', login: 'devnet-late', pr: 2, userId: 2 }, checker.privateKey);
const payoutTxt = `${solver.address}\n`;

// The rail checks the mint before using it (mainnet: the real $LDR; here the stand-in).
const mintCheck = checkMintForRail(await chain.getAccount(mint));
// The fund's facilitator exactly as the lean.directory Worker runs it (/x402/facilitator, sponsor key as the secret
// X402_SPONSOR_KEY), with the official @x402/svm exact scheme over devnet RPC. The key stays in this process's memory.
const facEnv = { X402_NETWORK: DEVNET, X402_FEE_PAYER: sponsor.address, X402_PAYOUT_PUBKEY: payout.address, X402_ASSET: mint, X402_VAULT: vault.address, X402_SPONSOR_KEY: readFileSync(join(DIR, 'sponsor.json'), 'utf8'), SOLANA_RPC_URL: RPC };
const facilitator = await workerFacilitator(facEnv);
const facHttp = (request) => handleWorkerFacilitator(request, facEnv);
const env = { X402_VERDICTS_URL: 'https://verdicts.devnet.invalid/v.json', X402_CHECKER_PUBKEY: checker.pub, X402_FACILITATOR_URL: 'https://lean.directory/x402/facilitator', X402_FEE_PAYER: sponsor.address, X402_NETWORK: DEVNET };
const upstream = async (u, init) => {
  if (u === env.X402_VERDICTS_URL) return Response.json({ version: 1, verdicts: [verdict, late] });
  if (u === verdict.proofUrl) return new Response(proof);
  if (u === late.proofUrl) return new Response(lateProof);
  if (u.startsWith(env.X402_FACILITATOR_URL)) return facHttp(new Request(u, init));
  return new Response('not found', { status: 404 });
};
let lastPayment = null;
const worker = (u, init) => { if (init?.headers?.['PAYMENT-SIGNATURE']) lastPayment = init.headers['PAYMENT-SIGNATURE']; return handleX402Proof(new Request(u, init), env, { fetchImpl: upstream }); };
const ORIGIN = 'https://lean.directory';
const url = `${ORIGIN}${proofPath(BOUNTY, proofSha256)}`;
const agentCfg = {
  chain, payout, network: DEVNET, origin: ORIGIN, loadVerdicts: async () => [verdict, late], mint, decimals: 6, sponsor: sponsor.address, checkerPubkey: checker.pub,
  bounties: { [BOUNTY]: { amount: REWARD, rewardAccount: opened.rewardAccount } },
  caps: { perBounty: REWARD, perMonth: 5n * REWARD }, state: fileState(join(DIR, 'agent-state.json')), fetchImpl: worker,
  ensureRecipientAta: (owner) => ensureRecipientAta(chain, sponsor, owner, mint),
};
const agent = createPayoutAgent(agentCfg);
// `reconcile`: settle a payout left pending (broadcast, outcome unknown) from the chain, then re-run `run` to finish.
if (mode === 'reconcile') { console.log(`${BOUNTY}: ${await agent.reconcile(BOUNTY)}`); process.exit(0); }

const tamper = {};
const refusedWith = async (name, fn) => {
  try { await fn(); tamper[name] = 'NOT REFUSED'; } catch (e) { tamper[name] = e.refused ? `refused: ${e.refused}` : `error: ${e.message.slice(0, 160)}`; }
};
// Before paying: an unpassed hash, a wrong payTo and a wrong mint.
const fake = `https://lean.directory${proofPath(BOUNTY, 'f'.repeat(64))}`;
tamper.unpassed_hash_worker_status = (await worker(fake)).status;
await refusedWith('unpassed_hash_agent', async () => agent.pay({ url: fake, verdict: { ...verdict, proofSha256: 'f'.repeat(64) }, payoutTxt }));
await refusedWith('payto_not_payout_txt', async () => agent.pay({ url, verdict, payoutTxt: payout.address }));
await refusedWith('later_passing_proof_rule3', async () => agent.pay({ url: `${ORIGIN}${proofPath(BOUNTY, late.proofSha256)}`, verdict: late, payoutTxt: payout.address }));
await refusedWith('unpinned_origin', async () => agent.pay({ url: url.replace(ORIGIN, 'https://relay.devnet.invalid'), verdict, payoutTxt }));

const paid = await step('pay', async () => {
  const r402 = await worker(url);
  // Paid by an earlier run and recorded by reconcile (the confirmation had timed out): take the record from the state.
  const done = agentCfg.state.load().paid[BOUNTY];
  if (done?.proofSha256 === proofSha256) return { status402: r402.status, offer: decodeHeader(r402.headers.get('payment-required')), sig: done.sig, ataSig: done.ataSig, lamports: done.lamports, memo: memoFor(BOUNTY, proofSha256), proofOk: null, payment: null, reconciled: true, time: done.at };
  const offer = decodeHeader(r402.headers.get('payment-required'));
  const out = await agent.pay({ url, verdict, payoutTxt });
  return { status402: r402.status, offer, sig: out.sig, ataSig: out.ataSig, lamports: out.lamports, memo: out.memo, proofOk: out.proofOk, payment: lastPayment, time: new Date().toISOString() };
});

// After paying: second payment (agent state), second payment bypassing the agent (chain allowance), and a replay.
await refusedWith('second_payment_agent', async () => agent.pay({ url, verdict, payoutTxt }));
{
  const p = await buildPayment({ chain, payout, rewardAccount: opened.rewardAccount, requirements: requirementsFor(verdict, sponsor.address), decimals: 6, resource: { url } });
  const r = await worker(url, { headers: { 'PAYMENT-SIGNATURE': encodeHeader(p) } });
  tamper.second_payment_bypassing_agent = `${r.status} ${decodeHeader(r.headers.get('payment-required') ?? encodeHeader({})).error ?? ''}`;
}
if (paid.payment) {
  const r = await worker(url, { headers: { 'PAYMENT-SIGNATURE': paid.payment } });
  tamper.replayed_payload = `${r.status} ${decodeHeader(r.headers.get('payment-required') ?? encodeHeader({})).error ?? ''}`;
} else tamper.replayed_payload = 'not run: the payment was recorded by reconcile, its payload was not kept';
{
  const req = { ...requirementsFor(verdict, sponsor.address), amount: String(REWARD + 1n) };
  const p = await buildPayment({ chain, payout, rewardAccount: opened.rewardAccount, requirements: req, decimals: 6, resource: { url } });
  const r = await facilitator.settle(p, req);
  tamper.over_allowance_direct_to_facilitator = `${r.success ? 'SETTLED' : 'refused'} ${r.errorReason ?? ''}`;
}

{
  // A payment asking the sponsor for more compute than the fund pays for (60,000 units) is refused by policy.
  const req = requirementsFor(verdict, sponsor.address);
  const p = await buildPayment({ chain, payout, rewardAccount: opened.rewardAccount, requirements: req, decimals: 6, resource: { url }, computeUnitLimit: 200_000 });
  const r = await facilitator.settle(p, req);
  tamper.compute_limit_over_fund_policy = `${r.success ? 'SETTLED' : 'refused'} ${r.errorReason ?? ''}`;
}
{
  // The solver now holds tokens: its own valid exact payment must not get the fund's sponsor to pay its fee.
  await ensureRecipientAta(chain, sponsor, vault.address, mint);
  const req = { ...requirementsFor(verdict, sponsor.address), payTo: vault.address, amount: '1' };
  const p = await buildPayment({ chain, payout: solver, rewardAccount: await ataFor(solver.address, mint), requirements: req, decimals: 6, resource: { url } });
  const r = await facilitator.settle(p, req);
  tamper.third_party_payment_via_fund_sponsor = `${r.success ? 'SETTLED' : 'refused'} ${r.errorReason ?? ''}`;
}

// Buy and burn are separate recorded steps; both are also idempotent from chain state (burn account balance and mark).
const bought = await step('buy', async () => { const b = await buyForBurn(chain, { vault, mint, amount: REWARD, buyer, bountyId: BOUNTY }); return { account: b.account, createSig: b.createSig, buySigs: b.buySigs, time: new Date().toISOString() }; });
const burned = await step('burn', async () => ({ ...(await burnBought(chain, { vault, mint, amount: REWARD, bountyId: BOUNTY })), time: new Date().toISOString() }));
burned.buySig = bought.buySigs[0];

const solverBal = (await readTokenAccount(chain, await ataFor(solver.address, mint)))?.amount;
const reward = await readTokenAccount(chain, opened.rewardAccount);
const supply = (await chain.rpc.getTokenSupply(mint).send()).value.amount;
const payTx = await chain.rpc.getTransaction(paid.sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0, encoding: 'json' }).send();
const net = 'solana-devnet';
const cost = async (sig) => (sig ? (await chain.txStatus(sig)).feePayerDelta : 0n); // SOL the signing fund key spent (fee + rent)
const rows = [
  ledgerRow({ sig: opened.openSig, kind: 'bounty_account', tokens: 0, lamports: await cost(opened.openSig), bounty: BOUNTY, network: net, time: opened.time }),
  ledgerRow({ sig: opened.buySig, kind: 'reward_buy', tokens: REWARD, lamports: await cost(opened.buySig), bounty: BOUNTY, network: net, time: opened.time }),
  // The payout row carries the sponsor's whole spend for it: the payment fee plus the solver token account it created (accountSig).
  ledgerRow({ sig: paid.sig, kind: 'payout', tokens: REWARD, lamports: paid.lamports, accountSig: paid.ataSig, bounty: BOUNTY, proofSha256, network: net, time: paid.time }),
  ...(bought.createSig ? [ledgerRow({ sig: bought.createSig, kind: 'burn_account', tokens: 0, lamports: await cost(bought.createSig), bounty: BOUNTY, proofSha256, network: net, time: bought.time })] : []),
  ...(await Promise.all(bought.buySigs.map(async (sig) => ledgerRow({ sig, kind: 'buy', tokens: REWARD, lamports: await cost(sig), bounty: BOUNTY, proofSha256, network: net, time: bought.time })))),
  ledgerRow({ sig: burned.burnSig, kind: 'burn', tokens: REWARD, lamports: await cost(burned.burnSig), bounty: BOUNTY, proofSha256, network: net, time: burned.time }),
];
const what = {
  reward_buy: `Devnet stand-in for the reward buy: 1,000 test tokens minted into the ${BOUNTY} reward account.`,
  payout: `Paid ${BOUNTY} over x402 (exact, Token-2022) to the PAYOUT.txt address, memo ${paid.memo}.`,
  bounty_account: `Created the ${BOUNTY} reward account and approved the payout key for exactly the reward.`,
  burn_account: `Created the ${BOUNTY} burn account (vault + lean-burn:${BOUNTY}).`,
  buy: 'Devnet stand-in for the matching buy: 1,000 test tokens minted into the burn account.',
  burn: 'Burned the 1,000 test tokens bought to match the payout.',
};
const report = {
  network: DEVNET, rpc: RPC, ranAt: new Date().toISOString(), bounty: BOUNTY, facilitator: 'the Worker route code (handleWorkerFacilitator), in-process', mintCheck, reward: String(REWARD), decimals: 6,
  addresses: { mint, burnAccount: bought.account, vault: vault.address, sponsorFeePayer: sponsor.address, payoutDelegate: payout.address, solver: solver.address, rewardAccount: opened.rewardAccount, solverAta: await ataFor(solver.address, mint), checkerPubkey: checker.pub },
  proofSha256, verdict, http402: { status: paid.status402, accepts: (paid.offer ?? decodeHeader((await worker(url)).headers.get('payment-required'))).accepts },
  transactions: {
    createMint: explorer(mintSig), openBounty: explorer(opened.openSig), rewardBuy: explorer(opened.buySig),
    createSolverAta: paid.ataSig ? explorer(paid.ataSig) : null, payout: explorer(paid.sig), createBurnAccount: bought.createSig ? explorer(bought.createSig) : null, buy: explorer(burned.buySig), burn: explorer(burned.burnSig),
  },
  payoutTx: { computeUnits: String(payTx?.meta?.computeUnitsConsumed), feeLamports: String(payTx?.meta?.fee), feePayer: payTx?.transaction?.message?.accountKeys?.[0], memoLog: payTx?.meta?.logMessages?.find((l) => l.includes('Memo (len')) },
  after: { solverBalance: String(solverBal), rewardAccountBalance: String(reward.amount), rewardAllowance: String(reward.delegatedAmount), mintSupply: supply },
  tamper,
  ledger: { rows, spends: rows.map((r) => spendEntry(r, what[r.kind])) },
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ transactions: report.transactions, after: report.after, tamper }, null, 2));
