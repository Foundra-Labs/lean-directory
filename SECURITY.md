# Security Policy

## Scope of formal proofs

Lean Directory (formerly LeanSVM) libraries model Solana behavior, binary layouts and DeFi arithmetic in Lean 4 and check them with the Lean kernel (`leanprover/lean4:v4.36.0`). The core libraries contain no `sorry` and no custom axioms, and every public theorem's axioms are limited to `Classical.choice`, `Quot.sound` and `propext` (see `verification.axioms` at `/v1/tools/<slug>/verify`). `native_decide` is rejected.

What is proven:

1. Every public theorem in the eight Lean libraries (`SvmModel`, `BorshLean`, `MintProof`, `VaultSpecs`, `AgentGuard`, `ShareMath`, `AmmMath`, `QdayVerdicts`) holds for all inputs of the Lean model. Examples: lamport conservation, bps bounds, reserve floors, SPL/Token-2022/curve/fee-sharing layout predicates, single- and multi-step vault invariants, share and AMM rounding direction, and the firewall policy rules.
2. For a crate that passes `lean-solana prove`, each listed plain-Rust function refines the named spec, as translated by Charon and Aeneas.

What is not proven:

- `prove`: Charon, Aeneas, the Aeneas std-function models (which build on Mathlib) and the Lean kernel are trusted. Anchor glue, account loading, Borsh decoding, CPI and the sBPF compiler are outside the theorem, as is whether your handlers call the checked functions.
- Program badge: the link between a deployed program and its proofs is checked by CI (reproduced build, bytecode hash, deploy slot), not proven. OtterSec's build service and the RPC node's ProgramData are trusted. A self-attested or unbound record never raises the status.
- Transaction firewall: top-level instructions only. CPI inner instructions are not inspected, so an allowed program can move tokens or lamports through a CPI. `signerBalanceLamports`, `debitBounds` and lookup-table contents are trusted as the caller gives them. The JS decoder and classifier are tested, not proven. The Lean proofs cover lamport outflow, the rent floor and the authority, nonce, allowlist and unknown-instruction rules. Token amounts per mint (`tokenOutflowCaps`; by default any token outflow from a protected account blocks), the fee cap (`maxFeeLamports`) and the Allocate/Assign check on protected accounts are JS-only checks: tested, not proven. Run it locally (`lean-solana firewall` or stdio MCP) to keep unsigned transactions off the network.
- Live mint check: the RPC node is trusted and the live facts are computed by a JS mirror of MintProof. Only a compiled `includeLean=1` certificate puts that account through the kernel.
- That the Lean models match deployed programs in general. The Rust/Anchor references in `packages/vault-specs/anchor/` and `packages/share-math/anchor/` are linked to theorems by `// @lean-theorem` tags and checked for matching names, not by a verified compiler. Have them audited independently before they hold mainnet funds.
- Solana runtime behavior outside the modeled accounts (see each package README), later protocol or program upgrades, and fixed-width overflow in models that use unbounded `Nat`.
- Ecosystem tools (`tier: "ecosystem"`). They are third-party repositories that are indexed, not audited here.

## Hosted API limits

- Every request body is capped as it streams (64 KB for API routes, 128 KB for `/mcp`) and answered with `413` above that, whatever `Content-Length` says.
- `/v1/mint/*`, `/api/inspect`, `/v1/programs/*` and the MCP live tools share one per-isolate upstream call budget and one edge cache. An exhausted budget answers with a retry-later error.
- `/mcp` answers browsers only from `https://lean.directory`, `http://localhost` and `http://127.0.0.1`; other origins get `403`.
- Before deploy, the operator adds Cloudflare Rate Limiting rules on `/v1/mint/*`, `/api/inspect`, `/v1/programs/*`, `/v1/firewall/check` and `/mcp`. These rules live in the Cloudflare dashboard, not in this repository.
- `SOLANA_RPC_URL` is a Worker secret set by the operator with `wrangler secret put`. It is never committed, and MCP tool output redacts it.

## Reporting a vulnerability

Report a soundness issue in a Lean specification, a mismatch between a Lean model and an on-chain layout, a firewall decoding error, a way to raise a program badge without a CI-reproduced attestation, or a security issue in the CLI, the MCP server or the Worker.

- Do not open a public issue with a working exploit against a live deployment.
- Report privately with a minimal reproduction (a `.lean` counterexample or a failing test). Use [GitHub private vulnerability reporting](https://github.com/kaylum54/lean-directory/security/advisories/new). If that is unavailable, open a public issue that asks for a private contact and contains no details, and the maintainer will reply with one.
- Verified fixes land with a regression test and, where it applies, a mutation file that the Lean kernel rejects.

## Funds and keys

The site, the API, the MCP server and the CLI never hold private keys, sign transactions or take custody of funds. The project does hold funds in one place, the fund wallet.

- Fund wallet: `9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu` on Solana mainnet. It receives the $LDR creator fees and pays for proof bounties. It is controlled by one key today, held by the maintainer. A single key is a single point of failure: if it is lost or stolen, the funds are lost. The plan is to move the fund to a Squads multisig vault; until that happens, treat the fund as single-signer. Every balance, claim, buy, payout and burn is read from the chain and listed on `/fund`, and the rules are in `registry/fund-policy.md`.
- Payout rail: bounty rewards are meant to be paid over x402 by `packages/x402-payout`, from a capped key, once per bounty, only to the address in the winning pull request. It has made one mainnet payment: the 12 Dec 2026 self-test `b-rehearsal`, 1 $LDR to a wallet the fund controls (not a bounty). Mainnet routes are on and pay only verdicts signed by the checker key; see `docs/bounties/PAYOUTS.md`.
- Keys, RPC URLs and API tokens are Worker secrets or local files outside the repository. A leaked secret found in the repository is a vulnerability: report it as below.

Reports about the fund wallet, the payout rail or the bounty checker are in scope, including a way to get paid without a passing proof, to redirect a payout, or to pay one bounty twice.
