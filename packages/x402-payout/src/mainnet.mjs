// Lean Directory bounty payouts on Solana mainnet: Kay's side of docs/bounties/PAYOUTS.md ("Mainnet"); the step-by-step runbook is private.
// Nothing here holds or reads the fund wallet's key. Every step the vault (fund wallet) must sign is printed as an
// unsigned transaction for Kay's wallet; every other subcommand only reads the chain, except `pay` and `reconcile`,
// which Kay runs with the payout key (a delegate on the reward account, no SOL) and the sponsor key (pays the solver's
// token account rent).
//
//   node scripts/x402-mainnet.mjs plan                                  addresses, chain state and the next step per bounty
//   node scripts/x402-mainnet.mjs tx open|fund-burn|burn <bounty>       an unsigned vault transaction (base64 and base58)
//        fund-burn also needs --bought <sig> (repeatable): the swaps the vault signed that bought the matching amount
//   node scripts/x402-mainnet.mjs preflight <bounty> [--over <pr>...]   read-only checks before a payout (exit 1 on any FAIL);
//        reads open pull requests through `gh`; --over names an earlier one Kay has ruled out (as sign-verdict)
//   node scripts/x402-mainnet.mjs rehearsal --pay-to <wallet> --amount <raw units> [--reset]   the b-rehearsal record and its steps
//   node scripts/x402-mainnet.mjs pay <bounty> --payout-key <file> --sponsor-key <file>  pays over x402 after preflight
//   node scripts/x402-mainnet.mjs reconcile <bounty> --payout-key <file> --sponsor-key <file>
//
// Needs packages/x402-payout's own install (cd packages/x402-payout && npm install --workspaces=false).
// Settings: the X402_* vars in apps/workbench/wrangler.jsonc (public keys) and the agent settings file (mainnet.json) (caps, state file).
// RPC: SOLANA_RPC_URL, or the public endpoint fund-ledger.mjs uses.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions,
  compileTransaction, getBase64EncodedWireTransaction, getBase58Decoder, createKeyPairSignerFromBytes, createNoopSigner,
} from '@solana/kit';
import { getCreateAccountWithSeedInstruction } from '@solana-program/system';
import {
  TOKEN_2022_PROGRAM_ADDRESS, AuthorityType, getInitializeAccount3Instruction, getTransferCheckedInstruction, getApproveCheckedInstruction,
  getBurnCheckedInstruction, getSetAuthorityInstruction,
} from '@solana-program/token-2022';
import { rpcChain } from './chain.mjs';
import {
  checkMintForRail, readTokenAccount, rewardAccountFor, burnAccountFor, rewardSeed, burnSeed, ataFor, ensureRecipientAta, jupiterSwapBuyer,
  BURNED_MARK, LDR_DECIMALS, SYSTEM_PROGRAM,
} from './fund.mjs';
import { LDR_MINT, VAULT } from './facilitator.mjs';
import { createPayoutAgent, fileState } from './agent.mjs';
import { MAINNET, verifyVerdict, requirementsFor, decodeHeader, sameJson, sha256Hex, proofPath, checkVerdictShape, memoFor } from './order.mjs';
import { ldrRaw, pickWinner, repoOwner } from '../../../scripts/check-bounty.mjs';
import { earlierOpen, ghApi, REHEARSAL_MAX } from '../../../scripts/sign-verdict.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export { VAULT };
export const CONFIG = join(ROOT, 'ops', 'x402', 'mainnet.json');
export const REHEARSAL_RECORD = join(ROOT, 'ops', 'x402', 'rehearsal-record.json');
const SPONSOR_MIN = 10_000_000n; // 0.01 SOL: a payout fee plus one solver token account (~0.0021 SOL), several times over
const RENT_TOKEN_ACCOUNT = 165;

/** wrangler.jsonc vars without a JSONC dependency: drops // and /* *\/ comments outside strings, then JSON.parse. */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0, str = false; i < text.length; i++) {
    const c = text[i];
    if (str) { out += c; if (c === '\\') out += text[++i]; else if (c === '"') str = false; continue; }
    if (c === '"') { str = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2) + 1; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** Everything the commands need, from the files Kay edits. Missing values are null and reported, never guessed. */
export function loadSettings({ root = ROOT } = {}) {
  const vars = parseJsonc(readFileSync(join(root, 'apps', 'workbench', 'wrangler.jsonc'), 'utf8')).vars ?? {};
  const cfgFile = join(root, 'ops', 'x402', 'mainnet.json');
  const cfg = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};
  const bounties = JSON.parse(readFileSync(join(root, 'registry', 'bounties.json'), 'utf8')).bounties;
  const rehearsalFile = join(root, 'ops', 'x402', 'rehearsal-record.json');
  const rehearsal = existsSync(rehearsalFile) ? JSON.parse(readFileSync(rehearsalFile, 'utf8')) : null;
  const verdictsFile = join(root, 'registry', 'bounty-verdicts.json');
  const localVerdicts = existsSync(verdictsFile) ? JSON.parse(readFileSync(verdictsFile, 'utf8')).verdicts : null;
  return {
    vault: VAULT, mint: LDR_MINT, network: vars.X402_NETWORK ?? null, origin: vars.PUBLIC_ORIGIN ?? 'https://lean.directory',
    sponsor: vars.X402_FEE_PAYER ?? null, payout: vars.X402_PAYOUT_PUBKEY ?? null, checkerPubkey: vars.X402_CHECKER_PUBKEY ?? null,
    verdictsUrl: vars.X402_VERDICTS_URL ?? null, facilitatorUrl: vars.X402_FACILITATOR_URL ?? null,
    caps: { perBounty: cfg.caps?.perBounty ?? null, perMonth: cfg.caps?.perMonth ?? null }, mainnetEnabled: cfg.mainnetEnabled === true,
    state: cfg.state ? cfg.state.replace(/^~(?=[/\\])/, homedir()) : null,
    bounties, rehearsal, localVerdicts, spends: join(root, 'registry', 'fund-spends.json'),
  };
}

const rehearsalAmountOk = (a) => /^[1-9]\d*$/.test(a ?? '') && BigInt(a) <= REHEARSAL_MAX;

/** The bounty's reward in raw units: reward_ldr for a real bounty, the rehearsal record's amount for b-rehearsal. */
export function rewardOf(s, id) {
  if (id === 'b-rehearsal') {
    if (!s.rehearsal?.verdict?.amount) throw new Error('no rehearsal record: run `rehearsal --pay-to <wallet> --amount <raw>` first');
    if (!rehearsalAmountOk(s.rehearsal.verdict.amount)) throw new Error(`the rehearsal amount ${s.rehearsal.verdict.amount} is not 1 to ${REHEARSAL_MAX} raw units`);
    return BigInt(s.rehearsal.verdict.amount);
  }
  const b = s.bounties.find((x) => x.id === id);
  if (!b) throw new Error(`unknown bounty ${id}`);
  if (b.reward_ldr == null) return null;
  return BigInt(ldrRaw(String(b.reward_ldr)));
}

/**
 * What the payout actually paid (fund policy rule 5: the burn matches the payout): the agent state's paid record for the
 * bounty, checked against its transaction on chain (succeeded, carries the bounty's memo, took exactly that amount from
 * the reward account). Never the reward or the rehearsal record, which can change after the payout.
 */
export async function paidAmount(chain, s, bounty) {
  const st = s.state && existsSync(s.state) ? JSON.parse(readFileSync(s.state, 'utf8')) : null;
  const p = st?.paid?.[bounty];
  if (!p?.sig) throw new Error(`${bounty} has no confirmed payout in ${s.state ?? 'the agent state (state in the agent settings file (mainnet.json))'}: the matching burn follows the payout (fund policy rule 5); run pay, or reconcile if it is pending`);
  const tx = await chain.txStatus(p.sig);
  const ra = await rewardAccountFor(s.vault, bounty);
  const moved = tx.tokenBalances?.find((x) => x.address === ra && x.mint === s.mint);
  if (!tx.found || tx.err || !tx.logs?.some((l) => l.includes(memoFor(bounty, p.proofSha256))) || !moved || moved.pre - moved.post !== BigInt(p.amount)) {
    throw new Error(`${bounty}'s paid record ${p.sig} is not a successful payout of ${p.amount} from ${ra} with its memo on chain: check the state file before any burn`);
  }
  return BigInt(p.amount);
}

/** The amount a vault step moves: the reward for open; what was paid for fund-burn and burn. */
export const stepAmount = (chain, s, step, bounty) => (step === 'fund-burn' || step === 'burn' ? paidAmount(chain, s, bounty) : rewardOf(s, bounty));

export const missingSettings = (s) => [
  ['X402_FEE_PAYER (wrangler.jsonc)', s.sponsor], ['X402_PAYOUT_PUBKEY (wrangler.jsonc)', s.payout], ['X402_CHECKER_PUBKEY (wrangler.jsonc)', s.checkerPubkey],
  ['X402_VERDICTS_URL (wrangler.jsonc)', s.verdictsUrl], ['caps.perBounty (the agent settings file (mainnet.json))', s.caps.perBounty], ['caps.perMonth (the agent settings file (mainnet.json))', s.caps.perMonth],
  ['state (the agent settings file (mainnet.json))', s.state],
].filter(([, v]) => v == null || v === '').map(([k]) => k);

// ---------------------------------------------------------------- unsigned vault transactions

/**
 * A reward account that was spent: it exists and has no delegate. Mainnet `tx open` creates, funds and approves in one
 * transaction, and Token-2022 clears the delegate when the allowance reaches 0, so this is a paid (or revoked) bounty.
 * Opening it again would let the same verdict be paid twice.
 */
export const spent = (acc) => !!acc && !acc.delegate;

/** One unsigned transaction, fee payer = the vault, for Kay's wallet. Blockhash-bound: sign within about a minute. */
export function unsignedTx(vault, instructions, blockhash) {
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(vault, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions(instructions, m));
  const tx = compileTransaction(msg);
  return { base64: getBase64EncodedWireTransaction(tx), base58: getBase58Decoder().decode(tx.messageBytes) };
}

/** Programs a matching buy must swap through (fund policy rule 5): Jupiter's aggregator, pump.fun's AMM and bonding curve. */
export const SWAP_PROGRAMS = ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'];
const PAY_MINTS = ['So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v']; // wrapped SOL, USDC

/**
 * The $LDR one transaction bought for the vault: a successful swap (through a swap program) in which the vault paid
 * SOL (beyond its fee) or wrapped SOL / USDC and its own $LDR account rose. Any other $LDR inflow (a transfer, the
 * payout, an old receipt) is not a buy and throws.
 */
export async function boughtBy(chain, sig, { vault = VAULT, mint = LDR_MINT, swapPrograms = SWAP_PROGRAMS } = {}) {
  const st = await chain.txStatus(sig);
  if (!st.found || st.err) throw new Error(`--bought ${sig} is not a successful transaction`);
  const source = await ataFor(vault, mint);
  const ldr = st.tokenBalances?.find((x) => x.address === source && x.mint === mint);
  const got = ldr ? ldr.post - ldr.pre : 0n;
  const v = st.balances?.find((x) => x.address === vault);
  const solOut = v ? v.pre - v.post - (st.balances[0].address === vault ? st.fee ?? 0n : 0n) : 0n;
  const tokOut = (st.tokenBalances ?? []).filter((x) => x.owner === vault && PAY_MINTS.includes(x.mint) && x.pre > x.post).reduce((n, x) => n + x.pre - x.post, 0n);
  const swap = (st.logs ?? []).some((l) => swapPrograms.includes(/^Program (\S+) invoke \[\d+\]$/.exec(l)?.[1]));
  if (got <= 0n || (solOut <= 0n && tokOut <= 0n) || !swap) {
    throw new Error(`--bought ${sig} is not a buy of $LDR by the fund wallet (fund policy rule 5): it must pay SOL or USDC from ${vault} and put $LDR into ${source} in the same transaction, through ${swapPrograms.join(', ')}. Seen: $LDR in ${got}, SOL out ${solOut}, wrapped SOL/USDC out ${tokOut}, swap program ${swap ? 'yes' : 'no'}`);
  }
  return got;
}

/**
 * Fund policy rule 5 for one bounty's burn: its fills (`bought`, plus any `spends` already records for it) are
 * real buys (boughtBy) that together bought at least the whole burn `amount` (dust in the burn account is not a buy),
 * and every new fill is needed for that. A fill backs one bounty only: a fill `spends` (registry/fund-spends.json, the
 * public ledger) already records for anything else is refused, and each new fill's `buy` entry for this bounty is
 * written there before any transaction is handed out, so a crash before signing still reserves it. The read-check-write
 * runs under `<spends>.lock` (the agent state's file lock), so the CLI and the signing page never lose each other's entries.
 */
export async function matchedBuy(chain, { spends, ...o }) {
  if (!spends) throw new Error('the burn steps need the fund-spends ledger (registry/fund-spends.json) to record their fills');
  return fileState(spends).withLock(() => reserveFills(chain, { spends, ...o }));
}
async function reserveFills(chain, { bounty, vault = VAULT, mint = LDR_MINT, amount, bought = [], spends, swapPrograms = SWAP_PROGRAMS }) {
  const ledger = JSON.parse(readFileSync(spends, 'utf8'));
  // Only fills reserved for this burn (purpose "burn"); a reward buy recorded for the same bounty is not one (Neon F1).
  const isFill = (e) => e.kind === 'buy' && e.bounty === bounty && e.purpose === 'burn';
  const mine = ledger.entries.filter(isFill).map((e) => e.sig);
  const fills = [];
  for (const sig of new Set([...mine, ...bought])) {
    const e = ledger.entries.find((x) => x.sig === sig);
    if (e && !isFill(e)) throw new Error(`--bought ${sig} is already used: registry/fund-spends.json records it as ${e.kind}${e.bounty ? ` for ${e.bounty}` : ''}, and one buy backs one bounty's burn (fund policy rule 5)${e.kind === 'buy' && !e.bounty ? `; if it was bought for this burn, add "bounty": "${bounty}" and "purpose": "burn" to that entry` : ''}`);
    fills.push({ sig, got: await boughtBy(chain, sig, { vault, mint, swapPrograms }), recorded: !!e });
  }
  const got = fills.reduce((n, x) => n + x.got, 0n);
  if (got < amount) throw new Error(`the matching buy comes first (fund policy rule 5): pass --bought <sig> for the fills that bought at least ${amount} $LDR into ${await ataFor(vault, mint)} (given: ${got})`);
  const extra = fills.find((x) => !x.recorded && got - x.got >= amount);
  if (extra) throw new Error(`--bought ${extra.sig} is not needed: the other fills already cover ${amount}; leave it for another bounty's burn`);
  const fresh = fills.filter((x) => !x.recorded);
  if (fresh.length) {
    const date = new Date().toISOString().slice(0, 10);
    ledger.entries.push(...fresh.map((x) => ({ sig: x.sig, date, kind: 'buy', bounty, purpose: 'burn', tokens: String(x.got), what: `Matched buy for ${bounty}'s burn: a swap that bought ${x.got} raw $LDR into the fund wallet.`, receipt: null })));
    writeFileSync(`${spends}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`);
    renameSync(`${spends}.tmp`, spends);
  }
}

/**
 * The vault instructions for one step, from chain state, so a re-run after a partial step adds only what is missing.
 *   open:      create the reward account (if missing), move exactly the reward from the vault's $LDR account into it,
 *              approve the payout key as delegate for exactly the reward. One transaction, so the allowance and the
 *              balance can never disagree.
 *   fund-burn: create the payout's burn account (if missing) and move exactly the reward into it, once the matching
 *              buy is proven (matchedBuy above).
 *   burn:      burn exactly the payout amount (dust anyone sent stays) and set the burned mark; also needs the matched buy.
 * A balance above the amount is dust anyone can send to these derivable addresses: it never blocks a step.
 */
export async function stepInstructions(chain, { step, bounty, vault = VAULT, mint = LDR_MINT, payout, amount, bought = [], spends, swapPrograms = SWAP_PROGRAMS }) {
  const matched = () => matchedBuy(chain, { bounty, vault, mint, amount, bought, spends, swapPrograms });
  const signer = createNoopSigner(vault); // only marks the vault as signer in the message; nothing is signed here
  const space = RENT_TOKEN_ACCOUNT;
  const seededCreate = async (addr, seed) => [
    getCreateAccountWithSeedInstruction({ payer: signer, newAccount: addr, baseAccount: signer, base: vault, seed, amount: await chain.rentExempt(space), space, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    getInitializeAccount3Instruction({ account: addr, mint, owner: vault }),
  ];
  // Exactly `amt` from the vault's own $LDR account; if it holds less, the buyer stub says which order to place.
  const fromVault = async (to, amt) => {
    const source = await ataFor(vault, mint);
    const have = (await readTokenAccount(chain, source))?.amount ?? 0n;
    if (have < amt) {
      await jupiterSwapBuyer({ vault, mint }).buy({ amount: amt - have, into: to, bountyId: bounty, purpose: step === 'open' ? 'reward' : 'burn' })
        .catch((e) => { throw new Error(`the vault's $LDR account ${source} holds ${have}, needs ${amt}.\n${e.message}`); });
    }
    if (step === 'fund-burn') await matched();
    return getTransferCheckedInstruction({ source, mint, destination: to, authority: signer, amount: amt, decimals: LDR_DECIMALS }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS });
  };
  if (amount == null || amount <= 0n) throw new Error(`${bounty} has no reward_ldr yet: buy the reward first, then record reward_ldr in registry/bounties.json`);
  if (step === 'open') {
    if (!payout) throw new Error('X402_PAYOUT_PUBKEY is not set in apps/workbench/wrangler.jsonc');
    const account = await rewardAccountFor(vault, bounty);
    const acc = await readTokenAccount(chain, account);
    if (acc && (acc.owner !== vault || acc.mint !== mint)) throw new Error(`${account} exists but is not the vault's $LDR account`);
    if (spent(acc)) throw new Error(`${account} was spent (paid or revoked): it holds ${acc.amount} and has no delegate. Opening it again would let the same verdict be paid twice; a reopened bounty needs a new id`);
    if (acc && acc.amount >= amount && acc.delegate === payout && acc.delegatedAmount === amount) return { account, instructions: [], done: true };
    const ixs = acc ? [] : await seededCreate(account, rewardSeed(bounty));
    if ((acc?.amount ?? 0n) < amount) ixs.push(await fromVault(account, amount - (acc?.amount ?? 0n)));
    ixs.push(getApproveCheckedInstruction({ source: account, mint, delegate: payout, owner: signer, amount, decimals: LDR_DECIMALS }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }));
    return { account, instructions: ixs, done: false };
  }
  const account = await burnAccountFor(vault, bounty);
  const acc = await readTokenAccount(chain, account);
  if (acc && (acc.owner !== vault || acc.mint !== mint)) throw new Error(`${account} exists but is not the vault's $LDR account`);
  if (acc?.closeAuthority === BURNED_MARK) return { account, instructions: [], done: true };
  if (step === 'fund-burn') {
    if (acc && acc.amount >= amount) { await matched(); return { account, instructions: [], done: true }; } // a full account is not a buy
    const ixs = acc ? [] : await seededCreate(account, burnSeed(bounty));
    ixs.push(await fromVault(account, amount - (acc?.amount ?? 0n)));
    return { account, instructions: ixs, done: false };
  }
  if (step === 'burn') {
    if (!acc || acc.amount < amount) throw new Error(`${account} holds ${acc?.amount ?? 'nothing'}, less than the payout ${amount}; run tx fund-burn first`);
    await matched();
    return { account, done: false, instructions: [
      getBurnCheckedInstruction({ account, mint, authority: signer, amount, decimals: LDR_DECIMALS }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
      getSetAuthorityInstruction({ owned: account, owner: signer, authorityType: AuthorityType.CloseAccount, newAuthority: BURNED_MARK }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    ] };
  }
  throw new Error('step must be open, fund-burn or burn');
}

// ---------------------------------------------------------------- read-only checks

/** The checks before `pay`: [{ name, ok, detail }]. Reads chain, the Worker, the verdict file and GitHub; signs nothing. */
export async function preflight({ chain, fetchImpl = fetch, s, bounty, verdicts, github = ghApi, over = [] }) {
  const out = [];
  const check = async (name, fn) => {
    try { const detail = await fn(); out.push({ name, ok: true, detail: detail ?? '' }); } catch (e) { out.push({ name, ok: false, detail: e.message }); }
  };
  const amount = (() => { try { return rewardOf(s, bounty); } catch { return null; } })();
  await check('settings', () => { const m = missingSettings(s); if (m.length) throw new Error(`missing: ${m.join(', ')}`); if (s.network !== MAINNET) throw new Error(`X402_NETWORK is ${s.network}`); });
  await check('mint', async () => { const m = checkMintForRail(await chain.getAccount(s.mint)); return `$LDR Token-2022, ${m.decimals} decimals, ${m.extensions.join(' + ')}`; });
  await check('reward', () => {
    const b = s.bounties.find((x) => x.id === bounty);
    if (bounty !== 'b-rehearsal' && !['open', 'in-progress'].includes(b?.status)) throw new Error(`${bounty} is ${b?.status ?? 'unknown'}: only an open bounty is paid`);
    if (amount == null) throw new Error(`${bounty} has no reward_ldr`); if (s.caps.perBounty != null && amount > BigInt(s.caps.perBounty)) throw new Error(`reward ${amount} is over caps.perBounty`); return `${amount} raw units`; });
  const rewardAccount = await rewardAccountFor(s.vault, bounty);
  await check('reward_account', async () => {
    const r = await readTokenAccount(chain, rewardAccount);
    if (!r) throw new Error(`${rewardAccount} does not exist: run tx open ${bounty}`);
    if (r.owner !== s.vault || r.mint !== s.mint) throw new Error(`${rewardAccount} is not the vault's $LDR account`);
    if (r.amount < amount) throw new Error(`${rewardAccount} holds ${r.amount}, less than the reward ${amount}`);
    if (r.delegate !== s.payout || r.delegatedAmount !== amount) throw new Error(`delegate ${r.delegate} for ${r.delegatedAmount}; needs ${s.payout} for exactly ${amount}`);
    return `${rewardAccount} holds ${amount}; payout key approved for exactly that`;
  });
  // Anyone can send SOL to the payout key, so a balance is reported, never a stop: it is only the transfer authority,
  // and the facilitator pins the sponsor as the fee payer.
  await check('payout_key', async () => { const l = await chain.getBalance(s.payout); return l ? `holds ${l} lamports (unexpected; it never pays fees)` : 'holds no SOL'; });
  await check('sponsor', async () => { const l = await chain.getBalance(s.sponsor); if (l < SPONSOR_MIN) throw new Error(`the sponsor holds ${l} lamports; fund it with at least ${SPONSOR_MIN}`); return `${l} lamports`; });
  await check('facilitator', async () => {
    const r = await fetchImpl(`${s.facilitatorUrl.replace(/\/$/, '')}/supported`);
    if (r.status !== 200) throw new Error(`${s.facilitatorUrl}/supported answered ${r.status} (deployed, with X402_SPONSOR_KEY set?)`);
    const kind = (await r.json()).kinds?.find((k) => k.network === MAINNET && k.scheme === 'exact' && k.x402Version === 2);
    if (kind?.extra?.feePayer !== s.sponsor) throw new Error(`the facilitator's fee payer is ${kind?.extra?.feePayer}, not ${s.sponsor}`);
    return `reachable; fee payer ${s.sponsor}`;
  });
  let verdict = null;
  let served = [];
  await check('verdict', async () => {
    const list = verdicts ?? (await (await fetchImpl(s.verdictsUrl)).json()).verdicts;
    const passed = [];
    for (const v of list ?? []) if (v?.bounty === bounty && v.network === MAINNET && (await verifyVerdict(v, s.checkerPubkey))) passed.push(v);
    if (!passed.length) throw new Error(`no verdict for ${bounty} signed by ${s.checkerPubkey} in ${s.verdictsUrl}`);
    served = passed;
    // A verdict signed here but not yet released can be the earlier solver: the served file must hold each of them
    // intact (a served copy with any field changed fails its signature and is dropped, so it does not count).
    const unreleased = (s.localVerdicts ?? []).filter((v) => v?.bounty === bounty && !passed.some((x) => sameJson(x, v)));
    if (unreleased.length) throw new Error(`registry/bounty-verdicts.json holds ${unreleased.length} verdict(s) for ${bounty} that ${s.verdictsUrl} does not serve (PR ${unreleased.map((v) => v.pr).join(', ')}): release it first, the winner may change`);
    // The same winner the agent will pay: rules 3, 8, 10 and 11 over signed data, prior wins from the agent's state.
    const st = existsSync(s.state) ? JSON.parse(readFileSync(s.state, 'utf8')) : { paid: {}, pending: {} };
    const priorWins = [...Object.values(st.paid ?? {}), ...Object.values(st.pending ?? {})].map((p) => ({ userId: p.userId ?? null, payTo: p.payTo, at: p.at }));
    const { winner, pending, ranked } = pickWinner({ submissions: passed.map((v) => ({ ...v, ok: true, verdict: v })), priorWins, now: Date.now(), author: repoOwner(s.bounties.find((b) => b.id === bounty)) });
    if (!winner) throw new Error(pending ? 'the winner is queued under fair share (rule 8)' : `no eligible verdict: ${ranked.map((r) => `#${r.pr} ${r.reason}`).join('; ')}`);
    verdict = checkVerdictShape(winner.verdict);
    if (verdict.mint !== s.mint || BigInt(verdict.amount) !== amount) throw new Error(`the verdict is for ${verdict.amount} of ${verdict.mint}, not ${amount} $LDR`);
    return `winner of ${passed.length}: ${verdict.proofSha256} to ${verdict.payTo}, pushed ${verdict.pushedAt}`;
  });
  // Rule 3 at payment time: an open pull request pushed before the winner, passing or still running, with no verdict for
  // its current head, may be the real winner. It is signed or ruled out (--over) first.
  await check('candidates', () => {
    if (!verdict) throw new Error('no verdict');
    if (bounty === 'b-rehearsal') return 'rehearsal: no pull requests';
    const earlier = earlierOpen({ record: verdict, api: github, existing: served, over });
    if (earlier.length) throw new Error(`#${earlier.join(', #')} pushed before the winner for ${bounty}, its audit passed or is still running, and it has no verdict: sign it, or rule it out and pass --over <pr>`);
    return 'no earlier open pull request is undecided';
  });
  await check('pay_to', async () => {
    if (!verdict) throw new Error('no verdict');
    const a = await chain.getAccount(verdict.payTo);
    if (a && a.owner !== SYSTEM_PROGRAM) throw new Error(`${verdict.payTo} is owned by ${a.owner}, not a wallet`);
    return a ? 'a wallet' : 'a new wallet (no account yet)';
  });
  await check('proof_bytes', async () => {
    if (!verdict) throw new Error('no verdict');
    const r = await fetchImpl(verdict.proofUrl);
    if (!r.ok) throw new Error(`${verdict.proofUrl} answered ${r.status}`);
    if ((await sha256Hex(new Uint8Array(await r.arrayBuffer()))) !== verdict.proofSha256) throw new Error(`${verdict.proofUrl} does not hash to ${verdict.proofSha256}`);
    return 'proofUrl serves the passed bytes';
  });
  await check('worker_402', async () => {
    if (!verdict) throw new Error('no verdict');
    const r = await fetchImpl(`${s.origin}${proofPath(bounty, verdict.proofSha256, verdict.pr)}`);
    if (r.status !== 402) throw new Error(`the Worker answered ${r.status}, not 402`);
    const offer = decodeHeader(r.headers.get('payment-required')).accepts?.find((a) => a.network === MAINNET);
    if (!sameJson(offer, requirementsFor(verdict, s.sponsor))) throw new Error(`the 402 differs from the order: ${JSON.stringify(offer)}`);
    return 'the 402 equals the order built from the verdict';
  });
  await check('agent_state', async () => {
    if (!s.state) throw new Error('no state file set');
    const st = existsSync(s.state) ? JSON.parse(readFileSync(s.state, 'utf8')) : { paid: {}, pending: {} };
    if (st.paid?.[bounty]) throw new Error(`${bounty} is already paid (${st.paid[bounty].sig})`);
    if (Object.keys(st.pending ?? {}).length) throw new Error(`pending payouts: ${Object.keys(st.pending).join(', ')}; run reconcile first`);
    // The caps and fair share count from this file: a missing or stale copy must not restart them from nothing. A spent
    // reward account is a payout unless the public ledger records its revoke (a bounty withdrawn unpaid).
    const revoked = new Set(s.spends && existsSync(s.spends) ? JSON.parse(readFileSync(s.spends, 'utf8')).entries.filter((e) => e.kind === 'revoke').map((e) => e.bounty) : []);
    const unrecorded = [];
    for (const id of [...s.bounties.filter((b) => b.reward_ldr != null).map((b) => b.id), ...(s.rehearsal ? ['b-rehearsal'] : [])]) {
      if (!st.paid?.[id] && !st.pending?.[id] && !revoked.has(id) && spent(await readTokenAccount(chain, await rewardAccountFor(s.vault, id)))) unrecorded.push(id);
    }
    if (unrecorded.length) throw new Error(`the chain shows ${unrecorded.join(', ')} paid or revoked, but ${s.state} has no record of it: restore the state file; for a bounty withdrawn unpaid, record its revoke in registry/fund-spends.json ("kind": "revoke", "bounty")`);
    return existsSync(s.state) ? 'nothing pending' : `${s.state} will be created`;
  });
  return { checks: out, verdict, rewardAccount, amount };
}

// ---------------------------------------------------------------- commands

const rpcUrl = () => process.env.SOLANA_RPC_URL || 'https://solana-rpc.publicnode.com';
async function mainnetChain() {
  const chain = rpcChain(rpcUrl());
  const genesis = await chain.rpc.getGenesisHash().send();
  if (`solana:${genesis.slice(0, 32)}` !== MAINNET) throw new Error(`the RPC is not mainnet (genesis ${genesis})`);
  return chain;
}
/** A solana-keygen key file. Errors never quote the file: a JSON.parse message would print the start of a secret. */
export async function keyFile(path) {
  const refused = () => new Error(`${path} is not a key file (a JSON array of 64 numbers)`);
  let bytes;
  try { bytes = Uint8Array.from(JSON.parse(readFileSync(resolve(path), 'utf8'))); } catch { throw refused(); }
  try { return await createKeyPairSignerFromBytes(bytes); } catch { throw refused(); } finally { bytes.fill(0); }
}

async function plan(s, chain) {
  const lines = [];
  const m = checkMintForRail(await chain.getAccount(s.mint));
  lines.push(`$LDR ${s.mint}: Token-2022, ${m.decimals} decimals, extensions ${m.extensions.join(' + ')}; reward and burn accounts are ${m.accountSize} bytes (rent ${await chain.rentExempt(m.accountSize)} lamports each).`);
  lines.push(`Vault (fund wallet) ${s.vault}: ${await chain.getBalance(s.vault)} lamports; its $LDR account ${await ataFor(s.vault, s.mint)} holds ${(await readTokenAccount(chain, await ataFor(s.vault, s.mint)))?.amount ?? 0n} raw units.`);
  const missing = missingSettings(s);
  lines.push(missing.length ? `Settings still missing: ${missing.join('; ')}.` : 'Settings complete.');
  if (s.sponsor) lines.push(`Sponsor ${s.sponsor}: ${await chain.getBalance(s.sponsor)} lamports.`);
  const ids = [...s.bounties.filter((b) => ['open', 'in-progress'].includes(b.status)).map((b) => b.id), ...(s.rehearsal ? ['b-rehearsal'] : [])];
  for (const id of ids) {
    const b = s.bounties.find((x) => x.id === id);
    const amount = rewardOf(s, id);
    const ra = await rewardAccountFor(s.vault, id);
    const r = await readTokenAccount(chain, ra);
    const next = amount == null ? `buy the reward (${b.reward_sol} SOL of $LDR, Jupiter, into the vault), then set reward_ldr in registry/bounties.json`
      : spent(r) ? 'spent (paid or revoked): nothing to open; a reopened bounty needs a new id'
      : !r || r.amount < amount || r.delegate !== s.payout || r.delegatedAmount !== amount ? `node scripts/x402-mainnet.mjs tx open ${id}`
        : `open; waits for a reviewed, signed verdict (node scripts/x402-mainnet.mjs preflight ${id})`;
    lines.push(`${id}${b ? ` (${b.reward_sol} SOL)` : ''}: reward ${amount ?? 'not bought'}; reward account ${ra} ${r ? `holds ${r.amount}, delegate ${r.delegate ?? 'none'} for ${r.delegatedAmount}` : 'not created'}; burn account ${await burnAccountFor(s.vault, id)}.\n  next: ${next}`);
  }
  return lines.join('\n');
}

export async function main(argv) {
  const { values: f, positionals: pos } = parseArgs({ args: argv, allowPositionals: true, options: {
    'pay-to': { type: 'string' }, amount: { type: 'string' }, bought: { type: 'string', multiple: true }, 'proof-url': { type: 'string' }, 'payout-key': { type: 'string' }, 'sponsor-key': { type: 'string' }, verdicts: { type: 'string' }, over: { type: 'string', multiple: true }, reset: { type: 'boolean' } } });
  const s = loadSettings();
  const [cmd] = pos;
  if (cmd === 'plan') { console.log(await plan(s, await mainnetChain())); return 0; }
  if (cmd === 'tx') {
    const [, step, bounty] = pos;
    const chain = await mainnetChain();
    const { account, instructions, done } = await stepInstructions(chain, { step, bounty, payout: s.payout, amount: await stepAmount(chain, s, step, bounty), bought: f.bought ?? [], spends: s.spends });
    if (done) { console.log(`${step} ${bounty}: already done on chain (${account}). Nothing to sign.`); return 0; }
    const tx = unsignedTx(s.vault, instructions, await chain.blockhash());
    console.log([
      `${step} ${bounty}: ${instructions.length} instruction(s) on ${account}, fee payer and only signer the vault ${s.vault}.`,
      'Unsigned. Sign it in the fund wallet within about a minute (the blockhash expires), or re-run for a fresh one.',
      `base64 (wire transaction):\n${tx.base64}`,
      `base58 (message, for an import such as Squads "import transaction"):\n${tx.base58}`,
      `After it lands: node scripts/x402-mainnet.mjs ${step === 'open' ? `plan` : step === 'fund-burn' ? `tx burn ${bounty}` : 'plan'}. Keep the signature; the ledger steps are in the operator runbook.`,
    ].join('\n\n'));
    return 0;
  }
  if (cmd === 'preflight' || cmd === 'pay' || cmd === 'reconcile') {
    const bounty = pos[1];
    const chain = await mainnetChain();
    const verdicts = f.verdicts ? JSON.parse(readFileSync(f.verdicts, 'utf8')).verdicts : undefined;
    if (cmd === 'reconcile') return runAgent(cmd, s, chain, bounty, f, null);
    const pf = await preflight({ chain, s, bounty, verdicts, over: f.over ?? [] });
    for (const c of pf.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.detail}`);
    if (pf.checks.some((c) => !c.ok)) { console.log('Not ready.'); return 1; }
    if (cmd === 'preflight') { console.log(`Ready: node scripts/x402-mainnet.mjs pay ${bounty} --payout-key <file> --sponsor-key <file>`); return 0; }
    return runAgent(cmd, s, chain, bounty, f, pf);
  }
  if (cmd === 'rehearsal') return rehearsal(s, f, { chain: s.rehearsal ? await mainnetChain() : null });
  console.error('usage: node scripts/x402-mainnet.mjs plan | tx open|fund-burn|burn <bounty> [--bought <sig>...] | preflight <bounty> | rehearsal --pay-to <wallet> --amount <raw> | pay|reconcile <bounty> --payout-key <file> --sponsor-key <file>');
  return 1;
}

export async function runAgent(cmd, s, chain, bounty, f, pf) {
  if (!f['payout-key'] || !f['sponsor-key']) throw new Error('--payout-key and --sponsor-key are required');
  // reconcile signs nothing, so it also runs with payouts switched off (recovery during a shutdown).
  if (cmd !== 'reconcile' && s.mainnetEnabled !== true) throw new Error('mainnet payouts are off: set "mainnetEnabled": true in the agent settings file (mainnet.json) once the runbook steps before it are done');
  const [payout, sponsor] = [await keyFile(f['payout-key']), await keyFile(f['sponsor-key'])];
  if (payout.address !== s.payout) throw new Error(`--payout-key is ${payout.address}, not X402_PAYOUT_PUBKEY ${s.payout}`);
  if (sponsor.address !== s.sponsor) throw new Error(`--sponsor-key is ${sponsor.address}, not X402_FEE_PAYER ${s.sponsor}`);
  mkdirSync(dirname(s.state), { recursive: true });
  const amount = rewardOf(s, bounty);
  const agent = createPayoutAgent({
    chain, payout, network: MAINNET, origin: s.origin, mint: s.mint, decimals: LDR_DECIMALS, sponsor: s.sponsor, checkerPubkey: s.checkerPubkey,
    loadVerdicts: async () => (f.verdicts ? JSON.parse(readFileSync(f.verdicts, 'utf8')) : await (await fetch(s.verdictsUrl)).json()).verdicts,
    bounties: { [bounty]: { amount, rewardAccount: await rewardAccountFor(s.vault, bounty), author: repoOwner(s.bounties.find((b) => b.id === bounty)) } },
    caps: { perBounty: BigInt(s.caps.perBounty), perMonth: BigInt(s.caps.perMonth) }, state: fileState(s.state), fetchImpl: fetch,
    // Mainnet needs Kay's switch in the agent settings file (mainnet.json) and the preflight that just passed (reconcile only reads).
    mainnet: { enabled: s.mainnetEnabled === true || cmd === 'reconcile', preflight: pf ? pf.checks : [{ name: 'reconcile', ok: true }] },
    ensureRecipientAta: (owner) => ensureRecipientAta(chain, sponsor, owner, s.mint),
  });
  if (cmd === 'reconcile') { console.log(`${bounty}: ${await agent.reconcile(bounty)}`); return 0; }
  const v = pf.verdict;
  const out = await agent.pay({ url: `${s.origin}${proofPath(bounty, v.proofSha256, v.pr)}`, verdict: v, payoutTxt: v.payTo });
  console.log(JSON.stringify({ bounty, paid: String(out.amount), to: v.payTo, sig: out.sig, solverAccountSig: out.ataSig, sponsorLamports: out.lamports, memo: out.memo, proofOk: out.proofOk }, null, 2));
  console.log(`Next: set "mainnetEnabled": false, then the matching buy-and-burn of exactly ${out.amount}: node scripts/x402-mainnet.mjs tx fund-burn ${bounty} --bought <fill sig>... (ledger: see the operator runbook)`);
  return 0;
}

/**
 * b-rehearsal: a small payout to a wallet Kay names, through the same verdict, Worker, facilitator and agent. An existing
 * record is replaced only with --reset, and never once its verdict is signed or its reward account exists.
 */
export async function rehearsal(s, f, { chain, fetchImpl = fetch, file = REHEARSAL_RECORD } = {}) {
  const payTo = f['pay-to'];
  const amount = f.amount;
  if (!payTo || !rehearsalAmountOk(amount)) throw new Error(`--pay-to <wallet> and --amount <raw units, 1 to ${REHEARSAL_MAX}> are required`);
  if (s.rehearsal) {
    const ra = await rewardAccountFor(s.vault, 'b-rehearsal');
    if ((s.localVerdicts ?? []).some((v) => v?.bounty === 'b-rehearsal') || (await readTokenAccount(chain, ra))) {
      throw new Error(`the rehearsal record is frozen: its verdict is signed (registry/bounty-verdicts.json) or its reward account ${ra} exists. A different rehearsal needs a new bounty id`);
    }
    if (!f.reset) throw new Error(`${file} exists (${s.rehearsal.verdict?.amount} raw to ${s.rehearsal.verdict?.payTo}); pass --reset to replace it`);
  }
  // The "proof" is a pinned public file: what matters is that its bytes hash to the signed proofSha256.
  const proofUrl = f['proof-url'] ?? 'https://raw.githubusercontent.com/kaylum54/lean-directory/c9c1ec5cfde2fbe2616e056b944106e34d95c5a7/LICENSE';
  const r = await fetchImpl(proofUrl);
  if (!r.ok) throw new Error(`${proofUrl} answered ${r.status}`);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const verdict = {
    amount, bounty: 'b-rehearsal', checkedAt: now, commit: proofUrl.match(/\/([0-9a-f]{40})\//)?.[1] ?? '0'.repeat(40), decimals: LDR_DECIMALS, mint: s.mint,
    network: MAINNET, payTo, proofSha256: await sha256Hex(new Uint8Array(await r.arrayBuffer())), proofUrl, pushedAt: now,
    accountCreatedAt: '2000-01-01T00:00:00Z', login: 'rehearsal', pr: 0, userId: 0, // no solver: Kay's own rehearsal
  };
  checkVerdictShape(verdict);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ rehearsal: true, about: 'Kay\'s mainnet rehearsal (docs/bounties/PAYOUTS.md). Unsigned until sign-verdict.mjs.', verdict }, null, 2)}\n`);
  console.log([
    `Wrote ${file}: b-rehearsal pays ${amount} raw units of $LDR to ${payTo}.`,
    `Reward account: ${await rewardAccountFor(s.vault, 'b-rehearsal')}. Steps, in order (the operator runbook):`,
    `1. node scripts/sign-verdict.mjs rehearsal ${file} --key <absolute checker key path> --reviewed rehearsal`,
    `2. release registry/bounty-verdicts.json to the public repo; check X402_VERDICTS_URL serves the signed entry`,
    `3. buy the reward into the vault, then node scripts/x402-mainnet.mjs tx open b-rehearsal (sign in the fund wallet)`,
    `4. node scripts/x402-mainnet.mjs preflight b-rehearsal`,
    `5. node scripts/x402-mainnet.mjs pay b-rehearsal --payout-key <file> --sponsor-key <file>`,
    `6. the matching buy-and-burn and the ledger entries`,
  ].join('\n'));
  return 0;
}

