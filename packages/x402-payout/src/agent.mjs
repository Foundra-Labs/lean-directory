// The fund's payout agent: an x402 client that buys a checker-passed proof once per bounty, from a capped key.
// It trusts nothing the server says: every field of the 402 must equal what it builds itself from the signed verdict.
import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, rmSync } from 'node:fs';
import {
  pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, partiallySignTransactionMessageWithSigners, getBase64EncodedWireTransaction,
} from '@solana/kit';
import { getTransferCheckedInstruction, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { computeBudgetInstructions, MEMO_PROGRAM_ADDRESS, DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS } from '@x402/svm';
import { verifyVerdict, requirementsFor, sameJson, decodeHeader, encodeHeader, sha256Hex, proofPath, memoFor } from './order.mjs';
import { readTokenAccount, ataFor, noteSpend, SYSTEM_PROGRAM } from './fund.mjs';

// The official client's 20k default is too low here: on devnet the memo program spent all 17,742 CU left on our
// 74-byte memo and failed (simulation, 10 Dec 2026). 60k leaves room; the facilitator accepts up to 400k.
export const COMPUTE_UNIT_LIMIT = 60_000;

// Settlement errors after which the transaction may still be on its way to the chain: keep the payout pending.
const MAYBE_SENT = new Set(['settlement_pending', 'invalid_exact_svm_transaction_failed', 'transaction_failed', 'settlement_failed']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One promise chain per state: pay() and reconcile() run one at a time in this process. */
const serial = () => { let tail = Promise.resolve(); return (fn) => { const run = tail.then(fn); tail = run.catch(() => {}); return run; }; };

/**
 * Payout state on disk: paid bounties and in-flight payouts. Written atomically. withLock() also takes `<path>.lock`
 * (created with the `wx` flag, which is atomic on Windows and Linux), so two agent processes never overlap.
 */
export function fileState(path) {
  const inProcess = serial();
  return {
    load: () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { paid: {}, pending: {} }),
    save: (s) => { writeFileSync(`${path}.tmp`, JSON.stringify(s, null, 2)); renameSync(`${path}.tmp`, path); },
    withLock: (fn) => inProcess(async () => {
      const lock = `${path}.lock`;
      for (let i = 0; ; i++) {
        try { closeSync(openSync(lock, 'wx')); break; } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          if (i === 300) throw new Error(`state lock ${lock} held for 30 s; if no payout agent is running, delete it`);
          await sleep(100);
        }
      }
      try { return await fn(); } finally { rmSync(lock, { force: true }); }
    }),
  };
}
export const memoryState = (s = { paid: {}, pending: {} }) => {
  const inProcess = serial();
  return { load: () => structuredClone(s), save: (n) => { s = structuredClone(n); }, withLock: (fn) => inProcess(fn) };
};

const monthOf = (iso) => iso.slice(0, 7);

/**
 * Build the x402 `exact` payment payload. Same layout as the official @x402/svm client (compute limit, compute price,
 * TransferChecked, Memo = extra.memo), but the source is the bounty's reward account and the authority is the payout
 * key as its delegate; the official client only pays from the signer's own ATA.
 */
export async function buildPayment({ chain, payout, rewardAccount, requirements, decimals, resource, blockhash }) {
  const destination = await ataFor(requirements.payTo, requirements.asset);
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(requirements.extra.feePayer, m),
    (m) => appendTransactionMessageInstructions([
      ...computeBudgetInstructions(0, { computeUnitLimit: COMPUTE_UNIT_LIMIT, computeUnitPriceMicroLamports: DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS }),
      getTransferCheckedInstruction({ source: rewardAccount, mint: requirements.asset, destination, authority: payout, amount: BigInt(requirements.amount), decimals }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
      { programAddress: MEMO_PROGRAM_ADDRESS, accounts: [], data: new TextEncoder().encode(requirements.extra.memo) },
    ], m),
  );
  const tx = await partiallySignTransactionMessageWithSigners(setTransactionMessageLifetimeUsingBlockhash(blockhash ?? (await chain.blockhash()), msg));
  return { x402Version: 2, resource, accepted: requirements, payload: { transaction: getBase64EncodedWireTransaction(tx) } };
}

/**
 * config: { chain, payout (KeyPairSigner, delegate only, holds no SOL), network, mint, decimals, sponsor (pinned fee payer),
 *   origin (pinned Worker origin), checkerPubkey, loadVerdicts() -> the signed verdict file's entries,
 *   bounties: { [id]: { amount: bigint, rewardAccount } }, caps: { perBounty: bigint, perMonth: bigint },
 *   state (fileState or memoryState), fetchImpl, ensureRecipientAta(owner) -> { ata, sig }, now() -> ISO string }
 */
export function createPayoutAgent(cfg) {
  const { chain, payout, network, mint, decimals, sponsor, origin, checkerPubkey, loadVerdicts, bounties, caps, state, fetchImpl, ensureRecipientAta } = cfg;
  const now = cfg.now ?? (() => new Date().toISOString());
  const refuse = (why) => { throw Object.assign(new Error(`refused: ${why}`), { refused: why }); };

  /** Rule 3: the earliest passing proof by signed push time wins. Only that verdict may be paid. */
  async function checkEarliest(verdict) {
    const passed = [];
    for (const v of (await loadVerdicts()) ?? []) {
      if (v?.bounty === verdict.bounty && v.network === network && (await verifyVerdict(v, checkerPubkey))) passed.push(v);
    }
    passed.sort((a, b) => Date.parse(a.pushedAt) - Date.parse(b.pushedAt));
    if (!passed.length || !sameJson(passed[0], verdict)) refuse('not the earliest passing proof for this bounty (rule 3)');
    if (passed[1] && Date.parse(passed[1].pushedAt) === Date.parse(passed[0].pushedAt)) refuse('two passing proofs share the earliest push time; a human decides');
  }

  /** Settle a pending payout against the chain: memo present, recipient up by exactly the amount. */
  async function confirm(s, id) {
    const p = s.pending[id];
    const st = await chain.txStatus(p.sig);
    if (!st.found) return 'unknown';
    if (st.err) return 'failed';
    if (!st.logs.some((l) => l.includes(memoFor(id, p.proofSha256)))) throw new Error(`${p.sig} landed without the memo for ${id}; left pending for a human`);
    const recipient = (await readTokenAccount(chain, await ataFor(p.payTo, mint)))?.amount ?? 0n;
    if (recipient - BigInt(p.recipientBefore) !== BigInt(p.amount)) throw new Error(`recipient of ${id} did not go up by exactly ${p.amount}; left pending for a human`);
    const lamports = p.sponsorBefore != null ? BigInt(p.sponsorBefore) - (await chain.getBalance(sponsor)) : null;
    s.paid[id] = { proofSha256: p.proofSha256, payTo: p.payTo, amount: p.amount, sig: p.sig, ataSig: p.ataSig, lamports: lamports == null ? null : String(lamports), at: now() };
    delete s.pending[id];
    state.save(s);
    noteSpend(p.sig, lamports);
    return 'paid';
  }

  async function pay({ url, verdict, payoutTxt }) {
    // 1. The order: pinned origin, the checker's signature, this network, mint, bounty and PAYOUT.txt.
    let u;
    try { u = new URL(url); } catch { refuse('bad url'); }
    if (u.origin !== origin) refuse(`url origin ${u.origin} is not the pinned ${origin}`);
    if (!(await verifyVerdict(verdict, checkerPubkey))) refuse('verdict signature invalid (hash not passed by the checker)');
    if (u.pathname !== proofPath(verdict.bounty, verdict.proofSha256)) refuse('url does not name this verdict');
    if (verdict.network !== network) refuse('wrong network');
    if (verdict.mint !== mint || verdict.decimals !== decimals) refuse('wrong mint');
    if (String(payoutTxt).trim() !== verdict.payTo) refuse('payTo does not match PAYOUT.txt');
    const id = verdict.bounty;
    const bounty = bounties[id];
    if (!bounty) refuse('bounty not open');
    const amount = BigInt(verdict.amount);
    if (amount !== bounty.amount) refuse('amount does not match the bounty reward');
    if (amount > caps.perBounty) refuse('over the per-bounty cap');

    // 2. The server's 402 must equal the order we build from the verdict ourselves.
    const expected = requirementsFor(verdict, sponsor);
    const first = await fetchImpl(url);
    if (first.status !== 402) refuse(`expected 402, got ${first.status}`);
    let offered;
    try { offered = decodeHeader(first.headers.get('payment-required')); } catch { refuse('no PAYMENT-REQUIRED header'); }
    const req = (offered.accepts ?? []).find((a) => a.scheme === 'exact' && a.network === network);
    if (!req) refuse('no exact offer for this network');
    if (req.amount !== expected.amount) refuse('amount mismatch in 402');
    if (req.asset !== expected.asset) refuse('wrong mint in 402');
    if (req.payTo !== expected.payTo) refuse('payTo in 402 does not match PAYOUT.txt');
    if (!sameJson(req, expected)) refuse('402 requirements differ from the order');

    // 3. One payout at a time, on freshly loaded state.
    return state.withLock(async () => {
      const s = state.load();
      if (s.paid[id]) refuse('bounty already paid');
      if (s.pending[id]) refuse('a payout for this bounty is in flight; run reconcile');
      await checkEarliest(verdict);
      const month = monthOf(now());
      const committed = [...Object.values(s.paid).filter((p) => monthOf(p.at) === month), ...Object.values(s.pending)].reduce((t, p) => t + BigInt(p.amount), 0n);
      if (committed + amount > caps.perMonth) refuse('over the monthly cap');

      const before = await readTokenAccount(chain, bounty.rewardAccount);
      if (!before || before.mint !== mint) refuse('reward account missing or wrong mint');
      if (before.delegate !== payout.address || before.delegatedAmount < amount || before.amount < amount) refuse('reward allowance spent or not open');
      const payToAccount = await chain.getAccount(verdict.payTo);
      if (payToAccount && payToAccount.owner !== SYSTEM_PROGRAM) refuse(`payTo is not a wallet (owned by ${payToAccount.owner})`);

      // 4. Recipient ATA first (x402 exact does not create it); pending is saved before anything is signed away.
      const sponsorBefore = await chain.getBalance(sponsor);
      const { ata, sig: ataSig } = await ensureRecipientAta(verdict.payTo);
      const recipientBefore = (await readTokenAccount(chain, ata))?.amount ?? 0n;
      const bh = await chain.blockhash();
      const payment = await buildPayment({ chain, payout, rewardAccount: bounty.rewardAccount, requirements: expected, decimals, resource: offered.resource, blockhash: bh });
      s.pending[id] = {
        proofSha256: verdict.proofSha256, payTo: verdict.payTo, amount: verdict.amount, at: now(), sig: null, ataSig,
        lastValidBlockHeight: String(bh.lastValidBlockHeight), recipientBefore: String(recipientBefore), sponsorBefore: String(sponsorBefore),
      };
      state.save(s);

      let res = null;
      let settle = null;
      try { res = await fetchImpl(url, { headers: { 'PAYMENT-SIGNATURE': encodeHeader(payment) } }); } catch {}
      try { settle = decodeHeader(res.headers.get('payment-response')); } catch {}
      s.pending[id].sig = settle?.transaction || null;
      state.save(s);

      if (res?.status === 200 && settle?.success && settle.transaction) {
        const outcome = await confirm(s, id);
        if (outcome !== 'paid') throw Object.assign(new Error(`settled ${settle.transaction} but the chain says ${outcome}; pending kept, run reconcile`), { pending: true });
        const proof = new Uint8Array(await res.arrayBuffer());
        const rec = s.paid[id];
        return { sig: rec.sig, ataSig, amount, lamports: rec.lamports, memo: memoFor(id, verdict.proofSha256), proofOk: (await sha256Hex(proof)) === verdict.proofSha256, settle };
      }
      let why = res ? `status ${res.status}` : 'no response';
      try { why = decodeHeader(res.headers.get('payment-required')).error ?? why; } catch {}
      if (res?.status === 402 && !settle?.transaction && !MAYBE_SENT.has(why)) {
        delete s.pending[id]; // definitive: refused before anything was broadcast
        state.save(s);
        refuse(`payment not settled: ${why}`);
      }
      throw Object.assign(new Error(`payment outcome unknown (${why}); pending kept, run reconcile`), { pending: true });
    });
  }

  /** Resolve an in-flight payout from the chain: 'paid', 'cleared' (nothing can land any more) or 'pending'. */
  async function reconcile(id) {
    return state.withLock(async () => {
      const s = state.load();
      const p = s.pending[id];
      if (!p) return s.paid[id] ? 'paid' : 'none';
      if (p.sig) {
        const outcome = await confirm(s, id);
        if (outcome === 'paid') return 'paid';
        if (outcome === 'failed') { delete s.pending[id]; state.save(s); return 'cleared'; }
      }
      if ((await chain.blockHeight()) <= BigInt(p.lastValidBlockHeight)) return 'pending';
      // The payment's blockhash has expired, so it can no longer land.
      const r = await readTokenAccount(chain, bounties[id].rewardAccount);
      if (p.sig || (r && r.delegatedAmount >= BigInt(p.amount))) { delete s.pending[id]; state.save(s); return 'cleared'; }
      return 'pending'; // the reward moved but we hold no signature: a human looks
    });
  }

  return { pay, reconcile };
}
