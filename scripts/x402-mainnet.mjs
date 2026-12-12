#!/usr/bin/env node
// Lean Directory bounty payouts on Solana mainnet, Kay's side (docs/bounties/PAYOUTS.md, "Mainnet"; the runbook is private).
// Never reads or signs with the fund wallet: vault steps are printed as unsigned transactions for Kay's wallet.
//   node scripts/x402-mainnet.mjs plan | tx open|fund-burn|burn <bounty> | preflight <bounty>
//   node scripts/x402-mainnet.mjs rehearsal --pay-to <wallet> --amount <raw units>
//   node scripts/x402-mainnet.mjs pay|reconcile <bounty> --payout-key <file> --sponsor-key <file>
// The code is packages/x402-payout/src/mainnet.mjs; it needs that package's own install:
//   cd packages/x402-payout && npm install --workspaces=false
const { main } = await import('../packages/x402-payout/src/mainnet.mjs').catch((e) => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') { console.error('Install the payout package first: cd packages/x402-payout && npm install --workspaces=false'); process.exit(1); }
  throw e;
});
main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
