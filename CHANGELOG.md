# Changelog

## Unreleased

### fund and payouts (public audit and rail review of 12 Dec 2026)

- `docs/bounties/PAYOUTS.md` no longer carries the operator runbook, which named local paths, key file locations and the Cloudflare account id. The public file describes the rail; the runbook is private.
- Fund policy, Draft 3: a dated 12 Dec 2026 decision sets a beta period (until the public bounty program opens, announced on /fund at least 7 days ahead) in which a change applies when published and is listed with its date. It also records that the 11 and 12 Dec changes applied the day they were published, although the policy then asked for 7 days' notice. Rule 1 adds a core-track cap of 4 bounties per program per month that counts against no listing.
- /fund labels every `b-rehearsal` row as a self-test, not a bounty, says its proof hash is a stand-in (the sha256 of `LICENSE` at `c9c1ec5`, not a Lean proof) and that its matching buy was one swap 2 minutes 42 seconds after the payout. A proof hash in a Receipt column is shown as text instead of a relative link that answered 404. The SOL-used-to-buy breakdown now sums to the total.
- `scripts/fund-ledger.mjs`: a reward or burn account created and funded in one transaction is `bounty_account` or `burn_account`, not a buy; $LDR sent to a bounty account by someone else is money in; an RPC answer with no meta or block time is refused.
- /proof: the lock row names what is locked (the $LDR bought on 9 and 10 Dec) and shows the $LDR the fund wallet holds outside the lock; the ledger row also reads the payout sponsor's transactions; the escrow row says payouts do not use that program and that the reward accounts are not read there.
- Matched-burn fills are only spends entries marked `"purpose": "burn"`, so a reward buy recorded for a bounty can never stand in for its matching buy.
- The 402 offer for `b-rehearsal` says it is a self-test with a stand-in hash. SECURITY.md says the rail has made one mainnet payment. Beta applications are described as closed everywhere.
- `release.mjs --sync-mirror` refuses to copy a public file that contains a local home path, the Cloudflare account id or a path into the private operations folder, and prints each `file:line`.

## 0.7.1 (12 Dec 2026)

### fund and payouts

- x402 payout rail on mainnet (`packages/x402-payout`, `scripts/x402-mainnet.mjs`, `scripts/sign-verdict.mjs`, Worker routes `/x402/proofs/...` and `/x402/facilitator`): verdicts signed by the checker key, one Token-2022 reward account per bounty with the payout key approved for exactly the reward, the fund's own facilitator that sponsors only $LDR transfers from a reward account. Devnet run `b-904` is in `packages/x402-payout/devnet/run-b-904.json`.
- Fund policy: rule 5's buys are swaps the fund wallet signs itself; rule 11, the owner of a bounty's target repository is not paid for that bounty (both 11 Dec); operational self-tests of the rail are not bounties (12 Dec).
- The first mainnet payment, the `b-rehearsal` self-test of 1 $LDR, and its matching buy and burn are in `registry/fund.json` and `registry/fund-spends.json`, with the signed verdict in `registry/bounty-verdicts.json`.
- /proof: each claim about the fund (mint, wallet, lock, ledger, escrow, policy) read from the chain on each load.
- `rpcChain.txStatus` reads version 1 transactions.

### bounties

- `.github/workflows/bounty-comment.yml` comments a bounty pull request's check result.
- Lean models of the SPL Stake Pool and Orca Whirlpools math under `docs/case-studies/*/lean`, and the SPL Stake Pool study page.

### fixes reported by Trench-launches

- Core library pins (#46): `lean-solana init` and every core `install.lakeRequire` pinned tag `v0.6.0`, but the receipts hash the sources first published at `ea86f61`, so borsh-lean installed 3 of its 6 receipted files at older contents. All 8 core libraries now pin commit `c9c1ec5cfde2fbe2616e056b944106e34d95c5a7`, where every receipted file matches. `npm run check:pins` fetches each receipted file at its pinned rev and compares sha256; CI verify runs it.
- Bounty brief (#47): the brief, the agent loop, `llms.txt`, the bounty pages and `docs/bounties` said to add `#print axioms` to `Proof.lean`, which the forbidden stage of `bounty check` rejects. They now say to print the axioms from a scratch copy (`Axioms.lean`) and keep `#print` out of `Proof.lean`. `scripts/test/bounty-guidance.test.mjs` scans every published guidance text with the checker's own forbidden scan.

### kernel checks (audit policy 4)

- A checked module that declares `propext`, `Quot.sound` or `Classical.choice` itself now fails: a `prelude` listing's own `axiom propext : False` passed policy 3 as "axioms propext only". `prelude` source files are refused before the build.
- Toolchains older than `leanprover/lean4:v4.29.1` (`MIN_TOOLCHAIN`, the oldest any listing pins) are refused for listings, receipts, records and bounties, since the listing picks the `lean` and `leanchecker` that audit it.
- The listing build runs with an empty `HOME` and only `PATH` and `ELAN_HOME` set. Tool pages say the check covers the files CI built, since build-time code can read its machine.
- Records under policy 3 or older are flagged for re-audit.

### kernel checks (audit policy 3)

- Fixes four findings from the 11 Dec 2026 external audit, each rebuilt as a Lean project that passed policy 2 and fails now (`scripts/test/audit-lean.test.mjs`): names reach the parser hex-encoded and every marker is counted in the closing line, so an axiom or module whose name holds a newline, a space or `»` can no longer hide; module names that are not plain identifiers are refused; every .olean of the listing and of each untrusted package is replayed by `leanchecker`; all `[init]` code is refused, attribute setup included, since import runs compiled code the kernel value does not show; a package is trusted only at a pinned rev whose .olean files match a pinned digest (none pinned yet).
- Every kernel-check record made before policy 3 is flagged for re-audit, and the site shows no "kernel check by us" badge for it until it is re-run.

## 0.7.0 (10 Dec 2026)

### proof bounties

- `lean-solana bounty list|get|check|submit`: list open bounties, print a bounty's brief, check a proof on your machine with the same checker CI runs on the pull request (`scripts/check-bounty.mjs`: build at the pinned commit, axiom audit, `leanchecker` replay), and commit a submission on a local branch. `submit` never pushes.
- MCP tools `list_bounties` and `get_bounty`; agent briefs at `/bounties.md` and `/bounties/<id>.md`.

## 0.6.0 (10 Dec 2026)

### verify any program

- `lean-solana verify <programId>` (also `GET /v1/verify/:programId`, the MCP tool `verify_program`, and the `/programs` page, all from `registry/verify.mjs`): for any deployed program, the exact ELF bytes with two hashes (`elfSha256` of exactly the ELF, and `solanaVerifyHash`, the solana-verify and OtterSec value), who can change them (upgrade authority, loader, or a feature gate for core programs), whether an OtterSec verified build or a hash in our registry matches, what is machine-checked at which level, and what is not checked. `--json`, `--cluster mainnet-beta|devnet`; exit 2 when the deployed bytes do not match a published hash.
- `borsh-lean`: `BorshLean.Solana.ProgramData` (the 45-byte ProgramData header) and `BorshLean.Elf64.extent` (the ELF length its headers imply), with roundtrip, rejection and bound theorems, JS mirrors (`decodeProgramDataHeader`, `elfExtent`) and a differential test against `lake exe borsh-diff` on real mainnet accounts.

- verify hardening: two independent reviews (10 findings, each fixed with a regression test) and a stress run over 188 mainnet programs, where separate code recomputed authority, deploy slot, ELF length and both hashes for 178 of them with 0 disagreements. RPC and OtterSec bodies are size-capped, one -32016 retry, a malformed path gets a 400, 503s carry Retry-After, `?format=text` returns the CLI text, non-programs skip OtterSec, and an OtterSec record for an earlier deploy reads "not compared" instead of a mismatch.
- `borsh-lean`: `Elf64.extent_spec` proves the extent is exactly the least length covering every header, segment and section, and `ProgramData` decode theorems; JS checked against Lean on 128 mainnet programs and 12,000 fuzz inputs.

### kernel checks (audit policy 2)

- Listing and core audits load .olean files with initializers off, refuse `[init]` code except attribute registration, walk axioms on every declaration, audit and replay every imported module outside pinned leanprover-community packages, and bind receipts to their repository, commit, toolchain and CI run. A leanchecker crash during import (lean4#17082) gets one `--fresh` retry.

### site and API

- `GET /v1/statements` and the `/statements` page: open statements about deployed programs, pinned to a program id and ELF hash.
- `/programs` page, a page per tool at `/tools/<slug>`, `/studies/` pages.

### registry

- `qday-verdicts` is a core library. 29 ecosystem listings, each with a recorded kernel check where one has run.

### fixes from the external audit of 9 Dec 2026 (CI, docs and wording)

- CI: a pull request whose `registry/index.json` or `registry/index.mjs` is stale (`npm run check:registry` fails) now fails the verify check, with a message to run `npm run build:registry` and push the result to the PR branch. Before, the PR job rebuilt the index and discarded it, so each listing merge left main stale. README gains a verify status badge.
- CI: `publish-prove-image.yml` passes the token through `env:` instead of expanding it inside `run:`. `verify.yml` and `prove.yml` set `permissions: contents: read`. `verify-listing.yml` already kept the untrusted build job at `contents: read` with no secrets and `persist-credentials: false`, and has no job that writes comments.
- Docs: README and ECOSYSTEM-TOOLS ecosystem count (31, from `registry/ecosystem.json`), the `/programs` page against "0 attested", the `apps/workbench` sentence and the "CI checks every one" sentence now match the code. CONTRACTS lists the qday-verdicts theorems and what is not proved.
- svm-model README, CONTRACTS, ARCHITECTURE and ECOSYSTEM-TOOLS: the CPI theorems are described as a filter whose theorems restate its condition, `cpiCheck` as a check that changes nothing, and the model's differences from Solana (signature required for owner debits, no PDA signing, conservation summed over list entries) are stated.
- borsh-lean README: the discriminator theorems compare a prefix with a caller-supplied value and never hash.
- share-math: the mutation test comment and README say the mutation files are hand-written copies, not the production module.

## 0.5.2 (7 Dec 2026)

### prove

- `--seal <pattern>` leaves one of the crate's own functions untranslated, and `--assume-returns <rust::path>` states a contract for a sealed function: it returns on every input, and the same arguments give the same value. Nothing else about the value is used. `--model <rust::path>=<name>` proves a function through a safe stand-in written beside it, once a crate test naming the model passes on the unchanged source in a stage of its own (its own container under Docker; WSL and local runs need `--allow-host-tests`). Every contract and model is listed under `assumptions` in the receipt, and each proven line ends "given N stated contracts and M tested models". The study build refuses a kept run whose receipt drops one. Worked example: `docs/case-studies/winterwallet`.
- `no-panic` now proves functions that allocate (`Vec::new`, `Vec::with_capacity`, `push`, `vec![x; n]`), where 0.5.1 refused them. The translation still models every allocation as succeeding, so the result is qualified: the obligation carries `allocates`, each allocating call its translation makes (`alloc.*` functions other than reads such as `len`, and the Std Vec clone, collect and conversion instances, through crate helpers too; a placeholder when a heap type is built some other way, REVIEW-052), and its `proven` line adds that it assumes every heap allocation succeeds and names those calls. The CLI prints the list under the obligation. The trusted allocation line says the same, and that an allocation Aeneas erases (`Box`) is not named.
- The shared proof script handles loops whose range bounds are known (`for i in 0..4`, `(0..n).rev()` with `n` known): it unrolls them one iteration at a time, so facts such as a carry's bound pass from one iteration to the next without a loop invariant. A `while` loop, or a range whose bound is not known, still stops the proof.
- `no-panic` reuses callee proofs: before the function itself, prove tries a no-panic lemma for each crate function it calls, callees first, and callers step over every call whose lemma proved instead of unfolding it. A callee that panics on some inputs (an index helper, say) gets no lemma and is unfolded at each call as before, where the caller's arguments are known. If reusing lemmas does not close the proof, the script falls back to unfolding everything. The lemmas are kernel-checked theorems in Bridge.lean and the audit counts their axioms with the function's.
- The script's last finishing step knows bit masks (`x & m ≤ m`), right shifts (`x >> n = x / 2^n`), that two 64-bit halves multiply into 128 bits, and that `x / y` rounded up never passes `x`. On Orca Whirlpools' math this proves `mul_u256`, `div_round_up` and `checked_mul_div_round_up`, which 0.5.1's script could not.
- The script also steps past a `match` on `a.cmp(&b)` and a destructured pair result such as `overflowing_sub`'s.

## 0.5.1 (5 Dec 2026)

### prove

- `--spec no-panic=<rust::path>`: prove writes and proves the statement that the function returns on every input in the translated model (no panic, overflow that panics, out-of-bounds access or endless loop; `as` casts and `wrapping_*` behave as in Rust). No Lean is needed. A function that allocates (its translation reaches `alloc.*`) is refused, since Aeneas models allocation as always succeeding; Box and Solana's compute and stack limits are listed under `trusted` (REVIEW-051). Only the argument count comes from the crate; Bridge and Expected state the same generated text. Generic functions are refused, it cannot share a run with other specs, and it is never a registry attestation.
- Author specs no longer need a proof file: with no `--proofs`, the bridge unfolds the author statement and runs the shared `prove_refines` script. The statement the audit compares is unchanged.
- The first `trusted` line now names the Aeneas Std library models (scalars, Vec, slices, Option, Result), not only the scalar library.
- `lean-solana prove scaffold <crate> --fn <rust::path>` writes a starting author spec from the Rust signature: the import, the names, and a `True` per result case. As written it proves as is; the author replaces each `True`. It never overwrites a file or writes through a symlink.
- Proof and spec files: Aeneas scalar literals such as `32#usize` and `5#u64` are no longer refused by the `#` command rule. Any other `#word` after a digit is still refused (`2#eval ...` runs `#eval`).
- `docs/examples/escrow-claim`: a worked `--spec-file` example, an escrow claim proven against a spec its author writes.

## 0.5.0 (5 Dec 2026)

### prove

- Kernel replay: after the build and audit, `prove` runs the toolchain's `leanchecker` on every untrusted module (crate modules, `Expected`, `Bridge`, `UserProofs.*`), one process per module. Any non-zero exit fails every obligation. The receipt gains `verification.kernelReplay`, and `ok` requires it to pass. This closes the `set_option debug.skipKernelTC` gap, which the axiom audit cannot see.
- Proof-file lint: an `import` must start its line (`public import`, `meta import`, `import all` and imports after a comment are refused), `meta`, `module` headers and `open ... in` split over lines are refused. The lint still scans raw text.
- Receipts gain `timings` (translate, Aeneas, lake, audit, replay and total, in milliseconds; `null` for a stage that did not run). Timings are not part of registry reproduction.
- `prove doctor` prints a `memory:` line for the runner it will use and warns below 3 GiB available.
- WSL and local runs take an exclusive `flock` on `~/.leansvm-prove/ws.lock` for each stage, so concurrent runs on one machine no longer collide in the shared workspace.
- Prebuilt image support: `PREBUILT_IMAGE_DIGEST` in `src/runner.mjs` (pinned to `ghcr.io/kaylum54/leansvm-prove@sha256:4d7cc659...`, public, 4.4 GB compressed), `setup --runner docker` pulls a pinned image and never tags to a digest, receipts record the digest reference, and a manual `publish-prove-image` workflow builds, smoke-tests and pushes the image. CI keeps testing the image it builds.
- The package test script and the live CI step run every `test/*.test.mjs` file.
- Workspace-aware staging: `prove` accepts a logic crate inside a Cargo workspace. It stages the crate, every crate reached by `path` dependencies (at their workspace paths) and a pruned workspace `Cargo.toml`. Charon runs in the member with `--include` for each staged helper crate, so helper functions are translated and proved rather than left as axioms. Receipts gain `buildConfig.stagedCrates`, and `sourceSha256` covers the whole staged tree. A crate outside a workspace stages byte-identically to before.
- Refused before compiling, across every staged crate:
  - helper crates with `[features]` or optional dependencies;
  - `[target.*]` tables;
  - path `[patch]`/`[replace]` entries;
  - path dev-dependencies;
  - paths outside the workspace;
  - symlinks;
  - planted files, and `.cargo`/`rust-toolchain` at the workspace root.
- `cfg` refusal: every staged `.rs` file is scanned as raw text. `cfg`, `cfg!` and `cfg_attr` predicates (nested ones included) may only use `feature`, `test`, `all`, `any` and `not` (`not(test)` is refused). The word `include` is refused, which covers `include!`.
- A translation that fails on an offline dependency now says that `prove` runs offline.
- Final-review fixes (R7):
  - Proof and spec files: `@[...]` attributes are an allowlist (`step` and `scalar_tac`, the ones ProveLib uses), so `@[init]` and `@[command_elab]` are refused. The quoted-identifier character `«` is refused (`Lean.«Elab»` got past the qualified-name check). `simproc` and its variants are refused too, since `simp` runs a simproc's code during elaboration.
  - Proof and spec files: any word containing `elab` or `simproc`, and any `builtin_*` word, is refused. The word-boundary rules missed `by_elab`, a term that runs code (IO included) while the file elaborates. 0.4.1 accepts it too: its `lintUserProof` returns no problems for `def hook : Unit := by_elab ...`. On the WSL and local runners that code runs unisolated on the machine; the Docker runner runs it with no network.
  - The `--proofs` directory: a symlink or subdirectory is refused. Each file is read once, linted, and those bytes are staged; the check stage (WSL path or Docker mount) gets only the staged copy, and it refuses anything but a regular file itself.
  - Staged manifests: quoted keys, multi-line strings and any key before the first table header other than `cargo-features` are refused, so `features.evil = []`, `"optional" = true` and `dependencies = { ... }` no longer get past the helper-crate feature refusal. A helper crate's `optional` dependency is refused whether it is a path or registry dependency (Cargo makes it an implicit feature).
  - Source loading: `path =` (`#[path = "..."] mod x;`, also inside `cfg_attr`) is refused, `[lib]`/`[[bin]]`/`[[example]]`/`[[test]]`/`[[bench]]` `path` must be a `.rs` file under `src/`, and the `cfg`/`include` scan covers every staged file except manifests, `Cargo.lock` and docs, whatever the extension.
  - `env!` and `option_env!` are refused like `include` (the words `env` and `option_env`, so `use` aliases are covered). The docs no longer list them as a known limit.
  - The attribute and quoted-identifier gaps and the proofs-directory gaps also affect the released 0.4.1. At `9928c13` (no `packages/prove/src` change since the 0.4.1 release commit `d6604d9`), `lintUserProof` returns no problems for `@[init] def hook : IO Unit := ...` or `Lean.«Elab»`; the host lint skips non-regular entries (`.filter((e) => e.isFile())`), the runner gets the caller's directory (`proofs && path.resolve(proofs)`), and `check-stage.mjs` lists names and follows them with `readFileSync`, so a symlinked `P.lean` reaches Lean unlinted and a file can be swapped after the lint. The other four findings are gaps in checks this branch adds: 0.4.1 stages a single crate with no feature or optional-dependency refusal and has no `cfg`/`include`/`env!` scan (`src/cfg.mjs` does not exist at `9928c13`), so it refuses none of those forms either.
- Review fixes (R8):
  - Proof and spec files: every `#` command is refused (`#guard` and `#eval` evaluate code while the file builds), and so are `native` in any form (`decide +native`, `native_decide`), `reduceBool`/`reduceNat` (`Lean.ofReduceBool`), the words `IO`, `EIO` and `BaseIO`, anything containing `unsafe`, `binder_predicate` and `notation3`. `open ... in` split by a comment is refused (a linear scan replaces the regex). Spec files refuse `sorryAx`. `@[simp]` (and `local`/`scoped simp`) is allowed again: it only changes the simp set.
  - Staged manifests: a `[target]` table is refused in any form (`[target]` with dotted keys got past the `[target.*]` rule), `cargo-features` is refused unless empty, and `[profile.*]` keys are an allowlist (`overflow-checks = true`, `debug-assertions = true`, `opt-level`, `lto`, `codegen-units`, `incremental`, `strip`, `debug`, `split-debuginfo`). An empty `default = []` feature list in a helper and a single-quoted `[lib] path` now pass.
  - `.cargo/config(.toml)` and `rust-toolchain(.toml)` are refused anywhere in the workspace and in every directory above it up to the filesystem root (Cargo and rustup read them from every parent of the build directory). `$CARGO_HOME` is not checked.
  - Rust source: `file!` is refused; `env!`, `option_env!` and `file!` are matched as macro calls, `use` imports and `$name!` metavariable calls, so `env` as a name passes. `include_str!`/`include_bytes!` must take one literal path to a staged file of the same crate (absolute and climbing paths are refused). `path = "..."` is matched as the attribute, so `let path = ...` passes. Inside a file-level `#[cfg(test)] mod` these rules are skipped. Files that are not `.rs` are scanned for `cfg` only, so shebangs and `env:` in YAML pass.
  - Each staged file is read once: the bytes linted are the bytes hashed and staged (a file swapped between discovery and staging is no longer staged).
  - Docs state that Charon builds the dev profile and `cargo build-sbf` release, and that overflow wrapping and `debug_assert!` under the default release profile are a known limit.
  - 0.4.1 exposure: at `9928c13` `lintUserProof` returns no problems for the review's `#guard`, `decide +native` and `Lean.ofReduceBool` inputs, so the released lint has the N1 gap (Lean code that runs while `lake build` elaborates; unisolated on the WSL and local runners). 0.4.1 has no manifest, cfg, include or ancestor-config checks at all (`discover.mjs` there only refuses planted files inside the crate and stages with `copyFileSync`), so it accepts every other input in the review too. `@[simp]` was never refused in 0.4.1.
- Author specs: `--spec-file <spec.lean> --spec author.<op>=<rust::path>` proves a function against a statement the crate author writes in `namespace CustomSpec`. The file is read once, linted (proof-file rules plus `sorry`, `admit`, generated-module imports and a 64 KiB cap), hashed and staged; only the staged copy reaches the runner. Bridge and Expected name `_root_.CustomSpec.<op>_spec`, the audit walks `CustomSpec` axioms, kernel replay covers the module, and a mention check fails a statement that never refers to the bound function. Tautologies and impossible preconditions still pass; the result is labelled as the author's statement. Mixed author and Lean Directory runs are refused.
- Author receipts gain `customSpec: { file, sha256 }`, say "satisfies the author-supplied statement" instead of "refines", and replace the Lean Directory spec trust line with the author file line.
- Counterexamples (stake-pool family): a failed `stake-pool.*` obligation gains `counterexample` (`found`, `tested`, and `input`, `actual`, `expected` when found, plus a `summary` line the human output prints). The search runs after the verdict is final on a second `-all-computable` translation in a temporary directory. It tests 2000 generic boundary and seeded random inputs per obligation under `timeout -k 5 15` and `prlimit --as=10GiB`. It never changes a status or the exit code; failures read `counterexample search unavailable`. Other families and `author.*` specs read `not available for this spec`.
- `svm-transfer` family (B5-1): `svm-transfer.transfer-lamports` proves a lamport transfer between two accounts of a zero-dependency `AccountInfo` shim (plain fields, passed as `&mut`) against `SvmModel.Transfer.transferLamports`, which is `debitCreditTransfer` plus distinct keys and a `u64` credit bound. The theorem says the handler never panics, sets exact balances, conserves the sum, and leaves both accounts unchanged on `Err`. It does not cover the real `solana_program::AccountInfo` (`Rc<RefCell<...>>`, whose writes Aeneas erases), and the receipt says so in `trusted`. `SvmModel` joins the default spec dirs, the workspace lakefile, the proof-file import allowlist and the CLI bundle.

### registry

- Program attestations may name `proof.customSpecPath` for `author.*` refinements. CI passes it back as `--spec-file`, and the sealed record carries `prove.customSpec { path, sha256 }`. Status wording says "Author-supplied spec, not a Lean Directory spec", and the badge is grey `N fns meet author spec <sha8>`, never green.
