import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, totals, unexplained, FUND } from "../fund-ledger.mjs";

const tx = (keys, pre, post, logs = [], err = null) => ({
  blockTime: 1796810000,
  transaction: { signatures: ["sig"], message: { accountKeys: keys.map((pubkey) => ({ pubkey })) } },
  meta: { preBalances: pre, postBalances: post, logMessages: logs, err },
});
const X = "Signer1111", Y = "Elsewhere111";

test("classifies each kind from balance changes and logs", () => {
  const rows = [
    classify(tx([X, FUND.feePda], [9e9, 0], [9e9, 4e9], ["Program log: Instruction: DistributeCreatorFees"])),
    classify(tx([FUND.wallet, FUND.feePda], [0, 4e9], [3e9, 1e9], ["Program log: Instruction: ClaimSocialFeePdaV2"])),
    classify(tx([FUND.wallet, Y], [3e9, 0], [1e9, 2e9])),
    classify(tx([X, FUND.wallet], [5, 1e9], [4, 1e9 + 1])),
    classify(tx([FUND.wallet, Y], [3e9, 0], [1e9, 2e9], [], { InstructionError: [0, "x"] })),
  ];
  assert.deepEqual(rows.map((r) => r.kind), ["fees-in", "claim", "out", "dust", "failed"]);
  assert.equal(rows[2].to, Y);
  assert.deepEqual(totals(rows), { feesIn: 4e9, claimed: 3e9, spentOut: 2e9, boughtLdr: 0, soldLdr: 0, otherIn: 0, dustTxs: 1 });
});

test("an outgoing transfer is never counted as dust or income", () => {
  const r = classify(tx([FUND.wallet, Y], [1e9, 0], [1e9 - 500, 500]));
  assert.equal(r.kind, "out");
  assert.equal(r.lamports, 500);
});

test("a swap into the coin is a buy, not a spend", () => {
  const t = tx([FUND.wallet, Y], [6e9, 0], [1e9, 5e9]);
  t.meta.preTokenBalances = [];
  t.meta.postTokenBalances = [{ owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "8636351175924" } }];
  const r = classify(t);
  assert.equal(r.kind, "buy");
  assert.equal(r.lamports, 5e9);
  assert.equal(r.tokens, "8636351175924");
  assert.equal(totals([r]).spentOut, 0);
});

test("moving $LDR into a Streamflow lock is a lock, not a sell, and still needs a written entry", () => {
  // Shape of 29f31C… (10 Dec 2026): the fund signs Streamflow Create; its $LDR goes to the contract's escrow; SOL pays rent.
  const t = tx([FUND.wallet, "StreamMeta1", "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m"], [125035568164, 0, 1], [124680452939, 355000000, 1]);
  t.meta.preTokenBalances = [{ owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "16879272100464" } }];
  t.meta.postTokenBalances = [{ owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "1" } }];
  const r = classify(t);
  assert.equal(r.kind, "lock");
  assert.equal(r.tokens, "16879272100463");
  assert.equal(r.lamports, 355115225);
  assert.equal(totals([r]).soldLdr, 0);
  assert.deepEqual(unexplained([r], []).map((x) => x.kind), ["lock"]);
});

test("money out with no written entry is reported", () => {
  const rows = [{ sig: "a", kind: "buy" }, { sig: "b", kind: "out" }, { sig: "c", kind: "claim" }];
  assert.deepEqual(unexplained(rows, [{ sig: "a" }]).map((r) => r.sig), ["b"]);
});
