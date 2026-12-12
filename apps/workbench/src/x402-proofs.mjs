// GET /x402/proofs/<bounty>/<proof-sha256>[/<pr>]: the fund's purchase order for a checker-passed proof, over x402 v2.
// No PAYMENT-SIGNATURE header: 402 with PAYMENT-REQUIRED (scheme `exact`, asset = $LDR mint, payTo = the solver's
// PAYOUT.txt address, amount = the bounty's reward). With one: the facilitator settles it, then the proof is served.
// Only hashes in the signed verdict file are served; the route is off (404) until every X402_* var is set.
import {
  verifyVerdict, paymentRequiredFor, requirementsFor, sameJson, encodeHeader, decodeHeader, sha256Hex, mainnetOff,
} from '../../../packages/x402-payout/src/order.mjs';

const ROUTE = /^\/x402\/proofs\/(b-\d{3}|b-rehearsal)\/([0-9a-f]{64})(?:\/(\d{1,9}))?$/;
const EXPOSE = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE' };
const json = (body, status, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...EXPOSE, ...headers } });

export async function handleX402Proof(request, env = {}, { fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  const m = url.pathname.match(ROUTE);
  const { X402_VERDICTS_URL, X402_CHECKER_PUBKEY, X402_FACILITATOR_URL, X402_FEE_PAYER, X402_NETWORK } = env;
  if (!m || request.method !== 'GET') return json({ ok: false, error: 'Not found' }, 404);
  if (!X402_VERDICTS_URL || !X402_CHECKER_PUBKEY || !X402_FACILITATOR_URL || !X402_FEE_PAYER || !X402_NETWORK || mainnetOff(env)) {
    return json({ ok: false, error: 'x402 payouts are not enabled' }, 404);
  }
  const [, bounty, sha, prText] = m;
  const pr = prText == null ? null : Number(prText);

  let verdicts;
  try {
    const r = await fetchImpl(X402_VERDICTS_URL);
    if (!r.ok) throw new Error(String(r.status));
    verdicts = (await r.json()).verdicts;
  } catch {
    return json({ ok: false, error: 'Verdict file unavailable' }, 502);
  }
  // The same proof bytes can be signed for two pull requests (a copy). A URL naming the pull request gets exactly that
  // verdict (the payer applies rules 3, 8 and 10 and names the winner); without one, the earliest push, ties by lower PR.
  let verdict = null;
  for (const v of Array.isArray(verdicts) ? verdicts : []) {
    if (v?.bounty === bounty && v?.proofSha256 === sha && v.network === X402_NETWORK && (pr === null || v.pr === pr)
      && !(verdict && (Date.parse(v.pushedAt) - Date.parse(verdict.pushedAt) || v.pr - verdict.pr) >= 0)
      && (await verifyVerdict(v, X402_CHECKER_PUBKEY))) verdict = v;
  }
  if (!verdict) return json({ ok: false, error: 'No checker-passed proof with this hash for this bounty' }, 404);

  let proof;
  try {
    const r = await fetchImpl(verdict.proofUrl);
    if (!r.ok) throw new Error(String(r.status));
    proof = new Uint8Array(await r.arrayBuffer());
  } catch {
    return json({ ok: false, error: 'Proof source unavailable' }, 502);
  }
  if ((await sha256Hex(proof)) !== sha) return json({ ok: false, error: 'Proof source does not match the passed hash' }, 502);

  const resource = `${url.origin}${url.pathname}`;
  const requirements = requirementsFor(verdict, X402_FEE_PAYER);
  const required = (error, settle) => {
    const body = paymentRequiredFor(verdict, X402_FEE_PAYER, resource, error);
    // A failed settlement's response is passed on: settlement_pending carries a broadcast signature the payer must track.
    return json(body, 402, { 'PAYMENT-REQUIRED': encodeHeader(body), ...(settle ? { 'PAYMENT-RESPONSE': encodeHeader(settle) } : {}) });
  };

  const header = request.headers.get('payment-signature');
  if (!header) return required();
  let payload;
  try { payload = decodeHeader(header); } catch { return required('invalid_payment_signature_header'); }
  if (payload?.x402Version !== 2 || !sameJson(payload.accepted, requirements) || typeof payload.payload?.transaction !== 'string') {
    return required('payment_does_not_match_requirements');
  }

  let settle;
  try {
    const r = await fetchImpl(`${X402_FACILITATOR_URL.replace(/\/$/, '')}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements }),
    });
    settle = await r.json();
  } catch {
    return json({ ok: false, error: 'Facilitator unavailable' }, 502);
  }
  if (!settle?.success) return required(settle?.errorReason ?? 'settlement_failed', settle && typeof settle === 'object' ? settle : undefined);

  return new Response(proof, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...EXPOSE, 'PAYMENT-RESPONSE': encodeHeader(settle) },
  });
}
