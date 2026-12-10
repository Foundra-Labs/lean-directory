#!/usr/bin/env node
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { REGISTRY } from '../../../registry/index.mjs';
import { VALID_TEMPLATES, buildStarterProject, buildToolDiff } from '../../../registry/templates.mjs';

// In the repo the CLI's package.json is packages/cli/package.json; in the npm tarball it is the root one.
const CLI_VERSION = JSON.parse(readFileSync(['../package.json', '../../../package.json'].map((p) => new URL(p, import.meta.url)).find((u) => existsSync(u)), 'utf8')).version;

const OPTIONS = {
  dir: { type: 'string' }, name: { type: 'string' }, api: { type: 'string' },
  tier: { type: 'string' }, category: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
  force: { type: 'boolean' }, json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
};

/** Declared flags only, so a boolean flag never swallows the positional after it. Unknown or valueless flags come back as { error }. */
function parseArgs(argv, options = OPTIONS) {
  try {
    const { values, positionals } = nodeParseArgs({ args: argv, options, allowPositionals: true, strict: true });
    return { pos: positionals, flags: values };
  } catch (e) {
    const name = /'(--?[\w-]+)/.exec(e.message)?.[1] ?? '';
    if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return { error: `unknown option ${name}` };
    if (e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') return { error: `${name} needs a value` };
    return { error: e.message };
  }
}

// Remote starter bundles: every file must land inside the target directory, within sane limits.
const MAX_REMOTE_FILES = 64;
const MAX_REMOTE_BYTES = 1024 * 1024;

function checkBundleFiles(files, targetDir) {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_REMOTE_FILES) throw new Error(`starter bundle must hold 1 to ${MAX_REMOTE_FILES} files`);
  let bytes = 0;
  return files.map((file) => {
    const path = file?.path;
    if (typeof path !== 'string' || typeof file.content !== 'string' || !path || path.includes('\0') || isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
      throw new Error(`starter bundle has an invalid file path: ${JSON.stringify(String(path)).slice(0, 80)}`);
    }
    const dest = resolve(targetDir, path);
    const rel = relative(targetDir, dest);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`starter bundle path escapes the target directory: ${JSON.stringify(path).slice(0, 80)}`);
    bytes += Buffer.byteLength(file.content, 'utf8');
    if (bytes > MAX_REMOTE_BYTES) throw new Error(`starter bundle is larger than ${MAX_REMOTE_BYTES} bytes`);
    return { dest, content: file.content };
  });
}

function printHelp() {
  console.log(`lean-solana v${CLI_VERSION} — ${REGISTRY.tagline}

Usage:
  lean-solana init [template] [--dir <path>] [--name <pkg>] [--api <url>] [--force]
      Templates: ${VALID_TEMPLATES.join(' | ')} (default: full)
  lean-solana list [--tier core|ecosystem] [--category <cat>] [--json]
  lean-solana verify <slug> [--json]
  lean-solana verify <programId> [--cluster mainnet-beta|devnet] [--json]
      Reads one deployed program over RPC (its account, and its ProgramData or code bytes, hashed
      here), OtterSec's verified-build status and Lean Directory's registry. Reports who can change
      the bytes, whether a published hash matches, and each recorded fact at its level:
        proved about deployed bytes, proved about a model, tested against the deployed program, open.
      It does not check that the program is safe or that the RPC node answered honestly.
      SOLANA_RPC_URL and OTTERSEC_VERIFY_API_URL serve the SOLANA_CLUSTER cluster (default
      mainnet-beta); another --cluster uses the public endpoints. Exit 0 report, 2 deployed bytes do
      not match a published hash, 1 usage or upstream error. A registry slug wins over a program ID
      with the same spelling. Example: lean-solana verify Stake11111111111111111111111111111111111111
  lean-solana diff <slug> [--from <ver>] [--to <ver>] [--json]
  lean-solana doctor
      Checks Node, elan, lean and lake, and prints how to install what's missing
  lean-solana prove <crate-dir> --spec <family.function[,...]> [--json]   (also: prove doctor | prove setup)
      Checks that plain-Rust logic functions refine a Lean Directory spec (Charon, Aeneas, Lean kernel)
  lean-solana prove <crate-dir> --spec no-panic=<rust::path>   (no Lean needed: proves the function never panics)
  lean-solana prove scaffold <crate-dir> --fn <rust::path>   (writes a starting spec for --spec-file)
  lean-solana audit-annotations <dir> [--json]
  lean-solana mint <address|USDC|BONK|JUP|WIF> [--json] [--rpc <url>] [--fee-config <addr>] [--emit-lean <path>] [--verify]
      Live SPL Token / Token-2022 mint facts and flags over RPC (default public mainnet)
  lean-solana program <programId> [--cluster mainnet-beta|devnet]
      (SOLANA_RPC_URL and OTTERSEC_VERIFY_API_URL serve the SOLANA_CLUSTER cluster) Program status: CI-reproduced proof attestation, live bytecode hash, upgrade authority, OtterSec build
  lean-solana firewall <base64-tx> [--json] [--request <file>] [--balance <lamports>] [--max-outflow <lamports>]
      Pre-sign check of top-level instructions only; runs locally, no RPC
  lean-solana bounty list|get|check|submit   (lean-solana bounty --help)
      Proof bounties: list them, set one up, run the same check CI runs, and prepare the pull request
  lean-solana mcp
      MCP server over stdio (registry, mint, program and transaction tools)
  lean-solana --version
`);
}

const here = (rel) => new URL(rel, import.meta.url);

/** Same rule as the API and MCP: SOLANA_RPC_URL and OTTERSEC_VERIFY_API_URL serve SOLANA_CLUSTER only; another cluster gets {} (its public endpoints). */
const configuredEndpoints = (cluster) => (cluster === (process.env.SOLANA_CLUSTER || 'mainnet-beta')
  ? { rpcUrl: process.env.SOLANA_RPC_URL || undefined, providerUrl: process.env.OTTERSEC_VERIFY_API_URL || undefined } : {});

/** Subcommands that live in other packages; argv is everything after the subcommand name. */
const DELEGATED = {
  bounty: async (argv) => (await import(here('./bounty.mjs'))).main(argv, { version: CLI_VERSION }),
  prove: async (argv) => (await import(here('../../prove/bin/prove.mjs'))).main(argv),
  'audit-annotations': async (argv) => (await import(here('../../prove/bin/prove.mjs'))).main(['audit-annotations', ...argv]),
  firewall: async (argv) => (await import(here('../../agent-guard/bin/agent-guard.mjs'))).cmdFirewall(argv),
  // mint-proof's CLI parses process.argv itself, so it runs as a child process.
  mint: async (argv) =>
    spawnSync(process.execPath, [fileURLToPath(here('../../mint-proof/bin/cli.mjs')), ...argv], { stdio: 'inherit' }).status ?? 1,
  mcp: async (argv) => {
    if (argv.length) {
      console.error(`lean-solana mcp takes no arguments (got ${argv[0]})`);
      return 1;
    }
    const [{ runStdio }, { PROGRAMS_INDEX }] = await Promise.all([
      import(here('../../mcp/src/index.mjs')),
      import(here('../../../registry/programs.index.mjs')),
    ]);
    await runStdio(process.stdin, process.stdout, { env: process.env, entries: PROGRAMS_INDEX.entries });
    return 0;
  },
  program: async (argv) => {
    const { pos, flags, error } = parseArgs(argv, { cluster: { type: 'string' } });
    const bad = error ? error.replace('--cluster needs a value', '--cluster needs mainnet-beta or devnet')
      : 'cluster' in flags && !['mainnet-beta', 'devnet'].includes(flags.cluster) ? '--cluster needs mainnet-beta or devnet'
      : pos.length !== 1 ? 'expected exactly one program ID' : null;
    if (bad) {
      console.error(`${bad}\nUsage: lean-solana program <programId> [--cluster mainnet-beta|devnet]`);
      return 1;
    }
    const [{ getProgramStatus }, { PROGRAMS_INDEX }] = await Promise.all([
      import(here('../../../registry/programs-client.mjs')),
      import(here('../../../registry/programs.index.mjs')),
    ]);
    const cluster = typeof flags.cluster === 'string' ? flags.cluster : 'mainnet-beta';
    const { httpStatus, body } = await getProgramStatus({
      programId: pos[0],
      cluster,
      entries: PROGRAMS_INDEX.entries,
      fetchImpl: fetch,
      ...configuredEndpoints(cluster),
      // getProgramStatus reports provider-unavailable without an RPC URL, so default to the public endpoint
      rpcUrl: configuredEndpoints(cluster).rpcUrl || `https://api.${cluster === 'devnet' ? 'devnet' : 'mainnet-beta'}.solana.com`,
    });
    console.log(JSON.stringify(body, null, 2));
    return httpStatus === 200 ? 0 : 1;
  },
};

/**
 * verify <programId>: the program report. Returns null when the argument is a registry slug (or
 * the arguments do not parse and name one), so the unchanged slug path handles it.
 */
async function verifyProgramCommand(argv) {
  const isSlug = (a) => REGISTRY.tools.some((t) => t.slug === a);
  const { pos, flags, error } = parseArgs(argv, { json: { type: 'boolean' }, cluster: { type: 'string' } });
  if (error ? argv.some(isSlug) : isSlug(pos[0])) return null;
  const { verifyProgram, verifyInputError, formatReport, hasMismatch, UpstreamError } = await import(here('../../../registry/verify.mjs'));
  const isValidId = (id) => !verifyInputError({ programId: id });
  const cluster = flags?.cluster ?? 'mainnet-beta';
  const bad = error?.replace('--cluster needs a value', '--cluster needs mainnet-beta or devnet')
    ?? (pos.length !== 1 ? 'expected exactly one registry slug or program ID'
      : !isValidId(pos[0]) ? `Unknown tool "${pos[0]}", and it is not a valid program ID. Available tools: ${REGISTRY.tools.map((t) => t.slug).join(', ')}`
      : verifyInputError({ programId: pos[0], cluster }));
  if (bad) {
    console.error(`${bad}\nUsage: lean-solana verify <slug|programId> [--cluster mainnet-beta|devnet] [--json]`);
    return 1;
  }
  let report;
  try {
    report = await verifyProgram({ programId: pos[0], cluster, fetchImpl: fetch, ...configuredEndpoints(cluster) });
  } catch (err) {
    // Fixed upstream messages only: the RPC URL can hold an API key.
    console.error(`Could not read the program: ${err instanceof UpstreamError ? err.message : 'upstream request failed'}.`);
    return 1;
  }
  console.log(flags.json ? JSON.stringify(report, null, 2) : formatReport(report, { color: process.stdout.isTTY && !process.env.NO_COLOR }));
  return hasMismatch(report) ? 2 : 0;
}

async function fetchOrLocalInit({ template, projectName, apiUrl }) {
  if (apiUrl) {
    // accept the base URL with or without /v1, as the README shows both
    const endpoint = `${apiUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/init?template=${encodeURIComponent(template)}&name=${encodeURIComponent(projectName)}`;
    let u;
    try { u = new URL(endpoint); } catch { throw new Error(`--api is not a URL: ${apiUrl}`); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('--api must use https (plain http only for localhost)');
    const res = await fetch(u, { signal: AbortSignal.timeout(10_000) });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `API request failed (${res.status})`);
    }
    return { ...data, source: endpoint };
  }
  const local = buildStarterProject({ template, projectName });
  if (!local.ok) throw new Error(local.error);
  return { ...local, source: 'bundled-registry' };
}

// Lean comes from elan; a fresh install only reaches PATH in a new terminal, so also look in ~/.elan/bin.
function findTool(name) {
  const local = join(homedir(), '.elan', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  for (const cmd of [name, local]) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return { cmd, version: r.stdout.trim().split('\n')[0], onPath: cmd === name };
  }
  return null;
}

function elanInstallHelp() {
  return process.platform === 'win32'
    ? `Install Lean with elan (PowerShell):
  curl -O --location https://raw.githubusercontent.com/leanprover/elan/master/elan-init.ps1
  powershell -ExecutionPolicy Bypass -f elan-init.ps1
  del elan-init.ps1`
    : `Install Lean with elan:
  curl https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh -sSf | sh`;
}

function lakeHint() {
  const lake = findTool('lake');
  if (!lake) return `\nLean isn't installed yet, so lake build won't run.\n${elanInstallHelp()}\nThen open a new terminal so the updated PATH applies, and run lake build.`;
  if (!lake.onPath) return `\nLean is installed at ${dirname(lake.cmd)} but isn't on this terminal's PATH. Open a new terminal, then run lake build.`;
  return '';
}

async function main() {
  const argv = process.argv.slice(2);
  if (Object.hasOwn(DELEGATED, argv[0])) {
    process.exitCode = await DELEGATED[argv[0]](argv.slice(1));
    return;
  }
  // Help first: the program-ID parser below does not know --help.
  if (argv[0] === 'verify' && !argv.includes('--help') && !argv.includes('-h')) {
    const code = await verifyProgramCommand(argv.slice(1));
    if (code !== null) {
      process.exitCode = code;
      return;
    }
  }
  const { pos, flags, error } = parseArgs(argv);
  if (error) {
    console.error(`${error}. Run "lean-solana --help".`);
    process.exitCode = 1;
    return;
  }
  const cmd = pos[0];

  if (flags.version) {
    console.log(CLI_VERSION);
    return;
  }

  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'doctor') {
    const node = Number(process.versions.node.split('.')[0]);
    const rows = [['node', node >= 20 ? `v${process.versions.node}` : null], ...['elan', 'lean', 'lake'].map((t) => [t, findTool(t)?.version || null])];
    for (const [k, v] of rows) console.log(`  ${v ? 'ok     ' : 'missing'}  ${k.padEnd(5)} ${v || ''}`);
    console.log(`  starters pin ${REGISTRY.toolchain}; elan downloads it on the first lake build.`);
    const hint = lakeHint();
    if (hint || rows.some(([, v]) => !v)) { console.log(hint || `
${elanInstallHelp()}`); process.exitCode = 1; }
    return;
  }

  if (cmd === 'list') {
    let tools = REGISTRY.tools;
    if (flags.tier) tools = tools.filter((t) => t.tier === flags.tier);
    if (flags.category) tools = tools.filter((t) => t.category === flags.category);
    if (flags.json) {
      console.log(JSON.stringify({ apiVersion: REGISTRY.apiVersion, stats: REGISTRY.stats, tools }, null, 2));
      return;
    }
    console.log(
      `Lean Directory registry (${REGISTRY.stats.coreTools} core kernel-checked +${REGISTRY.stats.ecosystemTools || 0} ecosystem indexed = ${REGISTRY.stats.totalTools} tools, ${REGISTRY.stats.totalTheorems} proven theorems, 0 sorry)\n`
    );
    for (const t of tools) {
      const badge =
        t.tier === 'core'
          ? `${String(t.verification.theoremCount).padStart(2)} theorems  sha256:${t.verification.sourceSha256.slice(0, 12)}`
          : `github ★${t.github?.stars ?? 0}  [${t.verification.status}]`;
      console.log(`  ${t.slug.padEnd(24)} ${String(t.version).padEnd(7)} [${t.tier.padEnd(9)}]  ${badge}`);
      console.log(`    ${t.summary}`);
    }
    return;
  }

  if (cmd === 'verify') {
    const slug = pos[1];
    const tool = REGISTRY.tools.find((t) => t.slug === slug);
    if (!tool) {
      console.error(`Unknown tool "${slug}". Available: ${REGISTRY.tools.map((t) => t.slug).join(', ')}`);
      process.exitCode = 1;
      return;
    }
    if (flags.json) {
      console.log(JSON.stringify({ slug: tool.slug, version: tool.version, verification: tool.verification }, null, 2));
      return;
    }
    const v = tool.verification;
    console.log(`Tool:       ${tool.packageName}@${tool.version} (${tool.tier})`);
    if (v.theoremCount === undefined) {
      // Ecosystem tools are indexed from GitHub, not built by us: no theorem counts to print.
      console.log(`Status:     ${v.status.toUpperCase()}, not kernel-checked by Lean Directory`);
      if (v.note) console.log(`Note:       ${v.note}`);
      if (tool.lean?.toolchain) console.log(`Toolchain:  ${tool.lean.toolchain}`);
      console.log(`Repo:       ${tool.repository.url}`);
      console.log(`Check it:   git clone ${tool.repository.url} && cd ${tool.repository.repo} && lake build`);
      return;
    }
    console.log(`Status:     ${v.status.toUpperCase()} (${v.toolchain})`);
    console.log(`Theorems:   ${v.theoremCount} proven, ${v.sorryCount} sorry, ${v.customAxiomCount} custom axioms`);
    console.log(`Axioms:     [${v.axioms.join(', ')}]`);
    console.log(`Source SHA: ${v.sourceSha256}`);
    console.log(`Reproduce:  ${v.reproduceCmd}`);
    return;
  }

  if (cmd === 'diff') {
    const slug = pos[1];
    const tool = REGISTRY.tools.find((t) => t.slug === slug);
    if (!tool) {
      console.error(`Unknown tool "${slug}". Available: ${REGISTRY.tools.map((t) => t.slug).join(', ')}`);
      process.exitCode = 1;
      return;
    }
    const diff = buildToolDiff(tool, flags.from, flags.to);
    if (!diff.ok) {
      console.error(diff.error);
      process.exitCode = 1;
      return;
    }
    if (flags.json) {
      console.log(JSON.stringify(diff, null, 2));
      return;
    }
    console.log(`${diff.packageName}: ${diff.from} -> ${diff.to} (breaking: ${diff.breaking})`);
    for (const rel of diff.releases) {
      console.log(`\n  v${rel.version} (${rel.date})`);
      for (const c of rel.changes) console.log(`    - ${c}`);
      console.log(`    Migration: ${rel.migration}`);
    }
    return;
  }

  if (cmd === 'init') {
    const template = pos[1] || 'full';
    const targetDir = resolve(process.cwd(), flags.dir || `leansvm-${template}`);
    const projectName = flags.name || `leansvm-${template}`;

    if (existsSync(targetDir) && !flags.force) {
      console.error(`Target directory already exists: ${targetDir} (pass --force to overwrite)`);
      process.exitCode = 1;
      return;
    }

    const bundle = await fetchOrLocalInit({ template, projectName, apiUrl: flags.api });
    // Checked in full before the first write, so a bad bundle leaves nothing behind.
    for (const { dest, content } of checkBundleFiles(bundle.files, targetDir)) {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, 'utf8');
    }

    if (flags.json) {
      console.log(JSON.stringify({ ok: true, targetDir, template: bundle.template, files: bundle.files.map((f) => f.path), source: bundle.source }, null, 2));
      return;
    }

    console.log(`Created Lean Directory starter (${bundle.template}) in ${targetDir}`);
    console.log(`Registry digest: ${bundle.registrySha256.slice(0, 16)} (${bundle.source})`);
    console.log(`Files written:   ${bundle.files.map((f) => f.path).join(', ')}`);
    console.log(`\nNext:\n  cd ${targetDir}\n  lake build`);
    const hint = lakeHint();
    if (hint) console.log(hint);
    return;
  }

  console.error(`Unknown command "${cmd}". Run "lean-solana --help".`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exitCode = 1;
});
