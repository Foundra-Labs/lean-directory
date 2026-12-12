# Bounty payouts over x402

Phase 2 of the core track (`ops/strategy/2026-12-10-core-track/CORE-TRACK.md`, "Payouts"): each open bounty is a standing purchase order, and the fund buys the first passing proof over x402. Proved on devnet (10 and 11 Dec 2026); the mainnet code is built and off until Kay runs the runbook below. Code: `packages/x402-payout`, Worker routes `apps/workbench/src/x402-proofs.mjs` and `/x402/facilitator` (`packages/x402-payout/src/facilitator.mjs`), mainnet steps `scripts/x402-mainnet.mjs`, signing `scripts/sign-verdict.mjs`. Policy: `registry/fund-policy.md` rules 2 to 6.

## Flow

1. **Open.** The vault creates the bounty's reward account, approves the payout key as its delegate for exactly the reward, and buys the reward into it (`reward_buy` row).
2. **Pass.** CI passes a pull request (gate and audit jobs). Kay reviews it and signs a verdict on his own machine with `scripts/sign-verdict.mjs`, which reads everything it signs from GitHub's API (never from CI artifacts): bounty, proof sha256, PAYOUT.txt address, mint, amount, network, commit, `pushedAt` (the first check suite GitHub created for the head commit, not the commit date), and the solver's GitHub user id, login, account creation time and pull request number. The signed verdict goes into `registry/bounty-verdicts.json`.
3. **Offer.** `GET /x402/proofs/<bounty>/<proof-sha256>` answers HTTP 402 with an x402 v2 `PAYMENT-REQUIRED` header: scheme `exact`, network the Solana CAIP-2 id, asset the $LDR mint, payTo the PAYOUT.txt address, amount the reward, `extra.feePayer` the fund's facilitator, `extra.memo` = `ldr:<bounty>:<proof-sha256>`. Only hashes with a verdict that verifies under the checker key are served; anything else is 404.
4. **Pay.** The payout agent only talks to the pinned Worker origin. It checks the verdict, PAYOUT.txt and the bounty, then compares every field of the 402 with the order it builds itself. Then, under the state lock (one payout at a time, across processes): not paid or in flight, the verdict is the policy winner for the bounty (`pickWinner` in `scripts/check-bounty.mjs`: earliest `pushedAt` among eligible solvers, rule 3; accounts under 30 days old skipped, rule 10; a solver paid 3 times in 7 days queued, rule 8; only the beta cohort when a cohort is set), so an ineligible earlier proof never blocks the winner, the caps hold (counting in-flight payouts), the reward and allowance are on chain, and payTo is a wallet (not an account owned by a program). It creates the solver's token account (x402 `exact` does not), records the payout as pending, signs a TransferChecked from the reward account with the memo, and sends it as `PAYMENT-SIGNATURE`.
5. **Settle.** The Worker forwards the payment to the fund's facilitator (`/settle`). The facilitator first applies the fund's sponsor policy ($LDR only, no split legs, transfer authority = the payout key), then runs the official `@x402/svm` checks (fee payer isolation, compute budget, mint, destination ATA, exact amount, memo, simulation, duplicate cache), adds its fee payer signature and sends it. The Worker returns the proof with `PAYMENT-RESPONSE`. When settlement fails, the Worker still passes the facilitator's response on, so a broadcast signature (`settlement_pending`) reaches the agent.
6. **Confirm.** Only after a successful settlement with a signature, the agent confirms on chain that the transaction landed without error, carries the memo, and, by that transaction's own token balances, lowered the reward account and raised the recipient's account by exactly the reward; then it records the bounty as paid (`payout` row). A refusal clears the pending record only when it certainly came before broadcast (the Worker's own check, the sponsor policy, or the facilitator's `invalid_*` verification) and the chain shows the allowance untouched. Anything else (`settlement_pending`, a 5xx, no response) keeps it pending with the signature and the blockhash's last valid height, and `reconcile(bounty)` resolves it from the chain later: paid, cleared once nothing can land any more, or left for a human.
7. **Buy and burn.** The fund buys the same number of $LDR into that payout's own burn account and burns exactly its balance, which must equal the reward (`burn_account`, `buy` and `burn` rows).

## Keys and accounts

| Role | Holds | Can do if stolen |
|---|---|---|
| Vault (mainnet: the fund wallet or its Squads vault) | owns every reward account; on devnet also the stand-in mint authority | everything; never online in the agent on mainnet |
| Reward account, one per bounty | the reward, at `createAccountWithSeed(vault, "lean-bounty:<id>", Token-2022)`, so anyone can derive and audit it | |
| Burn account, one per payout | the matching buy, at `createAccountWithSeed(vault, "lean-burn:<id>", Token-2022)`; after the burn its close authority is set to `1nc1nerator11111111111111111111111111111111` as the on-chain "burned" mark | |
| Payout key (hot) | no SOL, no tokens; only a delegate allowance on each open reward account | move at most the open bounties' allowances, to any address |
| Sponsor (facilitator fee payer) | SOL for fees and recipient token-account rent | spend its own SOL; never appears in a payment's instructions |
| Checker key (Ed25519) | signs verdicts | make the Worker offer a fake pass; the agent's own checks (bounty table, PAYOUT.txt, caps) and a human in the beta still stand between that and a payment |

## The verdict file

```json
{ "version": 2, "verdicts": [ {
  "accountCreatedAt": "2025-01-01T00:00:00Z", "amount": "1000000000", "bounty": "b-001", "checkedAt": "2026-12-10T00:00:00Z",
  "commit": "<40 hex>", "decimals": 6, "login": "<github login>", "mint": "<mint>", "network": "solana:...",
  "payTo": "<PAYOUT.txt address>", "pr": 7, "proofSha256": "<64 hex>", "proofUrl": "https://raw.githubusercontent.com/...",
  "pushedAt": "2026-12-10T00:00:00Z", "userId": 4242, "sig": "<base64 Ed25519>"
} ] }
```

The signature is Ed25519 over `lean-directory-verdict-v2\n` followed by `JSON.stringify` of the fifteen fields in the order above (`FIELDS` in `src/order.mjs`). The solver fields are signed so the payer can apply rules 8 and 10 and the beta cohort from signed data alone. `b-rehearsal` alone may carry `pr` and `userId` 0. Because every entry is signed, the file is served from the public repo (`X402_VERDICTS_URL`). The Worker also refuses to serve a proof whose bytes do not hash to `proofSha256`.

`sign-verdict.mjs pr <n>` refuses unless: the pull request is open against main and changes exactly `bounties/<id>/Proof.lean` and `PAYOUT.txt`; the data-only checks pass again on the bytes at the head commit; the `audit` job passed on that commit; `--reviewed` names the same pull request; the bounty is open with a `reward_ldr`; the account was 30 days old at push time; the solver is a collaborator of `kaylum54/lean-beta-cohort` (skip with `--open` after the beta); payTo is a wallet on chain; and the proof is not already signed.

## Caps and once per bounty

- **Per bounty, on chain.** The payout key is a Token-2022 delegate on the reward account for exactly the reward. Once it is spent the allowance is 0, and any further transfer fails on chain. This is the hard limit and does not depend on our code.
- **Per bounty and per month, in code.** The agent refuses an amount over `caps.perBounty`, and a payment that would take the payouts recorded in the current UTC month plus every in-flight payout over `caps.perMonth`.
- **One at a time.** `pay()` and `reconcile()` run under a lock: one promise chain in the process and a `<state>.lock` file created with the `wx` flag across processes (atomic on Windows and Linux). State is reloaded under the lock, so no save writes back an old copy. A lock left by a crashed process makes the agent wait 30 s and then stop with a message to delete it.
- **Once per bounty, three times over.** The agent keeps a state file of paid and in-flight bounties (pending is written before anything is signed away, and cleared only on a definitive refusal or by `reconcile`). The facilitator rejects a payload it has seen in the last 120 seconds (`duplicate_settlement`). The chain rejects both a replayed transaction and any second transfer, because the allowance is spent.

### Why a delegate allowance and not a Squads spending limit

The task asked to model the Squads v4 spending limit if feasible. A Squads spending-limit payment wraps the transfer in a Squads instruction, which x402 `exact` only accepts on its opt-in "smart wallet" path (simulation of inner instructions, an allowlist of wallet programs). A Token-2022 delegate allowance gives a tighter, per-bounty on-chain cap and keeps the payment on the standard path that every facilitator supports. On mainnet the two combine: the reward accounts are owned by the fund's Squads vault, and each `ApproveChecked` (one per bounty, at opening) is a Squads vault transaction approved by the members. The hot key never holds more than the open bounties' allowances.

## Buy and burn

The buyer is an interface, `buy({ amount, into }) -> { sig }`. On devnet there is no market for the stand-in mint, so the devnet buyer mints the amount (the vault is the stand-in's mint authority). The mainnet buyer is swaps the fund wallet signs itself (Jupiter or pump.fun, several spread over 12 to 24 hours, rule 5), filling into the vault's own $LDR account; it is a stub that throws, and Kay signs those swaps. Not a Jupiter Recurring order: its fills are executed by Jupiter's keeper from the order's escrow, so they would not show the fund wallet paying and receiving in one transaction, and `--bought` refuses them.

`buyForBurn` buys into the payout's burn account and is idempotent from chain state: it buys only the shortfall (at most three times), does nothing once the account carries the burned mark, and refuses if the account holds more than the reward. `burnBought` burns exactly the account's balance, refuses unless it equals the reward, and sets the burned mark in the same transaction, so a re-run after a confirmation timeout never buys or burns twice. The burn can never reach $LDR the fund holds elsewhere (for example a withdrawn bounty's reward). Size the mainnet swaps for one burn account at a time: extra $LDR stays in the vault for a later burn, and each fill backs one bounty only.

## Ledger rows

Each step returns a row in the `registry/fund.json` shape (`sig, time, failed, kind, lamports, tokens`, plus `bounty, proofSha256, network`) with kind `bounty_account`, `reward_buy`, `payout`, `burn_account`, `buy` or `burn`, and a `registry/fund-spends.json` entry (`sig, date, kind, what, receipt`, where `receipt` is the proof hash). `lamports` is the SOL the signing fund key spent on that transaction (fee plus any rent), read from the chain. The `payout` row carries the sponsor's whole spend for the payout: the payment fee plus the solver token account it created, whose signature is the row's `accountSig` (so the rent is counted once). On mainnet `reward_buy` and `buy` rows would also carry the SOL paid for the $LDR. The mainnet ledger (`scripts/fund-ledger.mjs`) classifies from the chain instead, and its kinds differ: see step 11 of the mainnet runbook.

## Devnet runs, 10 Dec 2026

Three runs with the same fresh keys, each with its own stand-in mint and a reward of 1,000 stand-in tokens (1000000000 at 6 decimals): `b-901` (first run, which found the compute limit issue below), `b-902` (before the money review) and `b-903` (after every money review fix, in one pass). Full reports: `packages/x402-payout/devnet/run-b-90x.json`. Addresses: vault `HpT7YRaezYr1nNT3wzWDj5VprAvhjta9faKJvSPcADCZ`, sponsor `BAdBAM2J3acjmLAASBNHfNMz4gnhd1woDzvMX12Bh5dY`, payout key `64WRSuaSQAxLWatpWq9FCc5wwjqXHEELkVGWJTvo4PAJ`, test solver `G4fzKvLKBtxvvQFncLtPrRA3E1aYq1QpWpJfvdmkMqiF`.

| Step (b-903) | Transaction | Lamports (ledger row) |
|---|---|---|
| Stand-in mint (Token-2022, 6 decimals, no extensions, no freeze authority) | `2VzPChsAGbA2b4hE5EqcerQoQfbQp46X94jdCbgx4HVWmDCKjDDJf7nt2PH1NyVnNK976xBYER1ScM1U22LBXjYe` | |
| Open bounty (reward account + delegate approval) | `46WTZ5kMAq4NhQPcVs1LBg4bCbzqu4Jncn1v1A8XdwCX49rC8sd3N5NHE15RqQcsoosKPqqe6BUW72PcKCjwZnQS` | 759,475 |
| Reward buy (devnet: mint) | `pL74sJx7g5Xd1j75pWKLsW934B5GH6mSRoTZD6Tt6L1Ay6N9Kwy7kcYbsjsP5N6Yc7JkcJUCmMVbUh1X1L78UgC` | 5,000 |
| Solver token account, created by the fund | `59kLPWjo3DeN3VMiSBgZnqAgpNMmi88Raw1VahSykxgtkuyruBiiYjyMACHdw477usYasCoFFdwCaXuRzTiwebRE` | in the payout row |
| Payout over x402 (fee payer = sponsor, memo `ldr:b-903:433294c6...`, 30,047 CU) | `437i9kFxNwubxpAKFqcTczxWPy98NjwizrtKZZ36Ww51hUG1tmQopgLfV9iQQYrscaj8VuawF6qoPjZrBgx3Dft6` | 782,351 |
| Burn account | `jvMg2CvGmNjCn18419Q5UBAG8utEEZtA9z7KUf6x6ZRU3UZzN8qUArrSJ6kPeGpwoxb3PWcMCYeWwumvKJPvHit` | 759,475 |
| Matching buy into the burn account (devnet: mint) | `3zSbGiLkSvxrgsa3d62AdDCn4c2TNJX48M5XtPwLMfwBskJfMfUSpBAjtrxuAc9QXSpnJTU5dNy4ykBcx92mski5` | 5,000 |
| Burn, with the burned mark | `4srsNFRQF1Mk9jMJgumX2bRAxeQq3GvYu7XSRKtuJRpFERJz7AWfRGaPTTrTFU72D6KKpVJhJodwDzenxgyfCsCd` | 5,000 |

Earlier payouts: b-901 `8BxDvwBAdhQwo5vz1K5aJRZM6PjyvN6fNU54W4kcCy7KAaGEHXcXuuycBQtK7tHGa22wfYQoPsfBu16V4FCq2Q2`, b-902 `2BYC5SnqbMvyuvvAqSxtdjqXnuVkyYSu3LTGu7f6asFFmcTVVgfumSMBwUwhqLMvWLyLoa5hWSuENUfuthbrCZuv`.

After each run: solver balance 1000000000, reward account 0, allowance 0, mint supply 1000000000 (2,000 minted, 1,000 burned). Tamper checks in the b-903 run, all refused: unpassed hash (Worker 404, agent), PAYOUT.txt mismatch, a later-pushed passing proof for the same bounty (rule 3), an unpinned origin, second payment (agent; and a payment built outside the agent failed facilitator simulation), replayed payload (simulation failed), amount over the allowance sent straight to the facilitator (simulation failed), a third party's own payment through the fund's sponsor (`payer_not_fund_payout_key`). The LiteSVM tests also cover amount mismatch, wrong mint, both caps, concurrent payouts, `settlement_pending` and reconcile, a token-account payTo, interrupted openings, and partial or repeated buys.

Found on devnet: the official client's 20,000 compute-unit limit is too low for a memo carrying the bounty id and full proof hash (74 bytes). The first b-901 attempt failed simulation with the memo program out of compute; nothing moved and the agent cleared its record. The limit is now 60,000; each payout used 30,047.

Found in self-review: the facilitator signs as fee payer for any valid `exact` payment, so without a policy anyone could make the fund's sponsor pay their fees (and, with split legs, token-account rent). The fund's facilitator now sponsors only payments in the $LDR mint, without split legs, whose transfer authority is the payout key.

Money review (`ops/buildout/2026-12-10/MONEY-REVIEW-x402.md`, tests in `test/review-x402.test.mjs`): F1 to F9 are fixed as described in the sections above.

## Devnet run b-904, 11 Dec 2026

The full path again after the mainnet work and the external audit fixes, with the same devnet keys: the facilitator is the Worker route code (`handleWorkerFacilitator`), the verdict is v2 with solver fields, and the mint passed `checkMintForRail`. Report: `packages/x402-payout/devnet/run-b-904.json`. Payout `5QseWN51efLTchoJbJtVfYhts5bkR2TijsV9LPG6KcU1FAVFyJdgpufot7dpo8PepNKxWeZkDbyZAE38Xm8vKEHQ` (memo `ldr:b-904:e4dfb416...`, 30,047 CU, sponsor spend 782,351 lamports with the solver token account), burn `4AiM44ffjjvbWTJQ3Eb9nY32rGNyJ8ovCgDgG1xwdbZzaFXdBxWzBjmtSQigWspgS2e3cjKpaCuwxSbteXgpLHLj`. After: solver 1000000000, reward account 0, allowance 0, supply 1000000000. The public devnet RPC rate-limited the confirmation (HTTP 429), so the facilitator answered `settlement_pending`: the agent kept the payout pending with its signature, `devnet-run.mjs reconcile` found it on chain and recorded it as paid, and the re-run finished the buy and burn. New refusal: a payment asking the sponsor for 200,000 compute units (`compute_limit_outside_fund_policy`). The replayed-payload check did not run in this pass (the payload was not kept across the reconcile); b-903 and the LiteSVM tests cover it.

## Mainnet runbook

Mainnet is off three times over until Kay turns it on: the Worker routes need `X402_MAINNET = "enabled"`, the agent needs `"mainnetEnabled": true` in `ops/x402/mainnet.json`, and `pay` runs only after a passing preflight. Nothing in `scripts/x402-mainnet.mjs` signs with the fund wallet: vault steps are built for Kay's wallet on the signing page (below) or printed unsigned. The fund wallet `9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu` is the vault. This runbook is the first run, `b-rehearsal`; it was corrected after GPT-6 Astra's review (`ops/buildout/2026-12-12/RUNBOOK-REVIEW-gpt-6-astra.md`, triage in `TRIAGE-runbook.md`). Do not act on the real-bounty next steps `plan` prints.

**K** = Kay does it. **A** = read-only or local, any agent may run it.

### The rehearsal (decided 12 Dec 2026)

The rehearsal is an operational self-test of the payout rail, not a bounty (`registry/fund-policy.md`, dated decision of 12 Dec 2026). Its settings:

- **Amount** `R = 1000000` raw units, which is 1 $LDR (not 1,000,000 $LDR). The code refuses anything outside 1 to 1000000000.
- **Recipient** `PAY_TO`: a fresh wallet Kay controls that has never held $LDR, so it has no $LDR account and the sponsor's account-creation step runs (about 767,350 lamports of rent plus fees).
- **Matching buy-and-burn** of exactly `R`, as for any payout. Its rows are under `b-rehearsal` on /fund and its spend entries say "rehearsal (operational self-test)".
- **Caps** `caps.perBounty` and `caps.perMonth` both `"1000000"` while only the rehearsal runs.
- Still Kay's to fix before step 7: the most SOL the reward buy and the matching buy may cost, their slippage, and the sponsor's float (0.05 SOL suggested; preflight needs at least 0.01 SOL). The vault's SOL is not the sponsor's.

### Shell, keys and state

Every command runs in **one Git Bash window**, from the repository root, never PowerShell (it rewrites piped bytes) and never mixed with WSL (`~` is a different home there, so the agent state would split). Wrangler runs in a `( ... )` subshell so the shell stays at the root.

```bash
cd /c/Users/kaylu/Projects/leansvm
export KEYS=/c/Users/kaylu/.lean-x402/keys      # outside the repo; make it readable by your account only
export SOLANA_RPC_URL='<a reliable mainnet RPC>' # the same RPC as the Worker's secret
export PAY_TO='<the fresh rehearsal wallet>'
mkdir -p "$KEYS"
(cd packages/x402-payout && npm install --workspaces=false)
```

`ops/x402/mainnet.json` `state` must be one absolute path that every `pay` and `reconcile` uses, for example `C:/Users/kaylu/lean-x402/agent-state.json`. Never delete or hand-edit it; back it up after each payout. Key paths are always quoted absolute paths (`"$KEYS/..."`). `solana-keygen` is not on the Windows PATH; it is installed in WSL, which only writes the files.

### Steps

1. **K. Keys.**
   ```bash
   node scripts/sign-verdict.mjs keygen "$KEYS/checker.key"
   wsl -e bash -lc 'solana-keygen new --no-bip39-passphrase -o /mnt/c/Users/kaylu/.lean-x402/keys/payout.json'
   wsl -e bash -lc 'solana-keygen new --no-bip39-passphrase -o /mnt/c/Users/kaylu/.lean-x402/keys/sponsor.json'
   node scripts/sign-verdict.mjs pubkey "$KEYS/checker.key"
   wsl -e bash -lc 'solana-keygen pubkey /mnt/c/Users/kaylu/.lean-x402/keys/payout.json; solana-keygen pubkey /mnt/c/Users/kaylu/.lean-x402/keys/sponsor.json'
   ```
   The payout key never gets SOL. Never load the vault key into anything here.
2. **K. Public settings.** In `apps/workbench/wrangler.jsonc` vars: `X402_FEE_PAYER` (sponsor address), `X402_PAYOUT_PUBKEY` (payout address), `X402_CHECKER_PUBKEY` (checker key), checked against the pubkeys printed in step 1. In `ops/x402/mainnet.json`: both caps `"1000000"`, `state` absolute, `mainnetEnabled` stays `false`. Any agent can make these edits once Kay gives the values.
3. **K. Sponsor secret and float.** Check the Cloudflare account first, then send the file (never its bytes through a pipe):
   ```bash
   (cd apps/workbench && unset CLOUDFLARE_API_TOKEN && CLOUDFLARE_ACCOUNT_ID=c02371785056e2f3ef4a77a7f872a325 npx wrangler whoami)
   (cd apps/workbench && unset CLOUDFLARE_API_TOKEN && CLOUDFLARE_ACCOUNT_ID=c02371785056e2f3ef4a77a7f872a325 npx wrangler secret put X402_SPONSOR_KEY < "$KEYS/sponsor.json")
   ```
   Send the sponsor its float from the fund wallet; keep the signature (step 11).
4. **A. Plan.** `node scripts/x402-mainnet.mjs plan` reads the mint, the vault, the sponsor and each bounty's accounts, and lists the settings still missing. Exit 0 means the reads worked, not that anything is ready.
5. **A then K. Record, sign, publish: before any buy or open.**
   ```bash
   node scripts/x402-mainnet.mjs rehearsal --pay-to "$PAY_TO" --amount 1000000
   node scripts/sign-verdict.mjs rehearsal ops/x402/rehearsal-record.json --key "$KEYS/checker.key" --reviewed rehearsal
   ```
   Read the address, raw amount, mint, network and hash it prints. Commit `registry/bounty-verdicts.json`, release it to the public mirror (`node scripts/release.mjs --sync-mirror`, then Kay's printed push steps) and check that `X402_VERDICTS_URL` answers 200 with the signed entry unchanged. From here the record is frozen: `rehearsal` refuses to replace it once the verdict is signed or the reward account exists (before that, only with `--reset`).
6. **K. Turn the Worker on.** Add var `X402_MAINNET = "enabled"` and deploy:
   ```bash
   (cd apps/workbench && unset CLOUDFLARE_API_TOKEN && CLOUDFLARE_ACCOUNT_ID=c02371785056e2f3ef4a77a7f872a325 npx wrangler deploy)
   ```
   `https://lean.directory/x402/facilitator/supported` must name the sponsor as fee payer.
7. **K. Buy the reward.** Swap at least `R` $LDR into the vault's own $LDR account from the fund wallet (it holds 1 raw unit today). Keep each swap signature. `tx open` never trades: when the vault is short it prints the order and stops.
8. **K. Open `b-rehearsal` on the signing page** (below): type `b-rehearsal` (the page offers the first real bounty by default), step `open`, Build when ready to sign, read the reward account, the transfer of exactly `R` and the payout key's allowance of exactly `R`; the review must be clean and the simulation must pass. Approve promptly, keep the signature, check it succeeded.
9. **A then K. Preflight, then pay once.** `node scripts/x402-mainnet.mjs preflight b-rehearsal`: every line must PASS (settings, mint, reward, reward account and allowance, payout key, sponsor balance, facilitator fee payer, verdict and policy winner, payTo a wallet, proof bytes, the Worker's 402, agent state). Then set `"mainnetEnabled": true` and:
   ```bash
   node scripts/x402-mainnet.mjs pay b-rehearsal --payout-key "$KEYS/payout.json" --sponsor-key "$KEYS/sponsor.json"
   ```
   Save its output. If it says "pending kept", run the same with `reconcile` before anything else. `paid`: continue. `pending`: wait and run `reconcile` again; it reads the chain, and if the signature was lost it finds the landed payout in the reward account's history by its memo. `cleared`: nothing landed; read why and run preflight before any retry. Never delete the state or reopen the bounty to force a payout. Check on chain: `PAY_TO` gained exactly `R`, the reward account lost `R`, the allowance is gone.
10. **K. Switch off, then buy and burn the same amount.** Set `"mainnetEnabled": false` (`reconcile` still works). Buy `R` $LDR in swaps the fund wallet signs itself over 12 to 24 hours (not the reward buy, not a recurring order); keep each fill signature. On the signing page: `b-rehearsal`, `fund-burn`, the fill signatures, Build, read, sign; then `burn`, read, sign. Both burn steps take their amount from the confirmed payout in the agent state (checked against its transaction) and refuse before there is one. Building `fund-burn` reserves its fills in `registry/fund-spends.json` even if you cancel in Phantom; a rebuild reuses them. Check the burn landed and the burn account's close authority is the burned mark; never close or recreate it.
11. **A then K. Ledger.** List every signature: sponsor float, reward swaps, open, the recipient account, the payout, matching fills, fund-burn, burn, and any failed transaction. Run `node scripts/fund-ledger.mjs`: it writes `registry/fund.json`, then exits 1 listing each `UNEXPLAINED` row. The rows it gives, from `fund-ledger.mjs`'s classifier: the sponsor float is `out`; the open (created and funded in one transaction) is `reward_buy`, not `bounty_account`; the recipient's $LDR account is `sponsor`; the payout is `payout` (fee payer the sponsor); the burn is `burn`; a failed transaction is `failed`; swaps take whatever kind the classifier gives, so read it from the row. Add a `registry/fund-spends.json` entry per row with `"bounty": "b-rehearsal"`, "rehearsal (operational self-test)" in `what`, and the proof hash as `receipt` where there is one; fill in the receipt of the `buy` entries `fund-burn` reserved (with `receipt: null`) without deleting them. Rerun until it exits 0. The sponsor float and the sponsor's later spending are one cost, not two. Publishing the ledger is Kay's release.
12. **K. Close.** Stop the signing page, back up the state file, the signed verdict, the frozen record and every signature. Real bounties stay unopened and `mainnetEnabled` stays `false` until a separate go-live decision; each one then runs steps 5 to 11 with `tx open <id>`, `sign-verdict.mjs pr <n>` and its own `reward_ldr`.

### Signing in Phantom

Phantom cannot import a raw transaction, and a printed one expires within about a minute, so the vault steps (8 and 10) are signed from a local page. Run `ops/x402/sign/open-sign.cmd` (or `node ops/x402/sign/serve.mjs`, then open `http://127.0.0.1:4390` in the browser with Phantom). It listens on 127.0.0.1 only and uses the same RPC as the script (`SOLANA_RPC_URL`, else the public endpoint).

Connect Phantom as the fund wallet, pick the bounty and `open`, `fund-burn` or `burn`, and press Build. The server builds the transaction at that moment with the same `stepInstructions` and `unsignedTx` as `tx`, decodes it from its own bytes (`ops/x402/sign/review.mjs`) and lists every instruction with its program, accounts and amounts, then simulates it. The sign button stays off if the connected wallet is not the fund wallet, the fee payer or signers differ, an instruction is unknown, extra or out of order for that step, an amount, account or delegate is wrong, the simulation fails, or the chain is within 20 blocks of the transaction's `lastValidBlockHeight` (the page reads the block height again just before opening Phantom). Phantom then signs and sends; the page shows the signature, its Solscan link and the chain status. A signature Phantom returned stays "submitted" even when a status check fails; "expired" means not seen and the chain is past that height, so it can no longer land. A Phantom error other than your rejection is "outcome unknown": check the fund wallet on Solscan and run `plan` before building again. The server never signs or broadcasts and holds no key; building `fund-burn` reserves its fills in `registry/fund-spends.json` (under a lock, so the page and the CLI never lose each other's entries). Tests: `node --test --test-concurrency=1 ops/x402/sign/review.test.mjs ops/x402/sign/page.test.mjs`.

Fund-policy wording checked against the code (rules 2 to 10, beta cohort): no disagreement found.
