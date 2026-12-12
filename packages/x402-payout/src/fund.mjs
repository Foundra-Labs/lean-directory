// Fund-side operations, signed by the fund vault (devnet: a fresh key; mainnet: the fund wallet or its Squads vault).
import { generateKeyPairSigner, createAddressWithSeed, address } from '@solana/kit';
import { getCreateAccountInstruction, getCreateAccountWithSeedInstruction } from '@solana-program/system';
import {
  TOKEN_2022_PROGRAM_ADDRESS, AuthorityType, getMintSize, getTokenSize, getInitializeMint2Instruction, getInitializeAccount3Instruction,
  getMintToCheckedInstruction, getApproveCheckedInstruction, getBurnCheckedInstruction, getSetAuthorityInstruction, findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction, getTokenDecoder, getMintDecoder,
} from '@solana-program/token-2022';
import { MEMO_PROGRAM_ADDRESS } from '@x402/svm';
import { sendIxs } from './chain.mjs';

export const LDR_DECIMALS = 6; // mainnet $LDR (63SErNtBMa4oM2P2QFFu62YTzuNQCtxwBufH5rLHpump): Token-2022, 6 decimals
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
// Set as close authority in the same transaction as the burn: the chain itself then says "this payout's burn is done".
export const BURNED_MARK = address('1nc1nerator11111111111111111111111111111111');

/** Devnet stand-in for $LDR: Token-2022, 6 decimals, no extensions, no freeze authority, mint authority = vault. */
export async function createStandInMint(chain, vault) {
  const mint = await generateKeyPairSigner();
  const space = getMintSize();
  const sig = await sendIxs(chain, vault, [
    getCreateAccountInstruction({ payer: vault, newAccount: mint, lamports: await chain.rentExempt(space), space, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    getInitializeMint2Instruction({ mint: mint.address, decimals: LDR_DECIMALS, mintAuthority: vault.address, freezeAuthority: null }),
  ]);
  return { mint: mint.address, sig };
}

/** Each bounty's reward, and each payout's matching buy, sits in its own Token-2022 account at a derivable address. */
export const rewardSeed = (bountyId) => `lean-bounty:${bountyId}`;
export const burnSeed = (bountyId) => `lean-burn:${bountyId}`;
const seeded = (vault, seed) => createAddressWithSeed({ baseAddress: vault, programAddress: TOKEN_2022_PROGRAM_ADDRESS, seed });
export const rewardAccountFor = (vault, bountyId) => seeded(vault, rewardSeed(bountyId));
export const burnAccountFor = (vault, bountyId) => seeded(vault, burnSeed(bountyId));

const opt = (o) => (o.__option === 'Some' ? o.value : null);
export const ataFor = async (owner, mint) => (await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS }))[0];

// Mint extensions that need nothing on a token account and do not change what a transfer moves. Anything else (a
// transfer fee, a transfer hook, non-transferable, confidential transfers, pausable, ...) changes account size or the
// exact-amount guarantee the rail relies on, so the rail refuses such a mint rather than guess.
const SAFE_MINT_EXTENSIONS = new Set(['MetadataPointer', 'TokenMetadata']);

/**
 * Read a mint account ({ owner, data }) and say whether the rail can use it: Token-2022, `decimals` as expected, only
 * MetadataPointer and TokenMetadata extensions. Returns { decimals, extensions, accountSize, mintAuthority, freezeAuthority }.
 * accountSize is what a reward or burn account needs: the base Token-2022 account, since neither extension requires an
 * account extension (mainnet $LDR, read 11 Dec 2026: 165 bytes).
 */
export function checkMintForRail(account, { decimals = LDR_DECIMALS } = {}) {
  if (!account) throw new Error('mint account not found');
  if (account.owner !== TOKEN_2022_PROGRAM_ADDRESS) throw new Error(`mint is owned by ${account.owner}, not Token-2022`);
  const m = getMintDecoder().decode(account.data);
  if (m.decimals !== decimals) throw new Error(`mint has ${m.decimals} decimals, expected ${decimals}`);
  const extensions = (opt(m.extensions) ?? []).map((e) => e.__kind);
  const unsafe = extensions.filter((k) => !SAFE_MINT_EXTENSIONS.has(k));
  if (unsafe.length) throw new Error(`mint has ${unsafe.join(', ')}; the payout rail supports only ${[...SAFE_MINT_EXTENSIONS].join(' and ')}`);
  return { decimals: m.decimals, extensions, accountSize: getTokenSize(), mintAuthority: opt(m.mintAuthority), freezeAuthority: opt(m.freezeAuthority) };
}

export async function readTokenAccount(chain, addr) {
  const acc = await chain.getAccount(addr);
  if (!acc) return null;
  if (acc.owner !== TOKEN_2022_PROGRAM_ADDRESS) throw new Error(`${addr} is not a Token-2022 account`);
  const t = getTokenDecoder().decode(acc.data);
  return { mint: t.mint, owner: t.owner, amount: t.amount, delegate: opt(t.delegate), delegatedAmount: t.delegatedAmount, closeAuthority: opt(t.closeAuthority) };
}

/** A vault-owned Token-2022 account at vault + seed, created if missing. Returns its signature or null. */
async function ensureSeededAccount(chain, vault, mint, seed, addr) {
  if (await chain.getAccount(addr)) return null;
  const space = getTokenSize();
  return sendIxs(chain, vault, [
    getCreateAccountWithSeedInstruction({ payer: vault, newAccount: addr, baseAccount: vault, base: vault.address, seed, amount: await chain.rentExempt(space), space, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    getInitializeAccount3Instruction({ account: addr, mint, owner: vault.address }),
  ]);
}

/**
 * Buyers bring $LDR into a token account the vault owns. `buy({ amount, into })` returns { sig }.
 * Devnet: there is no market for the stand-in, so the buy is a MintToChecked by the vault (the mint authority).
 * Mainnet: swaps the fund wallet signs itself, spread over 12 to 24 hours (fund policy rule 5), signed by Kay; documented
 * in docs/bounties/PAYOUTS.md and deliberately not implemented here.
 */
export const devnetMintBuyer = (chain, vault, mint) => ({
  kind: 'devnet-mint',
  async buy({ amount, into }) {
    // A nonce memo keeps two equal buys in one blockhash window from being deduplicated into one transaction.
    const nonce = { programAddress: MEMO_PROGRAM_ADDRESS, accounts: [], data: new TextEncoder().encode(`ldr-devnet-buy:${crypto.randomUUID()}`) };
    return { sig: await sendIxs(chain, vault, [getMintToCheckedInstruction({ mint, token: into, mintAuthority: vault, amount, decimals: LDR_DECIMALS }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }), nonce]) };
  },
});
/**
 * Mainnet buyer: a stub. It never trades; it throws the swaps Kay signs by hand. Each swap is signed by the vault and
 * fills into its own $LDR account, so `--bought` can prove it (the vault pays and receives in one transaction; a Jupiter
 * Recurring fill is keeper-executed from the order's escrow and is refused). A second, exact TransferChecked moves the
 * amount into the bounty's account (scripts/x402-mainnet.mjs prints that transaction).
 */
export const jupiterSwapBuyer = ({ vault, mint = 'LDR_MINT', hours = '12 to 24', script = 'node scripts/x402-mainnet.mjs' } = {}) => ({
  kind: 'jupiter-swap',
  async buy({ amount, into, bountyId = '<bounty>', purpose = 'reward' }) {
    const ui = `${amount / 10n ** BigInt(LDR_DECIMALS)}.${String(amount % 10n ** BigInt(LDR_DECIMALS)).padStart(LDR_DECIMALS, '0')}`;
    throw Object.assign(new Error([
      `Kay signs these swaps; nothing here trades on mainnet.`,
      `1. jup.ag > Swap, signed by the vault ${vault ?? '<vault>'} itself (not a Recurring order): sell SOL, buy ${mint}, in several swaps over ${hours} hours (fund policy rule 5),`,
      `   together at least ${ui} $LDR (${amount} raw units). They fill into the vault's own $LDR account.`,
      `2. When they have landed, move exactly ${amount} raw units into ${into}:`,
      `   ${script} tx ${purpose === 'burn' ? `fund-burn ${bountyId} --bought <fill sig>...` : `open ${bountyId}`}   (prints the transaction for you to sign)`,
      purpose === 'burn' ? '3. tx fund-burn records the fill signatures in registry/fund-spends.json itself; do not add them by hand.' : '3. Record the swap signatures as reward_buy entries in registry/fund-spends.json.',
    ].join('\n')), { manualOrder: { amount: String(amount), into, mint, hours } });
  },
});

/**
 * Open a bounty: create its reward account (owner = vault), approve the payout key as delegate for exactly the
 * reward, then buy the reward into it. The delegate allowance is the on-chain per-bounty cap.
 * Resumable: if the account is already open (same mint, owner, delegate, allowance), only the shortfall is bought.
 */
export async function openBounty(chain, { vault, mint, payoutDelegate, bountyId, amount, buyer }) {
  const rewardAccount = await rewardAccountFor(vault.address, bountyId);
  const existing = await readTokenAccount(chain, rewardAccount);
  let openSig = null;
  if (existing) {
    if (existing.mint !== mint || existing.owner !== vault.address || existing.delegate !== payoutDelegate || existing.delegatedAmount !== amount) {
      throw new Error(`reward account for ${bountyId} exists but is not this opening (mint, owner, delegate or allowance differ)`);
    }
  } else {
    const space = getTokenSize();
    openSig = await sendIxs(chain, vault, [
      getCreateAccountWithSeedInstruction({ payer: vault, newAccount: rewardAccount, baseAccount: vault, base: vault.address, seed: rewardSeed(bountyId), amount: await chain.rentExempt(space), space, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
      getInitializeAccount3Instruction({ account: rewardAccount, mint, owner: vault.address }),
      getApproveCheckedInstruction({ source: rewardAccount, mint, delegate: payoutDelegate, owner: vault, amount, decimals: LDR_DECIMALS }),
    ]);
  }
  const have = existing?.amount ?? 0n;
  if (have > amount) throw new Error(`reward account for ${bountyId} holds more than the reward`);
  const buySig = have < amount ? (await buyer.buy({ amount: amount - have, into: rewardAccount })).sig : null;
  return { rewardAccount, openSig, buySig };
}

/** x402 `exact` pays into the recipient's ATA but never creates it: the fund does, idempotently, in its own transaction. */
export async function ensureRecipientAta(chain, payer, owner, mint) {
  const ata = await ataFor(owner, mint);
  if (await chain.getAccount(ata)) return { ata, sig: null };
  const sig = await sendIxs(chain, payer, [getCreateAssociatedTokenIdempotentInstruction({ payer, ata, owner, mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS })]);
  return { ata, sig };
}

/**
 * Buy the payout's amount into its own burn account (vault + "lean-burn:<bounty>"), so the burn can never touch other
 * $LDR the fund holds. Idempotent from chain state: it buys only the shortfall, at most 3 times, and does nothing once
 * the account carries the burned mark. Refuses if the account holds more than the amount.
 */
export async function buyForBurn(chain, { vault, mint, amount, buyer, bountyId = 'unnamed' }) {
  const account = await burnAccountFor(vault.address, bountyId);
  const createSig = await ensureSeededAccount(chain, vault, mint, burnSeed(bountyId), account);
  const buySigs = [];
  for (let i = 0; ; i++) {
    const acc = await readTokenAccount(chain, account);
    if (acc.owner !== vault.address || acc.mint !== mint) throw new Error(`burn account ${account} is not the vault's ${mint} account`);
    if (acc.closeAuthority === BURNED_MARK) return { account, createSig, buySigs, alreadyBurned: true };
    if (acc.amount === amount) return { account, createSig, buySigs, alreadyBurned: false };
    if (acc.amount > amount) throw new Error(`burn account holds ${acc.amount}, more than the payout ${amount}; a human decides`);
    if (i === 3) throw new Error(`burn account holds ${acc.amount} of ${amount} after 3 buys; finish the buy, then burn`);
    buySigs.push((await buyer.buy({ amount: amount - acc.amount, into: account })).sig);
  }
}

/** Burn exactly the burn account's balance, which must equal the amount, and mark it burned in the same transaction. */
export async function burnBought(chain, { vault, mint, amount, bountyId = 'unnamed' }) {
  const account = await burnAccountFor(vault.address, bountyId);
  const acc = await readTokenAccount(chain, account);
  if (!acc) throw new Error(`no burn account for ${bountyId}; buy first`);
  if (acc.closeAuthority === BURNED_MARK) return { burnSig: null, alreadyBurned: true };
  if (acc.amount !== amount) throw new Error(`burn account holds ${acc.amount}, not the payout ${amount}; refusing to burn`);
  const burnSig = await sendIxs(chain, vault, [
    getBurnCheckedInstruction({ account, mint, authority: vault, amount, decimals: LDR_DECIMALS }),
    getSetAuthorityInstruction({ owned: account, owner: vault, authorityType: AuthorityType.CloseAccount, newAuthority: BURNED_MARK }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
  ]);
  return { burnSig, alreadyBurned: false };
}

export async function buyAndBurn(chain, args) {
  const bought = await buyForBurn(chain, args);
  if (bought.alreadyBurned) return { ...bought, burnSig: null };
  return { ...bought, buySig: bought.buySigs[0] ?? null, ...(await burnBought(chain, args)) };
}

// SOL the fund spent per transaction, noted by the agent when it confirms a payout (fee + the solver ATA rent it paid).
const spentBySig = new Map();
export const noteSpend = (sig, lamports) => { if (sig != null && lamports != null) spentBySig.set(sig, Number(lamports)); };

/** Rows in the shape registry/fund.json uses, plus the matching registry/fund-spends.json entry. */
export function ledgerRow({ sig, kind, tokens, bounty, proofSha256 = null, network, lamports, accountSig, time = new Date().toISOString() }) {
  return {
    sig, time, failed: false, kind, lamports: Number(lamports ?? spentBySig.get(sig) ?? 0), tokens: String(tokens), bounty, proofSha256, network,
    ...(accountSig ? { accountSig } : {}),
  };
}
export const spendEntry = (row, what) => ({ sig: row.sig, date: row.time.slice(0, 10), kind: row.kind, what, receipt: row.proofSha256 });
