# Lean Directory

[![Lean Directory verify](https://github.com/kaylum54/lean-directory/actions/workflows/verify.yml/badge.svg)](https://github.com/kaylum54/lean-directory/actions/workflows/verify.yml)

The permissionless API for Lean on Solana. Lean Directory lists Lean 4 formal-verification tools for Solana and serves them as JSON at [lean.directory](https://lean.directory). Eight core libraries live in this repository and are built and kernel-checked on every commit. Other Lean projects for Solana are indexed from GitHub. The same API runs live checks on mints, deployed programs and unsigned transactions, and an MCP server exposes all of it to agents.

No API key, no sign-up. Anyone can add a tool with a pull request: see [Add a tool](#add-a-tool).

Lean Directory is independent and not affiliated with the Lean FRO or the Solana Foundation.

## Quick start

```bash
# Find a library
curl "https://lean.directory/v1/tools?q=vault"

# Read its kernel check: build result, theorem count, axioms, sorry count, source hashes
curl https://lean.directory/v1/tools/vault-specs/verify

# Scaffold a Lean 4 project pinned to the checked libraries, then build it
npx lean-solana init full
cd leansvm-full && lake build
```

`lake build` needs Lean 4 through [elan](https://github.com/leanprover/elan). The project pins its own toolchain.

## Tools

| Tool | Where | What it checks | What it does not check |
|---|---|---|---|
| `prove` | `lean-solana prove <crate> --spec <slug>` | That functions in your plain-Rust logic crate return what a Lean Directory spec says they return, and never panic. 23 specs are offered (vault, escrow, timelock, share and AMM rounding, SPL Stake Pool fees, one lamport transfer), or you write your own statement with `--spec-file`. Charon and Aeneas translate the Rust into Lean and the Lean kernel checks each proof | Your Anchor handlers, account loading, Borsh decoding, CPI calls and the compiler to sBPF. You trust Charon, Aeneas and the Lean kernel. The Aeneas Lean library needs Mathlib; the core libraries do not |
| Program badge | `GET /v1/programs/:programId` and `/badge.svg` | OtterSec verified-build status, the live ProgramData hash and upgrade authority, and whether a CI-reproduced attestation matches the deployed bytecode | The link from source to proof is checked by CI, not proven. A self-attested or unbound record never shows green |
| Transaction firewall | `lean-solana firewall`, `POST /v1/firewall/check`, MCP `check_transaction` | Decodes a legacy or v0 transaction and checks its top-level instructions against a policy. The lamport, rent-floor, authority, nonce and allowlist rules are proven in `AgentGuard.Firewall`; token caps per mint, the fee cap and the Allocate/Assign check are tested JS, not proven | CPI inner instructions. Signer balance, `debitBounds` and lookup-table contents are trusted as the caller gives them |
| Live mint check | `lean-solana mint`, `GET /v1/mint/:address`, MCP `check_mint` | SPL Token and Token-2022 mint facts, extension and fee-config flags, computed by a JS mirror of MintProof from the RPC node's answer | The live answer is not kernel-checked unless you compile the `includeLean=1` certificate. The RPC node is trusted |
| Share and AMM maths | `@leansvm/share-math`, `@leansvm/amm-math` | Vault share rounding and the first-depositor bound; constant-product and CLMM rounding pinned to Raydium sources at recorded commits | That a deployed program uses these formulas |
| MCP server | `POST /mcp` (Streamable HTTP), `lean-solana mcp` (stdio) | Eleven tools: the registry, the live mint, program and transaction checks above, program verification, and the open bounties, each description ending with its trust limit | Same limits as the tools it calls |

There are 0 CI-attested programs today (`stats.attestedPrograms` in `registry/programs.index.json`). The `/programs` page is a separate list: it shows the 3 programs in `registry/deployed-programs.json` (the Stake program and two tournament-checker programs), each read from mainnet and compared with a published hash. Those are not CI attestations and do not count toward `attestedPrograms`. `registry/programs.index.json` lists every submitted program: an entry with a CI record has `ciReproduced: true`, and a submission CI has not reproduced (`record: null`) is listed with `ciReproduced: false` and never raises a status. Only `ciReproduced: true` entries count toward `stats.attestedPrograms`. To submit one, see [`registry/CONTRIBUTING-PROGRAM.md`](./registry/CONTRIBUTING-PROGRAM.md).

## API (CORS-open)

Base URL `https://lean.directory`. Routes are in `apps/workbench/src/worker.mjs`; the page renderers and live-check handlers it calls are in the other files in `apps/workbench/src`. The live site can differ from `main` between releases; `GET /v1` returns `generatedAt` and `stats` for the registry it serves.

| Endpoint | Returns |
|---|---|
| `GET /v1` | Registry discovery: `apiVersion`, `toolchain`, `registrySha256`, `stats` (tool, Lean file, theorem and attested-program counts), `endpoints`, `templates` |
| `GET /v1/tools` | All tools. Filter with `?tier=core\|ecosystem\|community`, `?category=`, `?q=` (matches slug, package name, summary) |
| `GET /v1/tools/:slug` | One tool: manifest, `install.lakeRequire` snippet, per-file SHA-256s and theorem names under `verification.files` |
| `GET /v1/tools/:slug/verify` | The tool's `verification` block: axiom list, sorry and custom-axiom counts, `sourceSha256`, `reproduceCmd` |
| `GET /v1/init?template=<name>&name=<project>` | Starter repo as a `files` array. Templates come from `VALID_TEMPLATES` in `registry/templates.mjs` (`full` is the default). Unknown template returns 400 |
| `GET /v1/diff/:slug?from=&to=` | Release changes between two versions, a `breaking` flag and migration notes |
| `GET /v1/schema` | Submission schema plus the acceptance rules (`sorryCount`, `allowedAxioms`, licenses) |
| `GET /v1/mint/:address` | Live mint facts, `extensionScanStatus`, `feeConfigStatus` and `flags`. No overall pass or fail. `?includeLean=1` adds a certificate to compile with `lean` |
| `GET /v1/programs` | Submitted program attestations, each with `ciReproduced` true or false |
| `GET /v1/programs/:programId` | Program status, verified-build evidence, upgrade authority and attestation binding |
| `GET /v1/programs/:programId/badge.svg` | Status badge naming the proven scope and whether the program is upgradeable |
| `GET /v1/verify/:programId?cluster=` | The `lean-solana verify` report for any deployed program (`cluster` is `mainnet-beta`, the default, or `devnet`): deployed bytes with `elfSha256` and `solanaVerifyHash`, who can change them, OtterSec and registry build matches, machine-checked facts by level, and what is not checked. `?format=text` returns the same text the CLI prints, as `text/plain`. Cached 600 s only when every read answered; `400` for a bad id, cluster or percent-encoding, `503` with `Retry-After: 5` when the chain cannot be read (never cached) |
| `GET /v1/statements` | Open statements about deployed programs, each pinned to a program id and the sha256 of its ELF, with its level (tested against deployed bytes, proved about the model, or open) |
| `GET /v1/status` | Whether each live dependency passed the external monitor's last check, and when. A check that has not run recently is `stale`, never up |
| `GET /v1/fund` | The fund wallet's figures as of the last build: balance, claimed creator fees, buys, the bucket split, every ledger row and every recorded spend. The rules are in `registry/fund-policy.md` |
| `GET /v1/bounties` | Every proof bounty with its status, reward in $LDR and links. `GET /v1/bounties/:id` returns one bounty with its brief; `404` for an unknown id |
| `POST /v1/beta/apply` | Applies for the bounty beta. A JSON body with `github`, `agent`, `compute`, `lean` (`none`, `some` or `shipped proofs`) and `commit: true`, plus optional `x` and `notes`, becomes an issue in a private repo. The GitHub account must be 30 days old. Beta applications have closed: it answers `410` |
| `GET /v1/proof` | Six claims about $LDR and the fund (mint, wallet, lock, ledger, escrow, policy), each re-read from the chain now, with a status and how to check it yourself, cached for 60 seconds. Same data as the `/proof` page |
| `POST /v1/firewall/check` | Firewall verdict `no_top_level_violation` or `block`, per-instruction flags and violations. No RPC |
| `POST /mcp` | MCP Streamable HTTP (stateless). `OPTIONS /mcp` answers the browser preflight |

The site also serves `GET /api/health`, `GET /api/packages`, the legacy `GET /api/inspect?mint=` (same handler as `/v1/mint`) and four `POST /api/*` demo routes. Request bodies are capped as they stream: 64 KB for API routes and 128 KB for `/mcp`. See [`docs/CONTRACTS.md`](./docs/CONTRACTS.md).

The site also has pages at `/programs`, `/statements`, `/studies/` and `/tools/<slug>`.

Counts (tools, theorems, Lean files, attested programs) are computed by `scripts/build-registry.mjs`. Read them from `GET /v1` (`stats`) or `registry/index.json`.

## CLI

The CLI is `lean-solana` (`packages/cli`). It carries a copy of the registry, so the registry commands work offline.

```bash
npx lean-solana init svm-model --dir ./my-svm-proof   # scaffold a starter (template defaults to full)
npx lean-solana list                                  # every tool (flags: --tier, --category, --json)
npx lean-solana verify borsh-lean                     # a tool's kernel check
npx lean-solana verify <programId>                    # any deployed program: bytes, upgrade route, builds, what is checked
npx lean-solana diff vault-specs --from 0.1.0 --to 0.2.0
npx lean-solana mint <mint-address>                   # live mint facts over RPC (--rpc <url> overrides the public endpoint)
npx lean-solana program <programId>                   # program status (SOLANA_RPC_URL serves the SOLANA_CLUSTER cluster)
npx lean-solana firewall <base64-tx>                  # top-level instruction check, no network
npx lean-solana prove ./crate --spec share-math       # refinement check (needs the prove toolchain: prove doctor, prove setup)
npx -y lean-solana mcp                                # MCP over stdio
```

### `verify <programId>`

What it reads. Over RPC, from one cluster: the program account, then its ProgramData account (upgradeable loader) or its own account data (loaders v1, v2 and v4), downloaded in slices and hashed locally. Every read after the first must come from the same slot or a newer one. It asks OtterSec's verified-build API (`verify.osec.io`) for the program's status and reads the Otter Verify build record written by the upgrade authority or an OtterSec signer. From Lean Directory's own registry it takes the pinned ELF hash for the program, if there is one, and every fact recorded about it. From `registry/published-builds.json` it takes the reproducible build the program's authors publish, if there is one for that cluster: the sha256 of the whole `.so` (from `lean-svm build --certify`, a plain `lean-svm build`, or another build the record names), its length, the source line and commit, and the deploy slot the record is for. It compares like with like: the first bytes of that length must hash to it and every later byte must be zero. A record made for an earlier deploy is "Not compared", never a mismatch. A published `.so` hash is never compared with OtterSec's hash, which trims trailing zeros.

Each fact has one of four levels, the same words the report prints:

- `proved about deployed bytes`: a Lean proof about the bytes deployed at this address.
- `proved about a model`: a Lean proof about a model of the program. It says nothing directly about the deployed bytes.
- `tested against the deployed program`: the model and the deployed program gave the same results on the cases listed.
- `open`: a statement still to be proved.

A fact pinned to other bytes than the ones deployed now is marked stale. When no deployed bytes were read, its binding is marked unknown. Each statement keeps the instructions it covers.

What it does not check: whether the program is safe or does what its authors say, and whether the RPC node answered honestly. It does not hash a native builtin or an account above the 10 MiB read limit. A matching hash and a removed upgrade authority are facts about the bytes.

Flags and exit codes: `--cluster mainnet-beta|devnet` (default mainnet-beta) and `--json`. `SOLANA_RPC_URL` and `OTTERSEC_VERIFY_API_URL` are used for the cluster named by `SOLANA_CLUSTER` (default mainnet-beta); any other `--cluster` uses the public endpoints, the same rule as the API and MCP. It exits 0 with a report, 2 when the deployed bytes do not match a hash our registry or OtterSec publishes for the program, or the published build recorded for the current deploy (so CI can fail on it), and 1 on bad input or an RPC error. A closed or missing program is still a report. If an argument is both a registry slug and a valid program ID, the slug wins.

Example, mainnet Stake with the public RPC on 9 Dec 2026 (trimmed; `...` marks cut lines):

```text
$ npx lean-solana verify Stake11111111111111111111111111111111111111
Stake11111111111111111111111111111111111111 on mainnet-beta
  Loader: BPFLoaderUpgradeab1e11111111111111111111111

Who can change it
  Not by a key. Can be replaced by a feature-gate activation that validators adopt. Migrated from a
  builtin to Core BPF (agave CORE_BPF_PROGRAMS).
  Last deployed at slot 443,232,000.

Deployed bytes
  ProgramData account: 6WU8Nxarf9fudRK5atWwjLY4vFaw5UrrWhL88qz7iCMJ
  Account data: 212,101 bytes. ELF length from its headers: 212,056 bytes.
  elfSha256 (exactly the ELF): 3d2d39c596ce8be2d47816b4ee5db9fc759d80fde54b08c930ad0b6daed64c2c
  ...

Matches a published build?
  Our registry: Yes. Pinned 212,056-byte ELF sha256
  3d2d39c596ce8be2d47816b4ee5db9fc759d80fde54b08c930ad0b6daed64c2c from lean-stake-model CONTRACT.md
  (compared on elfSha256).
  Published build: no record for this program on mainnet-beta.
  OtterSec verified build: No verified build hash to compare (not verified),
  https://github.com/solana-program/stake at ff89b6b4dcac.

Machine-checked
  Proved about deployed bytes (1):
    ...
  Proved about a model (9):
    ...
    - After any successful instruction except Split and Merge, a stake account that loses lamports
      or changes withdrawer was authorized by its stored withdrawer (and by its custodian while the
      lockup is in force by time), or it kept its withdrawer and every account that gained lamports
      is a stake account with the same withdrawer. Theorem: withdrawal_control. Instructions: 16 of
      18: all except split and merge.
    ...
  Tested against the deployed program (2):
    ...
  Open (16):
    ...

Not checked
  - Whether the program is safe or does what its authors say. A matching hash and a removed upgrade
    authority are facts about the bytes, not a safety claim.
  - That the RPC node answered honestly: every chain fact here is what it returned in reads from
    slot 479,480,979 to 479,480,982, each no older than the one before.
  ...

Read at slot 479,480,979 to 479,480,982 (2026-12-09T17:29:28.054Z).
```

`init` also takes `--name`, `--force`, `--json` and `--api https://lean.directory` (fetch the starter from the live API instead of the bundled registry).

From a checkout, run the same commands with `node packages/cli/bin/leansvm.mjs`. `node packages/cli/pack.mjs` builds the npm package into `packages/cli/npm/`; a test packs it, extracts it outside the repo and runs each subcommand from there.

## Core packages (`tier: "core"`)

The `@leansvm/*` packages are not published to npm. Use them from a checkout, as a Lake dependency (`lean-solana init` writes the `[[require]]` block), or through the `lean-solana` CLI.

Each library has a `lean-toolchain` pinned to `leanprover/lean4:v4.36.0`, no Mathlib dependency, and passes the repo's `sorry` and custom `axiom` scan. `npm run build:registry` runs `lake build` and `#print axioms` on every public theorem and records the result in `registry/index.json`. The build fails if any theorem uses an axiom other than `Classical.choice`, `Quot.sound` and `propext`, so `native_decide` is not accepted.

| Package | Lean files | Theorems | Tests | Purpose |
|---|---|---|---|---|
| [`@leansvm/svm-model`](./packages/svm-model/README.md) | 4 | 24 | 17 | Account model, rent formula (`0B = 890,880`, `82B = 1,461,600`), owner/signer/writable/executable guards, CPI privilege non-escalation, multi-instruction lamport conservation |
| [`@leansvm/borsh-lean`](./packages/borsh-lean/README.md) | 6 | 50 | 24 | Borsh little-endian `u8/u16/u32/u64/Bool` roundtrips, 36-byte SPL `COption<Pubkey>`, Anchor 8-byte discriminators, bounded `BorshVec`, the ProgramData header and the ELF64 extent behind `lean-solana verify` |
| [`@leansvm/mint-proof`](./packages/mint-proof/README.md) | 6 | 37 | 61 | SPL Mint (82 bytes), Token-2022 TLV extensions and transfer-fee schedules, pump.fun bonding curve and `FeeSharingConfig` decoders, live mint check |
| [`@leansvm/vault-specs`](./packages/vault-specs/README.md) | 6 | 31 | 22 | TokenVault, FeeSplitter, Escrow, TimeLockVault, multi-step traces, Anchor `// @lean-theorem` audit, reference `rust-core`, 6 exploit mutations |
| [`@leansvm/agent-guard`](./packages/agent-guard/README.md) | 8 | 46 | 70 | MoneyMath, Slippage, Lease, Transaction, Reconciliation, WireFormat and Firewall proofs, static JS/TS money-bug scanner, transaction firewall |
| [`@leansvm/share-math`](./packages/share-math/README.md) | 6 | 17 | 26 | Virtual-offset vault share maths, reference `rust-core` and Anchor program, 5 mutations |
| [`@leansvm/amm-math`](./packages/amm-math/README.md) | 5 | 25 | 25 | Constant-product and CLMM maths pinned to Raydium CP-Swap and CLMM |
| [`@leansvm/qday-verdicts`](./packages/qday-verdicts/README.md) | 3 | 11 | 3 | The verdict rule of qday (a Q-Day simulator for Solana accounts): it never reports SAFE or INDIRECT when an on-curve route can take funds. Contributed by @frozzhub |
| [`@leansvm/prove`](./packages/prove/README.md) | none | none | 237 | `lean-solana prove` and `audit-annotations` |
| [`@leansvm/mcp`](./packages/mcp/README.md) | none | none | 55 | MCP tool table, HTTP and stdio transports |
| [`lean-solana`](./packages/cli/package.json) | none | none | 27 | The CLI and its npm pack |
| [`apps/workbench`](./apps/workbench) | none | none | 293 | Cloudflare Worker (API, `/mcp` and site), configured by `wrangler.jsonc` |

Lean file and theorem totals for the eight libraries: 44 files, 241 theorems. Lean counts come from `scripts/build-registry.mjs`; test counts come from `node --test` in each package during `npm test`. The `mint-proof` total includes 1 live mainnet test and the `prove` total includes 34 live pipeline tests; they are skipped unless `MINT_PROOF_LIVE=1` or `LEANSVM_PROVE_LIVE=1` is set. `scripts/test` adds 204 tests (20 of them registry tests) and `apps/workbench` counts its 4 skipped tests; the real Lean and cargo suites (`audit-lean`, `check-bounty-lean`, `live-audit-policy-3` and one `programs.test.mjs` test) skip unless `LD_AUDIT_LIVE=1`; `npm run test:live` runs them serially and CI sets the flag.

## Ecosystem index (`tier: "ecosystem"`)

External GitHub projects listed in `registry/ecosystem.json` with `verification.status: "indexed-external"`. They are not built or audited here. Details in [`docs/ECOSYSTEM-TOOLS.md`](./docs/ECOSYSTEM-TOOLS.md), live list at `/v1/tools?tier=ecosystem` (31 listings on 9 Dec 2026). Examples:

- Solana runtime and clients: `solana-foundation/leanprover-solanalib`, `QEDGen/qedsvm`, `MidTermDev/lean-Solana-client`, `MidTermDev/lean-solana-kit`, `dennj/solana-lean`
- Rust-to-Lean pipelines: `AeneasVerif/aeneas`, `AeneasVerif/charon`, `Certora/lusterna`, `QEDGen/solana-skills`
- Cryptography and ZK: `Beneficial-AI-Foundation/curve25519-dalek-lean-verify`, `Verified-zkEVM/VCVio`, `reilabs/proven-zk`

## Add a tool

Lean Directory is permissionless: tools are added by pull request. CI validates every `registry/ecosystem.json` entry and rebuilds the index, the Verify listing workflow builds the listed repository and runs an axiom audit (a result in the run summary, not a change to the listing), and a maintainer reviews each pull request.

- **Ecosystem listing:** your Lean project stays in your own repository. Add one entry to `registry/ecosystem.json`. About 10 minutes.
- **Core library:** the library lives in `packages/<slug>` and every public theorem is kernel-checked on every build.
- **Program attestation:** submit inputs in `registry/programs/<programId>.json`; CI builds the program, reruns `prove` and writes the result. See [`registry/CONTRIBUTING-PROGRAM.md`](./registry/CONTRIBUTING-PROGRAM.md).

The full guide, with a template entry, the acceptance rules and the review steps, is in [`registry/CONTRIBUTING-TOOL.md`](./registry/CONTRIBUTING-TOOL.md). To suggest a tool without writing the entry, [open an issue](https://github.com/kaylum54/lean-directory/issues/new?template=suggest-a-tool.yml).

## Run locally

Requires Node 20.11+ (CI uses Node 24) and Lean 4 through [elan](https://github.com/leanprover/elan); each package pins its toolchain.

```bash
npm test                                      # sorry/axiom scan, lake build per library, vault mutation check, node --test per package
npm run build:registry                        # rebuilds registry/index.* and programs.index.*; runs lake build
npm run check:registry                        # fails if the committed registry differs from a fresh build (CI runs this)
node apps/workbench/scripts/dev-server.mjs    # http://127.0.0.1:4321 (PORT env overrides)
```

## Documentation

- [Tool catalog](./docs/ECOSYSTEM-TOOLS.md), [Prove guide](./docs/PROVE-GUIDE.md)
- [Submitting a tool](./registry/CONTRIBUTING-TOOL.md) and [JSON Schema](./registry/tool.schema.json), [Submitting a program](./registry/CONTRIBUTING-PROGRAM.md)
- [Architecture](./docs/ARCHITECTURE.md), [Contracts](./docs/CONTRACTS.md), [Security policy](./SECURITY.md), [Contributing](./CONTRIBUTING.md)

## License

MIT, see [`LICENSE`](./LICENSE).
