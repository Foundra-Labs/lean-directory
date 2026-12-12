// A whole payout world on LiteSVM: stand-in mint, open bounties, the fund's facilitator, the Worker route, the agent.
import { createRequire } from 'node:module';
import { generateKeyPairSigner, lamports } from '@solana/kit';
import { litesvmChain, litesvmFacilitatorSigner } from '../src/chain.mjs';
import { createStandInMint, openBounty, ensureRecipientAta, devnetMintBuyer } from '../src/fund.mjs';
import { createFacilitator, facilitatorHandler } from '../src/facilitator.mjs';
import { createPayoutAgent, memoryState } from '../src/agent.mjs';
import { DEVNET, signVerdict, sha256Hex, proofPath } from '../src/order.mjs';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';

let LiteSVM = null;
try { ({ LiteSVM } = createRequire(import.meta.url)('litesvm')); } catch {}
export const litesvmMissing = LiteSVM ? false : 'litesvm has no native binding for this platform (no Windows build); run these tests in WSL or Linux';

export const REWARD = 1_000_000_000n; // 1,000 stand-in tokens at 6 decimals (devnet test value)
const ORIGIN = 'https://lean.directory';

export async function makeWorld({ caps = { perBounty: REWARD, perMonth: 10n * REWARD }, bountyIds = ['b-001', 'b-002'] } = {}) {
  const svm = new LiteSVM();
  const chain = litesvmChain(svm);
  const [vault, sponsor, payout, solver] = await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()));
  for (const k of [vault, sponsor]) svm.airdrop(k.address, lamports(10_000_000_000n));
  const { mint } = await createStandInMint(chain, vault);
  const buyer = devnetMintBuyer(chain, vault, mint);
  const bounties = {};
  for (const id of bountyIds) bounties[id] = { amount: REWARD, ...(await openBounty(chain, { vault, mint, payoutDelegate: payout.address, bountyId: id, amount: REWARD, buyer })) };

  const checker = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', checker.publicKey)).toString('base64');
  const files = new Map();
  const verdicts = [];
  let passes = 0;
  async function pass(bounty, text, payTo = solver.address, { userId = 4242, login = 'solver', accountCreatedAt = '2025-01-01T00:00:00Z' } = {}) {
    const pushedAt = new Date(Date.parse('2026-12-10T12:00:00Z') + 60_000 * passes++).toISOString(); // later passes push later
    const proof = new TextEncoder().encode(text);
    const proofSha256 = await sha256Hex(proof);
    const proofUrl = `https://proofs.test/${bounty}/${proofSha256}/Proof.lean`;
    files.set(proofUrl, proof);
    const v = await signVerdict({ bounty, proofSha256, proofUrl, payTo, mint, network: DEVNET, amount: String(bounties[bounty]?.amount ?? REWARD), decimals: 6, commit: 'a'.repeat(40), checkedAt: '2026-12-10T12:00:00Z', pushedAt, accountCreatedAt, login, pr: passes, userId }, checker.privateKey);
    verdicts.push(v);
    return { verdict: v, url: `${ORIGIN}${proofPath(bounty, proofSha256)}`, proofSha256 };
  }

  const facilitator = createFacilitator(litesvmFacilitatorSigner(svm, sponsor), [DEVNET], { asset: mint, payer: payout.address, vault: vault.address });
  const facHttp = facilitatorHandler(facilitator);
  const env = { X402_VERDICTS_URL: 'https://verdicts.test/v.json', X402_CHECKER_PUBKEY: checkerPubkey, X402_FACILITATOR_URL: 'https://facilitator.test', X402_FEE_PAYER: sponsor.address, X402_NETWORK: DEVNET };
  const upstream = async (u, init) => {
    if (u === env.X402_VERDICTS_URL) return Response.json({ version: 1, verdicts });
    if (files.has(u)) return new Response(files.get(u));
    if (u.startsWith(env.X402_FACILITATOR_URL)) return facHttp(new Request(u, init));
    return new Response('not found', { status: 404 });
  };
  const sent = [];
  const worker = async (u, init) => { sent.push(init?.headers?.['PAYMENT-SIGNATURE'] ?? null); return handleX402Proof(new Request(u, init), env, { fetchImpl: upstream }); };

  const state = memoryState();
  const agentCfg = {
    chain, payout, network: DEVNET, origin: ORIGIN, loadVerdicts: async () => verdicts, mint, decimals: 6, sponsor: sponsor.address, checkerPubkey, bounties, caps, state,
    fetchImpl: worker, ensureRecipientAta: (owner) => ensureRecipientAta(chain, sponsor, owner, mint), now: () => '2026-12-10T13:00:00Z',
  };
  return { svm, chain, vault, sponsor, payout, solver, mint, buyer, bounties, checker, checkerPubkey, env, pass, verdicts, facilitator, upstream, worker, sent, state, agentCfg, agent: createPayoutAgent(agentCfg) };
}
