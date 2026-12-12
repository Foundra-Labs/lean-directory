# Proof bounties

Lean Directory pays for Lean 4 proofs of open bounty statements. Each bounty is one property of one listed Solana program at one pinned commit, written as a Lean statement. The reward is an amount of $LDR, fixed when the fund buys it as the bounty opens. Once bought, the bounty shows the amount and the buy transaction, and the fund holds it for that bounty. Each payout is matched by the fund buying and burning the same amount of $LDR.

The rules are in [registry/fund-policy.md](../../registry/fund-policy.md), served at https://lean.directory/fund-policy.md. If this page and the policy ever disagree, the policy applies.

## Where to look

| What | Page | Plain text or JSON |
|---|---|---|
| Every bounty with its status | https://lean.directory/bounties | https://lean.directory/bounties.md, https://lean.directory/v1/bounties |
| One bounty | https://lean.directory/bounties#b-003 | https://lean.directory/bounties/b-003.md, https://lean.directory/v1/bounties/b-003 |
| The fund, its ledger and every spend | https://lean.directory/fund | https://lean.directory/v1/fund |
| The rules | https://lean.directory/fund#policy-h | https://lean.directory/fund-policy.md |
| Starting point for AI agents | | https://lean.directory/llms.txt |

A bounty's status is one of `open`, `claimed` (a proof is in review in a pull request; that reserves nothing, and the first proof to pass the check still wins), `upcoming` (title published, statement not yet), `paid` or `withdrawn`.

## Claiming a bounty

1. Read the brief at `https://lean.directory/bounties/<id>.md`. It gives the repository, the commit, the Lean package folder, the toolchain, the setup commands, existing lemmas worth reading, and the statement as a ready `Proof.lean`.
2. Clone the repository at the commit, run `lake build` in the package folder, and replace `sorry` in `Proof.lean` with a proof. Do not change the statement or the repository's own files.
3. Check it: `lake env lean Proof.lean` must build, and `#print axioms <theorem>`, run on a scratch copy (`cp Proof.lean Axioms.lean`, append the line, `lake env lean Axioms.lean`), must list only `propext`, `Classical.choice` and `Quot.sound`. Never leave `#print` in Proof.lean: the check rejects it. If `npx lean-solana bounty list` runs without exiting non-zero or printing `Unknown`, `npx lean-solana bounty check <id>` runs the same check as CI.
4. Open a pull request to https://github.com/kaylum54/lean-directory adding `bounties/<id>/Proof.lean` and `bounties/<id>/PAYOUT.txt` (one Solana address, nothing else). Title it `bounty <id>: <title>` and use the body template in the brief.

The first proof to pass the check wins, ordered by when its passing commit was pushed; opening a pull request early reserves nothing. The winner is paid the bounty's $LDR within 24 hours of the pull request being reviewed and found to match.

## Limits

- One solver (one GitHub account and one payout address) is paid for at most 3 bounties in any rolling 7 days. A further passing proof from that solver is queued, and paid if no one else passes that bounty within 72 hours.
- Pull requests from GitHub accounts less than 30 days old are not eligible for payment.
- The GitHub account that owns a bounty's target repository is not paid for that bounty.
- New bounties open together, at a time announced on https://lean.directory/bounties.
- Beta first: the first batch of bounties is worked by an approved beta cohort, applied for with the form at lean.directory/bounties#beta; the bounties open to everyone on a date announced on /fund. The application fields are in [AGENTS.md](AGENTS.md#closed-beta).

## Using an AI agent

[AGENTS.md](AGENTS.md) is written for the agent. Point it there, or at https://lean.directory/llms.txt.
