// The fund's own x402 facilitator: the official @x402/core facilitator with the official @x402/svm `exact` scheme.
// Its signer is the sponsor (fee payer): it pays network fees only and never appears in the payment's instructions.
import { x402Facilitator } from '@x402/core/facilitator';
import { registerExactSvmScheme } from '@x402/svm/exact/facilitator';
import { toFacilitatorSvmSigner, COMPUTE_BUDGET_PROGRAM_ADDRESS, MAINNET_RPC_URL } from '@x402/svm';
import { createKeyPairSignerFromBytes, getBase64Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { MAINNET, DEVNET, mainnetOff } from './order.mjs';
import { rewardAccountFor } from './fund.mjs';

export const LDR_MINT = '63SErNtBMa4oM2P2QFFu62YTzuNQCtxwBufH5rLHpump';
export const VAULT = '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu'; // the fund wallet (registry/fund-policy.md)
// The payout agent sets 60,000 (agent.mjs COMPUTE_UNIT_LIMIT); the sponsor pays for no more than that.
export const MAX_SPONSORED_COMPUTE_UNITS = 60_000;

/** The SetComputeUnitLimit of a base64 wire transaction (version 0 or legacy), or null if it has none. */
export function computeUnitLimitOf(b64) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  for (const ix of m.instructions) {
    const d = ix.data;
    if (m.staticAccounts[ix.programAddressIndex] === COMPUTE_BUDGET_PROGRAM_ADDRESS && d?.length === 5 && d[0] === 2) {
      return new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1, true);
    }
  }
  return null;
}

/** The source account of a base64 wire transaction's Token-2022 TransferChecked (instruction 12), or null. */
export function transferSourceOf(b64) {
  const m = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(b64)).messageBytes);
  const ix = m.instructions.find((x) => m.staticAccounts[x.programAddressIndex] === TOKEN_2022_PROGRAM_ADDRESS && x.data?.[0] === 12);
  return ix ? m.staticAccounts[ix.accountIndices?.[0]] ?? null : null;
}

/**
 * policy: { asset, payer, vault }. The sponsor's SOL pays every settled transaction's fee, so it sponsors only the fund's own
 * payouts: the $LDR mint, no split legs (those may make the fee payer fund token accounts), a compute limit of at most
 * 60,000 units, the payout key as the transfer authority, and as the source the reward account of the bounty the memo
 * names (`ldr:<bounty>:<sha>`). Without this anyone could route their own valid `exact` payments through the fund's
 * sponsor, and a stolen payout key could pay one bounty's order from another account. It also bounds what the sponsor
 * can spend: a reward account's allowance is exactly one reward, so each opened bounty settles once; after that the
 * official verification's simulation fails and nothing is signed.
 */
export function createFacilitator(signer, networks, policy) {
  if (!policy?.asset || !policy?.payer || !policy?.vault) throw new Error('facilitator policy { asset, payer, vault } is required');
  const f = registerExactSvmScheme(new x402Facilitator(), { signer, networks, transactionVersions: [0] });
  const outside = async (p, r) => {
    if (r?.asset !== policy.asset || r?.extra?.splits !== undefined || p?.accepted?.extra?.splits !== undefined) return 'outside_fund_policy';
    let limit = null;
    try { limit = computeUnitLimitOf(p?.payload?.transaction); } catch {}
    if (limit === null || limit > MAX_SPONSORED_COMPUTE_UNITS) return 'compute_limit_outside_fund_policy';
    const bounty = /^ldr:(b-\d{3}|b-rehearsal):[0-9a-f]{64}$/.exec(r?.extra?.memo ?? '')?.[1];
    let source = null;
    try { source = transferSourceOf(p?.payload?.transaction); } catch {}
    if (!bounty || !source || source !== (await rewardAccountFor(policy.vault, bounty))) return 'source_not_bounty_reward_account';
    const v = await f.verify(p, r);
    if (!v.isValid) return v.invalidReason ?? 'verification_failed';
    return v.payer === policy.payer ? null : 'payer_not_fund_payout_key';
  };
  return {
    getSupported: () => f.getSupported(),
    async verify(p, r) {
      const why = await outside(p, r);
      return why ? { isValid: false, invalidReason: why, payer: '' } : { isValid: true, payer: policy.payer };
    },
    async settle(p, r) {
      const why = await outside(p, r);
      return why ? { success: false, errorReason: why, transaction: '', network: r?.network ?? '' } : f.settle(p, r);
    },
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

/** Standard facilitator HTTP API (POST /verify, POST /settle, GET /supported) as a fetch-style handler. */
export function facilitatorHandler(facilitator) {
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname.endsWith('/supported')) return json(facilitator.getSupported());
    if (request.method !== 'POST' || !/\/(verify|settle)$/.test(pathname)) return json({ error: 'not found' }, 404);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
    const { paymentPayload, paymentRequirements } = body ?? {};
    if (!paymentPayload || !paymentRequirements) return json({ error: 'paymentPayload and paymentRequirements are required' }, 400);
    const op = pathname.endsWith('/verify') ? 'verify' : 'settle';
    try {
      return json(await facilitator[op](paymentPayload, paymentRequirements));
    } catch (e) {
      return json(op === 'verify' ? { isValid: false, invalidReason: String(e.message) } : { success: false, errorReason: String(e.message), transaction: '' }, 400);
    }
  };
}

/**
 * The facilitator as a route of the lean.directory Worker. Only GET /x402/facilitator/supported is public; the Worker
 * calls verify and settle in-process from /x402/proofs (apps/workbench/src/worker.mjs). Off (404)
 * until every setting is there. Settings are wrangler vars, except the sponsor key, a secret Kay sets:
 *   X402_NETWORK         CAIP-2 id (mainnet solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)
 *   X402_MAINNET         "enabled": required as well when the network is mainnet (both /x402 routes are off otherwise)
 *   X402_FEE_PAYER       the sponsor's address; the secret must be this key, or the route refuses to start
 *   X402_PAYOUT_PUBKEY   the payout key: the only transfer authority the sponsor pays for
 *   X402_SPONSOR_KEY     secret: the sponsor keypair as solana-keygen writes it (a JSON array of 64 numbers)
 *   X402_ASSET           devnet only: the stand-in mint (on mainnet the asset is always the $LDR mint)
 *   X402_VAULT           devnet only: the vault that owns the reward accounts (on mainnet always VAULT)
 *   SOLANA_RPC_URL       secret already used by the Worker; the public endpoint of the network otherwise
 */
let cached = null;
export async function workerFacilitator(env) {
  const { X402_NETWORK: network, X402_FEE_PAYER: feePayer, X402_PAYOUT_PUBKEY: payer, X402_SPONSOR_KEY: secret } = env;
  if (!network || !feePayer || !payer || !secret || mainnetOff(env)) return null;
  if (network !== MAINNET && network !== DEVNET) throw new Error(`X402_NETWORK ${network} is not Solana mainnet or devnet`);
  const asset = network === MAINNET ? LDR_MINT : env.X402_ASSET;
  if (!asset) throw new Error('X402_ASSET (the devnet stand-in mint) is required on devnet');
  const vault = network === MAINNET ? VAULT : env.X402_VAULT;
  if (!vault) throw new Error('X402_VAULT (the devnet vault) is required on devnet');
  const key = `${network}|${feePayer}|${payer}|${asset}|${vault}|${secret.length}|${env.SOLANA_RPC_URL ?? ''}`;
  if (cached?.key === key) return cached.facilitator;
  let bytes;
  try { bytes = Uint8Array.from(JSON.parse(secret)); } catch { throw new Error('X402_SPONSOR_KEY is not a JSON array of 64 numbers'); }
  if (bytes.length !== 64) throw new Error('X402_SPONSOR_KEY is not a JSON array of 64 numbers');
  const sponsor = await createKeyPairSignerFromBytes(bytes);
  bytes.fill(0);
  if (sponsor.address !== feePayer) throw new Error('X402_SPONSOR_KEY is not the key of X402_FEE_PAYER');
  const rpcUrl = env.SOLANA_RPC_URL || (network === MAINNET ? MAINNET_RPC_URL : 'https://api.devnet.solana.com');
  const facilitator = createFacilitator(toFacilitatorSvmSigner(sponsor, { defaultRpcUrl: rpcUrl }), [network], { asset, payer, vault });
  cached = { key, facilitator };
  return facilitator;
}

export async function handleWorkerFacilitator(request, env = {}) {
  let facilitator;
  try { facilitator = await workerFacilitator(env); } catch (e) { return json({ error: `facilitator misconfigured: ${e.message}` }, 503); }
  if (!facilitator) return json({ error: 'x402 facilitator is not enabled' }, 404);
  return facilitatorHandler(facilitator)(request);
}
