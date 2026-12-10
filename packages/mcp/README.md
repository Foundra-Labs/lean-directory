# @leansvm/mcp

An MCP server for the Lean Directory registry and its Solana checks. One tool table is served over two transports:

- Streamable HTTP at `https://lean.directory/mcp` (stateless, JSON responses, no session id, no SSE stream).
- stdio through `npx lean-solana mcp`, which keeps unsigned transactions on your machine.

It has no npm dependencies. Supported MCP protocol versions: `2025-06-18`, `2025-03-26` and `2024-11-05`.

The `/mcp` route ships in `apps/workbench/src/worker.mjs` and stdio ships as `lean-solana mcp`. Neither is deployed or published from this repository by CI.

## Add it to your client

### Claude Code

```bash
# remote
claude mcp add --transport http lean-directory https://lean.directory/mcp
# local stdio
claude mcp add lean-directory -- npx -y lean-solana mcp
```

### Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "lean-directory": { "url": "https://lean.directory/mcp" }
  }
}
```

```json
{
  "mcpServers": {
    "lean-directory": { "command": "npx", "args": ["-y", "lean-solana", "mcp"] }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "lean-directory": { "type": "http", "url": "https://lean.directory/mcp" }
  }
}
```

```json
{
  "servers": {
    "lean-directory": { "type": "stdio", "command": "npx", "args": ["-y", "lean-solana", "mcp"] }
  }
}
```

### Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "lean-directory": { "serverUrl": "https://lean.directory/mcp" }
  }
}
```

### Claude Desktop (`claude_desktop_config.json`) and other stdio clients

```json
{
  "mcpServers": {
    "lean-directory": { "command": "npx", "args": ["-y", "lean-solana", "mcp"] }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.lean-directory]
command = "npx"
args = ["-y", "lean-solana", "mcp"]
```

For stdio, set `SOLANA_RPC_URL` in the server's environment to use your own RPC for `check_mint`, `check_program` and `verify_program`. Without it they use the public mainnet endpoint. `verify_program` uses `SOLANA_RPC_URL` and `OTTERSEC_VERIFY_API_URL` only for the cluster named by `SOLANA_CLUSTER` (default mainnet-beta); another `cluster` uses that cluster's public endpoints. The other eight tools work offline.

## Tools

Every tool description ends with its trust limit, so an agent sees it before calling.

| Tool | What it returns | Limit |
|---|---|---|
| `search_tools` | Registry entries matching `query`, `tier`, `category` | Core entries were built and kernel-checked by the registry CI; ecosystem entries are indexed from GitHub and were not built here. |
| `get_tool` | Full manifest for one `slug` | Same tier distinction. |
| `verify_tool` | The verification receipt: lake build exit code, theorem and sorry counts, axioms | Reports the last registry build; nothing is rebuilt. Ecosystem tools have no receipt. |
| `init_project` | The files of a starter project for `template` (one of `VALID_TEMPLATES` in `registry/templates.mjs`) | Files are returned, not written. Lake dependencies are pinned to a release tag and the lockfile records each library's source hash, but `lake build` does not check those hashes. Only `lake build` on your machine has the kernel check the code. |
| `diff_tool` | Releases between `from` and `to`, breaking flags, migration notes | Reads manifest changelogs; unindexed commits are not inspected. |
| `check_mint` | Live mint facts, Token-2022 extension scan, fee config status and flags. No overall pass or fail | Trusts the RPC node at the reported slot; a JS mirror computes the facts. The kernel checked the MintProof predicates on modeled layouts, not this mint, unless you compile the `includeLean` certificate. |
| `check_program` | Program status (same body as `GET /v1/programs/:programId`) | Trusts the RPC node's ProgramData and OtterSec's build service. Only a CI-reproduced attestation that matches the live deployment raises the status. |
| `verify_program` | The `lean-solana verify <programId>` report (same body as `GET /v1/verify/:programId`): deployed bytes and both hashes, who can change them, OtterSec and registry build matches, recorded facts by level, and what is not checked. Any program ID, `cluster` mainnet-beta or devnet. See [`verify_program`](#verify_program) | Trusts the RPC node for chain data. Nothing in it is a safety claim. |
| `check_transaction` | Firewall verdict `no_top_level_violation` or `block`, per-instruction flags, violations | Top-level instructions only; CPI inner instructions are not simulated. Lookup tables are never fetched over RPC on any transport; pass them in `addressLookupTables`. |
| `list_bounties` | Proof bounties filtered by `status` (default `open`) and `listing`: id, title, status, tier, reward, CI build time, heavy dependencies, brief URL | Reads `registry/bounties.json` as bundled with the server; the live list is `GET https://lean.directory/v1/bounties`. Does not see pull requests opened since. |
| `get_bounty` | One bounty by `id`: facts, exact statement, hints, and the brief as Markdown (setup, check, rules, pull request template). See [docs/bounties/AGENTS.md](../../docs/bounties/AGENTS.md) | Runs no Lean and checks no proof. Never submit without the user's Solana payout address and their go-ahead to open a pull request. |

Results carry `structuredContent` and two text blocks: a one-paragraph summary, then the same structured result serialized as JSON, so clients that read only text (protocol versions before `2025-06-18`) still get every field, including `init_project` file contents. A tool that ran but failed (unknown slug, RPC down, a transaction that does not decode) answers with `isError: true`. A firewall `block` verdict is a successful check, not an error. An unknown tool, arguments that break the input schema (unknown or inherited property names such as `__proto__` included) or malformed `initialize` params answer with JSON-RPC error `-32602`; a malformed message envelope answers with `-32600`.

### `verify_program`

It reads the program account over RPC, then its ProgramData or code bytes in slices, hashed by the server. It asks OtterSec's verified-build API for the program's status, reads the Otter Verify build record, and adds what Lean Directory's registry records about the program. Each recorded fact has one of four levels:

- `proved about deployed bytes`: a Lean proof about the bytes deployed at this address.
- `proved about a model`: a Lean proof about a model of the program. It says nothing directly about the deployed bytes.
- `tested against the deployed program`: the model and the deployed program gave the same results on the cases listed.
- `open`: a statement still to be proved.

Facts pinned to other bytes are marked stale, and facts whose bytes were not read have their binding marked unknown. Statement facts keep the instructions they cover in `instructions`. It does not check that the program is safe or does what its authors say, or that the RPC node answered honestly.

Example, `{"programId": "Stake11111111111111111111111111111111111111"}` on 9 Dec 2026 with the public mainnet RPC. The summary text block was:

```text
Program Stake11111111111111111111111111111111111111 on mainnet-beta: Not by a key. Can be replaced by a feature-gate activation that validators adopt. Migrated from a builtin to Core BPF (agave CORE_BPF_PROGRAMS). elfSha256 3d2d39c596ce8be2d47816b4ee5db9fc759d80fde54b08c930ad0b6daed64c2c. 12 machine-checked fact(s) (1 proved about deployed bytes, 2 tested against the deployed program, 9 proved about a model), 16 open; not checked: Whether the program is safe or does what its authors say. A matching hash and a removed upgrade authority are facts about the bytes, not a safety claim.
```

`structuredContent` is the full report, with `builds.registry.match: true` for this program.

## Limits

- Message size: 128 KB per HTTP body (counted as it streams, so chunked bodies without `Content-Length` stop at the cap with `413`) and 128 KB per stdio line (a longer line is dropped unread and answered with `-32600`).
- Inputs: every string and array in every schema has a maximum length; unknown fields are rejected. `check_transaction` applies the `@leansvm/agent-guard` firewall limits (2,048-byte transaction, 16 lookup tables of up to 256 addresses, 16 tracked accounts, 64 allowed programs).
- HTTP: an unsupported `MCP-Protocol-Version` header gets `400`; a missing one is treated as `2025-03-26`. A browser `Origin` other than `https://lean.directory`, `http://localhost[:port]` or `http://127.0.0.1[:port]` gets `403`; requests with no `Origin` (CLI and agent clients) are allowed. `GET` gets `405`.
- Batches: JSON-RPC batches exist only in protocol `2025-03-26` (`2024-11-05` never had them and `2025-06-18` removed them). Over HTTP a batch of up to 16 messages is accepted when the `MCP-Protocol-Version` header is `2025-03-26` or absent; over stdio, only after `initialize` negotiated `2025-03-26`. Otherwise, or if the batch contains `initialize`, the answer is `-32600`.
- Hosted `check_mint` and `check_program` share the site's edge cache and upstream call budget with `/v1/mint` and `/v1/programs`, and hosted `verify_program` shares that budget with `/v1/verify`, so they can answer with a retry-later error under load.
- The configured RPC URL never appears in any tool output.

## Library use

```js
import { handleMcpRequest, handleMcpPreflight, runStdio } from '@leansvm/mcp';

// Worker: OPTIONS /mcp and POST /mcp
return handleMcpRequest(request, env, { readJsonLimited, fetchImpl: budgetedFetch, cache: caches.default, entries });

// stdio
await runStdio(process.stdin, process.stdout, { env: process.env });
```

`readJsonLimited` (from `apps/workbench/src/body-limit.mjs`) and the budgeted fetch (from `upstream-budget.mjs`) are injected, so this package imports nothing from `apps/workbench`.

## Tests

```bash
node --test packages/mcp/test/mcp.test.mjs
```

All upstream calls are mocked.
