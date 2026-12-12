// /proof and /v1/proof: every trust claim about $LDR and the fund, read from Solana when the page loads
// (edge-cached for at most TTL seconds, and only when every read answered). A row says "holds" only from
// a read that answered and decoded; a failed read says "not readable right now", never "holds".
// Addresses: registry/proof.json and registry/fund.json. Chain reads go through programs-client.mjs.
import CFG from '../../../registry/proof.json' with { type: 'json' };
import { FUND_POLICY } from '../../../registry/fund-policy.mjs';
import { needsEntry, unexplained } from '../../../registry/fund-rules.mjs';
import { b64, contextFor, fetchChainFacts, findProgramAddress, getJson, UpstreamError } from '../../../registry/programs-client.mjs';
import { PUBLIC_RPC } from '../../../registry/verify.mjs';
import {
  decodeBase58, decodeMintAccount, encodeBase58, scanToken2022Extensions,
  SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_2022_DANGEROUS_EXTENSIONS,
} from '../../../packages/mint-proof/src/index.mjs';
import { FUND, SPENDS, page } from './fund-page.mjs';
import { esc } from './tool-page.mjs';

export { CFG };

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const STREAMFLOW = 'strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m';
export const SQUADS_V4 = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
const MULTISIG_DISC = 'e07479ba44a14fec'; // sha256("account:Multisig")[0..8], Anchor's account discriminator
const TOKEN_PROGRAMS = [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
// Extensions that can move, freeze, block or tax holders' tokens: mint-proof's dangerous set plus the
// confidential-transfer authorities (4, 16, 24) and PermissionedBurn (28).
const RISKY = new Set([...Object.keys(TOKEN_2022_DANGEROUS_EXTENSIONS).map(Number), 4, 16, 24, 28]);
const DUST = 1_000_000; // lamports; below this an emptied wallet counts as empty (scripts/fund-ledger.mjs uses the same line)
export const SIG_LIMIT = 25;
const TTL = 60;
const CACHE_KEY = 'https://proof-page.cache/v1';
const GITHUB = 'https://github.com/kaylum54/lean-directory';

export const LABEL = { holds: 'Holds', 'not-yet': 'Does not hold yet', fails: 'Does not hold', unreadable: 'Not readable right now' };

const utf8 = new TextEncoder();
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const keyAt = (b, o) => encodeBase58(b.subarray(o, o + 32));
const optKey = (b, o) => (b.subarray(o, o + 32).every((x) => x === 0) ? null : keyAt(b, o));
const utc = (d) => `${new Date(d).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
const utcSec = (s) => utc(Number(s) * 1000);
const sol = (l) => (l / 1e9).toFixed(4);
const nGB = (x) => Number(x).toLocaleString('en-GB');
/** Raw token units as a decimal string with thousands separators, exactly (BigInt, no float). */
export function units(raw, decimals) {
  const s = BigInt(raw).toString().padStart(decimals + 1, '0');
  const whole = BigInt(s.slice(0, s.length - decimals)).toLocaleString('en-GB');
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
const curl = (method, params, cluster = 'mainnet-beta') =>
  `curl -s ${PUBLIC_RPC[cluster]} -H 'content-type: application/json' -d '${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}'`;
const solscan = (kind, a, text) => ({ href: `https://solscan.io/${kind}/${a}`, text });

// ---------------------------------------------------------------------------------------------
// Decoders, each tested against real account bytes (test/fixtures/proof-rpc.json).

/** Squads v4 Multisig account (Anchor): create_key, config_authority, threshold, time_lock, ..., members. */
export function decodeSquadsMultisig(b) {
  if (b.length < 100 || hex(b.subarray(0, 8)) !== MULTISIG_DISC) throw new Error('not a Squads v4 Multisig account');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 94; // after transaction_index and stale_transaction_index
  if (b[o] > 1) throw new Error('bad rent_collector option tag');
  o += 1 + (b[o] ? 32 : 0) + 1; // rent_collector, bump
  const count = v.getUint32(o, true);
  o += 4;
  if (o + count * 33 > b.length) throw new Error('members run past the account');
  const members = Array.from({ length: count }, (_, i) => ({ key: keyAt(b, o + i * 33), permissions: b[o + i * 33 + 32] }));
  return { configAuthority: optKey(b, 40), threshold: v.getUint16(72, true), timeLock: v.getUint32(74, true), members };
}

/**
 * Streamflow contract (metadata) account, the fields up to the create flags. Offsets follow Streamflow's
 * Contract layout; the test checks them against the real lock: its sender, mint, escrow, creation time
 * and deposit all match the lock transaction.
 */
export function decodeStreamflow(b) {
  if (b.length < 463) throw new Error('Streamflow contract account too short');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u64 = (o) => v.getBigUint64(o, true);
  return {
    createdAt: u64(9), withdrawn: u64(17), canceledAt: u64(25), endTime: u64(33),
    sender: keyAt(b, 49), recipient: keyAt(b, 113), mint: keyAt(b, 177), escrowTokens: keyAt(b, 209),
    startTime: u64(409), netDeposited: u64(417), period: u64(425), amountPerPeriod: u64(433), cliff: u64(441), cliffAmount: u64(449),
    cancelableBySender: b[457] !== 0, cancelableByRecipient: b[458] !== 0,
  };
}

// ---------------------------------------------------------------------------------------------
// One function per claim: data already read in, [status, lines, extra] out. Pure, apart from the PDA hash.

export function mintClaim(acct) {
  if (!acct) return ['fails', ['No account exists at the mint address.']];
  if (!TOKEN_PROGRAMS.includes(acct.owner)) return ['fails', [`Owned by ${acct.owner}, which is not a token program.`]];
  let m, scan;
  try { m = decodeMintAccount(acct.data); scan = scanToken2022Extensions(acct.data); } catch { return ['unreadable', ['The account did not decode as a mint.']]; }
  if (scan.malformed) return ['unreadable', ['The Token-2022 extension list did not decode.']];
  const ext = (t) => scan.extensions.find((e) => e.type === t);
  const meta = ext(19);
  const pointer = ext(18);
  const at = (e, o) => optKey(acct.data, e.valueOffset + o);
  const metaAuth = meta ? at(meta, 0) : undefined;
  const pointerAuth = pointer ? at(pointer, 0) : null;
  const risky = scan.extensions.filter((e) => RISKY.has(e.type) || !e.known);
  const lines = [
    `Mint authority: ${m.mintAuthorityBase58 ?? 'none'}.`,
    `Freeze authority: ${m.freezeAuthorityBase58 ?? 'none'}.`,
    meta ? `Metadata update authority: ${metaAuth ?? 'none'} (metadata stored in the mint).` : 'Metadata is not stored in the mint, and this page does not read metadata kept elsewhere.',
    ...(pointer ? [`Metadata pointer authority: ${pointerAuth ?? 'none'}.`] : []),
    `Token-2022 extensions present: ${scan.extensions.map((e) => e.name).join(', ') || 'none'}.`,
    risky.length ? `Can move, freeze, block or tax holders' tokens: ${risky.map((e) => e.name).join(', ')}.` : "None of them can move, freeze, block or tax holders' tokens.",
  ];
  if (!meta) return ['unreadable', lines, { decimals: m.decimals }];
  const ok = !m.mintAuthorityBase58 && !m.freezeAuthorityBase58 && !metaAuth && !pointerAuth && !risky.length;
  return [ok ? 'holds' : 'fails', lines, { decimals: m.decimals }];
}

export async function walletClaim(accts, cfg = CFG, wallet = FUND.wallet) {
  const w = accts[wallet];
  const { vault, multisig } = cfg.fundVault;
  if (!vault || !multisig) {
    if (!w) return ['fails', [`No account exists at ${wallet}.`]];
    if (w.owner === SYSTEM_PROGRAM && w.data.length === 0) return ['not-yet', [`One key: ${wallet} is an ordinary System Program account, so one private key signs for it.`, 'Moving to a Squads multisig.']];
    return ['fails', [`${wallet} is owned by ${w.owner}, which is neither a one-key wallet nor a Squads v4 vault this page reads.`]];
  }
  const want = (await findProgramAddress([utf8.encode('multisig'), decodeBase58(multisig), utf8.encode('vault'), Uint8Array.of(0)], SQUADS_V4)).address;
  if (want !== vault) return ['fails', [`${vault} is not vault 0 of the Squads multisig ${multisig}.`]];
  const ms = accts[multisig];
  if (!ms || ms.owner !== SQUADS_V4) return ['fails', [`${multisig} is not an account of the Squads v4 program.`]];
  let d;
  try { d = decodeSquadsMultisig(ms.data); } catch { return ['unreadable', ['The multisig account did not decode.']]; }
  const voters = d.members.filter((m) => m.permissions & 2); // Squads permission bits: 1 initiate, 2 vote, 4 execute
  const left = w?.lamports ?? 0;
  const lines = [
    `Vault ${vault} belongs to Squads v4 multisig ${multisig}.`,
    `${d.threshold} of ${voters.length} voting members must approve each transaction.`,
    ...d.members.map((m) => `Member ${m.key}: ${['initiate', 'vote', 'execute'].filter((_, i) => m.permissions & (1 << i)).join(', ') || 'no permissions'}.`),
    `Time lock: ${nGB(d.timeLock)} seconds.`,
    `Config authority: ${d.configAuthority ?? 'none, so members change only by the multisig\'s own vote'}.`,
    ...(left >= DUST ? [`The old one-key wallet ${wallet} still holds ${sol(left)} SOL.`] : []),
  ];
  if (d.configAuthority || d.threshold < 2 || voters.length < d.threshold) return ['fails', lines];
  return [left >= DUST ? 'not-yet' : 'holds', lines];
}

/** First moment any locked token can be withdrawn: the cliff when it releases tokens, else one period after the start. */
const firstUnlock = (c) => (c.cliffAmount > 0n ? c.cliff : (c.cliff > c.startTime ? c.cliff : c.startTime) + c.period);

export function lockClaim({ escrow, contract, held, decimals, streamflow, nowMs, cfg = CFG, fund = FUND }) {
  if (!contract || contract.owner !== STREAMFLOW) return ['fails', [`${cfg.lock.contract} is not a Streamflow contract account.`]];
  if (!escrow || !TOKEN_PROGRAMS.includes(escrow.owner) || escrow.data.length < 72) return ['fails', [`${cfg.lock.escrowTokens} is not a token account.`]];
  if (!Number.isInteger(decimals)) return ['unreadable', ['The mint did not decode, so amounts cannot be shown.']];
  let c;
  try { c = decodeStreamflow(contract.data); } catch { return ['unreadable', ['The Streamflow contract account did not decode.']]; }
  const amount = new DataView(escrow.data.buffer, escrow.data.byteOffset).getBigUint64(64, true);
  const u = (x) => `${units(x, decimals)} $LDR`;
  const first = firstUnlock(c);
  const lines = [
    `Escrow ${cfg.lock.escrowTokens} holds ${u(amount)}.`,
    c.cliff === c.endTime && c.cliffAmount === c.netDeposited
      ? `Unlocks all ${u(c.netDeposited)} at once on ${utcSec(c.cliff)}.`
      : `First tokens unlock on ${utcSec(first)}; all of the ${u(c.netDeposited)} by ${utcSec(c.endTime)}.`,
    `Cancellable by the fund: ${c.cancelableBySender ? 'yes' : 'no'}. Cancellable by the recipient: ${c.cancelableByRecipient ? 'yes' : 'no'}.`,
    `Recipient when it unlocks: ${c.recipient}${c.recipient === fund.wallet ? ', the fund wallet' : ''}. Withdrawn so far: ${u(c.withdrawn)}.`,
    streamflow.authority
      ? `The lock runs on Streamflow's program ${STREAMFLOW}, which its upgrade authority ${streamflow.authority} can change.`
      : `The lock runs on Streamflow's program ${STREAMFLOW}, which has no upgrade authority.`,
    'Decoded from the contract account: sender, recipient, mint, escrow, start, cliff, end, amounts and the two cancel flags. Its later fields are not decoded here.',
    heldLine(held, cfg.lock.fundTokens, u, fund),
  ];
  const fails = [
    c.mint !== fund.mint && `The contract's mint is ${c.mint}, not $LDR.`,
    c.escrowTokens !== cfg.lock.escrowTokens && `The contract's escrow is ${c.escrowTokens}, not ${cfg.lock.escrowTokens}.`,
    c.sender !== fund.wallet && `The contract was funded by ${c.sender}, not the fund wallet.`,
    keyAt(escrow.data, 0) !== fund.mint && 'The escrow does not hold $LDR.',
    c.canceledAt !== 0n && `The contract was cancelled on ${utcSec(c.canceledAt)}.`,
    (c.cancelableBySender || c.cancelableByRecipient) && 'The contract can be cancelled before it unlocks.',
    BigInt(Math.floor(nowMs / 1000)) >= first && `The lock ended on ${utcSec(first)}.`,
    amount === 0n && 'The escrow is empty.',
  ].filter(Boolean);
  return [fails.length ? 'fails' : 'holds', [...fails, ...lines]];
}

/** The $LDR the fund wallet holds outside the lock, from its own $LDR account (bought for bounty rewards and burns). */
function heldLine(acct, addr, u, fund) {
  if (!acct) return `Not locked: the fund wallet's $LDR account ${addr} does not exist, so the wallet holds no $LDR outside the lock.`;
  if (!TOKEN_PROGRAMS.includes(acct.owner) || acct.data.length < 72 || keyAt(acct.data, 0) !== fund.mint || keyAt(acct.data, 32) !== fund.wallet) return `Not locked: ${addr} is not the fund wallet's $LDR account, so what the wallet holds outside the lock was not read.`;
  return `Not locked: the fund wallet's own $LDR account ${addr} holds ${u(new DataView(acct.data.buffer, acct.data.byteOffset).getBigUint64(64, true))}, bought after the lock for bounty rewards and the matching burns (policy rules 4 and 5). It can be spent by the fund wallet's key.`;
}

export function ledgerClaim(sigs, fund = FUND, spends = SPENDS.entries, where = 'the fund wallet') {
  if (!Array.isArray(sigs) || sigs.some((s) => typeof s?.signature !== 'string')) throw new UpstreamError('rpc malformed signatures');
  const known = new Set(fund.rows.map((r) => r.sig));
  const outgoing = fund.rows.filter(needsEntry);
  const missing = unexplained(fund.rows, spends);
  const newer = [...new Set(sigs.filter((s) => !known.has(s.signature)).map((s) => s.signature))];
  const lines = [
    `${outgoing.length} outgoing transactions in the ledger; ${outgoing.length - missing.length} of them have a written entry.`,
    ...missing.map((r) => `No written entry for ${r.kind} ${r.sig}.`),
    `The ledger was last rebuilt from mainnet at ${utc(fund.readAt)}.`,
    newer.length
      ? `${newer.length}${newer.length >= SIG_LIMIT ? ' or more' : ''} transactions on ${where} are newer than the ledger, so they are not classified yet.`
      : `The ${new Set(sigs.map((s) => s.signature)).size} newest transactions on ${where} are all in the ledger.`,
  ];
  return [missing.length ? 'fails' : newer.length ? 'not-yet' : 'holds', lines];
}

const PLAN = 'Plan: a Lean proof of the escrow program is in progress; its upgrade authority is removed after review.';
// What this row cannot read today (public audit P2-6, 12 Dec 2026).
const NO_ESCROW = 'Mainnet payouts do not use this program: since 12 Dec 2026 each bounty\'s reward sits in its own Token-2022 account, with the payout key approved for exactly that reward. This row does not read those accounts. The public devnet RPC often refuses reads from this server, and then this row shows Not readable right now.';
export function escrowClaim(facts, cfg = CFG) {
  const { mainnet, devnet } = cfg.escrowProgram;
  if (!mainnet) {
    const where = !facts.exists ? 'no program at that address on devnet now' : facts.authority ? `upgradeable by ${facts.authority}` : 'not upgradeable';
    return ['not-yet', [`Not on mainnet yet: devnet program ${devnet}, ${where}.`, NO_ESCROW, PLAN]];
  }
  if (!facts.exists) return ['fails', [`No program exists at ${mainnet} on mainnet.`]];
  if (!facts.checked) return ['fails', [`${mainnet} is not a program this page reads.`]];
  if (facts.mutable) return ['not-yet', [`Mainnet program ${mainnet} can still be upgraded by ${facts.authority}.`, PLAN]];
  return ['holds', [`Mainnet program ${mainnet} has no upgrade authority${facts.lastDeploySlot ? `; last deployed at slot ${nGB(facts.lastDeploySlot)}` : ''}.`]];
}

// The caps, found by a phrase each and quoted whole from the policy file.
export const POLICY_CAPS = ['No month spends', 'per listing per month', 'rolling 7 days', 'at least 7 days before', 'During the beta period'];
export function policyClaim(text = FUND_POLICY) {
  const sentences = text.split('\n').map((l) => l.replace(/\*\*|`/g, '').replace(/^(\d+\.|-)\s+/, '')).flatMap((l) => l.split(/(?<=\.)\s+(?=[A-Z])/));
  const found = POLICY_CAPS.map((k) => sentences.find((s) => s.includes(k)));
  const gone = POLICY_CAPS.filter((_, i) => !found[i]);
  if (gone.length) return ['fails', gone.map((k) => `The policy no longer contains a sentence with "${k}".`)];
  return ['holds', found, { quoted: true }];
}

// ---------------------------------------------------------------------------------------------
// Reads

async function rpc(ctx, method, params) {
  const body = await getJson(ctx.fetchImpl, 'rpc', ctx.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }, ctx.timeoutMs);
  if (body?.error || body?.result == null) throw new UpstreamError('rpc error response');
  return body.result;
}

async function readAccounts(ctx, addrs) {
  const r = await rpc(ctx, 'getMultipleAccounts', [addrs, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!Array.isArray(r.value) || r.value.length !== addrs.length) throw new UpstreamError('rpc malformed accounts');
  const one = (v) => {
    if (v === null) return null;
    if (typeof v?.owner !== 'string' || !Number.isSafeInteger(v.lamports) || typeof v.data?.[0] !== 'string') throw new UpstreamError('rpc malformed account');
    return { owner: v.owner, lamports: v.lamports, data: b64(v.data[0]) };
  };
  return { slot: r.context?.slot ?? null, accts: Object.fromEntries(addrs.map((a, i) => [a, one(r.value[i])])) };
}

const ROWS = {
  mint: "Nobody can mint more $LDR, freeze anyone's $LDR, change its metadata, or move or tax holders' tokens through a Token-2022 extension.",
  wallet: "Spending from the fund needs several people's approval through a Squads multisig vault.",
  lock: "The $LDR the fund bought on 9 and 10 Dec is locked in a Streamflow contract that nobody can cancel before it unlocks. $LDR the fund wallet holds outside the lock is listed below.",
  ledger: 'Every transaction that moves money out of the fund wallet has a written entry in the public ledger.',
  escrow: 'The bounty escrow program runs on mainnet and nobody can change its code.',
  policy: "The fund's caps on spending and payouts are written in its public policy; this row quotes them from that file.",
};

/**
 * Read every claim now. Never throws: a read that fails makes its rows "unreadable" with the reason.
 * opts: { fetchImpl, now, cfg, fund, spends, policy } (the last four for tests).
 */
export async function readProof(env = {}, { fetchImpl = fetch, now = () => new Date(), cfg = CFG, fund = FUND, spends = SPENDS.entries, policy = FUND_POLICY } = {}) {
  // SOLANA_RPC_URL serves SOLANA_CLUSTER only, as on /programs; devnet always uses the public endpoint.
  const rpcUrl = ((env.SOLANA_CLUSTER || 'mainnet-beta') === 'mainnet-beta' && env.SOLANA_RPC_URL) || PUBLIC_RPC['mainnet-beta'];
  const main = contextFor({ fetchImpl, rpcUrl });
  const dev = contextFor({ fetchImpl, rpcUrl: PUBLIC_RPC.devnet });
  const settle = (p) => p.then((value) => ({ ok: true, value, at: now().toISOString() }), (e) => ({ ok: false, reason: e instanceof UpstreamError ? e.message : 'request failed', at: now().toISOString() }));
  const { vault, multisig } = cfg.fundVault;
  const addrs = [fund.mint, fund.wallet, cfg.lock.contract, cfg.lock.escrowTokens, ...(vault && multisig ? [vault, multisig] : []), cfg.lock.fundTokens];
  const escrowId = cfg.escrowProgram.mainnet || cfg.escrowProgram.devnet;
  const [a, sf, sigs, esc] = await Promise.all([
    settle(readAccounts(main, addrs)),
    settle(fetchChainFacts(main, STREAMFLOW, { wantHash: false })),
    // Payouts and the sponsor's account rent never touch the fund wallet, so the payout sponsor is read too once it is set.
    settle(Promise.all([fund.wallet, ...(env.X402_FEE_PAYER ? [env.X402_FEE_PAYER] : [])].map((w) => rpc(main, 'getSignaturesForAddress', [w, { limit: SIG_LIMIT, commitment: 'confirmed' }]))).then((l) => (l.every(Array.isArray) ? l.flat() : l))),
    settle(fetchChainFacts(cfg.escrowProgram.mainnet ? main : dev, escrowId, { wantHash: false })),
  ]);
  const slot = a.ok ? a.value.slot : null;
  const accts = a.ok ? a.value.accts : {};
  const mint = a.ok ? mintClaim(accts[fund.mint]) : null;
  // Each row: the reads it needs; any failed one makes the row unreadable, whatever the others say.
  const build = async (id, reads, fn, extra = {}) => {
    const failed = reads.find((r) => !r.ok);
    const at = reads.map((r) => r.at).sort().at(-1) ?? null;
    if (failed) return { id, claim: ROWS[id], status: 'unreadable', label: LABEL.unreadable, lines: [`The chain could not be read just now (${failed.reason}).`], readAt: at, ...extra };
    let out;
    try { out = await fn(); } catch (e) { out = ['unreadable', [`The answer did not decode (${e instanceof UpstreamError ? e.message : 'unexpected data'}).`]]; }
    const [status, lines, more = {}] = out;
    return { id, claim: ROWS[id], status, label: LABEL[status], lines, readAt: at, ...extra, ...(more.quoted ? { quoted: true } : {}) };
  };
  const check = {
    mint: { commands: [curl('getAccountInfo', [fund.mint, { encoding: 'jsonParsed' }])], links: [solscan('token', fund.mint, 'The mint on Solscan')] },
    wallet: vault && multisig
      ? { commands: [curl('getAccountInfo', [multisig, { encoding: 'base64' }])], links: [solscan('account', multisig, 'The multisig on Solscan'), solscan('account', vault, 'The vault on Solscan')] }
      : { commands: [curl('getAccountInfo', [fund.wallet, { encoding: 'jsonParsed' }])], links: [solscan('account', fund.wallet, 'The fund wallet on Solscan')] },
    lock: {
      commands: [curl('getAccountInfo', [cfg.lock.escrowTokens, { encoding: 'jsonParsed' }]), curl('getAccountInfo', [cfg.lock.contract, { encoding: 'base64' }]), `solana program show ${STREAMFLOW} --url mainnet-beta`],
      links: [solscan('tx', cfg.lock.tx, 'The lock transaction'), solscan('account', cfg.lock.contract, 'The Streamflow contract'), solscan('account', cfg.lock.escrowTokens, 'The escrow token account')],
    },
    ledger: {
      commands: [`git clone ${GITHUB} && cd lean-directory && node scripts/fund-ledger.mjs && git diff --stat registry/fund.json`, curl('getSignaturesForAddress', [fund.wallet, { limit: SIG_LIMIT }])],
      links: [{ href: '/fund', text: 'The ledger on /fund' }, { href: `${GITHUB}/blob/main/scripts/fund-ledger.mjs`, text: 'scripts/fund-ledger.mjs' }],
    },
    escrow: {
      commands: [`solana program show ${escrowId} --url ${cfg.escrowProgram.mainnet ? 'mainnet-beta' : 'devnet'}`],
      links: [{ href: `https://explorer.solana.com/address/${escrowId}${cfg.escrowProgram.mainnet ? '' : '?cluster=devnet'}`, text: 'The program on Solana Explorer' }],
    },
    policy: { commands: [], links: [{ href: '/fund-policy.md', text: '/fund-policy.md' }, { href: `${GITHUB}/blob/main/registry/fund-policy.md`, text: 'registry/fund-policy.md on GitHub' }] },
  };
  const rows = await Promise.all([
    build('mint', [a], () => mint, { slot, check: check.mint }),
    build('wallet', [a], () => walletClaim(accts, cfg, fund.wallet), { slot, check: check.wallet }),
    build('lock', [a, sf], () => lockClaim({ escrow: accts[cfg.lock.escrowTokens], contract: accts[cfg.lock.contract], held: accts[cfg.lock.fundTokens], decimals: mint?.[2]?.decimals, streamflow: sf.value, nowMs: now().getTime(), cfg, fund }), { slot, check: check.lock }),
    build('ledger', [sigs], () => ledgerClaim(sigs.value, fund, spends, env.X402_FEE_PAYER ? 'the fund wallet and the payout sponsor' : 'the fund wallet'), { check: check.ledger }),
    build('escrow', [esc], () => escrowClaim(esc.value, cfg), { cluster: cfg.escrowProgram.mainnet ? 'mainnet-beta' : 'devnet', check: check.escrow }),
    build('policy', [], () => policyClaim(policy), { readAt: null, check: check.policy }),
  ]);
  return {
    ok: true,
    readAt: now().toISOString(),
    rpc: rpcUrl === PUBLIC_RPC['mainnet-beta'] ? rpcUrl : 'SOLANA_RPC_URL (private endpoint, not shown)',
    complete: rows.every((r) => r.status !== 'unreadable'),
    rows,
    notChecked: [
      'That the RPC node answered honestly: every chain fact here is what it returned.',
      "What Streamflow's and Squads' programs do: this page reads their accounts, not their code.",
      `Transactions newer than the ledger (${utc(fund.readAt)}) until scripts/fund-ledger.mjs classifies them.`,
      "Each bounty's reward account and the payout key's allowance on it: payouts use these, and this page does not read them yet.",
    ],
  };
}

// One refresh at a time per isolate: concurrent misses share its reads.
let refreshing = null;

/** { proof, age }: from the edge cache when a complete read is under TTL seconds old, else read now. */
export async function cachedProof(env = {}, { fetchImpl = fetch, cache = globalThis.caches?.default, now = () => new Date(), ...rest } = {}) {
  const key = new Request(CACHE_KEY);
  const nowMs = now().getTime();
  const hit = cache && (await cache.match(key));
  if (hit) {
    const age = Math.max(Number(hit.headers.get('age')) || 0, Math.floor((nowMs - Date.parse(hit.headers.get('date'))) / 1000) || 0);
    if (age < TTL) return { proof: await hit.json(), age };
  }
  refreshing ??= (async () => {
    const proof = await readProof(env, { fetchImpl, now, ...rest });
    if (cache && proof.complete) await cache.put(key, new Response(JSON.stringify(proof), { headers: { 'cache-control': `max-age=${TTL}`, date: new Date(nowMs).toUTCString() } }));
    return { proof, age: 0 };
  })().finally(() => { refreshing = null; });
  return refreshing;
}

const cacheControl = ({ proof, age }) => (proof.complete ? `public, max-age=${Math.max(0, TTL - age)}` : 'no-store');

export async function proofJson(env, opts) {
  const r = await cachedProof(env, opts);
  return new Response(JSON.stringify({ ...r.proof, ageSeconds: r.age }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cacheControl(r), 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' },
  });
}

// ---------------------------------------------------------------------------------------------
// Page

const link = ({ href, text }) => `<a href="${esc(href)}"${href.startsWith('http') ? ' rel="noopener"' : ''}>${esc(text)}</a>`;
const fact = (k, v) => `<li class="tp-row"><span class="tp-k">${k}</span><span class="tp-v">${v}</span></li>`;

function rowHtml(r) {
  const lines = r.lines.map((l) => (r.quoted ? `<li><q>${esc(l)}</q></li>` : `<li>${esc(l)}</li>`)).join('');
  const when = r.readAt ? `${esc(utc(r.readAt))}${r.slot != null ? `, slot ${esc(nGB(r.slot))}` : ''}${r.cluster === 'devnet' ? ', devnet' : ''}` : 'From registry/fund-policy.md as deployed with this site.';
  return `<li class="pf" id="${esc(r.id)}">
      <h2 class="pf-claim" id="${esc(r.id)}-h">${esc(r.claim)}</h2>
      <p class="pf-st" data-st="${esc(r.status)}"><span class="pf-mark" aria-hidden="true"></span>${esc(r.label)}${r.status === 'unreadable' ? ` <a href="/proof?retry#${esc(r.id)}">Retry</a>` : ''}</p>
      <ul class="tp-facts">
        ${fact(r.quoted ? 'Quoted' : 'Read now', `<ul class="pf-lines">${lines}</ul>`)}
        ${fact('Read at', when)}
        ${fact('Check it yourself', r.check.links.map(link).join('<br>'))}
      </ul>${r.check.commands.length ? `
      <div class="code pf-code"><pre class="code-body" tabindex="0" aria-label="Commands to check this yourself">${r.check.commands.map(esc).join('\n\n')}</pre></div>` : ''}
    </li>`;
}

export async function renderProofPage(env = {}, opts = {}) {
  const r = await cachedProof(env, opts);
  const { proof } = r;
  const count = (s) => proof.rows.filter((x) => x.status === s).length;
  const figs = Object.entries(LABEL).map(([s, label]) => [count(s), label]).filter(([n]) => n > 0);
  const res = page({
    path: '/proof',
    title: 'Proof · Lean Directory',
    desc: 'Every claim Lean Directory makes about $LDR and its fund, read from Solana when the page loads, with the call to check each one yourself.',
    h1: 'Proof',
    lede: 'Each claim we make about $LDR and the fund, read from Solana when this page loads. A claim says it holds only when the read answered; each one shows the call that checks it, so you need not trust our wording.',
    json: '/v1/proof',
    nav: '<a class="nav-link" href="/fund">Fund</a>\n    <a class="nav-link" href="/bounties">Bounties</a>',
    body: `<section class="sec" aria-labelledby="claims-h">
    <h2 class="sec-h sr" id="claims-h">Claims</h2>
    <dl class="bt-figs">
      ${figs.map(([n, label]) => `<div><dt>${esc(label)}</dt><dd>${n}</dd></div>`).join('\n      ')}
    </dl>
    <p class="tp-note">Read at ${esc(utc(proof.readAt))} from ${esc(proof.rpc)}${r.age ? `, served from a cache ${r.age} seconds old` : ''}. ${proof.complete ? `Reads are cached for at most ${TTL} seconds.` : 'A read failed, so nothing on this page was cached.'}</p>
    <ol class="pf-list">
    ${proof.rows.map(rowHtml).join('\n    ')}
    </ol>
  </section>
  <section class="sec" aria-labelledby="not-h">
    <h2 class="sec-h" id="not-h">Not checked here</h2>
    <ul class="tp-note pf-not">${proof.notChecked.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
  </section>`,
  });
  res.headers.set('cache-control', cacheControl(r));
  return res;
}
