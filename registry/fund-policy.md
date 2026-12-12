# Lean Directory fund policy

Draft 3, 12 Dec 2026 (first published 10 Dec 2026). Every figure on /fund is read from Solana mainnet; this file says what the fund may do with it.

## Where the money comes from

Creator fees from the $LDR token (mint `63SErNtBMa4oM2P2QFFu62YTzuNQCtxwBufH5rLHpump`) are claimed into the fund wallet `9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu`. The fund has no other income and makes no forecast of fees.

## How each claim is split

| Bucket | Share | Pays for |
|---|---|---|
| Proof network | 15% | GPU time for zk proofs of kernel checks, on-chain receipts, review inference |
| Community audit fund | 30% | part of the audit of a listed program going to mainnet, paid to the auditor |
| Validator | 20% | compute for the Lean validator, then a testnet node |
| Proof bounties | 10% | $LDR for bounty rewards and the buy-and-burn that matches each payout |
| Reserve | 25% | untouched; a floor of 30 SOL |

A bucket left unspent for 90 days moves to the reserve. No month spends more than 25% of the balance outside the reserve.

## Proof bounties

1. **The fund picks each bounty**: one property of one listed program at one commit, written as a Lean statement. At most 2 bounties per listing per month, and at most 4 per program per month on the core track: bounties on the math of a Solana program whose own Rust the fund translated into Lean (docs/case-studies in github.com/kaylum54/lean-directory: today SPL Stake Pool and Orca Whirlpools), which count against no listing.
2. **Anyone can claim it** by opening a pull request to github.com/kaylum54/lean-directory that adds `bounties/<id>/Proof.lean` (the exact statement, proved) and `bounties/<id>/PAYOUT.txt` (one Solana wallet address). A pull request without a valid address in that file fails the check, and the fund pays only the address in the winning pull request as of its passing commit. The proof is kernel-checked against the pinned commit, using only Lean's standard axioms (`propext`, `Classical.choice`, `Quot.sound`). No `sorry`, no `native_decide`, no new axioms.
3. **First passing proof wins.** The winner is the pull request whose proof passes the check first, ordered by when its passing commit was pushed. Opening a pull request early reserves nothing.
4. **Rewards are fixed in $LDR.** When a bounty opens, the fund buys its reward in $LDR and holds it for that bounty; the bounty shows the exact amount and the buy transaction. The winner is paid exactly that amount, to the address in the winning pull request, within 24 hours of the pull request being reviewed and found to match, often sooner. If a bounty is withdrawn, its $LDR stays with the fund for a later bounty.
5. **Each payout triggers a buy-and-burn of the same amount**: the fund buys the same number of $LDR as the reward in swaps the fund wallet signs itself, spread over 12 to 24 hours, then burns it.
6. **Every reward buy, payout, buy-and-burn and burn is a row on /fund**, linked to its transactions and to the proof's receipt.
7. The fund may withdraw an open bounty that turns out to be false, trivial or already proven. A bounty that is already being claimed in an open pull request is not withdrawn.
8. **Fair share**: one solver (one GitHub account and one payout address) is paid for at most 3 bounties in any rolling 7 days. A further passing proof from that solver is queued, and paid if no one else passes that bounty within 72 hours.
9. **Batched releases**: new bounties open together, at a time announced on /bounties, so everyone sees them at once.
10. **Account age**: a pull request from a GitHub account less than 30 days old is not eligible for payment.
11. **Authors are not paid for their own repository**: the GitHub account that owns a bounty's target repository is not paid for that bounty. Its passing proof never blocks the earliest eligible one.

## What the fund never does

- Pay anyone for promoting $LDR, or promise holders any return.
- Sell the $LDR it bought.
- Spend without a ledger entry: the ledger script fails if any outgoing transaction has no recorded spend.
- Pay its own team bounties.

## Dated decisions

- **12 Dec 2026.** Rule 1: core-track bounties, on the fund's own Lean translations of Solana programs' math, have their own cap of 4 per program per month and count against no listing. It applies when published, under the beta-period rule below.
- **12 Dec 2026.** Beta period: from 12 Dec 2026 until the public bounty program opens, a policy change applies when it is published here and on /fund, not 7 days later, and every change is listed here with its date. The opening of the public program will be announced on /fund at least 7 days ahead, and the 7-day notice applies again from then. The changes of 11 and 12 Dec 2026 (rule 11, rule 5's swaps, operational self-tests and this beta-period rule) each applied on the day it was published, although the policy then in force asked for 7 days' notice.
- **12 Dec 2026.** Operational self-tests of the payout rail are not bounties. Each pays at most 1 $LDR to a wallet the fund controls, is labelled rehearsal on /fund, and gets the same matching buy-and-burn as a bounty payout.
- **11 Dec 2026.** Rule 11: the owner of a bounty's target repository is not paid for that bounty.
- **11 Dec 2026.** Rule 5's buys are swaps the fund wallet signs itself (several over 12 to 24 hours), not a recurring order, so every buy shows on the public ledger as the fund wallet paying and receiving $LDR in one transaction.
- **10 Dec 2026.** Beta first: the first batch of bounties is worked by an approved beta cohort, applied for with the form at lean.directory/bounties#beta; the bounties open to everyone on a date announced on /fund.

## Changes

Outside the beta period, this policy changes only by a new dated version on /fund, at least 7 days before it applies. During the beta period (from 12 Dec 2026 until the public bounty program opens), a change applies when it is published here and on /fund, and each change is listed under Dated decisions with its date.
