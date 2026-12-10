#!/usr/bin/env node
// Rebuilds the $LDR fee ledger from mainnet alone, so anyone can check registry/fund.json.
//   node scripts/fund-ledger.mjs [--rpc <url>] [--out registry/fund.json]
// Read-only JSON-RPC (getSignaturesForAddress, getTransaction). No key, nothing signed.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FUND = {
  mint: "63SErNtBMa4oM2P2QFFu62YTzuNQCtxwBufH5rLHpump",
  feePda: "F7rSFefv75yrJhjH5bU27DTqVaKMNzCRwrgsw68cLnN9", // pump.fun social fee PDA, 10,000 bps, admin revoked
  wallet: "9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu", // claims land here
};
const DUST = 1_000_000; // lamports; incoming transfers below 0.001 SOL are treated as address poisoning

// One row per transaction that touches the fund. Amounts in lamports, from the chain's own balance changes.
const STREAMFLOW = "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m";

export function classify(tx, f = FUND) {
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const delta = (a) => {
    const i = keys.indexOf(a);
    return i < 0 ? 0 : tx.meta.postBalances[i] - tx.meta.preBalances[i];
  };
  const logs = (tx.meta.logMessages || []).join("\n");
  const row = { sig: tx.transaction.signatures[0], time: new Date(tx.blockTime * 1000).toISOString(), failed: !!tx.meta.err };
  if (row.failed) return { ...row, kind: "failed", lamports: 0 };
  if (/Instruction: ClaimSocialFeePda/.test(logs)) return { ...row, kind: "claim", lamports: delta(f.wallet) };
  if (/Instruction: DistributeCreatorFees/.test(logs)) return { ...row, kind: "fees-in", lamports: delta(f.feePda) };
  const d = delta(f.wallet);
  const tok = (b) => (b || []).filter((x) => x.owner === f.wallet && x.mint === f.mint).reduce((n, x) => n + BigInt(x.uiTokenAmount.amount), 0n);
  const bought = tok(tx.meta.postTokenBalances) - tok(tx.meta.preTokenBalances);
  // $LDR moved into a Streamflow contract is locked, not sold: SOL only pays its rent and fees.
  if (bought < 0n && keys.includes(STREAMFLOW)) return { ...row, kind: "lock", lamports: -d, tokens: (-bought).toString() };
  if (bought !== 0n) return { ...row, kind: bought > 0n ? "buy" : "sell", lamports: -d, tokens: bought.toString() }; // swaps of the coin itself, shown apart from spends
  if (d > 0 && d < DUST) return { ...row, kind: "dust", lamports: d, from: keys[0] };
  if (d < 0) {
    const to = keys.filter((a) => a !== f.wallet && delta(a) > 0).sort((a, b) => delta(b) - delta(a))[0] || null;
    return { ...row, kind: "out", lamports: -d, to };
  }
  return { ...row, kind: d > 0 ? "in-other" : "other", lamports: d };
}

export function totals(rows) {
  const sum = (k) => rows.filter((r) => r.kind === k).reduce((s, r) => s + r.lamports, 0);
  return { feesIn: sum("fees-in"), claimed: sum("claim"), spentOut: sum("out"), boughtLdr: sum("buy"), soldLdr: -sum("sell") || 0, otherIn: sum("in-other"), dustTxs: rows.filter((r) => r.kind === "dust").length };
}

// Rows that moved money out of the wallet but have no written entry in registry/fund-spends.json.
export const unexplained = (rows, entries) => rows.filter((r) => ["buy", "sell", "lock", "out"].includes(r.kind) && !entries.some((e) => e.sig === r.sig));

async function main() {
  const args = process.argv.slice(2);
  const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
  const rpcUrl = opt("--rpc", process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com");
  const out = opt("--out", "registry/fund.json");
  const rpc = async (method, params) => {
    for (let i = 0; i < 8; i++) {
      try {
        const j = await (await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
        if (j.result != null) return j.result;
      } catch {}
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
    throw new Error(`${method} returned nothing after 8 tries: ${JSON.stringify(params).slice(0, 120)}`);
  };
  const sigs = new Map();
  for (const a of [FUND.feePda, FUND.wallet]) {
    let before;
    for (;;) {
      const page = await rpc("getSignaturesForAddress", [a, { limit: 1000, before }]);
      page.forEach((s) => sigs.set(s.signature, s));
      if (page.length < 1000) break;
      before = page.at(-1).signature;
    }
  }
  const rows = [];
  for (const s of [...sigs.values()].sort((a, b) => a.blockTime - b.blockTime)) {
    rows.push(classify(await rpc("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }])));
  }
  // Some public RPCs return a truncated signature history; never overwrite a longer saved ledger with it.
  try {
    const saved = JSON.parse(readFileSync(out, "utf8")).rows?.length ?? 0;
    if (rows.length < saved) throw new Error(`RPC returned ${rows.length} transactions but ${out} holds ${saved}: history looks truncated, not writing. Try --rpc <archive RPC>.`);
  } catch (e) { if (e.code !== "ENOENT") throw e; }
  const walletBalance = (await rpc("getBalance", [FUND.wallet])).value;
  const doc = { ...FUND, readAt: new Date().toISOString(), walletBalance, totals: totals(rows), rows };
  writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
  const sol = (l) => (l / 1e9).toFixed(4);
  const t = doc.totals;
  console.log(`${rows.length} txs | fees in ${sol(t.feesIn)} | claimed ${sol(t.claimed)} | out ${sol(t.spentOut)} | bought $LDR ${sol(t.boughtLdr)} | wallet ${sol(walletBalance)} | dust ${t.dustTxs} -> ${out}`);
  const missing = unexplained(rows, JSON.parse(readFileSync("registry/fund-spends.json", "utf8")).entries);
  for (const r of missing) console.error(`UNEXPLAINED ${r.kind} ${(r.lamports / 1e9).toFixed(4)} SOL ${r.sig}`);
  if (missing.length) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
