// Kernel audit of a built Lean repository: every theorem in the modules `lake build` produced must rest on
// propext, Quot.sound and Classical.choice only (no sorryAx, no custom axiom, no native_decide).
// Usage: node scripts/audit-listing.mjs <builtRepoDir> [--out receipt.json]   |   ... target [base.json head.json]
// The repo must already be built. This writes one .lean file to a temp dir and runs the toolchain's lean on it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ALLOWED = ['propext', 'Quot.sound', 'Classical.choice'];

const ident = (part) => (/^[A-Za-z_][A-Za-z0-9_']*$/.test(part) ? part : `«${part}»`);

/** Module names for every .olean under <repo>/.lake/build/lib/lean (what this package built, not its deps). */
export function builtModules(repo) {
  const base = join(repo, '.lake', 'build', 'lib', 'lean');
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.olean')) out.push(relative(base, p).replace(/\\/g, '/').replace(/\.olean$/, '').split('/').map(ident).join('.'));
    }
  };
  walk(base);
  return out;
}

export function auditSource(mods, counted = mods) {
  return [
    'import Lean',
    ...mods.map((m) => `import ${m}`),
    'open Lean Elab Command',
    `def ldAllowed : List Name := [${ALLOWED.map((a) => `\`\`${a}`).join(', ')}]`,
    `def ldMods : List Name := [${counted.map((m) => `\`${m}`).join(', ')}]`,
    'run_cmd liftTermElabM do',
    '  let env ← getEnv',
    '  let mut n := 0',
    '  let mut pub := 0',
    '  for (name, ci) in env.constants.map₁.toList do',
    '    unless ci matches .thmInfo _ do continue',
    '    let some idx := env.getModuleIdxFor? name | continue',
    '    unless ldMods.contains (env.header.moduleNames[idx.toNat]!) do continue',
    '    n := n + 1',
    '    unless name.isInternal do pub := pub + 1',
    '    for a in (← collectAxioms name) do',
    '      unless ldAllowed.contains a do logInfo m!"LDBAD {name} {a}"',
    '  logInfo m!"LDAUDIT theorems={n} named={pub}"',
    '',
  ].join('\n');
}

export function parseAudit(text) {
  const m = text.match(/LDAUDIT theorems=(\d+) named=(\d+)/);
  const bad = [...text.matchAll(/LDBAD (\S+) (\S+)/g)].map((x) => ({ theorem: x[1], axiom: x[2] }));
  return m ? { theorems: Number(m[1]), named: Number(m[2]), bad } : null;
}

/** Olean folders: this package's build plus each dependency's, so `lean` can import without running the lakefile. */
export function leanPath(repo) {
  const dirs = [join(repo, '.lake', 'build', 'lib', 'lean')];
  const pk = join(repo, '.lake', 'packages');
  if (existsSync(pk)) for (const d of readdirSync(pk).sort()) dirs.push(join(pk, d, '.lake', 'build', 'lib', 'lean'));
  return dirs.filter((d) => existsSync(d)).join(delimiter);
}

// Runs the toolchain's own `lean` on the built .olean files: no lakefile and none of the repo's code runs here.
// shortcut: .olean files are trusted as Lean wrote them; a hand-forged .olean needs lean4checker to catch, add it when listings carry a "built" badge.
export function audit(repo) {
  const mods = builtModules(repo);
  if (!mods.length) throw new Error(`no built modules under ${repo}/.lake/build/lib/lean: run lake build first`);
  const dir = mkdtempSync(join(tmpdir(), 'ld-audit-'));
  const lean = process.platform === 'win32' ? join(homedir(), '.elan', 'bin', 'lean.exe') : 'lean';
  const run = (imports, counted) => {
    const file = join(dir, 'Audit.lean');
    writeFileSync(file, auditSource(imports, counted));
    const r = spawnSync(lean, [file], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LEAN_PATH: leanPath(repo) } });
    const out = `${r.stdout}\n${r.stderr}`;
    return { result: parseAudit(out), out, status: r.status };
  };
  const all = run(mods, mods);
  if (all.result) return { modules: mods.length, ...all.result, ok: all.result.bad.length === 0 };
  // Modules that can't be imported together (two executables each defining `main`): audit one at a time,
  // each counting only its own theorems, so nothing is counted twice.
  const sum = { theorems: 0, named: 0, bad: [] };
  for (const m of mods) {
    const one = run([m], [m]);
    if (!one.result) throw new Error(`audit of ${m} did not finish (exit ${one.status}):\n${one.out.slice(-4000)}`);
    sum.theorems += one.result.theorems; sum.named += one.result.named; sum.bad.push(...one.result.bad);
  }
  return { modules: mods.length, ...sum, ok: sum.bad.length === 0, perModule: true };
}

const SAFE = { repo: /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, ref: /^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/, subdir: /^([A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*)?$/ };

/** The one entry a pull request adds or changes, as { slug, repo, ref, subdir }. Throws unless exactly one. */
export function listingTarget(base, head) {
  const before = new Map(base.map((e) => [e.slug, JSON.stringify(e)]));
  const changed = head.filter((e) => before.get(e.slug) !== JSON.stringify(e));
  if (changed.length !== 1) throw new Error(`expected one new or changed listing, found ${changed.length}: one tool per pull request`);
  const e = changed[0];
  const t = { slug: e.slug, repo: `${e.repository.owner}/${e.repository.repo}`, ref: e.version, subdir: e.install?.lakeRequire?.match(/^subDir = "([^"]*)"/m)?.[1] ?? '' };
  return checkTarget(t);
}

export function checkTarget(t) {
  for (const k of ['repo', 'ref', 'subdir']) if (!SAFE[k].test(t[k] ?? '') || (t[k] ?? '').includes('..')) throw new Error(`unsafe ${k}: ${JSON.stringify(t[k])}`);
  return t;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'target') {
    // CI: prints GITHUB_OUTPUT lines for the entry to build. Dispatch passes REPO/REF/SUBDIR; a PR passes two files.
    const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
    const t = process.argv[3] ? listingTarget(read(process.argv[3]), read(process.argv[4])) : checkTarget({ slug: 'manual', repo: process.env.REPO, ref: process.env.REF, subdir: process.env.SUBDIR ?? '' });
    for (const [k, v] of Object.entries(t)) console.log(`${k}=${v}`);
  } else {
    const repo = resolve(process.argv[2] ?? '.');
    const outAt = process.argv.indexOf('--out');
    const res = audit(repo);
    const toolchain = existsSync(join(repo, 'lean-toolchain')) ? readFileSync(join(repo, 'lean-toolchain'), 'utf8').trim() : null;
    const receipt = { toolchain, ...res, allowed: ALLOWED, checkedAt: new Date().toISOString() };
    if (outAt > 0) writeFileSync(process.argv[outAt + 1], JSON.stringify(receipt, null, 2) + '\n');
    console.log(`${res.ok ? 'PASS' : 'FAIL'}: ${res.theorems} theorems (${res.named} named) in ${res.modules} modules, ${res.bad.length} on non-standard axioms`);
    for (const b of res.bad.slice(0, 50)) console.log(`  ${b.theorem} uses ${b.axiom}`);
    process.exitCode = res.ok ? 0 : 1;
  }
}
