// The ledger rule shared by scripts/fund-ledger.mjs (Node) and /proof (Worker, no node: imports).
/** Ledger kinds that move money out of the wallet or its bounty accounts (reward and burn accounts, the payout the
 *  sponsor pays for); each needs an entry in registry/fund-spends.json. */
export const OUTGOING = ["buy", "sell", "lock", "out", "bounty_account", "reward_buy", "payout", "burn_account", "burn", "claim_and_out", "sponsor"];
/** A row that needs an entry: an outgoing kind, or a failed transaction whose fee the wallet paid. */
export const needsEntry = (r) => OUTGOING.includes(r.kind) || (r.kind === "failed" && r.lamports > 0);
/** Rows that moved money out of the wallet but have no written entry in registry/fund-spends.json. A row with several
 *  bounty legs needs an entry naming each leg's bounty: one explained leg never clears another. */
export const unexplained = (rows, entries) => rows.filter((r) => needsEntry(r) && !(r.legs
  ? r.legs.every((l) => entries.some((e) => e.sig === r.sig && e.bounty === l.bounty))
  : entries.some((e) => e.sig === r.sig)));
