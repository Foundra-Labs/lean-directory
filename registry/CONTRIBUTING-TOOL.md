# Add a tool to Lean Directory

Lean Directory lists Lean 4 tools for Solana and serves them at [lean.directory](https://lean.directory) through `GET /v1/tools`. Anyone can add a tool by opening a pull request against this repository. CI runs the full check on every pull request, and a merged tool appears on the live API at the next deploy.

There are two ways in. Pick the one that matches where your code lives.

| | Ecosystem listing | Core library |
|---|---|---|
| Where the code lives | Your own GitHub repository | Inside this repository, under `packages/<slug>` |
| What you change | One entry in `registry/ecosystem.json` | A package folder plus `registry/manifests/<slug>.json` |
| What we check | The repository exists, is public, is Lean 4 and has an accepted licence | `lake build`, no `sorry`, no custom axioms, `#print axioms` on every public theorem |
| What the API shows | `tier: "ecosystem"`, `verification.status: "indexed-external"` | `tier: "core"`, a full kernel check at `/v1/tools/<slug>/verify` |
| Typical effort | 10 minutes | A day or more |

If you're unsure, start with an ecosystem listing. A listed tool can move to core later.

## Before you start

- A GitHub account and a fork of [`kaylum54/lean-directory`](https://github.com/kaylum54/lean-directory).
- Node 20.11 or newer (CI uses Node 24).
- For a core library: Lean 4 through [elan](https://github.com/leanprover/elan). This repo pins `leanprover/lean4:v4.36.0`.

```bash
git clone https://github.com/<you>/lean-directory
cd lean-directory
npm run check:ecosystem   # ecosystem listing: checks registry/ecosystem.json in a second, no Lean needed
npm test                  # core library: builds and tests everything (needs Lean)
```

## Path 1: an ecosystem listing

Use this for a Lean 4 project about Solana that lives in its own repository: a model of the SVM, a Rust-to-Lean pipeline, a verified library, a client.

**What gets accepted**
- The repository is public on GitHub and holds a Lean 4 package with a `lean-toolchain` file naming a release no older than `leanprover/lean4:v4.29.1` (`MIN_TOOLCHAIN` in `scripts/audit-listing.mjs`), and no `prelude` files. The package can sit in a subfolder: say which with `subDir` in `install.lakeRequire`.
- The package builds with `lake build` at the version you list.
- Its licence is MIT, Apache-2.0 or BSD-3-Clause.
- It relates to Solana: programs, the runtime, serialization, tokens, cryptography Solana uses, or tooling for any of those.
- The summary describes what the code does today. Claims the repository doesn't back up are edited out in review.
- The repository carries no token contract address or buy link, and the listing itself never mentions a token. Naming your own token's ticker in the repository's credits is fine. Lean Directory lists code, not coins.

**Steps**

1. Create a branch: `git checkout -b add-<slug>`.
2. Open `registry/ecosystem.json` and add one object to the end of the array. Copy this and fill it in:

```json
{
  "slug": "your-tool",
  "packageName": "owner/repo",
  "version": "main",
  "tier": "ecosystem",
  "category": "svm-model",
  "summary": "One sentence on what the code does, at most 240 characters.",
  "license": "MIT",
  "repository": {
    "url": "https://github.com/owner/repo",
    "owner": "owner",
    "repo": "repo",
    "defaultBranch": "main"
  },
  "github": {
    "stars": 0,
    "language": "Lean",
    "pushedAt": "2026-12-01T00:00:00Z",
    "indexedAt": "2026-12-03T00:00:00Z"
  },
  "lean": {
    "toolchain": "leanprover/lean4:v4.36.0",
    "rootModule": "YourRootModule",
    "requiresMathlib": false
  },
  "solana": {
    "programs": ["System", "SPL-Token"],
    "useCase": "One sentence on how a Solana builder would use it."
  },
  "install": {
    "cli": "git clone https://github.com/owner/repo.git && cd repo && lake build",
    "lakeRequire": "[[require]]\nname = \"YourPackage\"\ngit = \"https://github.com/owner/repo\"\nrev = \"main\""
  },
  "verification": {
    "status": "indexed-external",
    "note": "Metadata and lean-toolchain read from the GitHub repository."
  }
}
```

Field notes:
- `slug`: lowercase letters, numbers and hyphens. It must not match an existing slug (`GET https://lean.directory/v1/tools` lists them).
- `category`: one of `svm-model`, `serialization`, `token`, `vault`, `defi`, `agent`, `cryptography`, `rust-bridge`.
- `github.stars` and `github.pushedAt`: copy from the repository page. `indexedAt` is today's date. After merging, a daily job (`scripts/refresh-ecosystem.mjs`) keeps stars, `pushedAt`, language, licence and toolchain current, and opens an issue when your README, CHANGELOG or latest tag changes so a reviewer can update the summary. When the commit your `version` points at moves, it queues a new build and kernel check of that commit. Once recorded, the result shows on your listing as `kernelCheck`, with the commit it checked.
- `lean.toolchain`: the exact contents of the repository's `lean-toolchain` file.
- `version`: the branch, tag or commit you want listed. A tag or commit pins the listing; a branch tracks it. The `rev` in `install.lakeRequire` must be the same value.
- `install.lakeRequire`: the block a user pastes into their own `lakefile.toml`, as one JSON string. `name` must match the package name in your lakefile. Write each line break as `\n` once; `\\n` shows up as a literal backslash. Every dependency in your lakefile must come from git with a pinned `rev`, with `lake-manifest.json` committed: a `path = "../x"` dependency only resolves on your machine, so the listing check refuses it before building.

3. Check the entry:

```bash
npm run check:ecosystem
```

Commit only `registry/ecosystem.json`. Don't run `build:registry` or commit `registry/index.*`. A maintainer regenerates them after merge, so listing pull requests never conflict. Until then `npm run check:registry` on main reports the index as stale.

4. Push the branch and open a pull request. The template asks for the checklist below.

## Path 2: a core library

Use this for a Lean 4 library written to live inside Lean Directory, where every public theorem is checked by the kernel on every build. Core libraries are what `/v1/tools/<slug>/verify` reports on, and what `lean-solana init` scaffolds from.

**What gets accepted** (enforced by `scripts/build-registry.mjs` and CI)
1. No `sorry` anywhere in the package's `.lean` files. Comments are stripped before the scan.
2. No `axiom` declarations of your own.
3. `#print axioms` on every public theorem shows only `propext`, `Quot.sound` and `Classical.choice`. `native_decide` (which adds `Lean.ofReduceBool` and `Lean.trustCompiler`) is refused.
4. `lake build` exits 0 in the package directory.
5. Licence MIT, Apache-2.0 or BSD-3-Clause.
6. Lean 4 core only, with no Mathlib, and the toolchain this repo pins.
7. Tests: a `test/` folder with `node --test` files that check the Lean source matches what the README claims (theorem names, byte layouts, constants).

**Steps**

1. Create a branch: `git checkout -b core-<slug>`.
2. Add the package at `packages/<slug>/`:

```
packages/<slug>/
  lean-toolchain         # leanprover/lean4:v4.36.0
  lakefile.toml
  <RootModule>.lean      # imports the modules below
  <RootModule>/*.lean    # the theorems
  test/*.test.mjs        # node --test
  README.md              # what it proves, theorem table, how to use it
```

`packages/svm-model` is the smallest complete example to copy.

3. Add `registry/manifests/<slug>.json`. Copy `registry/manifests/svm-model.json` and change every field. It must match [`tool.schema.json`](./tool.schema.json). Set `tier` to `core` and `repository.path` to `packages/<slug>`.
4. Register the package in `scripts/run-all.mjs` so `npm test` builds and tests it, following the existing entries.
5. Build and check:

```bash
cd packages/<slug> && lake build && cd ../..
npm run build:registry      # runs lake build and #print axioms, writes registry/index.*
npm test
```

`build:registry` stops with an error if it finds a `sorry`, a custom axiom or a failed build. The line it prints for your package (`VERIFIED [core] <slug>@<version> | N theorems | 0 sorry | axioms=[...]`) goes in your pull request description.

6. Commit the package, the manifest and the regenerated `registry/index.json` and `registry/index.mjs`. Push and open a pull request.

Core libraries don't get their own `lean-solana init` template automatically. The template list lives in `registry/templates.mjs`; propose one in the same pull request if your library suits a starter project.

## Pull request checklist

The pull request template repeats this list.

- [ ] One tool per pull request.
- [ ] Ecosystem listing: `npm run check:ecosystem` passes, and only `registry/ecosystem.json` changed.
- [ ] Core library: `npm test` passes, and the regenerated `registry/index.json` and `registry/index.mjs` are committed.
- [ ] The licence is MIT, Apache-2.0 or BSD-3-Clause.
- [ ] The summary says what the code does today.
- [ ] Core only: the `VERIFIED [core]` line from `build:registry` is pasted in the description.

## What happens next

1. Two checks run on your pull request:
   - **Lean Directory verify** (`.github/workflows/verify.yml`) validates `ecosystem.json`, rebuilds the registry index, builds every core package and runs every test.
   - **Verify listing** (`.github/workflows/verify-listing.yml`, ecosystem listings) builds your repository at the version you listed, on GitHub's machines with no secrets, and checks every theorem it built with Lean's kernel. A theorem that rests on `sorry`, `native_decide` or an axiom of your own is named in the run summary. That alone doesn't block a listing, but the summary must then say which parts are unproved.
2. A maintainer reviews the entry: the repository is real and public, the licence matches, the summary is accurate and the category fits. Expect edits to the summary.
3. After merge, the tool appears at `https://lean.directory/v1/tools/<slug>` from the next deploy.

## Changing or removing a listing

Open a pull request that edits or deletes the entry, with a line on why. Authors can ask for their own tool to be removed at any time and it will be.

## Ground rules

- Don't use "official" in a summary, and don't describe a tool as endorsed by the Lean FRO, the Solana Foundation or anyone else unless they say so publicly.
- Don't submit someone else's repository with a summary they would disagree with. If you're not the author, say so in the pull request.
- Security issues in a listed tool go to that tool's maintainers. Issues in Lean Directory itself go through [SECURITY.md](../SECURITY.md).
