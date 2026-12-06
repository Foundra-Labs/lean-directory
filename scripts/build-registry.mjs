import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boundedReader, validateDataDir } from '../registry/program-ci.mjs';
import { programEntry } from '../registry/program-schema.mjs';
import { checkEcosystem } from '../registry/ecosystem-check.mjs';
import { VALID_TEMPLATES } from '../registry/templates.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MANIFESTS_DIR = join(ROOT, 'registry', 'manifests');
const OUT_JSON = join(ROOT, 'registry', 'index.json');
const OUT_MJS = join(ROOT, 'registry', 'index.mjs');
const PROGRAMS_JSON = join(ROOT, 'registry', 'programs.index.json');
const PROGRAMS_MJS = join(ROOT, 'registry', 'programs.index.mjs');
const ELAN_BIN = join(homedir(), '.elan', 'bin');
const ENV = {
  ...process.env,
  PATH: existsSync(ELAN_BIN) ? `${ELAN_BIN}${delimiter}${process.env.PATH}` : process.env.PATH,
};
const LAKE_BIN =
  process.platform === 'win32' && existsSync(join(ELAN_BIN, 'lake.exe'))
    ? join(ELAN_BIN, 'lake.exe')
    : 'lake';

// Lean.ofReduceBool and Lean.trustCompiler (native_decide) trust the compiler, not the kernel: refused.
export const ALLOWED_STANDARD_AXIOMS = new Set(['propext', 'Quot.sound', 'Classical.choice']);

/** Throws when any axiom is outside the three standard ones. */
export function assertStandardAxioms(axioms, where) {
  const forbidden = [...axioms].filter((a) => !ALLOWED_STANDARD_AXIOMS.has(a));
  if (forbidden.length > 0) throw new Error(`FORBIDDEN axioms in ${where}: ${forbidden.join(', ')}`);
}

/** Parse `#print axioms` output into { perTheorem, allAxioms }. */
export function parseAxiomOutput(stdout) {
  const allAxioms = new Set();
  const perTheorem = {};
  const text = (stdout || '').replace(/\r\n/g, '\n');
  const entryRe = /^'([^']+)'\s+(?:depends on axioms:\s*\[([\s\S]*?)\]|does not depend on any axioms\.?)/gm;
  for (const m of text.matchAll(entryRe)) {
    const axList = (m[2] || '').split(',').map((s) => s.trim()).filter(Boolean);
    perTheorem[m[1]] = axList;
    for (const a of axList) allAxioms.add(a);
  }
  return { perTheorem, allAxioms };
}

// CRLF -> LF before hashing, so a Windows checkout and Linux CI produce the same digests.
const readLf = (p) => Buffer.from(readFileSync(p, 'utf8').replace(/\r\n/g, '\n'), 'utf8');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function walkLean(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (name === '.lake' || name === 'node_modules' || name === 'mutations') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkLean(p, out);
    else if (name.endsWith('.lean')) out.push(p);
  }
  return out;
}

function stripLeanComments(src) {
  return src.replace(/\/-[\s\S]*?-\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/--.*$/gm, '');
}

function extractTheoremsWithNamespaces(src) {
  const clean = stripLeanComments(src);
  const lines = clean.split(/\r?\n/);
  const nsStack = [];
  const theorems = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const nsMatch = line.match(/^namespace\s+([A-Za-z0-9_.]+)/);
    if (nsMatch) {
      nsStack.push(nsMatch[1]);
      continue;
    }
    const endMatch = line.match(/^end(?:\s+([A-Za-z0-9_.]+))?$/);
    if (endMatch && nsStack.length > 0) {
      if (!endMatch[1] || endMatch[1] === nsStack[nsStack.length - 1]) {
        nsStack.pop();
      } else {
        const idx = nsStack.lastIndexOf(endMatch[1]);
        if (idx >= 0) nsStack.splice(idx);
      }
      continue;
    }
    // Only public top-level theorem/lemma declarations (skip `private theorem`)
    const thMatch = rawLine.match(/^\s*(?:theorem|lemma)\s+([A-Za-z0-9_'.]+)/);
    if (thMatch) {
      const name = thMatch[1];
      const fqn = nsStack.length > 0 ? `${nsStack.join('.')}.${name}` : name;
      theorems.push({ name, fqn });
    }
  }
  return theorems;
}

function inspectKernelAxioms(pkgDir, rootModule, fqns) {
  const scriptLines = [`import ${rootModule}`, ...fqns.map((f) => `#print axioms ${f}`)];
  const started = Date.now();
  const res = spawnSync(LAKE_BIN, ['env', 'lean', '--stdin'], {
    cwd: pkgDir,
    env: ENV,
    input: scriptLines.join('\n') + '\n',
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - started;

  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `Axiom audit failed for ${rootModule} (exit ${res.status}):\n${res.stderr || res.stdout}`
    );
  }

  const { perTheorem, allAxioms } = parseAxiomOutput(res.stdout);
  const unmatched = [];
  assertStandardAxioms(allAxioms, rootModule);

  return {
    axioms: [...allAxioms].sort(),
    checkedCount: Object.keys(perTheorem).length,
    unmatched,
    elapsedMs,
  };
}

function verifyPackage(manifest) {
  const pkgDir = resolve(ROOT, manifest.repository.path);
  const leanFiles = walkLean(pkgDir);
  if (leanFiles.length === 0) {
    throw new Error(`No .lean files found for ${manifest.slug} in ${pkgDir}`);
  }

  const fileRecords = [];
  const allTheorems = [];

  for (const absFile of leanFiles) {
    const raw = readLf(absFile);
    const src = raw.toString('utf8');
    const clean = stripLeanComments(src);

    if (/\bsorry\b/.test(clean)) {
      throw new Error(`FORBIDDEN 'sorry' found in ${absFile}`);
    }
    if (/^\s*(?:private\s+|protected\s+)?axiom\b/m.test(clean)) {
      throw new Error(`FORBIDDEN custom 'axiom' found in ${absFile}`);
    }

    const ths = extractTheoremsWithNamespaces(src);
    const rel = relative(pkgDir, absFile).replace(/\\/g, '/');
    fileRecords.push({
      path: rel,
      bytes: raw.length,
      sha256: sha256(raw),
      theorems: ths.map((t) => t.fqn),
    });
    for (const t of ths) {
      allTheorems.push({ ...t, file: rel });
    }
  }

  // Include lean-toolchain and lakefile in tree digest for exact reproducibility
  const metaFiles = ['lean-toolchain', 'lakefile.toml', 'lakefile.lean']
    .map((f) => join(pkgDir, f))
    .filter((p) => existsSync(p));

  const digestInputs = [
    ...fileRecords.map((f) => `${f.path}:${f.sha256}`),
    ...metaFiles.map((p) => `${relative(pkgDir, p).replace(/\\/g, '/')}:${sha256(readLf(p))}`),
  ].sort();
  const sourceSha256 = sha256(digestInputs.join('\n'));

  // Run real `lake build`
  const buildStart = Date.now();
  const buildRes = spawnSync(LAKE_BIN, ['build'], {
    cwd: pkgDir,
    env: ENV,
    encoding: 'utf8',
  });
  const buildElapsedMs = Date.now() - buildStart;
  if (buildRes.error) throw buildRes.error;
  if (buildRes.status !== 0) {
    throw new Error(`lake build failed for ${manifest.slug}:\n${buildRes.stderr || buildRes.stdout}`);
  }

  // Run real `#print axioms` audit across every public theorem in this package
  const axiomAudit = inspectKernelAxioms(
    pkgDir,
    manifest.lean.rootModule,
    allTheorems.map((t) => t.fqn)
  );

  if (axiomAudit.checkedCount !== allTheorems.length) {
    throw new Error(
      `Axiom audit mismatch for ${manifest.slug}: extracted ${allTheorems.length} theorems, kernel checked ${axiomAudit.checkedCount}; unmatched: ${JSON.stringify(axiomAudit.unmatched)}`
    );
  }

  const toolchainOnDisk = existsSync(join(pkgDir, 'lean-toolchain'))
    ? readFileSync(join(pkgDir, 'lean-toolchain'), 'utf8').trim()
    : manifest.lean.toolchain;

  return {
    ...manifest,
    lean: {
      ...manifest.lean,
      toolchain: toolchainOnDisk,
    },
    verification: {
      status: 'verified',
      verifiedAt: new Date().toISOString(),
      toolchain: toolchainOnDisk,
      lakeBuildExitCode: 0,
      lakeBuildMs: buildElapsedMs,
      axiomAuditMs: axiomAudit.elapsedMs,
      leanFileCount: fileRecords.length,
      theoremCount: allTheorems.length,
      checkedTheoremCount: axiomAudit.checkedCount,
      sorryCount: 0,
      customAxiomCount: 0,
      axioms: axiomAudit.axioms,
      sourceSha256,
      files: fileRecords,
      reproduceCmd: `cd ${manifest.repository.path} && lake clean && lake build`,
    },
  };
}

/** Programs index: every valid attestation in registry/programs, paired with its CI record when that record is valid and made from the same input. */
export function buildProgramsIndex(root = ROOT) {
  const { ids, errors } = validateDataDir(root);
  if (errors.length) throw new Error(`registry/programs failed validation:\n${errors.join('\n')}`);
  const reader = boundedReader(root);
  const records = new Set(reader.list('records'));
  const entries = [...ids].sort().map((id) =>
    programEntry(reader.json(`${id}.json`), records.has(`${id}.json`) ? reader.json(`records/${id}.json`) : null)
  );
  return { apiVersion: 'v1', submittedPrograms: entries.length, attestedPrograms: entries.filter((e) => e.record).length, entries };
}

// Fields that change on every run; --check ignores them.
const VOLATILE = new Set(['generatedAt', 'verifiedAt', 'lakeBuildMs', 'axiomAuditMs']);
const stable = (value) => JSON.stringify(value, (k, v) => (VOLATILE.has(k) ? undefined : v));

function buildRegistry() {
  const manifestFiles = readdirSync(MANIFESTS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const coreTools = [];
  for (const file of manifestFiles) {
    const manifest = JSON.parse(readFileSync(join(MANIFESTS_DIR, file), 'utf8'));
    const entry = verifyPackage(manifest);
    coreTools.push(entry);
    console.log(
      `VERIFIED [core] ${entry.slug}@${entry.version} | ${entry.verification.theoremCount} theorems | 0 sorry | axioms=[${entry.verification.axioms.join(', ')}] | sha256=${entry.verification.sourceSha256.slice(0, 16)}...`
    );
  }

  const ecosystemPath = join(ROOT, 'registry', 'ecosystem.json');
  const ecosystemTools = existsSync(ecosystemPath) ? JSON.parse(readFileSync(ecosystemPath, 'utf8')) : [];
  const ecosystemErrors = checkEcosystem(ecosystemTools, coreTools.map((t) => t.slug));
  if (ecosystemErrors.length) throw new Error(`registry/ecosystem.json failed validation:\n${ecosystemErrors.join('\n')}`);
  const tools = [...coreTools, ...ecosystemTools];
  const programs = buildProgramsIndex();

  const totalTheorems = coreTools.reduce((acc, t) => acc + t.verification.theoremCount, 0);
  const totalLeanFiles = coreTools.reduce((acc, t) => acc + t.verification.leanFileCount, 0);
  const registrySha256 = sha256(coreTools.map((t) => `${t.slug}@${t.version}:${t.verification.sourceSha256}`).join('\n'));

  const registry = {
    apiVersion: 'v1',
    name: 'Lean Directory',
    origin: 'https://lean.directory',
    tagline: 'Every Lean tool for Solana, one API.',
    altTagline: 'The permissionless API for Lean on Solana.',
    generatedAt: new Date().toISOString(),
    toolchain: 'leanprover/lean4:v4.36.0',
    registrySha256,
    stats: {
      totalTools: tools.length,
      coreTools: coreTools.length,
      ecosystemTools: ecosystemTools.length,
      communityTools: tools.filter((t) => t.tier === 'community').length,
      totalLeanFiles,
      totalTheorems,
      totalSorrys: 0,
      totalCustomAxioms: 0,
      attestedPrograms: programs.attestedPrograms,
    },
    endpoints: {
      index: '/v1',
      tools: '/v1/tools',
      toolDetail: '/v1/tools/:slug',
      toolVerify: '/v1/tools/:slug/verify',
      toolDiff: '/v1/diff/:slug?from=<ver>&to=<ver>',
      initScaffold: `/v1/init?template=${VALID_TEMPLATES.join('|')}`,
      schema: '/v1/schema',
      mint: '/v1/mint/:address',
      programs: '/v1/programs',
      programDetail: '/v1/programs/:programId',
      programBadge: '/v1/programs/:programId/badge.svg',
      firewall: 'POST /v1/firewall/check',
      mcp: 'POST /mcp',
      status: '/v1/status',
    },
    tools,
  };
  return { registry, programs };
}

const mjsHead = (name) => `// Auto-generated by scripts/build-registry.mjs. Do not hand-edit.\nexport const ${name} = `;

/** Output files (JSON and the .mjs the Worker and CLI import) that are missing or differ from `value`, ignoring volatile timings. */
export function staleOutputs(outputs) {
  const parsed = (file, name) => {
    if (!existsSync(file)) return null;
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    try {
      if (!name) return JSON.parse(text);
      const head = mjsHead(name);
      return text.startsWith(head) && text.endsWith(';\n') ? JSON.parse(text.slice(head.length, -2)) : null;
    } catch {
      return null;
    }
  };
  return outputs.flatMap(([json, mjs, name, value]) =>
    [[json, null], [mjs, name]].filter(([file, n]) => {
      const got = parsed(file, n);
      return got === null || stable(got) !== stable(value);
    }).map(([file]) => file));
}

function main() {
  const check = process.argv.includes('--check');
  const { registry, programs } = buildRegistry();
  const outputs = [
    [OUT_JSON, OUT_MJS, 'REGISTRY', registry],
    [PROGRAMS_JSON, PROGRAMS_MJS, 'PROGRAMS_INDEX', programs],
  ];

  if (check) {
    const stale = staleOutputs(outputs);
    if (stale.length) {
      console.error(`STALE: ${stale.map((f) => relative(ROOT, f)).join(', ')} differ from a fresh build. Run npm run build:registry and commit the result.`);
      process.exit(1);
    }
    console.log('\nREGISTRY CHECK PASSED: committed index.json, index.mjs, programs.index.json and programs.index.mjs match a fresh build.');
    return;
  }

  for (const [json, mjs, name, value] of outputs) {
    writeFileSync(json, JSON.stringify(value, null, 2) + '\n', 'utf8');
    writeFileSync(mjs, `${mjsHead(name)}${JSON.stringify(value, null, 2)};\n`, 'utf8');
  }
  const s = registry.stats;
  console.log(
    `\nREGISTRY BUILT: ${s.coreTools} core (kernel-audited) + ${s.ecosystemTools} ecosystem (GitHub-indexed) = ${s.totalTools} tools | ${s.totalLeanFiles} Lean files, ${s.totalTheorems} kernel-audited theorems, 0 sorrys, 0 custom axioms | ${programs.attestedPrograms} CI-attested programs.\nTree digest: ${registry.registrySha256}`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
