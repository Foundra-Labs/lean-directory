# @leansvm/x402-payout

The payout rail for Lean Directory proof bounties, phase 2 of the core track: the fund buys a checker-passed proof over x402, once per bounty, from a capped key, then buys and burns the same amount. Proved on devnet; mainnet is built and off until Kay runs the runbook. Nothing here signs with the fund wallet. The flow, trust model, caps and the mainnet runbook are in [docs/bounties/PAYOUTS.md](../../docs/bounties/PAYOUTS.md).

## Files

| File | What it does |
|---|---|
| `src/order.mjs` | The signed checker verdict (Ed25519 over a fixed field order, including the `pushedAt` that orders winners) and the x402 `exact` requirements built from it. No dependencies: the Worker route and the agent both import it. |
| `src/fund.mjs` | Vault operations: the devnet stand-in mint, per-bounty reward accounts with a delegate allowance (resumable opening), recipient ATA creation, the buyer interface (devnet mint, mainnet Jupiter stub), per-payout burn accounts with an idempotent buy and an exact burn, ledger rows with real lamports. |
| `src/facilitator.mjs` | The fund's own facilitator: the official `@x402/core` facilitator with the official `@x402/svm` `exact` scheme behind the sponsor policy ($LDR only, no split legs, authority = payout key, compute limit at most 60,000), the `/verify`, `/settle`, `/supported` handler, and `workerFacilitator(env)` for the Worker route `/x402/facilitator/*`. |
| `src/mainnet.mjs` | Behind `scripts/x402-mainnet.mjs`: `plan`, `tx open|fund-burn|burn` (unsigned vault transactions), `preflight`, `rehearsal`, `pay`, `reconcile`. |
| `src/agent.mjs` | The payout agent: pinned origin, verdict, PAYOUT.txt, the 402 against its own order; then under a cross-process state lock the policy winner (rules 3, 8, 10 and the beta cohort, via `pickWinner`), caps counting in-flight payouts, the chain, and a wallet-only payTo. It pays, records paid only after confirming the memo and the recipient's exact increase on chain, keeps anything uncertain pending, and `reconcile(bounty)` resolves pending from the chain. |
| `src/chain.mjs` | Send/read helpers over LiteSVM (tests) or JSON-RPC (devnet), and a LiteSVM-backed facilitator signer. |
| `../../apps/workbench/src/x402-proofs.mjs` | The Worker route `GET /x402/proofs/<bounty>/<proof-sha256>`. Off (404) until every `X402_*` var is set. |
| `bin/devnet-run.mjs` | The real devnet run: keys, mint, open, pass, pay, tamper checks, buy and burn; writes `devnet/run-<bounty>.json` (`BOUNTY=b-9xx`, default b-901). |
| `devnet/run-b-90x.json` | Evidence from the devnet runs on 10 Dec 2026 (b-903 is after the money review fixes) and 11 Dec (b-904, after the mainnet build and audit fixes): addresses, transactions, balances after, tamper results, ledger rows. |

## Tests

```sh
npm install --workspaces=false   # this package keeps its own node_modules and lock file
npm test
```

`test/route.test.mjs`, `test/mainnet.test.mjs` and `test/mainnet-cli.test.mjs` run anywhere. `test/rail.test.mjs` and `test/review-x402.test.mjs` and `test/audit-x402.test.mjs` (one test per review or audit finding) run the whole rail on LiteSVM, which ships no Windows binary: on Windows those tests skip with a message, so run them in WSL or Linux (`npm install --no-save litesvm-linux-x64-gnu` there if npm skipped the optional binding).

## Devnet run

```sh
node bin/devnet-run.mjs keys            # fresh keys in ~/x402-devnet (mode 600); prints public keys only
# fund the vault and sponsor with devnet SOL; on 10 Dec 2026 the first run (b-901) spent 2,097,575 lamports
# from the vault (mint, reward account, its own ATA, fees) and 782,351 from the sponsor (solver ATA, fees)
node bin/devnet-run.mjs run             # steps are recorded in ~/x402-devnet/run-state-<bounty>.json and not repeated
node bin/devnet-run.mjs reconcile       # after "pending kept": settle the payout from the chain, then run again
```

The RPC URL is fixed to devnet and the script stops unless the genesis hash is devnet's.

## Worker settings (all required to turn the route on)

| Var | Value |
|---|---|
| `X402_NETWORK` | CAIP-2 id, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` on devnet |
| `X402_MAINNET` | `enabled`: needed as well on mainnet, for both routes |
| `X402_VERDICTS_URL` | URL of the signed verdict file (`{ "version": 2, "verdicts": [...] }`) |
| `X402_CHECKER_PUBKEY` | the checker's Ed25519 public key, raw 32 bytes, base64 |
| `X402_FACILITATOR_URL` | the fund's facilitator (`/settle` is called) |
| `X402_FEE_PAYER` | the facilitator's fee payer address, sent as `extra.feePayer` |
| `X402_PAYOUT_PUBKEY` | the payout key address; the facilitator route sponsors only transfers it authorises |
| `X402_SPONSOR_KEY` (secret) | the sponsor key as a 64-number JSON array; must match `X402_FEE_PAYER`. Kay sets it with `wrangler secret put` |
