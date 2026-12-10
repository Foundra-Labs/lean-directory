// Builds packages/cli/npm/, the lean-solana package for npm: the CLI plus every runtime file its
// subcommands load, copied at the same relative paths as in this repo so no import is rewritten.
// Usage: node packages/cli/pack.mjs, then from packages/cli/npm: npm publish
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { REGISTRY } from '../../registry/index.mjs';
import { VALID_TEMPLATES } from '../../registry/templates.mjs';

const here = import.meta.dirname;
const root = resolve(here, '../..');
const out = resolve(here, 'npm');
const src = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8'));

// Repo-relative paths, file or directory. Nothing from apps/workbench: the CLI never imports it.
const BUNDLE = [
  'packages/cli/bin/leansvm.mjs',
  // lean-solana bounty: the same checker CI runs, its Lean audit program, and the bounty list for when the API is down.
  'packages/cli/bin/bounty.mjs',
  'scripts/check-bounty.mjs',
  'scripts/bounty-audit.lean',
  'scripts/audit-listing.mjs',
  'registry/bounties.json',
  'packages/cli/package.json', // the MCP server reads its version from it
  ...['index', 'templates', 'schema', 'program-schema', 'programs.index', 'programs-client', 'solana-verify-images', 'verify', 'bounties'].map((f) => `registry/${f}.mjs`),
  // Data verify.mjs reads, and the borsh-lean mirrors it and programs-client decode with; bounties.json for the MCP bounty tools.
  ...['deployed-programs', 'statements', 'kernel-checks', 'published-builds', 'bounties'].map((f) => `registry/${f}.json`),
  'packages/borsh-lean/src',
  'packages/mint-proof/src',
  'packages/mint-proof/bin',
  'packages/agent-guard/src',
  'packages/agent-guard/bin',
  'packages/mcp/src',
  'packages/mcp/bin',
  'packages/prove/src',
  'packages/prove/bin',
  'packages/prove/lean',
  'packages/prove/docker',
  // Spec sources prove checks refinement against (DEFAULT_SPEC_DIRS: <Lib>.lean plus <Lib>/).
  'packages/vault-specs/VaultSpecs.lean',
  'packages/vault-specs/VaultSpecs',
  'packages/share-math/ShareMath.lean',
  'packages/share-math/ShareMath',
  'packages/amm-math/AmmMath.lean',
  'packages/amm-math/AmmMath',
  'packages/svm-model/SvmModel.lean',
  'packages/svm-model/SvmModel',
  'LICENSE',
];

// empty the folder rather than delete it: Windows refuses to delete a folder a shell is sitting in
if (existsSync(out)) for (const f of readdirSync(out)) rmSync(resolve(out, f), { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const rel of BUNDLE) {
  mkdirSync(dirname(resolve(out, rel)), { recursive: true });
  cpSync(resolve(root, rel), resolve(out, rel), { recursive: true, filter: (p) => !/[\\/](\.lake|node_modules)([\\/]|$)/.test(p) });
}

writeFileSync(resolve(out, 'package.json'), JSON.stringify({
  name: 'lean-solana',
  version: src.version,
  mcpName: 'io.github.kaylum54/lean-directory',
  description: 'CLI for Lean Directory, the permissionless API for Lean on Solana: scaffold Lean 4 projects pinned to kernel-checked Solana libraries, check mints, programs and transactions, run prove, and serve MCP over stdio.',
  license: src.license,
  type: 'module',
  bin: { 'lean-solana': 'packages/cli/bin/leansvm.mjs' },
  files: ['packages', 'registry', 'scripts', 'LICENSE', 'README.md'],
  engines: src.engines,
  homepage: 'https://lean.directory',
  repository: { type: 'git', url: 'git+https://github.com/kaylum54/lean-directory.git', directory: 'packages/cli' },
  bugs: 'https://github.com/kaylum54/lean-directory/issues',
  keywords: ['lean', 'lean4', 'solana', 'formal-verification', 'mcp'],
}, null, 2) + '\n');

const core = REGISTRY.tools.filter((t) => t.tier === 'core');
writeFileSync(resolve(out, 'README.md'), `# lean-solana

The CLI for [Lean Directory](https://lean.directory), the permissionless API for Lean on Solana.

\`\`\`sh
npx lean-solana init full          # a Lean 4 project pinned to the ${core.length} core libraries
npx lean-solana list               # every tool in the registry
npx lean-solana verify svm-model   # the kernel receipt for one library
npx lean-solana verify <programId> # any deployed program: its bytes, who can change them, recorded facts
npx lean-solana mint USDC          # live mint facts and flags over RPC
npx lean-solana program <programId>
npx lean-solana firewall <base64-tx>
npx lean-solana prove ./crate --spec token-vault.withdraw
npx lean-solana mcp                # MCP server over stdio
\`\`\`

Templates: ${VALID_TEMPLATES.join(', ')}. Pass \`--api https://lean.directory\` to \`init\` to fetch the starter from the live API instead of the bundled registry.

What each check covers:
- \`mint\`: facts from the RPC node at the reported slot, computed by a JS mirror of MintProof. The Lean theorems hold on the modeled layouts; \`--verify\` compiles a certificate for this account with your local \`lean\`.
- \`firewall\`: top-level instructions only. CPI inner instructions are not inspected, and lookup tables, debit bounds and the signer balance are taken from the caller.
- \`verify <programId>\`: reads the program account and its ProgramData or code bytes over RPC and hashes them here, asks OtterSec's verified-build API for its status, and lists Lean Directory's recorded facts at four levels: \`proved about deployed bytes\`; \`proved about a model\` (a model of the program, which says nothing directly about its bytes); \`tested against the deployed program\` (same results on the listed cases); \`open\` (still to be proved). It does not check that the program is safe or that the RPC node answered honestly. On mainnet Stake (9 Dec 2026, public RPC) it printed \`Our registry: Yes. Pinned 212,056-byte ELF sha256 3d2d39c5...\` and \`Not by a key. Can be replaced by a feature-gate activation that validators adopt.\`, then 1, 9, 2 and 16 facts at those four levels. The full example is in the repository README under "verify <programId>".
- \`program\`: only a CI-reproduced attestation that matches the live deployment raises the status. The source-to-proof link is checked, not proven.
- \`prove\`: checks that plain-Rust logic functions refine a Lean Directory spec. Anchor glue, Charon, Aeneas and the Lean kernel are trusted.

Lean Directory is independent and not affiliated with the Lean FRO or the Solana Foundation.
`);
console.log('npm package built at', out);
