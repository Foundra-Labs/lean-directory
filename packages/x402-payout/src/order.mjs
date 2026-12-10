// The purchase order: a signed checker verdict and the x402 `exact` requirements built from it.
// Dependency-free (WebCrypto Ed25519 only): the Worker route and the payout agent both import this file,
// so the 402 the Worker serves and the 402 the agent expects come from the same code.

export const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const VERDICT_DOMAIN = 'lean-directory-verdict-v1\n';
export const MAX_TIMEOUT_SECONDS = 60;

const BOUNTY_RE = /^b-\d{3}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const AMOUNT_RE = /^[1-9]\d{0,19}$/;
// pushedAt: when the push containing the passing commit reached GitHub (from the push event, not the commit date, which
// the author sets). Rule 3 orders winners by it.
const FIELDS = ['amount', 'bounty', 'checkedAt', 'commit', 'decimals', 'mint', 'network', 'payTo', 'proofSha256', 'proofUrl', 'pushedAt'];

/** Throws unless every signed field of a verdict has the right shape. */
export function checkVerdictShape(v) {
  const bad = (f) => { throw new Error(`verdict field ${f} is malformed`); };
  if (!v || typeof v !== 'object') bad('object');
  if (!BOUNTY_RE.test(v.bounty)) bad('bounty');
  if (!SHA_RE.test(v.proofSha256)) bad('proofSha256');
  if (!ADDR_RE.test(v.payTo)) bad('payTo');
  if (!ADDR_RE.test(v.mint)) bad('mint');
  if (v.network !== DEVNET && v.network !== MAINNET) bad('network');
  if (typeof v.amount !== 'string' || !AMOUNT_RE.test(v.amount) || BigInt(v.amount) > 2n ** 64n - 1n) bad('amount');
  if (!Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > 18) bad('decimals');
  if (typeof v.proofUrl !== 'string' || !/^https:\/\//.test(v.proofUrl)) bad('proofUrl');
  if (!/^[0-9a-f]{40}$/.test(v.commit)) bad('commit');
  for (const k of ['checkedAt', 'pushedAt']) if (typeof v[k] !== 'string' || Number.isNaN(Date.parse(v[k]))) bad(k);
  return v;
}

/** The exact bytes the checker signs: a domain tag and the fields in fixed order. */
export function verdictMessage(v) {
  checkVerdictShape(v);
  return new TextEncoder().encode(VERDICT_DOMAIN + JSON.stringify(Object.fromEntries(FIELDS.map((k) => [k, v[k]]))));
}

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function signVerdict(fields, privateKey) {
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, verdictMessage(fields)));
  return { ...Object.fromEntries(FIELDS.map((k) => [k, fields[k]])), sig: b64(sig) };
}

/** True only for a well-formed verdict whose signature verifies under the pinned checker key (raw 32 bytes, base64). */
export async function verifyVerdict(v, checkerPubkeyB64) {
  try {
    const key = await crypto.subtle.importKey('raw', unb64(checkerPubkeyB64), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, unb64(v.sig), verdictMessage(v));
  } catch {
    return false;
  }
}

export const memoFor = (bounty, proofSha256) => `ldr:${bounty}:${proofSha256}`;
export const proofPath = (bounty, proofSha256) => `/x402/proofs/${bounty}/${proofSha256}`;

export function requirementsFor(v, feePayer) {
  return {
    scheme: 'exact',
    network: v.network,
    amount: v.amount,
    asset: v.mint,
    payTo: v.payTo,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: { feePayer, memo: memoFor(v.bounty, v.proofSha256) },
  };
}

export function paymentRequiredFor(v, feePayer, url, error) {
  return {
    x402Version: 2,
    ...(error ? { error } : {}),
    resource: { url, description: `Lean proof for bounty ${v.bounty} (sha256 ${v.proofSha256})`, mimeType: 'text/plain' },
    accepts: [requirementsFor(v, feePayer)],
  };
}

const canon = (x) => Array.isArray(x) ? x.map(canon)
  : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x;
export const sameJson = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

export const encodeHeader = (obj) => b64(new TextEncoder().encode(JSON.stringify(obj)));
export const decodeHeader = (s) => JSON.parse(new TextDecoder().decode(unb64(s)));

export async function sha256Hex(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
