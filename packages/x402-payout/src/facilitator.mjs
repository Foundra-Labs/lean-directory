// The fund's own x402 facilitator: the official @x402/core facilitator with the official @x402/svm `exact` scheme.
// Its signer is the sponsor (fee payer): it pays network fees only and never appears in the payment's instructions.
import { x402Facilitator } from '@x402/core/facilitator';
import { registerExactSvmScheme } from '@x402/svm/exact/facilitator';

/**
 * policy: { asset, payer }. The sponsor's SOL pays every settled transaction's fee, so it sponsors only the fund's own
 * payouts: the $LDR mint, no split legs (those may make the fee payer fund token accounts), and the payout key as the
 * transfer authority. Without this anyone could route their own valid `exact` payments through the fund's sponsor.
 */
export function createFacilitator(signer, networks, policy) {
  if (!policy?.asset || !policy?.payer) throw new Error('facilitator policy { asset, payer } is required');
  const f = registerExactSvmScheme(new x402Facilitator(), { signer, networks });
  const outside = async (p, r) => {
    if (r?.asset !== policy.asset || r?.extra?.splits !== undefined || p?.accepted?.extra?.splits !== undefined) return 'outside_fund_policy';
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

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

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
