// The fund's payout agent: an x402 client that buys a checker-passed proof once per bounty, from a capped key.
// It trusts nothing the server says: every field of the 402 must equal what it builds itself from the signed verdict.
import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, rmSync } from 'node:fs';
import {
  pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, partiallySignTransactionMessageWithSigners, getBase64EncodedWireTransaction,
} from '@solana/kit';
import { getTransferCheckedInstruction, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { computeBudgetInstructions, MEMO_PROGRAM_ADDRESS, DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS } from '@x402/svm';
import { verifyVerdict, requirementsFor, sameJson, decodeHeader, encodeHeader, sha256Hex, proofPath, memoFor, MAINNET } from './order.mjs';
import { pickWinner } from '../../../scripts/check-bounty.mjs';
import { readTokenAccount, ataFor, noteSpend, SYSTEM_PROGRAM } from './fund.mjs';

// The official client's 20k default is too low here: on devnet the memo program spent all 17,742 CU left on our
// 74-byte memo and failed (simulation, 10 Dec 2026). 60k leaves room; the facilitator accepts up to 400k.
export const COMPUTE_UNIT_LIMIT = 60_000;

// A refusal clears the pending record only when it certainly came before anything was broadcast: the Worker's own
// check, the fund's sponsor policy, or the facilitator's verification (invalid_*), and the reward allowance is still
// intact on chain. Anything else (a settle-time error, a thrown facilitator, a timeout) may have been sent: it stays
// pending until reconcile reads the chain.
const MAYBE_SENT = new Set(['settlement_pending', 'invalid_exact_svm_transaction_failed', 'transaction_failed', 'settlement_failed']);
const BEFORE_BROADCAST = new Set(['payment_does_not_match_requirements', 'invalid_payment_signature_header', 'outside_fund_policy', 'compute_limit_outside_fund_policy', 'payer_not_fund_payout_key', 'source_not_bounty_reward_account']);
const refusedBeforeBroadcast = (why) => BEFORE_BROADCAST.has(why) || (/^invalid_[a-z0-9_]+$/.test(why) && !MAYBE_SENT.has(why));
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
export async function buildPayment({ chain, payout, rewardAccount, requirements, decimals, resource, blockhash, computeUnitLimit = COMPUTE_UNIT_LIMIT }) {
  const destination = await ataFor(requirements.payTo, requirements.asset);
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(requirements.extra.feePayer, m),
    (m) => appendTransactionMessageInstructions([
      ...computeBudgetInstructions(0, { computeUnitLimit, computeUnitPriceMicroLamports: DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS }),
      getTransferCheckedInstruction({ source: rewardAccount, mint: requirements.asset, destination, authority: payout, amount: BigInt(requirements.amount), decimals }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
      { programAddress: MEMO_PROGRAM_ADDRESS, accounts: [], data: new TextEncoder().encode(requirements.extra.memo) },
    ], m),
  );
  const tx = await partiallySignTransactionMessageWithSigners(setTransactionMessageLifetimeUsingBlockhash(blockhash ?? (await chain.blockhash()), msg));
  return { x402Version: 2, resource, accepted: requirements, payload: { transaction: getBase64EncodedWireTransaction(tx) } };
}

/**
 * config: { chain, payout (KeyPairSigner, delegate only, holds no SOL), network, mint, decimals, sponsor (pinned fee payer),
 *   mainnet: { enabled: true, preflight: [{ name, ok }] } (required on mainnet: an explicit flag and a passing preflight),
 *   cohort: Set of GitHub user ids (during the beta only they are paid; b-rehearsal is exempt),
 *   origin (pinned Worker origin), checkerPubkey, loadVerdicts() -> the signed verdict file's entries,
 *   bounties: { [id]: { amount: bigint, rewardAccount, author (rule 11: the target repository's owner login, or null) } }, caps: { perBounty: bigint, perMonth: bigint },
 *   state (fileState or memoryState), fetchImpl, ensureRecipientAta(owner) -> { ata, sig }, now() -> ISO string }
 */
export function createPayoutAgent(cfg) {
  const { chain, payout, network, mint, decimals, sponsor, origin, checkerPubkey, loadVerdicts, bounties, caps, state, fetchImpl, ensureRecipientAta } = cfg;
  const now = cfg.now ?? (() => new Date().toISOString());
  if (network === MAINNET) {
    if (cfg.mainnet?.enabled !== true) throw new Error('mainnet payouts need mainnet: { enabled: true } in the agent config');
    const pf = cfg.mainnet.preflight;
    if (!Array.isArray(pf) || !pf.length || !pf.every((c) => c?.ok === true)) throw new Error('mainnet payouts need a passing preflight (scripts/x402-mainnet.mjs preflight)');
  }
  const cohort = cfg.cohort ?? null;
  const refuse = (why) => { throw Object.assign(new Error(`refused: ${why}`), { refused: why }); };
  const inCohort = (v) => !cohort || v.bounty === 'b-rehearsal' || cohort.has(v.userId);

  /**
   * The policy's winner from signed data (registry/fund-policy.md rules 3, 8, 10, and the beta cohort): among the
   * verdicts for this bounty that verify, from cohort members, check-bounty.mjs's pickWinner orders by push time, drops
   * accounts under 30 days old and queues a solver paid 3 times in 7 days (counting paid and in-flight payouts). An
   * ineligible earlier proof never blocks the earliest eligible one. Only the winner may be paid.
   */
  async function checkWinner(verdict, s) {
    if (!inCohort(verdict)) refuse('the solver is not in the beta cohort');
    const submissions = [];
    for (const v of (await loadVerdicts()) ?? []) {
      if (v?.bounty === verdict.bounty && v.network === network && inCohort(v) && (await verifyVerdict(v, checkerPubkey))) {
        submissions.push({ pr: v.pr, userId: v.userId, login: v.login, payTo: v.payTo, pushedAt: v.pushedAt, accountCreatedAt: v.accountCreatedAt, ok: true, verdict: v });
      }
    }
    const priorWins = [...Object.values(s.paid), ...Object.values(s.pending)].map((p) => ({ userId: p.userId ?? null, payTo: p.payTo, at: p.at }));
    const { winner, pending, ranked } = pickWinner({ submissions, priorWins, now: Date.parse(now()), author: bounties[verdict.bounty]?.author ?? null });
    const mine = ranked.find((r) => sameJson(r.verdict, verdict));
    if (mine && !mine.eligible) refuse(`not eligible: ${mine.reason}`);
    if (!winner) refuse(pending ? 'queued under fair share (rule 8): wait for its 72 hours' : 'no eligible passing proof for this bounty');
    if (!sameJson(winner.verdict, verdict)) refuse(mine?.queued ? 'queued under fair share (rule 8)' : 'not the policy winner for this bounty (rules 3, 8, 10)');
  }

  /**
   * Settle a pending payout against the chain, from the transaction itself: memo present, the reward account down and the
   * recipient's account up by exactly the amount (later transfers in or out of either account do not matter). The SOL it
   * cost is the fee payer's change in this transaction and in the recipient-account one, never a live balance.
   */
  async function confirm(s, id) {
    const p = s.pending[id];
    const st = await chain.txStatus(p.sig);
    if (!st.found) return 'unknown';
    if (st.err) return 'failed';
    if (!st.logs.some((l) => l.includes(memoFor(id, p.proofSha256)))) throw new Error(`${p.sig} landed without the memo for ${id}; left pending for a human`);
    const moved = (addr) => { const b = st.tokenBalances?.find((x) => x.address === addr && x.mint === mint); return b ? b.post - b.pre : null; };
    if (moved(await ataFor(p.payTo, mint)) !== BigInt(p.amount) || moved(bounties[id].rewardAccount) !== -BigInt(p.amount)) {
      throw new Error(`${p.sig} did not move exactly ${p.amount} from ${id}'s reward account to the recipient; left pending for a human`);
    }
    const ataCost = p.ataSig ? (await chain.txStatus(p.ataSig)).feePayerDelta ?? null : 0n;
    const lamports = st.feePayerDelta != null && ataCost != null ? st.feePayerDelta + ataCost : null;
    s.paid[id] = { proofSha256: p.proofSha256, payTo: p.payTo, userId: p.userId ?? null, amount: p.amount, sig: p.sig, ataSig: p.ataSig, lamports: lamports == null ? null : String(lamports), at: now() };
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
    if (u.pathname !== proofPath(verdict.bounty, verdict.proofSha256) && u.pathname !== proofPath(verdict.bounty, verdict.proofSha256, verdict.pr)) refuse('url does not name this verdict');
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
      await checkWinner(verdict, s);
      const month = monthOf(now());
      const committed = [...Object.values(s.paid).filter((p) => monthOf(p.at) === month), ...Object.values(s.pending)].reduce((t, p) => t + BigInt(p.amount), 0n);
      if (committed + amount > caps.perMonth) refuse('over the monthly cap');

      const before = await readTokenAccount(chain, bounty.rewardAccount);
      if (!before || before.mint !== mint) refuse('reward account missing or wrong mint');
      if (before.delegate !== payout.address || before.delegatedAmount < amount || before.amount < amount) refuse('reward allowance spent or not open');
      const payToAccount = await chain.getAccount(verdict.payTo);
      if (payToAccount && payToAccount.owner !== SYSTEM_PROGRAM) refuse(`payTo is not a wallet (owned by ${payToAccount.owner})`);

      // 4. Recipient ATA first (x402 exact does not create it); pending is saved before anything is signed away.
      const { sig: ataSig } = await ensureRecipientAta(verdict.payTo);
      const bh = await chain.blockhash();
      const payment = await buildPayment({ chain, payout, rewardAccount: bounty.rewardAccount, requirements: expected, decimals, resource: offered.resource, blockhash: bh });
      s.pending[id] = {
        proofSha256: verdict.proofSha256, payTo: verdict.payTo, userId: verdict.userId, amount: verdict.amount, at: now(), sig: null, ataSig,
        lastValidBlockHeight: String(bh.lastValidBlockHeight),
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
      if (res?.status === 402 && !settle?.transaction && refusedBeforeBroadcast(why)) {
        const r = await readTokenAccount(chain, bounty.rewardAccount);
        if (r && r.delegate === payout.address && r.delegatedAmount >= amount) {
          delete s.pending[id]; // definitive: refused before broadcast, and the chain shows the allowance untouched
          state.save(s);
          refuse(`payment not settled: ${why}`);
        }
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
      // The settlement response (and with it the signature) was lost: the payment, if it landed, is in the reward
      // account's history with this payout's memo. confirm() then checks its exact amounts as for any signature.
      if (!p.sig) {
        for (const sig of (await chain.signaturesFor?.(bounties[id].rewardAccount)) ?? []) {
          const st = await chain.txStatus(sig);
          if (st.found && !st.err && st.logs?.some((l) => l.includes(memoFor(id, p.proofSha256)))) { p.sig = sig; state.save(s); break; }
        }
      }
      if (p.sig) {
        const outcome = await confirm(s, id);
        if (outcome === 'paid') return 'paid';
        if (outcome === 'failed') { delete s.pending[id]; state.save(s); return 'cleared'; }
      }
      if ((await chain.blockHeight()) <= BigInt(p.lastValidBlockHeight)) return 'pending';
      // The payment's blockhash has expired, so it can no longer land.
      const r = await readTokenAccount(chain, bounties[id].rewardAccount);
      // Cleared only if the allowance is intact, with a signature too: an RPC without history answers "not found".
      if (r && r.delegatedAmount >= BigInt(p.amount)) { delete s.pending[id]; state.save(s); return 'cleared'; }
      return 'pending'; // the reward moved: a human looks
    });
  }

  return { pay, reconcile };
}
