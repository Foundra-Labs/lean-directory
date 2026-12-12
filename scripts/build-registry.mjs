import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boundedReader, validateDataDir } from '../registry/program-ci.mjs';
import { programEntry } from '../registry/program-schema.mjs';
import { checkEcosystem } from '../registry/ecosystem-check.mjs';
import { VALID_TEMPLATES } from '../registry/templates.mjs';
import { audit, AUDIT_POLICY, subjectError, toolchainError, TRUSTED_DEPS } from './audit-listing.mjs';
import { hygieneOf, scanTree, walkLean } from './hygiene.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MANIFESTS_DIR = join(ROOT, 'registry', 'manifests');
const OUT_JSON = join(ROOT, 'registry', 'index.json');
const OUT_MJS = join(ROOT, 'registry', 'index.mjs');
const PROGRAMS_JSON = join(ROOT, 'registry', 'programs.index.json');
const PROGRAMS_MJS = join(ROOT, 'registry', 'programs.index.mjs');
const POLICY_MD = join(ROOT, 'registry', 'fund-policy.md');
const POLICY_MJS = join(ROOT, 'registry', 'fund-policy.mjs');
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

// sorry and its equivalents: admit, native_decide (trusts the compiler), and skipping the kernel check, which
// #print axioms cannot see. Matched on comment-stripped source.
export const FORBIDDEN_TOKEN = /\b(sorry|admit|native_decide|debug\.skipKernelTC)\b/;

// A public theorem or lemma, attributes and modifiers included (`@[simp] protected theorem`). `private` ones are
// skipped: #print axioms cannot name them from another file; leanchecker and FORBIDDEN_TOKEN still cover them.
export const THEOREM_DECL = /^\s*(?:@\[[^\]]*\]\s*)?(?:(?:protected|noncomputable|nonrec)\s+)*(?:theorem|lemma)\s+([A-Za-z0-9_'.]+)/;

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
    const thMatch = rawLine.match(THEOREM_DECL);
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

export function verifyPackage(manifest) {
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

    const forbidden = clean.match(FORBIDDEN_TOKEN);
    if (forbidden) {
      throw new Error(`FORBIDDEN '${forbidden[1]}' found in ${absFile}`);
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

  // The declaration policy listings get (audit-listing.mjs): every declaration's axioms, all [init] code refused,
  // then leanchecker replays each module, since #print axioms trusts what the elaborator added
  // (debug.skipKernelTC fools it). The source scan above stays as a second check, not as the declaration inventory.
  // It imports with initializers off, so it runs before the plain import below, which would run them.
  const decl = audit(pkgDir);
  if (!decl.replay.ok) throw new Error(`Kernel replay (leanchecker) failed for ${manifest.slug} on ${decl.replay.failedModule} (exit ${decl.replay.exitCode}):\n${decl.replay.log}`);
  if (!decl.ok) {
    const why = [...decl.bad.map((b) => `${b.theorem} uses ${b.axiom}`), ...decl.init.map((d) => `${d} is [init] code`), ...decl.dup.map((d) => `${d} is in two folders`), ...decl.unresolved.map((d) => `${d} is not from this build`), ...decl.odd.map((d) => `module ${JSON.stringify(d)} has an odd name`), ...decl.malformed.map((d) => `audit output did not parse: ${JSON.stringify(d.slice(0, 200))}`)];
    throw new Error(`Declaration audit failed for ${manifest.slug}:\n${why.join('\n')}`);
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
      auditPolicy: AUDIT_POLICY,
      sorryCount: 0,
      customAxiomCount: 0,
      axioms: axiomAudit.axioms,
      sourceSha256,
      files: fileRecords,
      reproduceCmd: `cd ${manifest.repository.path} && lake clean && lake build`,
    },
    // the census comes from the declaration audit above, the rest from this source tree
    hygiene: hygieneOf(scanTree(pkgDir, null, null), decl.census),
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

/**
 * A kernel-check receipt's shape, or null when it is sound. run is null (checked locally, no public CI run)
 * or a lean-directory Actions run URL; when the receipt names a runId, the URL must end with it. A record made
 * under an audit policy (2 on) also names the ref it checked, the digest of the checked .olean files and the
 * trusted packages with their revs, and must be for `listing`'s repository and folder. CI checks that such a
 * record matches its run (audit-listing.mjs verify-receipts); this check is offline.
 */
export function kernelCheckError(kc, listing) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(kc.commit) || !Number.isInteger(kc.theorems) || typeof kc.ok !== 'boolean') return 'needs a full commit, theorems and ok';
  if (kc.policy !== undefined) {
    if (!Number.isInteger(kc.policy) || kc.policy < 2 || kc.policy > AUDIT_POLICY) return `policy must be 2 to ${AUDIT_POLICY}`;
    if (!/^[0-9a-f]{64}$/.test(kc.digest ?? '')) return 'needs the digest of the checked artifacts';
    if (!Array.isArray(kc.exempt) || !kc.exempt.every((e) => Object.hasOwn(TRUSTED_DEPS, e?.name) && Object.hasOwn(TRUSTED_DEPS[e.name].pins, e.rev ?? ''))) return 'exempt must list allowlisted packages at pinned revs';
    if (toolchainError(kc.toolchain)) return `needs the toolchain it checked with: ${toolchainError(kc.toolchain)}`;
    if (typeof kc.ref !== 'string') return 'needs the ref it checked';
    const wrong = listing ? subjectError(kc, listing) : 'needs its listing';
    if (wrong) return wrong;
  }
  if (kc.run === null) return null;
  const m = typeof kc.run === 'string' && kc.run.match(/^https:\/\/github\.com\/kaylum54\/lean-directory\/actions\/runs\/(\d+)$/);
  if (!m) return 'run must be null or https://github.com/kaylum54/lean-directory/actions/runs/<id>';
  if (kc.runId !== undefined && String(kc.runId) !== m[1]) return `run ${m[1]} does not match runId ${kc.runId}`;
  return null;
}

/** What the site shows next to a record: reaudit reasons (an older audit policy, or a version the listing has moved
 *  off) and assertion 'maintainer' for a record with no CI run. */
export function kernelCheckFlags(kc, listing) {
  const reaudit = [];
  if ((kc.policy ?? 1) < AUDIT_POLICY) reaudit.push(`audit policy ${kc.policy ?? 1}, current ${AUDIT_POLICY}`);
  if (kc.ref !== undefined && kc.ref !== listing.version && kc.commit !== listing.version) reaudit.push(`checked ${kc.ref}, listing is at ${listing.version}`);
  return { ...(reaudit.length ? { reaudit } : {}), ...(kc.run === null ? { assertion: 'maintainer' } : {}) };
}

// Fields that change on every run; --check ignores them.
const VOLATILE = new Set(['generatedAt', 'verifiedAt', 'lakeBuildMs', 'axiomAuditMs']);
const stable = (value) => JSON.stringify(value, (k, v) => (VOLATILE.has(k) ? undefined : v));
// registrySha256 also leaves out the ecosystem refresh timestamps, so a refresh that moves only "when" keeps the digest.
const TIMESTAMPS = new Set([...VOLATILE, 'pushedAt', 'indexedAt', 'checkedAt']);
/** The registry digest: core tools by slug, version and source hash, then every ecosystem listing through hashable(). */
export const registryDigest = (tools) => sha256([
  ...tools.filter((t) => t.tier === 'core').map((t) => `${t.slug}@${t.version}:${t.verification.sourceSha256}`),
  ...tools.filter((t) => t.tier === 'ecosystem').map((t) => hashable(t)),
].join('\n'));
export const hashable = (value) => JSON.stringify(value, (k, v) => (TIMESTAMPS.has(k) ? undefined : v));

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
  // Our own kernel check of a listing (verify-listing CI receipt): attached so /v1/tools/:id and the site can show it.
  const kcPath = join(ROOT, 'registry', 'kernel-checks.json');
  const kernelChecks = existsSync(kcPath) ? JSON.parse(readFileSync(kcPath, 'utf8')) : {};
  for (const [slug, kc] of Object.entries(kernelChecks)) {
    const listing = ecosystemTools.find((t) => t.slug === slug);
    if (!listing) throw new Error(`registry/kernel-checks.json: "${slug}" is not an ecosystem listing`);
    const bad = kernelCheckError(kc, listing);
    if (bad) throw new Error(`registry/kernel-checks.json: "${slug}" ${bad}`);
  }
  for (const t of ecosystemTools) if (kernelChecks[t.slug]) t.kernelCheck = { ...kernelChecks[t.slug], ...kernelCheckFlags(kernelChecks[t.slug], t) };
  // Source scans of kernel-checked listings (scripts/hygiene.mjs), each at the commit its kernel check names.
  const hyPath = join(ROOT, 'registry', 'hygiene.json');
  const hygiene = existsSync(hyPath) ? JSON.parse(readFileSync(hyPath, 'utf8')) : {};
  for (const [slug, h] of Object.entries(hygiene)) {
    if (h.commit !== kernelChecks[slug]?.commit) throw new Error(`registry/hygiene.json: "${slug}" scanned ${h.commit}, its kernel check is of ${kernelChecks[slug]?.commit ?? 'nothing'}: run node scripts/hygiene.mjs again`);
    ecosystemTools.find((t) => t.slug === slug).hygiene = hygieneOf(h, kernelChecks[slug].census);
  }
  const tools = [...coreTools, ...ecosystemTools];
  const programs = buildProgramsIndex();

  const totalTheorems = coreTools.reduce((acc, t) => acc + t.verification.theoremCount, 0);
  const totalLeanFiles = coreTools.reduce((acc, t) => acc + t.verification.leanFileCount, 0);
  // Ecosystem listings and their kernel-check receipts are hashed too, so any change to the served tool set moves the digest.
  const registrySha256 = registryDigest(tools);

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
      verifyProgram: '/v1/verify/:programId?cluster=mainnet-beta|devnet',
      statements: '/v1/statements',
      firewall: 'POST /v1/firewall/check',
      bounties: '/v1/bounties',
      bountyDetail: '/v1/bounties/:id',
      bountiesMd: '/bounties.md',
      bountyBrief: '/bounties/:id.md',
      fund: '/v1/fund',
      fundPolicy: '/fund-policy.md',
      proof: '/v1/proof',
      betaApply: 'POST /v1/beta/apply',
      llms: '/llms.txt',
      mcp: 'POST /mcp',
      status: '/v1/status',
    },
    tools,
  };
  return { registry, programs };
}

const mjsHead = (name) => `// Auto-generated by scripts/build-registry.mjs. Do not hand-edit.\nexport const ${name} = `;
// /fund renders the policy from this module; the Worker cannot read files.
export const policyMjs = () => `${mjsHead('FUND_POLICY')}${JSON.stringify(readFileSync(POLICY_MD, 'utf8').replace(/\r\n/g, '\n'))};\n`;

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
    if (!existsSync(POLICY_MJS) || readFileSync(POLICY_MJS, 'utf8').replace(/\r\n/g, '\n') !== policyMjs()) stale.push(POLICY_MJS);
    if (stale.length) {
      console.error(`STALE: ${stale.map((f) => relative(ROOT, f)).join(', ')} differ from a fresh build. Run npm run build:registry and commit the result.`);
      process.exit(1);
    }
    console.log('\nREGISTRY CHECK PASSED: committed index.json, index.mjs, programs.index.json, programs.index.mjs and fund-policy.mjs match a fresh build.');
    return;
  }

  for (const [json, mjs, name, value] of outputs) {
    writeFileSync(json, JSON.stringify(value, null, 2) + '\n', 'utf8');
    writeFileSync(mjs, `${mjsHead(name)}${JSON.stringify(value, null, 2)};\n`, 'utf8');
  }
  writeFileSync(POLICY_MJS, policyMjs(), 'utf8');
  const s = registry.stats;
  console.log(
    `\nREGISTRY BUILT: ${s.coreTools} core (kernel-audited) + ${s.ecosystemTools} ecosystem (GitHub-indexed) = ${s.totalTools} tools | ${s.totalLeanFiles} Lean files, ${s.totalTheorems} kernel-audited theorems, 0 sorrys, 0 custom axioms | ${programs.attestedPrograms} CI-attested programs.\nTree digest: ${registry.registrySha256}`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
