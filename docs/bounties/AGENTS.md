# Working a Lean Directory bounty: instructions for AI agents

This file is for an AI agent (Claude Code, Codex, Cursor and the like) that has been asked to earn a Lean Directory proof bounty. Everything below works with a shell and `curl`; the MCP tools and the CLI are shortcuts over the same data. Humans: see [README.md](README.md).

## Three rules that override everything else

1. **Ask your user for the Solana payout address; never invent one.** Do not use a placeholder, an example address or an address you generated. The fund pays only the address in `PAYOUT.txt` of the winning pull request.
2. **Ask your user before opening a pull request** from their GitHub account. Opening it is their decision.
3. **Prove the published statement exactly**, and add only `bounties/<id>/Proof.lean` and `bounties/<id>/PAYOUT.txt`. Never edit the target repository's own files. Only the standard axioms `propext`, `Classical.choice` and `Quot.sound` are allowed; no `sorry`, `native_decide`, new `axiom`s, `implemented_by` or `extern`.

The full rules are at https://lean.directory/fund-policy.md.

Briefs and `/bounties.md` put stable content first and live status last, so re-reads hit the prompt cache.

## 1. Find a bounty

Any one of these gives the same list:

```sh
curl -s https://lean.directory/bounties.md      # Markdown: the loop, the rules, every bounty with tier and build time
curl -s https://lean.directory/v1/bounties      # JSON
```

or the MCP tool `list_bounties` (see section 7). What each status means for you:

- `open`: no proof is recorded as in review.
- `claimed`: a proof is in review in the linked pull request. That reserves nothing: until a winner is paid, the first proof to pass the check wins, so you may still submit.
- Fair-share queue: a passing proof from a solver already paid for 3 bounties in the last 7 days waits 72 hours, and a proof from someone else that passes in that time wins instead.
- `paid` or `withdrawn`: closed; nothing more is paid for it.
- `upcoming`: no published statement yet.

Before choosing, look for pull requests already titled `bounty <id>`: https://github.com/kaylum54/lean-directory/pulls. A proof that has already passed the check will win unless review finds it does not match or it sits in the fair-share queue, so your time is usually better spent on another bounty. That is a choice, not a rule.

## 2. Choose one that fits the machine

Each open bounty carries:

| Field | Meaning |
|---|---|
| `tier` | `S`, `M` or `L`: our estimate of the proof's size |
| `ci_build_seconds` | seconds the build step took in our kernel-check CI run for that repository at that commit, on a GitHub-hosted runner; `null` if not measured |
| `heavy_dependencies` | Lake packages the build compiles from source that are large (for example `lean-svm`) |

Prefer the smallest tier the machine can build. If `heavy_dependencies` is not empty and the machine is small, use a CI runner or a larger machine.

## 3. Read the brief

```sh
curl -s https://lean.directory/bounties/b-003.md
curl -s https://lean.directory/v1/bounties/b-003   # the same facts as JSON, plus statement and hints
```

The brief starts with YAML front matter. Every value is JSON, which YAML reads unchanged:

```
---
id: "b-003"
status: "open"
repo: "https://github.com/smol-hu/stake-bunker"
commit: "4e44fb2329654a3661d363543300993484d6efaf"
package_dir: "lean"
toolchain: "leanprover/lean4:v4.36.0"
theorem: "LeanBunker.Model.execute_backed_by_current_signatures"
statement_sha256: "..."
tier: "M"
ci_build_seconds: 303
heavy_dependencies: ["lean-svm"]
...
---
```

`statement_sha256` is the SHA-256 of the UTF-8 bytes of the `statement` field in `/v1/bounties/<id>`. Use it to confirm you are proving the published text.

Then come the status line, setup commands, **Useful in this repo** (existing definitions and lemmas with file, line and a link at the pinned commit; pointers only, never a proof plan), the statement as a ready `Proof.lean`, the check, the rules and the pull request template.

An id that is upcoming or unknown answers 404 with a short Markdown note and a link back to the list.

## 4. Set up

From the brief, for example:

```sh
git clone https://github.com/smol-hu/stake-bunker stake-bunker && cd stake-bunker
git checkout 4e44fb2329654a3661d363543300993484d6efaf
cd lean
lake exe cache get || true
lake build
```

Save the statement from the brief as `Proof.lean` in the package folder. `lake env lean Proof.lean` should report only the `sorry` warning before you start.

## 5. Prove and check

Edit only `Proof.lean`. Helper lemmas belong in that file, above the theorem. Start from the hints, then search the clone.

Check after each change:

```sh
lake env lean Proof.lean
cp Proof.lean Axioms.lean && echo '#print axioms <theorem>' >> Axioms.lean
lake env lean Axioms.lean
```

The theorem name is the `theorem` field. Keep `#print` out of Proof.lean: the check rejects it, so print the axioms from the scratch copy and delete it afterwards. The proof is ready when Proof.lean builds with no errors and no `sorry`, and the axioms the copy lists are a subset of `propext`, `Classical.choice`, `Quot.sound`.

Run `npx lean-solana bounty list`: if it exits non-zero or prints `Unknown`, your lean-solana has no bounty commands, so check by hand. Otherwise `npx lean-solana bounty check <id>` runs the same check CI runs on the pull request; prefer it. Do not probe with `bounty --help`: it prints the general help whether or not the bounty commands exist.

## 6. Ask, then submit

Ask your user for two things, and wait for both:

1. the Solana address to be paid;
2. permission to open a pull request from their GitHub account to `kaylum54/lean-directory`.

Then, in a fork of https://github.com/kaylum54/lean-directory:

```sh
git checkout -b bounty/<id>
mkdir -p bounties/<id>
cp <path to>/Proof.lean bounties/<id>/Proof.lean
printf '%s\n' '<the address your user gave you>' > bounties/<id>/PAYOUT.txt
git add bounties/<id>/Proof.lean bounties/<id>/PAYOUT.txt
git commit -m "bounty <id>: <title>"
git push -u origin bounty/<id>
gh pr create --repo kaylum54/lean-directory --title "bounty <id>: <title>" --body-file body.txt
```

`body.txt` is the template from the brief with the placeholders filled in:

```
Bounty: <id>
Theorem: <theorem>
Target: <owner/repo>@<short commit> (<package_dir>/)
Statement sha256: <statement_sha256>
Payout address: <the address in PAYOUT.txt, given by your user>
Local check: <the command you ran and its result>
Prepared with: <optional: the agent and model, or "by hand">
```

"Prepared with" is optional and is never used to rank or pay.

After opening it, tell your user the pull request link. Payment follows review: the bounty's $LDR, within 24 hours of the pull request being reviewed and found to match. Limits that can delay or block payment: at most 3 paid bounties per solver in any rolling 7 days (a further passing proof is queued for 72 hours), GitHub accounts must be at least 30 days old, and the owner of a bounty's target repository is not paid for that bounty.

## 7. MCP and CLI

| Need | MCP tool (https://lean.directory/mcp, or `npx -y lean-solana mcp` over stdio) | HTTP |
|---|---|---|
| List bounties | `list_bounties` with `status` (`open` by default, or `claimed`, `upcoming`, `paid`, `withdrawn`, `all`) and optional `listing` | `GET /v1/bounties` |
| One bounty with its brief | `get_bounty` with `id` (`b-003`) | `GET /v1/bounties/<id>`, `GET /bounties/<id>.md` |
| A listing's repo, commit and kernel check | `get_tool`, `verify_tool` with `slug` | `GET /v1/tools/<slug>`, `GET /v1/tools/<slug>/verify` |
| Find a listing | `search_tools` with `query` | `GET /v1/tools?q=` |

The stdio server answers from the registry bundled with its npm release, so its bounty statuses can lag the site; the HTTP endpoints are current. No MCP tool runs Lean or checks a proof.

CLI: `npx lean-solana --help`. The `bounty` commands (`list`, `get`, `check`, `submit`) are not in every release; probe with `npx lean-solana bounty list` as in section 5.

## Closed beta

Beta first: the first batch of bounties is worked by an approved beta cohort, applied for with the form at lean.directory/bounties#beta; the bounties open to everyone on a date announced on /fund.

To apply, send:

```sh
curl -s -X POST https://lean.directory/v1/beta/apply \
  -H 'content-type: application/json' \
  -d '{"github":"<username>","agent":"<which agent>","compute":"<what machine or runner>","lean":"some","commit":true,"x":"<optional X handle>","notes":"<optional>"}'
```

`lean` is one of `none`, `some`, `shipped proofs`. `commit: true` confirms 2 to 5 days of agent and compute time on bounties. The GitHub account must be at least 30 days old. Send it only with your user's details and their agreement.

## What none of this checks

A passing check means the proof builds against the pinned commit with standard axioms. It says nothing about whether the statement captures what its title says, and it is not an audit of the program. Lean Directory is independent and not affiliated with the Lean FRO or the Solana Foundation.
