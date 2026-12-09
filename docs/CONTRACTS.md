# Lean Directory Package Contracts

Lean Directory was formerly called LeanSVM, and the packages keep their `@leansvm/*` names. This file lists what each workspace exposes. Theorem tables and byte layouts are in each package README. Counts are computed by `scripts/build-registry.mjs` and served at `GET /v1` (`stats`).

All seven Lean libraries pin `leanprover/lean4:v4.36.0` in `lean-toolchain`, use no Mathlib, and have no `sorry` and no custom `axiom`. The JS side is Node ESM (`.mjs`) with no npm dependencies. The packages are not on npm individually; import them from this checkout or use the `lean-solana` CLI, which bundles the runtime files.

## `packages/svm-model` (`@leansvm/svm-model`)
- Lean library `SvmModel` (`Account.lean`, `Execution.lean`): rent minimum `(128 + dataLen) * 6960`, owner/signer/writable/executable guards, CPI privilege non-escalation, single and batch lamport conservation.
- JS (`src/index.mjs`): `SOLANA_ACCOUNT_OVERHEAD_BYTES`, `LAMPORTS_PER_BYTE_YEAR`, `EXEMPTION_THRESHOLD_YEARS`, `LEAN_TOOLCHAIN`, `rentExemptMinimum`, `simulateTransfer`, `simulateMutateData`, `checkCpiPrivilege`, `SVM_THEOREMS`.

## `packages/borsh-lean` (`@leansvm/borsh-lean`)
- Lean library `BorshLean` (`Primitives.lean`, `Solana.lean`): `u8/u16/u32/u64/Bool` codecs, `COption<Pubkey>`, Anchor discriminator check, bounded `BorshVec`.
- JS (`src/index.mjs`): `encodeU16LE`, `decodeU16LE`, `encodeU32LE`, `decodeU32LE`, `encodeU64LE`, `decodeU64LE`, `encodeCOptionPubkey`, `decodeCOptionPubkey`, `checkAnchorDiscriminator`, `BORSH_THEOREMS`. Decoders take an optional `offset` and throw `RangeError` on bad input.

## `packages/mint-proof` (`@leansvm/mint-proof`)
- Lean library `MintProof`: SPL Mint (82 bytes), Token-2022 TLV extensions with payloads and transfer-fee schedules, pump.fun `BondingCurve` and `FeeSharingConfig` safety predicates.
- JS (`src/index.mjs`) includes `decodeMintAccount`, `scanToken2022Extensions`, `extensionScanStatus`, `decodeTransferFeeConfig`, `decodeBondingCurve`, `decodeFeeSharingConfig`, `deriveSharingConfigAddress`, `evaluateFeeConfig`, `buildMintReport`, `generateLeanProof`, `inspectLiveMint`, `PRESET_MINTS`.
- The live report has no overall pass or fail. It carries `extensionScanStatus` (`clean`, `flagged`, `unknown-extensions`, `malformed`), `feeConfigStatus` and `flags[]`. The facts are computed by the JS mirror from the RPC node's answer at the reported slot; `includeLean=1` adds a certificate you compile with `lean`.
- CLI: `packages/mint-proof/bin/cli.mjs` (bin `leansvm-mint-proof`, also `lean-solana mint`).

## `packages/vault-specs` (`@leansvm/vault-specs`)
- Lean library `VaultSpecs` (`TokenVault`, `FeeSplitter`, `Escrow`, `TimeLockVault`, `Traces`), Anchor references in `anchor/`, plain-Rust reference logic in `rust-core/`, exploit mutations in `mutations/`.
- JS (`src/index.mjs`): `LEAN_TOOLCHAIN`, `VAULT_SPECS`, `VAULT_MUTATIONS` (ids: `skip_signer_check`, `bps_exceeds_10000`, `leak_rounding_dust`, `escrow_double_claim`, `early_cliff_drain`, `fee_splitter_zero_share`, each with its measured `affectedTheorems`), `THEOREM_COUNT`, `evaluateVaultConfig(ids)` returning `{ verified, activeBugs, unknownMutationIds, leanSource, kernelOutput, theoremCount, passedCount, failedTheorems }`.
- CLI: `packages/vault-specs/bin/verify-mutations.mjs` (bin `leansvm-verify-mutations`). Each mutation file is the production module with one line changed. The script compiles the unmodified control first, then requires every kernel error to fall inside a theorem the mutation names. `--write` regenerates the files from the production modules.

## `packages/agent-guard` (`@leansvm/agent-guard`)
- Lean library `AgentGuard` (`MoneyMath`, `Slippage`, `Lease`, `Transaction`, `Reconciliation`, `WireFormat`, `Firewall`).
- JS (`src/index.mjs`): `PACKAGE_META`, `RENT_EXEMPT_MIN_LAMPORTS`, `INVARIANTS`, `checkMoneyInvariants`, `checkSlippageGuard`, `verifyTxPolicy`, `scanSourceForMoneyBugs`, `inspectAiDiff`, `DEMO_BUGGY_DIFFS`, `generatePreCommitHook`, `generateMcpConfig`, and the firewall: `evaluateTxFirewall`, `validateFirewallInput`, `firewallViolations`, `buildFirewallLeanSnippet`, `FIREWALL_DEFAULT_POLICY`, `FIREWALL_LIMITS`.
- `evaluateTxFirewall(request)` decodes a legacy or v0 transaction and checks its top-level instructions only. Verdicts are `no_top_level_violation` or `block`. CPI inner instructions are not inspected; `signerBalanceLamports`, `debitBounds` and lookup-table contents are taken from the caller as given.
- CLI: `packages/agent-guard/bin/agent-guard.mjs` (bin `leansvm-guard`): `init`, `check`, `scan`, `firewall`, `mcp`. Its `mcp` command is a separate stdio server with the agent-guard tools listed in its README.

## `packages/share-math` (`@leansvm/share-math`)
- Lean library `ShareMath`: virtual-offset share conversion for deposit, mint, withdraw and redeem, rounding toward the vault, share price over traces, and the first-depositor attack bound.
- JS (`src/index.mjs`): `mulDivFloor`, `mulDivCeil` and checked variants, `previewDeposit`, `previewMint`, `previewWithdraw`, `previewRedeem`, `deposit`, `mint`, `withdraw`, `redeem`, `donate`, `emptyVault`, `applyOp`, `runOps`, `SHARE_MATH_THEOREMS`, `SHARE_MATH_MUTATIONS`.
- `rust-core/` and `anchor/` are the reference crate and program that `prove` checks against `share-math.deposit` and `share-math.redeem`.

## `packages/amm-math` (`@leansvm/amm-math`)
- Lean library `AmmMath`: constant-product swap, LP and fee maths pinned to Raydium CP-Swap, and CLMM step and tick maths pinned to Raydium CLMM, each at a recorded commit (`REFERENCE`, `CLMM_REFERENCE`).
- JS (`src/index.mjs`): `swapOut`, `swapOutChecked`, `swapInBeforeFee`, `swapInExactOut`, `tradeFee`, `lpToTokensFloor`, `lpToTokensCeil`, `deposit`, `withdraw`, the CLMM helpers, `MIN_TICK`, `MAX_TICK`, `FEE_DENOM`, `AMM_THEOREMS`, `AMM_MUTATIONS`.

## `packages/prove` (`@leansvm/prove`)
- `bin/prove.mjs` (bin `leansvm-prove`, also `lean-solana prove` and `lean-solana audit-annotations`): `prove <crateDir> --spec <slug>`, `prove doctor`, `prove setup`.
- It checks that plain-Rust logic functions refine a Lean Directory spec (`SPECS`: six VaultSpecs, two ShareMath, three AmmMath constant-product, eleven SPL Stake Pool and one `svm-transfer` obligation). `--spec-file <spec.lean> --spec author.<op>=<rust::path>` proves a function against a statement the crate author writes in `namespace CustomSpec`; the receipt labels it as the author's statement. Charon and Aeneas translate the crate; the Lean kernel checks one refinement theorem per obligation. Charon, Aeneas, the Aeneas std-function models, the Lean kernel and the Anchor glue around the checked functions are trusted. The Aeneas Lean library needs Mathlib, which the receipt records.
- Exit codes: `0` every obligation proven and the wrapper lint is clean, `1` a failure or invalid input, `2` no toolchain. Live pipeline tests run only with `LEANSVM_PROVE_LIVE=1`.

## `packages/mcp` (`@leansvm/mcp`)
- `handleMcpRequest`, `handleMcpPreflight`, `makeContext`, `runStdio`, `TOOLS`, `validateArgs`. Eight tools: `search_tools`, `get_tool`, `verify_tool`, `init_project`, `diff_tool`, `check_mint`, `check_program`, `check_transaction`.
- The body reader, the budgeted fetch and the mint and program cache-key builders are injected, so the package imports nothing from `apps/workbench`.

## `packages/cli` (`@leansvm/cli`)
- `bin/leansvm.mjs` (bins `leansvm`, `lean-solana`): `init`, `list`, `verify`, `diff`, `doctor`, plus `prove`, `audit-annotations`, `mint`, `program`, `firewall` and `mcp`, which run the package code above. It reads the bundled `registry/` and calls the API only when `--api <url>` is given (`init`) or a live check needs RPC (`mint`, `program`).
- `pack.mjs` builds `packages/cli/npm/` with every runtime file at its repo-relative path and nothing from `apps/`.

## `registry/`
- `manifests/*.json`: one per core library. `ecosystem.json`: indexed external tools. `programs/*.json`: submitted program attestations (see `CONTRIBUTING-PROGRAM.md`).
- Generated by `npm run build:registry`, do not edit by hand: `index.json`/`index.mjs` and `programs.index.json`/`programs.index.mjs`.
- `schema.mjs` (served at `/v1/schema`; `allowedAxioms` is `propext`, `Quot.sound`, `Classical.choice`), `tool.schema.json`, `program-schema.mjs`, `program.schema.json`, `programs-client.mjs` (`STATUS`, program status), `templates.mjs` (`VALID_TEMPLATES`, `buildStarterProject`, `buildToolDiff`).

## `apps/workbench`
- Cloudflare Worker (`wrangler.jsonc`, `src/worker.mjs`) with static assets from `public/`. Vars: `PUBLIC_ORIGIN`, `SOLANA_CLUSTER`, `OTTERSEC_VERIFY_API_URL`. `SOLANA_RPC_URL` is a secret set with Wrangler by the operator, never committed.
- `scripts/dev-server.mjs` streams each request into the same `handleApiRequest` on `http://127.0.0.1:4321` (`PORT` overrides), with no Wrangler login.
- Routes (`handleApiRequest`):
  - `GET /v1`, `/v1/tools`, `/v1/tools/:slug`, `/v1/tools/:slug/verify`, `/v1/init`, `/v1/diff/:slug`, `/v1/schema`
  - `GET /v1/github/toolchain?repo=<owner>/<repo>` accepts a public GitHub repository coordinate or `https://github.com/owner/repo` URL. It resolves the default commit through GitHub REST and reads the repository's root `lean-toolchain` at that SHA. The result contains `status`, `repository`, `commit`, `toolchain`, `sourceUrl`, and `checkedAt`. `declared`, `missing`, and `invalid` return `200` and are cached for up to five minutes. Bad input returns `400`, no public default commit returns `404`, and GitHub or upstream quota failures return `503`. The public client rate limit returns `429`.
  - `GET /v1/github/pins?repo=<owner>/<repo>&tested=<sha>&candidate=<sha>` checks that both full commit SHAs resolve in the public repository. It accepts SHA-1 (40 hexadecimal characters) and SHA-256 (64 hexadecimal characters). It compares the exact contents returned by GitHub for root `lean-toolchain` and `lake-manifest.json`. `same` requires both files to be present and identical on both sides. `different` requires at least one confirmed byte or presence difference. Remaining partial observations return `indeterminate` with the available per-file evidence and `cache-control: no-store`. Every present file carries its SHA-256 and commit-pinned source URL. Bad input returns `400`, a missing commit returns `404`, and an unavailable commit lookup returns `503`. The public client rate limit returns `429`.
  - `GET /v1/mint/:address` and the legacy `GET /api/inspect?mint=`: one handler, one cache key, status from the result's `httpStatus`
  - `GET /v1/programs`, `GET /v1/programs/:programId`, `GET /v1/programs/:programId/badge.svg`
  - `POST /v1/firewall/check`: `evaluateTxFirewall`, no RPC (`resolveAltsViaRpc` is refused with `400`)
  - `GET /v1/status` (`src/status.mjs`): whether each live dependency passed the external monitor's last check. Always `200`, `cache-control: no-store`, `405` for other methods, not rate limited. Body: `{ ok, apiVersion, overall, evaluatedAt, source: { kind: "external-monitor", status }, checks }`. `checks` is six entries in this order, `site`, `registry`, `mint`, `program`, `mcp`, `firewall`, each `{ key, label, state, staleAfterMinutes, lastCheckedAt, lastGoodAt }` with ISO timestamps or `null`. `source.status` is `ok`, `unconfigured` or `unavailable`.
    - Observations come from `fetchObservations(env)`, which reads the URL in the `STATUS_SOURCE_URL` secret (set with Wrangler by the operator, never committed); unset is `unconfigured`. The source answers `{ <key>: { lastCheckedAt, lastGoodAt, fails } }`. Non-200, bad JSON, a body over 16 KB, a throw or a 5 s timeout is `unavailable`. A key repeated in the source JSON counts as missing.
    - Raw observations are cached at most 60 s (failures never) and evaluated against the clock on every request.
    - Windows are fixed here, never read from the source: `staleAfterMinutes` 25, and 65 for `program`. Per check: `stale` if the row is missing, any field is missing or malformed (`fails` must be a non-negative integer; a missing `fails` is never 0), `lastCheckedAt` is more than 2 minutes in the future, or it is older than the window; else `down` if `fails > 0` or `lastGoodAt` differs from `lastCheckedAt`; else `up`.
    - `overall`: `up` if all six are up, `down` if all six are down, `degraded` if any is down, otherwise `stale`.
    - The footer line (`public/status-line.js`) refetches every 60 s and when the tab becomes visible, and turns a shown check stale by itself once its window passes, using the server's `evaluatedAt` plus the time since the body arrived.
  - `OPTIONS /mcp` and `POST /mcp`: MCP Streamable HTTP; `GET /mcp` answers `405`
  - `GET /api/health`, `GET /api/packages`
  - `POST /api/vault-check`, `/api/guard-check`, `/api/guard-scan`, `/api/tx-policy`: site demos
- Every request body passes `body-limit.mjs` before parsing: 64 KB for API routes, 128 KB for `/mcp`, `413` above that.
