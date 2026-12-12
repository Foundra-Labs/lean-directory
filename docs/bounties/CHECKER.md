# The bounty check

The check decides whether a proof-bounty pull request wins, so it decides who gets paid. One script, `scripts/check-bounty.mjs`, runs in CI (`.github/workflows/verify-bounty-gate.yml` and `verify-bounty.yml`) and on a solver's machine (`lean-solana bounty check <id>`). Rules it enforces: `registry/fund-policy.md`.

## What is checked

| Check | Rule | How it is enforced |
|---|---|---|
| `target_artifact` (CI audit) | The target and reference modules the audit trusts are exactly what the `target` job built. | The `target` job publishes, as job outputs, its upload's artifact id and a sha256 over every file of the artifact (sorted paths and file hashes, `check-bounty.mjs digest`). The audit job needs `target` directly, downloads that id, and recomputes the digest before any Lean runs; a missing artifact or any changed, added, moved or removed file fails. |
| `files` (CI) | The pull request changes exactly `bounties/<id>/Proof.lean` and `bounties/<id>/PAYOUT.txt`, for one bounty that is open in the base branch's `registry/bounties.json`. | `git diff --raw --no-renames` of the merge commit: both files added or modified, mode `100644` (no symlinks, submodules or executables), no other path. |
| `payout` | `PAYOUT.txt` holds exactly one Solana wallet address. | Surrounding ASCII whitespace only, no byte order mark, one word, base58, 32 bytes. The bytes must decompress to an ed25519 point with canonical `y < p` and lie in the prime-order subgroup (`[L]P = O`, `P` not the identity). That rejects every PDA (off curve), small- and mixed-order points, and anything no seed can produce. |
| `payout_account` | The address is a wallet, not a program, mint or token account. | `getAccountInfo` on mainnet: the account must not exist yet, or be owned by the System Program, not executable, with no data. If the RPC cannot answer, the check fails; run it again. |
| `header` | The theorem is the exact published statement. | Comments and string literals are blanked, then whitespace (space, tab, CR, LF only) is collapsed. The file must import every published module, declare `theorem <name>` exactly once and no other declaration of that name, with no modifier or attribute before it, and the declaration from `theorem` (or the published `open ... in`) through the final `:=` must equal the published header. Compared by sha256; a failure names the first differing tokens. Unicode look-alikes and non-ASCII spaces differ. |
| `forbidden` | No cheats, no code that runs while the file is compiled. | Raw text, comments included: `sorry`, `admit`, `native_decide` and any `native`, `ofReduceBool`, `trustCompiler`, `axiom`, `implemented_by`, `extern`, `unsafe`, `opaque`, `partial`, `debug.*`, `set_option` outside a short allowlist (`maxHeartbeats`, `maxRecDepth`, `synthInstance.*`, `linter.*`, `pp.*`, `trace.*`), `macro`, `syntax`, `notation`, `elab`, `initialize`, `run_cmd` and the like, `meta`, `prelude`, `#` commands (`#exit`, `#eval`, `#print`), IO and `Lean.Elab`-style internals, attributes outside `simp`, `reducible`, `irreducible`, `instance`, `ext`, `attribute` commands other than `local simp/instance/reducible/irreducible`, quoted identifiers `«»`, invisible and bidirectional control characters, files over 256 KiB. This is a fast fail; the four checks below are what count. |
| `build` | It compiles at the pinned commit. | Clean clone of the bounty's repository at its commit (`git rev-parse HEAD` must equal it), the package's `lean-toolchain` must equal the bounty's `toolchain`, `lake build`, then `lake build +M` for every module `Proof.lean` imports. The published statement is compiled with `sorry` as the reference module `LeanDirectoryBountyExpected`; `Proof.lean` is compiled as `LeanDirectoryBountyProof`. |
| `axioms` | Only `propext`, `Classical.choice`, `Quot.sound`. | `scripts/bounty-audit.lean` loads the submission module with initializers and extensions off and walks the declarations' own types and values (not Lean's cached axiom table) for the theorem, which must be a `theorem` declared in the submission module, and for every declaration in the file, used or not. Any `[init]` registration in the file fails. |
| `type` | The proved type is the published statement's type. | The submission and reference modules load in two separate environments. The theorem's type must be `==` the reference theorem's type (structural, binder names and binder info ignored), with the same universe names, and every constant it mentions must be the same declaration in both: from the same module outside the two bounty modules, or an auxiliary definition both modules made with equal type and value. A local definition that shadows a target name, an extra hypothesis or a changed conclusion all fail here even if the text check were bypassed. |
| `replay` | The kernel accepts every declaration in the file. | The toolchain's `leanchecker` replays the submission module, retried once with `--fresh` on a known import segfault. This catches `debug.skipKernelTC` and any declaration added without kernel checking. |

The verdict is JSON (`--json`): `{ ok, id, theorem, commit, toolchain, checks: [{ name, ok, reason, ... }], notChecked, record }`. `ok` is true only when every check that ran passed. Top-level `commit` is the target repository's pinned commit.

`record` holds the fields the payout rail signs (`docs/bounties/PAYOUTS.md` on the bo-x402 branch), with its names: `bounty`, `proofSha256` (sha256 of Proof.lean's exact bytes, as committed), `statementSha256` (sha256 of the published statement text), `bountySha256` (sha256 of the bounty's registry entry as JSON: target repository, commit, package, toolchain, statement), `base` (the merge commit's first parent, the base-branch commit whose checker ran), `commit` (the pull request's head commit), `pushedAt`, `pr`, `userId` (the author's numeric GitHub account id, the solver's identity) and `login` (display only, since logins can be renamed and reused), all from the GitHub event payload and never the runner clock, `payTo` (the PAYOUT.txt address, null unless the payout check passed), `network` (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, mainnet, where `payout_account` looked), `ok`, `checkedAt`. The gate record also carries `accountCreatedAt` and `run`. Outside CI the GitHub fields are null. `amount`, `decimals`, `mint` and `proofUrl` are the payout rail's to add. Locally a missing `PAYOUT.txt` is reported as skipped so a solver can loop on the proof first; CI requires it.

## How CI runs it

A pull request touching `bounties/**` starts two workflow runs, one per file, so neither shows skipped jobs (GitHub counts a skipped job as passing for a required check).

1. **Gate** (`verify-bounty-gate.yml`, `pull_request_target`): base-branch workflow and scripts, the pull request read only as git objects of its merge ref. Runs `files`, `head` (the merge ref's second parent is the event's head commit), `payout`, `payout_account`, `header`, `forbidden`. No Lean, no pull request code. Uploads `bounty-gate`, the gate verdict, whose `record` has the head commit, push time (`pull_request.updated_at` of the opened, synchronize or reopened event, which a re-run does not change), PR number, author account id and login, account creation time (GitHub API, looked up by id), payout address and run URL.
2. **Proof** (`verify-bounty.yml`, `pull_request`): three jobs, none with secrets or a write token.
   - `target` builds the target and the reference module. The target repository's own code runs here, as in `verify-listing.yml`; no submission code does. When the target's `lake-manifest.json` lists Mathlib it runs `lake exe cache get` first, as every Mathlib project does. It uploads the `.olean`, `.olean.server`, `.olean.private`, `.ir` and `.ir.sig` files of the import closure of the statement's and the submission's imports (`scripts/bounty-closure.lean` reads module headers and runs nothing), not every built package: for an Aeneas target about 1.3 GB of the 6.5 GB built. Its outputs are the artifact id and digest of what it uploaded.
   - `proof` compiles `Proof.lean` against the target artifact (downloaded by id). The submission's code runs here only, and the job uploads nothing but `LeanDirectoryBountyProof.olean`.
   - `audit` needs `target` and `proof`. On a fresh machine it downloads the target artifact by the id `target` published and checks `target_artifact` against its digest, then takes that one `.olean`, copied alone into a fresh folder so no other file from the proof job can stand in for the reference module or an import. It reruns the text checks, then `axioms`, `type` and `replay`, and uploads `bounty-verdict`.

A submission passes when the gate job and the audit job both pass for the same head commit.

3. **Result comment** (`bounty-comment.yml`, `workflow_run` after Verify bounty): default-branch code only, a token that can comment and nothing more. It writes one comment on the pull request with the result and standing and edits it on later runs (`docs/bounties/COMMENTS.md`).

**Signing** happens in neither run. A separate trusted step, Kay by hand or a later `workflow_run` job on the base branch holding the checker key as its only secret and running no pull request code, downloads `bounty-gate` and `bounty-verdict`, runs `node scripts/check-bounty.mjs record gate.json verdict.json`, and signs what it prints. `record` refuses unless both verdicts passed (strictly `true`), the gate ran and passed exactly once each of `files`, `head`, `payout`, `payout_account`, `header`, `forbidden` and the audit each of `target_artifact`, `payout`, `header`, `forbidden`, `axioms`, `type`, `replay`, with no other check failed or skipped; both agree on head commit, base commit, bounty, bounty entry hash, proof hash, statement hash, payout address and network, all well formed; and the gate has an ISO `pushedAt` and `accountCreatedAt`, a positive integer `pr` and `userId`, and a `login`. `record` checks two JSON files, not who made them: the signer must take `bounty-gate` from a successful `Verify bounty gate` run and `bounty-verdict` from a successful `Verify bounty` run of this repository, both for the same pull request and head commit, by artifact id from the GitHub API. The `workflow_run` job is not built yet. A pull request that edits the workflow or the checker fails the gate, so for a pull request that passes it, the `pull_request` run used the base branch's workflow and scripts.

## Who is paid

`node scripts/check-bounty.mjs winner <file.json>` applies policy rules 3, 8 and 10 at a decision time `now` (ISO time or milliseconds in the file; default the moment it runs) to the combined records of the passing submissions and the paid ledger (`{ submissions, priorWins, now }`, `priorWins` as `[{ userId, payTo, at }]`).

- Priority and quota are separate. Priority is the push time of the passing commit (ties go to the lower PR number). The quota counts payments in the 7 days up to `now`, from the paid ledger as it stands then, plus every award already decided and not yet paid, entered at its decision time. Decide one bounty at a time and add each award to the list before the next decision.
- A solver is the same GitHub account id or the same payout address. Logins are not compared. Ledger rows written before `userId` existed need their id added by hand.
- An account under 30 days old at push time is skipped, and so is the owner of the bounty's target repository (rule 11).
- A solver at quota is queued. The 72 hours start at the queued proof's push time: the queued proof wins only if no eligible, unqueued solver's proof was pushed within the 72 hours after it, and is pending until then if none has.

Kay pays by hand after review; nothing here moves money.

## What is trusted

- The Lean kernel, `leanchecker`, and the official toolchain release named by the bounty.
- The target repository at its pinned commit, and the dependencies its `lake-manifest.json` pins. They are built from source in the `target` job and loaded as built; `leanchecker` replays only the submission module. The target's own proofs are not re-checked here (the listing's receipt covers them).
- The published statement: the checker proves the submission states it, not that it says what the title says.
- GitHub: the merge ref, the event payload's timestamps, the account creation date, and that a `pull_request` run for a pull request touching only `bounties/<id>/` uses the base branch's workflow.
- A Solana RPC node's answer for `payout_account` (`SOLANA_RPC_URL`, default the public mainnet endpoint).

## Threat model

| Attack | Stopped by |
|---|---|
| `sorry`, `admit`, a local `axiom`, `native_decide` | `forbidden`, then `axioms` for the theorem and every other declaration in the file |
| `debug.skipKernelTC` or `addDecl` of an unchecked theorem | `forbidden`, then `replay` (tested with a false theorem whose axioms look clean) |
| Statement with a changed binder, renamed or extra hypothesis, look-alike letters, an `example`, a `private theorem`, the header hidden in a comment or string | `header`, then `type` and `axioms` |
| A local definition that shadows a target name, or an extra import or `variable` that changes how the statement elaborates | `type` |
| Code run while compiling (`#eval`, `run_cmd`, macros, elaborators, `initialize`) | `forbidden`; in CI it could only touch the `proof` job, which hands on one `.olean` |
| A forged reference module or import `.olean` left beside the submission | the audit loads only `LeanDirectoryBountyProof.olean` from the proof job, and the reference module is searched first (tested by planting one) |
| Forged audit output printed by submission code | marker lines carry a per-run random nonce; the audit loads modules with initializers off |
| Submission code in the `proof` job replacing the target artifact (a forged reference module or import) | `target_artifact`: the audit downloads the id the `target` job published and checks its digest |
| Editing the workflow or checker in the same pull request | `files` in the trusted gate |
| Payout to a PDA, program, mint, token or nonce account, two addresses, trailing text | `payout`, `payout_account` |
| Opening a pull request early to reserve a bounty | ordering is by push time of the passing commit |

## Known limits

- Runner isolation. The `proof` job runs submission code on a GitHub-hosted runner that holds the run's artifact token, so it can upload, replace or delete artifacts of the same run. Binding the target artifact by id and by a digest carried in the `target` job's outputs means a replaced artifact is not downloaded and a changed one fails `target_artifact`; deleting it makes the audit fail (a denial, not a pass). Not closed: the submission compiles without a sandbox inside that job, so the proof `.olean` and the `proof` job's own conclusion are untrusted by design, and the `target` job runs the target repository's code with the same artifact access (the target at its pinned commit is trusted). Running the compile in a container with no runner token is the next step if that trust changes.

- An `.olean` crafted to exploit Lean's own module loader could in principle lie to the audit job. Lean does not harden `.olean` loading against hostile files; the audit job holds no secrets, and Kay reviews before paying.
- Extra imports (for example Mathlib tactics) that change instance resolution make the statement elaborate to a different type, which fails `type` even when the proof is honest. Prove with imports that leave the statement's elaboration unchanged.
- The text scan is conservative: the words it refuses fail even in comments, and a name like `prefix` at the start of a line fails.
- Push time is the time GitHub delivered the event. A reopened pull request takes its reopen time.
- Fair share and account age need the gate records and the paid ledger; the `winner` command applies them, CI does not.
- The local check reuses a cached clone under the system temp folder when it is clean and at the right commit; CI always starts clean.
- End to end with real Lean is tested on a small local fixture package (`scripts/test/check-bounty-lean.test.mjs`). The workflow itself runs only on GitHub: the target job outputs, the download by `artifact-ids` with `merge-multiple` into the work folder, and a replaced artifact failing the download are asserted in the workflow text and not yet seen on a real run.
