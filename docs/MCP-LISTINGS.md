# MCP directory listings

How Lean Directory's MCP server gets listed. The server runs at `https://lean.directory/mcp` (Streamable HTTP, stateless, `GET` answers 405) and over stdio with `npx -y lean-solana mcp`. It has 11 tools (`TOOLS` in `packages/mcp/src/tools.mjs`); `verify_program`, `list_bounties` and `get_bounty` were added after the 4 Dec check below. Every listing below is self-submitted; none of these directories has reviewed or endorsed the server.

Sources were read on 4 Dec 2026. A row marked UNVERIFIED means the directory's own docs did not confirm the method on that date.

| Directory | Method | Repo file | Status |
|---|---|---|---|
| Official MCP Registry | `mcp-publisher publish` | `server.json`, `mcpName` in the npm package | Published 4 Dec 2026 at 0.4.1; republish 0.7.0 with `mcp-publisher publish` |
| Glama | Add the GitHub repo, then claim ownership | `glama.json` | Listed at `https://glama.ai/mcp/servers/kaylum54/lean-directory` (200 on 9 Dec 2026) |
| PulseMCP | Ingests from the Official MCP Registry | none | Ready (no action while submissions are paused) |
| punkpeye/awesome-mcp-servers | Pull request with a Glama backlink | Glama badge in `README.md` | Waits for the Glama listing |
| Cline MCP Marketplace | GitHub issue with repo URL, 400x400 PNG and reason | `README.md` install steps | Ready apart from the PNG |
| Smithery | URL form at `https://smithery.ai/new` | none | UNVERIFIED |

Skipped: mcp.so (may charge a fee), `smithery.yaml`, a Dockerfile, vendored schemas.

## Order

1. Sync `server.json`, `glama.json` and `README.md` to the public mirror checkout and push it to `https://github.com/kaylum54/lean-directory`.
2. Publish `lean-solana` with `mcpName` set (`packages/cli/pack.mjs` sets it). The registry reads `mcpName` from the published tarball, so check it first: `npm view lean-solana@latest mcpName` must print `io.github.kaylum54/lean-directory`.
3. Official MCP Registry.
4. Glama, then the awesome-mcp-servers pull request, then Cline.

## Official MCP Registry

Sources: `https://modelcontextprotocol.io/registry/quickstart`, `https://github.com/modelcontextprotocol/registry`, schema `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`. The registry's schema changelog (`docs/reference/server-json/CHANGELOG.md`) lists `2025-12-11` as the newest released schema; the only newer entry is an unreleased draft.

The name `io.github.kaylum54/lean-directory` is proved by GitHub login as `kaylum54`, so no DNS record or key is needed. The registry checks that `name` equals `mcpName` in the published npm package. It does not check the remote URL. The `description` limit is 100 characters (ours is 82). PulseMCP, GitHub's MCP page and VS Code's gallery read from this registry.

Validation on 4 Dec 2026: `mcp-publisher` is a Go binary from the registry's GitHub releases (latest `v1.8.21`). The npm package called `mcp-publisher` belongs to an unrelated maintainer, so it was not run. Instead a one-off script outside the repo fetched the live schema (sha256 `3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0`) and validated `server.json` with ajv 8.20.0 and ajv-formats, using a copy already on disk: `VALID`. As a sanity check, the same script rejected a copy with a 101-character description and a numeric `registryType`. The maintainer's `mcp-publisher validate` below is the authoritative run.

The maintainer runs, from the public mirror root (Windows, Git Bash):

```bash
curl -L -o mcp-publisher.tar.gz https://github.com/modelcontextprotocol/registry/releases/download/v1.8.21/mcp-publisher_windows_amd64.tar.gz
tar xf mcp-publisher.tar.gz mcp-publisher.exe
./mcp-publisher.exe validate
./mcp-publisher.exe login github
./mcp-publisher.exe publish
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.kaylum54/lean-directory"
```

`login github` prints a code to enter at `https://github.com/login/device`.

## Glama

Sources: `https://glama.ai/blog/2025-07-08-what-is-glamajson`, schema `https://glama.ai/mcp/schemas/server.json`.

`glama.json` sits at the repo root with `"maintainers": ["kaylum54"]`. It validated against the live schema (sha256 `7f652273293b658bcf9156646745c3aa9c42edcbd179ee126361e462814f1508`) on 4 Dec 2026. Glama's docs say the file must be at the GitHub repo root and that the claim flow must be rerun after editing it. Because the repo sits under the maintainer's personal account, signing in to Glama with GitHub also links ownership. The docs list no Dockerfile requirement for listing.

The maintainer: open `https://glama.ai/mcp/servers`, press "Add Server", give `https://github.com/kaylum54/lean-directory`, then run "Claim ownership" on the new listing. UNVERIFIED: the add form's own URL and fields, which the docs do not describe. Glama also lists remote servers as "connectors" and appears to take some from the Official MCP Registry; if a connector page for `io.github.kaylum54/lean-directory` shows up after step 3, claim that one too. If the form asks for a Dockerfile, stop and note it here.

## PulseMCP

Source: `https://www.pulsemcp.com/submit`. On 4 Dec 2026 the page says submissions are paused and that servers published to the Official MCP Registry will be picked up automatically. Nothing for the maintainer to do beyond the registry step.

## punkpeye/awesome-mcp-servers

Source: `https://github.com/punkpeye/awesome-mcp-servers/blob/main/CONTRIBUTING.md`. A pull request adds one line to `README.md` under a category. Every entry needs a backlink to its Glama listing from the project's README or site, noted in the PR description. The list is for servers you can run yourself from a public repo, which `npx -y lean-solana mcp` satisfies.

After Glama lists the server, add its badge to the mirror's `README.md`, then open the PR with this line in "Developer Tools" (`📇` JavaScript, `☁️` cloud, `🏠` local), replacing the Glama path with the real one:

```markdown
- [kaylum54/lean-directory](https://github.com/kaylum54/lean-directory) [![kaylum54/lean-directory MCP server](https://glama.ai/mcp/servers/kaylum54/lean-directory/badges/score.svg)](https://glama.ai/mcp/servers/kaylum54/lean-directory) 📇 ☁️ 🏠 - Search a registry of Lean 4 proofs about Solana and check mints, programs and transactions, at lean.directory/mcp or over stdio.
```

## Cline MCP Marketplace

Source: `https://github.com/cline/mcp-marketplace`. Open an issue at `https://github.com/cline/mcp-marketplace/issues/new/choose` with the server submission template: repo URL `https://github.com/kaylum54/lean-directory`, a 400x400 PNG logo, and a short reason. Test first by giving Cline only the README and confirming it installs the server. The README notes that crypto tools get extra verification. No 400x400 PNG exists in the repo yet; export one from `apps/workbench/public/mark.svg`.

## Smithery

UNVERIFIED. Smithery's docs pages under `https://smithery.ai/docs/build/` returned 404 on 4 Dec 2026 and the site says Smithery is now part of Arcade. Search results describe a URL form at `https://smithery.ai/new` (namespace, server ID, MCP URL) for servers hosted elsewhere. If the maintainer wants it: open that page, sign in with GitHub and give `https://lean.directory/mcp`. No `smithery.yaml` was written.

## What `verify_program` says

Listings that quote tool descriptions show this one, so it has to stay accurate. `verify_program` reads a program's account and its ProgramData or code bytes over RPC and hashes them, asks OtterSec's verified-build API for the program's status, and adds what Lean Directory's registry records about it. Each fact has one of four levels: `proved about deployed bytes` (a Lean proof about the bytes deployed at that address), `proved about a model` (a Lean proof about a model of the program), `tested against the deployed program` (the model and the program agreed on the listed cases) and `open` (still to be proved). It does not check that a program is safe or that the RPC node answered honestly. On 9 Dec 2026, called for `Stake11111111111111111111111111111111111111` with the public mainnet RPC, its summary ended `12 machine-checked fact(s) (1 proved about deployed bytes, 2 tested against the deployed program, 9 proved about a model), 16 open`. The full example is in `packages/mcp/README.md`.

## Checks after publishing

```bash
curl -s -X POST https://lean.directory/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

On 4 Dec 2026 this returned HTTP 200 with 8 tools: `search_tools`, `get_tool`, `verify_tool`, `init_project`, `diff_tool`, `check_mint`, `check_program`, `check_transaction`. `initialize` reports `serverInfo` `lean-directory` 0.1.0 and protocol `2025-06-18`.

`packages/mcp/test/listings.test.mjs` keeps `server.json` and `glama.json` consistent with the code: name, remote URL, transports, the `mcp` argument, the env var, tool count 8 and the repo owner.
