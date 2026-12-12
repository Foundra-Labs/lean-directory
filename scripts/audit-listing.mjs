// Kernel audit of a built Lean repository: every declaration in every module the listing imports (theorems, defs,
// opaques, axioms, private ones; dependencies included) must rest on propext, Quot.sound and Classical.choice only
// (no sorryAx, no custom axiom, no native_decide); only the listing's own theorems are counted. The Lean toolchain and
// TRUSTED_DEPS packages whose rev and .olean digest match a pin are exempt and named in the result.
// Then the toolchain's leanchecker replays every module of the listing and of every untrusted package, so a proof that
// skipped the kernel (set_option debug.skipKernelTC) fails even though its axioms look clean. All [init] code is refused.
// Every name in the program's output is hex-encoded, every marker is counted in the closing LDAUDIT line, and a marker
// that does not parse or a count that does not match fails the audit.
// Usage: node scripts/audit-listing.mjs <builtRepoDir> [--out receipt.json]   |   ... target [base.json head.json]
// The repo must already be built. This feeds one .lean source to the toolchain's lean on stdin, then runs leanchecker.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { kernelReplay } from '../packages/prove/src/check-stage.mjs';

export const ALLOWED = ['propext', 'Quot.sound', 'Classical.choice'];

// The declaration policy's version, shared by listings and core libraries. Bump it when the checks change: records
// made under an older version are flagged for re-audit. 1 was the audit before 9 Dec 2026; 2 audits the whole import
// closure without running initializers; 3 (11 Dec 2026) hex-encodes names and counts markers, replays every module of
// untrusted packages, refuses all [init] code and trusts a package only by a pinned .olean digest.
// 4 (11 Dec 2026) refuses a checked module that declares an allowed axiom's name itself, and toolchains older than
// MIN_TOOLCHAIN.
export const AUDIT_POLICY = 4;

// The oldest Lean release the audit accepts. The listing picks the lean and leanchecker that check it, so an old release
// with a kernel bug fixed since must not be one. 4.29.1 is the oldest any listing pins (registry/ecosystem.json, 11 Dec
// 2026); raise it when a kernel soundness fix ships.
export const MIN_TOOLCHAIN = [4, 29, 1];

/** Why a toolchain is refused, or null: it must be a leanprover/lean4:vX.Y.Z release (or -rcN, which sorts before
 *  X.Y.Z) no older than MIN_TOOLCHAIN. verify-listing.yml, receipts, records and bounties all go through this. */
export function toolchainError(tc) {
  const m = String(tc ?? '').match(/^leanprover\/lean4:v(\d+)\.(\d+)\.(\d+)(-rc\d+)?$/);
  if (!m) return `toolchain must be a leanprover/lean4:vX.Y.Z release, got ${JSON.stringify(tc ?? null)}`;
  const d = m.slice(1, 4).map((x, i) => Number(x) - MIN_TOOLCHAIN[i]).find((x) => x !== 0) ?? (m[4] ? -1 : 0);
  return d < 0 ? `toolchain ${tc} is older than leanprover/lean4:v${MIN_TOOLCHAIN.join('.')}, the oldest the audit accepts` : null;
}

// Packages trusted as built, so not replayed: { name: { url, pins: { '<40-hex rev>': '<oleanDigest of its lib folder>' } } }.
// The .olean files come from the build job, where the listing's lakefile ran, so a manifest rev proves nothing about
// them: a package is trusted only when its manifest names this url and a pinned rev AND its files hash to that rev's
// digest, taken from a build of that rev alone. Empty until such digests are recorded: every package is replayed.
export const TRUSTED_DEPS = {};

// A module name the program, leanchecker and the receipt all read the same way. Anything else is refused.
const PLAIN = /^[A-Za-z_][A-Za-z0-9_']*(\.[A-Za-z_][A-Za-z0-9_']*)*$/;

/** Every .olean under `base`: { module, path }, module from the path ('' parts and odd names fail PLAIN later). */
export function oleanModules(base) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.olean')) out.push({ module: relative(base, p).replace(/\\/g, '/').replace(/\.olean$/, '').split('/').join('.'), path: p });
    }
  };
  walk(base);
  return out;
}

/** Module names for every .olean under <repo>/.lake/build/lib/lean (what this package built, not its deps). */
export const builtModules = (repo) => oleanModules(join(repo, '.lake', 'build', 'lib', 'lean')).map((x) => x.module);

/** sha256 over every file under `dir`, by relative path, for TRUSTED_DEPS pins. */
export function oleanDigest(dir) {
  const lines = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else lines.push(`${relative(dir, p).replace(/\\/g, '/')} ${sha256(readFileSync(p))}`);
    }
  };
  walk(dir);
  return sha256(lines.join('\n'));
}

const NONCE = /^[0-9a-f]{32}$/;

/** The audit's Lean program, run with `lean --stdin --run`. It imports only Lean itself; the listing's modules load
 *  inside main through importModules (loadExts := false), which runs no [init] code and loads no extension state, the
 *  oleans' own precomputed axiom tables included. `roots` are the olean folders, searched after the toolchain's own.
 *  Every marker line carries `nonce`, which only this process knows, and prints names and paths hex-encoded (UTF-8),
 *  so no name can split or hide a line; LDAUDIT closes the run with the count of every other marker. */
export function auditSource(nonce, mods, counted = mods, roots = [], untrusted = roots) {
  if (!NONCE.test(nonce)) throw new Error('auditSource needs a 32-hex nonce');
  for (const m of [...mods, ...counted]) if (!PLAIN.test(m)) throw new Error(`auditSource: module name ${JSON.stringify(m)} is not plain`);
  return [
    'import Lean',
    'open Lean',
    `def ldAllowed : List Name := [${ALLOWED.map((a) => `\`\`${a}`).join(', ')}]`,
    'def ldHex (s : String) : String := s.toUTF8.foldl (fun acc b => acc ++ hexDigitRepr (b.toNat / 16) ++ hexDigitRepr (b.toNat % 16)) ""',
    'def ldN (n : Name) : String := ldHex n.toString',
    `def ldMods : List Name := [${counted.map((m) => `\`${m}`).join(', ')}]`,
    `def ldImports : Array Import := #[${mods.map((m) => `{ module := \`${m} }`).join(', ')}]`,
    `def ldRoots : List System.FilePath := [${roots.map((r) => JSON.stringify(r)).join(', ')}]`,
    `def ldUntrusted : List System.FilePath := [${untrusted.map((r) => JSON.stringify(r)).join(', ')}]`,
    // The axioms under a constant, from the declarations' own types and values, with one cache for the whole run.
    'partial def ldAxioms (env : Environment) (c : Name) : StateM (NameMap NameSet) NameSet := do',
    '  if let some s := (← get).find? c then return s',
    '  modify (·.insert c {})',
    '  let some ci := env.find? c | return {}',
    '  let mut s : NameSet := if ci matches .axiomInfo _ then ({} : NameSet).insert c else {}',
    '  let mut used := ci.type.getUsedConstants ++ ((ci.value? (allowOpaque := true)).map (·.getUsedConstants)).getD #[]',
    '  if let .inductInfo v := ci then used := used ++ v.ctors.toArray',
    '  for d in used do',
    '    for a in ← ldAxioms env d do s := s.insert a',
    '  modify (·.insert c s)',
    '  return s',
    // A named theorem's axioms as one census token: hex names joined by ",", sorted later, "-" for none.
    'def ldJoin (s : NameSet) : String := match s.toList.map ldN with | [] => "-" | l => ",".intercalate l',
    'def main : IO UInt32 := do',
    '  if ← isInitializerExecutionEnabled then throw <| IO.userError "initializer execution is on: refusing to import"',
    '  searchPathRef.set ((← findSysroot) / "lib" / "lean" :: ldRoots)',
    '  let env ← importModules ldImports {} (loadExts := false)',
    '  let sp ← searchPathRef.get',
    '  let mut cache : NameMap NameSet := {}',
    '  let mut n : Nat := 0',
    '  let mut pub : Nat := 0',
    '  let mut nBad : Nat := 0',
    '  let mut nInit : Nat := 0',
    '  let mut nDup : Nat := 0',
    // The whole import closure, each module with the folder it loaded from. A module found in two folders could load
    // from one here and another in leanchecker, so it fails the audit.
    '  for i in [0:env.header.moduleNames.size] do',
    '    let m := env.header.moduleNames[i]!',
    '    let roots ← sp.filterM fun r => (modToFilePath r m "olean").pathExists',
    '    let root := roots.headD ""',
    '    if roots.length != 1 then',
    '      nDup := nDup + 1',
    `      IO.println s!"LDDUP ${nonce} {ldN m}"`,
    '    let checked := ldUntrusted.contains root',
    `    IO.println s!"LDMOD ${nonce} {if checked then 1 else 0} {ldN m} {ldHex root.toString} {ldHex (modToFilePath root m "olean").toString}"`,
    '    unless checked do continue',
    // What runInitAttrs would run on import: regular entries (IR ones too) and builtin ones. All are refused: the
    // compiled code that runs is not the kernel value this program can read (implemented_by, extern, forged IR).
    '    let reg := regularInitAttr.ext.getModuleEntries env i',
    '    for (decl, _) in reg ++ (regularInitAttr.ext.getModuleIREntries env i).filter (!reg.contains ·) ++ builtinInitAttr.ext.getModuleEntries env i ++ builtinInitAttr.ext.getModuleIREntries env i do',
    '      nInit := nInit + 1',
    `      IO.println s!"LDINIT ${nonce} {ldN decl}"`,
    // every declaration (defs, opaques, axioms, private ones), so an unused sorry or custom axiom is still caught
    '    for name in env.header.moduleData[i]!.constNames do',
    // Allowed axioms are matched by name, so only the toolchain may declare them: a checked module that does (a
    // `prelude` file's own `axiom propext : False`) is bad, whatever the declaration is.
    '      if ldAllowed.contains name then',
    '        nBad := nBad + 1',
    `        IO.println s!"LDBAD ${nonce} {ldN name} {ldN name}"`,
    '      let (axs, c) := (ldAxioms env name).run cache',
    '      cache := c',
    '      for a in axs do',
    '        unless ldAllowed.contains a do',
    '          nBad := nBad + 1',
    `          IO.println s!"LDBAD ${nonce} {ldN name} {ldN a}"`,
    '      unless ldMods.contains m do continue',
    '      unless (env.find? name) matches some (.thmInfo _) do continue',
    '      n := n + 1',
    '      if !name.isInternal then',
    '        pub := pub + 1',
    `        IO.println s!"LDAX ${nonce} {ldJoin axs}"`,
    `  IO.println s!"LDAUDIT ${nonce} theorems={n} named={pub} bad={nBad} init={nInit} mods={env.header.moduleNames.size} dup={nDup}"`,
    '  return 0',
    '',
  ].join('\n');
}

/** Named theorems per axiom set, [{ axioms, theorems }], sorted by set. `sets` holds one sorted axiom list per theorem
 *  or is a census to merge (per-module runs). */
export function censusOf(sets) {
  const by = new Map();
  for (const x of sets) {
    const [axioms, n] = Array.isArray(x) ? [x, 1] : [x.axioms, x.theorems];
    by.set(axioms.join(','), { axioms, theorems: (by.get(axioms.join(','))?.theorems ?? 0) + n });
  }
  return [...by.keys()].sort().map((k) => by.get(k));
}

const H = '((?:[0-9a-f]{2})+)';
const hex = (h) => Buffer.from(h, 'hex').toString('utf8');
/** Each marker's line, whole: hex fields only, so a name cannot add, split or hide a marker. */
const MARKERS = {
  LDBAD: [`${H} ${H}`, (x) => ({ theorem: hex(x[1]), axiom: hex(x[2]) })],
  LDINIT: [H, (x) => hex(x[1])],
  LDMOD: [`([01]) ${H} ${H} ${H}`, (x) => ({ module: hex(x[2]), checked: x[1] === '1', root: hex(x[3]), path: hex(x[4]) })],
  LDDUP: [H, (x) => hex(x[1])],
  LDAX: [`(-|${H}(?:,${H.slice(1, -1)})*)`, (x) => (x[1] === '-' ? [] : x[1].split(',').map(hex).sort())],
  LDAUDIT: ['theorems=(\\d+) named=(\\d+) bad=(\\d+) init=(\\d+) mods=(\\d+) dup=(\\d+)', (x) => x.slice(1, 7).map(Number)],
};

/** Reads only the lines that carry `nonce` (an [init] block's forgery without it is ignored). Every such line must
 *  parse whole and LDAUDIT's counts must match the lines read; anything else lands in `malformed`, which fails the
 *  audit. Null without exactly one LDAUDIT line. */
export function parseAudit(text, nonce) {
  if (!NONCE.test(nonce)) throw new Error('parseAudit needs a 32-hex nonce');
  const got = Object.fromEntries(Object.keys(MARKERS).map((k) => [k, []]));
  const malformed = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(nonce)) continue;
    const tag = line.slice(0, line.indexOf(' '));
    const x = Object.hasOwn(MARKERS, tag) && line.match(new RegExp(`^${tag} ${nonce} ${MARKERS[tag][0]}$`));
    if (x) got[tag].push(MARKERS[tag][1](x));
    else malformed.push(line);
  }
  if (got.LDAUDIT.length !== 1) return null;
  const [theorems, named, nBad, nInit, nMods, nDup] = got.LDAUDIT[0];
  const counts = [['LDBAD', nBad], ['LDINIT', nInit], ['LDMOD', nMods], ['LDDUP', nDup], ['LDAX', named]];
  for (const [k, want] of counts) if (got[k].length !== want) malformed.push(`${k}: ${got[k].length} lines, LDAUDIT counts ${want}`);
  return { theorems, named, bad: got.LDBAD, init: got.LDINIT, mods: got.LDMOD, dup: got.LDDUP, census: censusOf(got.LDAX), malformed };
}

const repoUrl = (u) => String(u ?? '').toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');

/** Olean folders, the listing's own build first, then each package's: { name, dir, trusted: { name, rev } | null }. */
export function packageDirs(repo, trustedDeps = TRUSTED_DEPS) {
  const out = [{ name: null, dir: join(repo, '.lake', 'build', 'lib', 'lean'), trusted: null }];
  const manifest = existsSync(join(repo, 'lake-manifest.json')) ? JSON.parse(readFileSync(join(repo, 'lake-manifest.json'), 'utf8')).packages ?? [] : [];
  const pk = join(repo, '.lake', 'packages');
  if (existsSync(pk)) for (const name of readdirSync(pk).sort()) {
    const p = manifest.find((x) => x.name === name);
    // A package required with subDir (Aeneas: backends/lean) builds under <package>/<subDir>/.lake.
    const sub = p?.subDir ?? '';
    if (typeof sub !== 'string' || isAbsolute(sub) || /\\|(^|\/)\.\.(\/|$)|^[A-Za-z]:/.test(sub)) continue;
    const dir = join(pk, name, sub, '.lake', 'build', 'lib', 'lean');
    const t = Object.hasOwn(trustedDeps, name) ? trustedDeps[name] : null;
    const pin = t && p?.type === 'git' && /^[0-9a-f]{40}$/.test(p.rev ?? '') && repoUrl(p.url) === t.url.toLowerCase() && Object.hasOwn(t.pins, p.rev) ? t.pins[p.rev] : null;
    out.push({ name, dir, trusted: pin && existsSync(dir) && oleanDigest(dir) === pin ? { name, rev: p.rev } : null });
  }
  return out.filter((d) => existsSync(d.dir));
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// Runs the toolchain's own `lean` and `leanchecker` on the built .olean files, never the lakefile, and never runs the
// listing's code: the audit program imports with initializers off, and leanchecker replays without loading extensions
// (LeanChecker.lean, finalizeImport with loadExts false). The program's own `import Lean` resolves from the toolchain
// only (no LEAN_PATH), so no listing .olean is loaded into it. `spawn` is spawnSync; tests pass a fake, and an allowlist.
export function audit(repo, spawn = spawnSync, trustedDeps = TRUSTED_DEPS) {
  const all = builtModules(repo);
  if (!all.length) throw new Error(`no built modules under ${repo}/.lake/build/lib/lean: run lake build first`);
  const mods = all.filter((m) => PLAIN.test(m));
  const nonce = randomBytes(16).toString('hex');
  const bin = (tool) => (process.platform === 'win32' ? join(homedir(), '.elan', 'bin', `${tool}.exe`) : tool);
  const pkgs = packageDirs(repo, trustedDeps);
  const dirs = pkgs.map((d) => d.dir);
  const env = { ...process.env };
  delete env.LEAN_PATH;
  const opts = { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...env, LEAN_PATH: dirs.join(delimiter) } };
  const run = (imports, counted) => {
    const r = spawn(bin('lean'), ['--stdin', '--run'], { ...opts, env, input: auditSource(nonce, imports, counted, dirs, pkgs.filter((d) => !d.trusted).map((d) => d.dir)) });
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}${r.signal ? `\nkilled by ${r.signal}` : ''}`;
    // A summary counts only from a run that finished cleanly: no exit code, signal or spawn error (ENOBUFS included).
    const clean = r.status === 0 && !r.signal && !r.error;
    return { result: clean ? parseAudit(out, nonce) : null, out, status: r.status };
  };
  let sum = mods.length ? run(mods, mods).result : null;
  if (!sum) {
    // The combined run failed, e.g. modules that can't be imported together (two executables each defining `main`): audit one at a time,
    // each counting only its own theorems, so nothing is counted twice.
    sum = { theorems: 0, named: 0, bad: [], init: [], mods: [], dup: [], census: [], malformed: [], perModule: true };
    for (const m of mods) {
      const one = run([m], [m]);
      if (!one.result) throw new Error(`audit of ${m} did not finish (exit ${one.status}):\n${one.out.slice(-4000)}`);
      sum.theorems += one.result.theorems; sum.named += one.result.named; sum.census = censusOf([...sum.census, ...one.result.census]);
      // a dependency shared by several modules is reported by each run: keep one of each
      for (const k of ['bad', 'init', 'mods', 'dup', 'malformed']) sum[k] = [...new Map([...sum[k], ...one.result[k]].map((x) => [JSON.stringify(x), x])).values()];
    }
  }
  // The listing's own modules must load from its own build; anything else is a substitution.
  const own = new Set(sum.mods.filter((x) => x.root === dirs[0]).map((x) => x.module));
  const unresolved = mods.filter((m) => !own.has(m));
  // Replayed: every module the closure loaded from an untrusted folder, and every .olean in those folders, imported or not,
  // so a module the closure listing missed is still replayed.
  const untrusted = pkgs.filter((d) => !d.trusted);
  const checked = [...new Map([...sum.mods.filter((x) => x.checked), ...untrusted.flatMap((d) => oleanModules(d.dir).map((x) => ({ ...x, root: d.dir })))].map((x) => [x.module, x])).values()];
  // A name leanchecker or the receipt could read differently (spaces, «», control characters) is refused.
  const odd = [...new Set([...all, ...sum.mods.map((x) => x.module), ...checked.map((x) => x.module)].filter((m) => !PLAIN.test(m)))];
  const roots = new Set(sum.mods.map((x) => x.root));
  // the same module in two untrusted folders: which copy a user's build loads need not be the one replayed
  const seen = untrusted.flatMap((d) => oleanModules(d.dir).map((x) => x.module));
  const dup = [...new Set([...sum.dup, ...seen.filter((m, i) => seen.indexOf(m) !== i)])];
  // The checked .olean files, every part leanchecker reads (exported, server, private).
  const digest = sha256(checked.map((x) => `${x.module} ${['', '.server', '.private'].filter((s) => existsSync(x.path + s)).map((s) => sha256(readFileSync(x.path + s))).join(' ')}`).sort().join('\n'));
  // Same replay as prove's check stage, but leanchecker is called directly with LEAN_PATH: `lake env` would run the lakefile.
  const fresh = [];
  const replay = kernelReplay((_cmd, args) => {
    let r = spawn(bin('leanchecker'), [args.at(-1)], opts);
    // leanchecker can segfault while importing a large closure, before any proof is checked (lean4#17082).
    // --fresh replays the whole closure from scratch, a stricter check, so a crash gets one --fresh retry.
    if (r.signal === 'SIGSEGV' || r.status === 139 || r.status === 3221225477) {
      fresh.push(args.at(-1));
      r = spawn(bin('leanchecker'), ['--fresh', args.at(-1)], opts);
    }
    return { status: r.error ? 127 : r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}${r.signal ? `killed by ${r.signal}` : ''}` };
  }, repo, checked.map((x) => x.module).filter((m) => PLAIN.test(m)), { lakeStatus: 0, auditRan: true });
  return {
    modules: all.length, checkedModules: checked.length, ...sum, dup, unresolved, odd,
    exempt: pkgs.filter((d) => d.trusted && roots.has(d.dir)).map((d) => d.trusted),
    dependencies: pkgs.filter((d) => d.name && !d.trusted && checked.some((x) => x.root === d.dir)).map((d) => d.name),
    digest, replay: { ...replay, fresh }, policy: AUDIT_POLICY,
    ok: sum.bad.length === 0 && sum.init.length === 0 && dup.length === 0 && sum.malformed.length === 0 && odd.length === 0 && unresolved.length === 0 && replay.ok,
  };
}

/** The package name a listing's lakeRequire block asks for, or null when it is not a [[require]] block. */
export const requireName = (lakeRequire) => lakeRequire?.match(/^name = "([^"]+)"/m)?.[1] ?? null;

/** What the lakefile and manifest at <dir> break for someone pasting the listing's lakeRequire, and any `prelude` source. Empty means fine. */
export function checkLakefile(dir, name) {
  const errors = [];
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
  const toml = read('lakefile.toml');
  const lean = read('lakefile.lean');
  if (!toml && !lean) return ['no lakefile.toml or lakefile.lean in the listed folder'];
  // A path dependency resolves only on the author's machine: a fresh clone fails with "package directory not found".
  const paths = [];
  for (const p of JSON.parse(read('lake-manifest.json') ?? '{}').packages ?? []) if (p.type === 'path') paths.push(p.name);
  if (toml) for (const m of toml.matchAll(/^\s*path\s*=\s*"([^"]*)"/gm)) paths.push(m[1]);
  if (lean) for (const m of lean.matchAll(/^\s*require\s+(\S+)\s+from\s+"/gm)) paths.push(m[1]);
  if (paths.length) errors.push(`path dependencies (${[...new Set(paths)].join(', ')}): require them from git with a pinned rev and commit lake-manifest.json`);
  const pkg = toml ? toml.split(/^\s*\[/m)[0].match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1] : lean.match(/^\s*package\s+«?([^\s»]+)»?/m)?.[1];
  if (name && pkg && pkg !== name) errors.push(`install.lakeRequire name "${name}" must match the lakefile's package name "${pkg}"`);
  // A `prelude` file skips Init and can declare core names itself (its own `axiom propext : False`), as bounties refuse.
  // The audit refuses that declaration in the .olean too; this names the file first. Comments are blanked; `prelude`
  // is a keyword, so anywhere else it is the header command.
  const pre = [];
  const walk = (d) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      if (f.isDirectory() && f.name !== '.lake' && f.name !== '.git') walk(join(d, f.name));
      else if (f.isFile() && f.name.endsWith('.lean') && /(?<![\w.'«])prelude(?![\w'»])/.test(readFileSync(join(d, f.name), 'utf8').replace(/\/-[\s\S]*?-\/|--[^\n]*/g, ' '))) pre.push(relative(dir, join(d, f.name)).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  if (pre.length) errors.push(`prelude files (${pre.join(', ')}): a listing must import Init, so drop \`prelude\``);
  return errors;
}

/** What a listing points at: { repo: owner/repo, ref: its version, subdir }. */
export const listingSubject = (e) => ({ repo: `${e.repository.owner}/${e.repository.repo}`, ref: e.version, subdir: e.install?.lakeRequire?.match(/^subDir = "([^"]*)"/m)?.[1] ?? '' });

/** Why a receipt or record was not made for this listing's repository and folder, or null. */
export function subjectError(r, listing) {
  const s = listingSubject(listing);
  if (r.repo !== s.repo) return `checked ${r.repo}, listing is ${s.repo}`;
  if (r.subdir !== s.subdir) return `checked subdir "${r.subdir}", listing has subdir "${s.subdir}"`;
  return null;
}

/** Pure: the kernel-checks map with one passing receipt recorded under its slug, keys sorted. The receipt must come
 *  from run `run` under the current audit policy and name this listing's repository, folder and version. */
export function recordReceipt(checks, r, run, listing) {
  if (!r.ok) throw new Error('the run did not pass the audit: nothing to record');
  if (!SAFE.slug.test(r.slug ?? '') || r.slug === 'manual') throw new Error('the receipt names no listing: dispatch with the slug input');
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(r.commit ?? '')) throw new Error('the receipt has no full commit');
  if (r.policy !== AUDIT_POLICY) throw new Error(`the receipt is from audit policy ${r.policy ?? 1}, current is ${AUDIT_POLICY}: run the check again`);
  if (!/^[0-9a-f]{64}$/.test(r.digest ?? '') || !Array.isArray(r.exempt)) throw new Error('the receipt has no artifact digest or exempt list');
  const tcBad = toolchainError(r.toolchain);
  if (tcBad) throw new Error(`the receipt's ${tcBad}`);
  if (listing?.slug !== r.slug) throw new Error(`no listing "${r.slug}" in registry/ecosystem.json`);
  const wrong = subjectError(r, listing) ?? (r.ref !== listing.version && r.commit !== listing.version ? `checked ${r.ref}, listing is at ${listing.version}` : null);
  if (wrong) throw new Error(`the receipt is not for this listing: ${wrong}`);
  const id = run?.match(/\/actions\/runs\/(\d+)$/)?.[1];
  if (String(r.runId) !== id) throw new Error(`the receipt says run ${r.runId}, not run ${id}`);
  const next = { ...checks, [r.slug]: { ...Object.fromEntries(PROVENANCE.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])), axioms: r.allowed, run } };
  return Object.fromEntries(Object.keys(next).sort().map((k) => [k, next[k]]));
}

/** Why a GitHub Actions run (gh api repos/<repo>/actions/runs/<id>) is not a finished, passing verify-listing run, or null. */
export function runError(info, ghRepo = 'kaylum54/lean-directory') {
  if (info?.repository?.full_name !== ghRepo) return `the run is in ${info?.repository?.full_name}, not ${ghRepo}`;
  if (info.path !== '.github/workflows/verify-listing.yml') return `the run is of ${info.path}, not .github/workflows/verify-listing.yml`;
  if (info.status !== 'completed' || info.conclusion !== 'success') return `the run is ${info.status}, ${info.conclusion}`;
  return null;
}

// Every field a record copies from its receipt under the same name; recordReceipt adds axioms (the receipt's allowed) and run.
const PROVENANCE = ['repo', 'ref', 'subdir', 'commit', 'toolchain', 'policy', 'digest', 'exempt', 'dependencies', 'checkedModules', 'checkedAt', 'modules', 'theorems', 'named', 'census', 'ok'];

/** Why a kernel-checks.json record is not what its run produced: the run must pass (runError) and its receipt
 *  artifact must name the same run and match the record field for field. Null when it is. */
export function provenanceError(rec, info, receipt, ghRepo) {
  const bad = runError(info, ghRepo);
  if (bad) return bad;
  if (!receipt) return 'the run has no receipt artifact (expired or never uploaded)';
  if (receipt.ok !== true) return 'the run\'s receipt did not pass';
  const id = rec.run?.match(/\/actions\/runs\/(\d+)$/)?.[1];
  if (String(receipt.runId) !== id) return `the receipt is from run ${receipt.runId}, the record names run ${id}`;
  const diff = PROVENANCE.filter((k) => JSON.stringify(rec[k]) !== JSON.stringify(receipt[k]));
  if (JSON.stringify(rec.axioms) !== JSON.stringify(receipt.allowed)) diff.push('axioms');
  return diff.length ? `the record differs from the run's receipt in ${diff.join(', ')}` : null;
}

/** A run's metadata and its receipt artifact (null when gh cannot download it), through the gh CLI. */
function fetchRun(ghRepo, id) {
  const api = spawnSync('gh', ['api', `repos/${ghRepo}/actions/runs/${id}`], { encoding: 'utf8' });
  if (api.status !== 0) throw new Error(`gh api failed for run ${id}: ${api.stderr}`);
  const dir = mkdtempSync(join(tmpdir(), 'ld-receipt-'));
  const dl = spawnSync('gh', ['run', 'download', id, '-R', ghRepo, '-n', 'receipt', '-D', dir], { encoding: 'utf8' });
  const file = join(dir, 'receipt.json');
  return { info: JSON.parse(api.stdout), receipt: dl.status === 0 && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
}

const SAFE = { slug: /^[a-z0-9]+(-[a-z0-9]+)*$/, repo: /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, ref: /^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/, subdir: /^([A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*)?$/ };

/** The one entry a pull request adds or changes, as { slug, repo, ref, subdir }. Throws unless exactly one. */
export function listingTarget(base, head) {
  const before = new Map(base.map((e) => [e.slug, JSON.stringify(e)]));
  const changed = head.filter((e) => before.get(e.slug) !== JSON.stringify(e));
  if (changed.length !== 1) throw new Error(`expected one new or changed listing, found ${changed.length}: one tool per pull request`);
  const e = changed[0];
  return { ...checkTarget({ slug: e.slug, ...listingSubject(e) }), name: requireName(e.install?.lakeRequire) ?? '' };
}

export function checkTarget(t) {
  if (t.slug !== undefined && !SAFE.slug.test(t.slug)) throw new Error(`unsafe slug: ${JSON.stringify(t.slug)}`);
  for (const k of ['repo', 'ref', 'subdir']) if (!SAFE[k].test(t[k] ?? '') || (t[k] ?? '').includes('..')) throw new Error(`unsafe ${k}: ${JSON.stringify(t[k])}`);
  return t;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'target') {
    // CI: prints GITHUB_OUTPUT lines for the entry to build. Dispatch passes REPO/REF/SUBDIR; a PR passes two files.
    const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
    const t = process.argv[3] ? listingTarget(read(process.argv[3]), read(process.argv[4])) : checkTarget({ slug: process.env.SLUG || 'manual', repo: process.env.REPO, ref: process.env.REF, subdir: process.env.SUBDIR ?? '' });
    for (const [k, v] of Object.entries(t)) console.log(`${k}=${v}`);
  } else if (process.argv[2] === 'record') {
    // Local: node scripts/audit-listing.mjs record <run id> [owner/repo]. Folds a passing run's receipt into registry/kernel-checks.json,
    // after checking with the GitHub API that the run is a finished, passing verify-listing run.
    const [run, ghRepo = 'kaylum54/lean-directory'] = process.argv.slice(3);
    if (!/^\d+$/.test(run ?? '')) throw new Error('usage: record <run id> [owner/repo]');
    const { info, receipt } = fetchRun(ghRepo, run);
    const bad = runError(info, ghRepo);
    if (bad) throw new Error(bad);
    if (!receipt) throw new Error(`run ${run} has no receipt artifact`);
    const file = new URL('../registry/kernel-checks.json', import.meta.url);
    const listing = JSON.parse(readFileSync(new URL('../registry/ecosystem.json', import.meta.url), 'utf8')).find((e) => e.slug === receipt.slug);
    const checks = recordReceipt(JSON.parse(readFileSync(file, 'utf8')), receipt, `https://github.com/${ghRepo}/actions/runs/${run}`, listing);
    writeFileSync(file, JSON.stringify(checks, null, 2) + '\n');
    console.log('recorded; run npm run build:registry');
  } else if (process.argv[2] === 'verify-receipts') {
    // CI: node scripts/audit-listing.mjs verify-receipts <base kernel-checks.json>. Each record new or changed since the base must
    // come from a passing verify-listing run whose receipt it matches; a record with run null is a maintainer assertion.
    // No base is an error, never a skip: a base commit without the file is passed as a file holding {}.
    if (!process.argv[3]) throw new Error('usage: verify-receipts <base kernel-checks.json> (a file holding {} when the base has none)');
    const base = JSON.parse(readFileSync(process.argv[3], 'utf8'));
    const checks = JSON.parse(readFileSync(new URL('../registry/kernel-checks.json', import.meta.url), 'utf8'));
    const errors = [];
    for (const [slug, rec] of Object.entries(checks)) {
      if (JSON.stringify(base[slug]) === JSON.stringify(rec)) continue;
      if (rec.run === null) { console.log(`${slug}: maintainer assertion, checked locally with no CI run`); continue; }
      if (rec.policy !== AUDIT_POLICY) { errors.push(`${slug}: a new or changed record needs audit policy ${AUDIT_POLICY}`); continue; }
      const m = String(rec.run).match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)$/);
      if (!m) { errors.push(`${slug}: run is not an Actions run URL`); continue; }
      const { info, receipt } = fetchRun(m[1], m[2]);
      const bad = provenanceError(rec, info, receipt, 'kaylum54/lean-directory');
      if (bad) errors.push(`${slug}: ${bad}`);
      else console.log(`${slug}: matches run ${m[2]}`);
    }
    for (const e of errors) console.log(`FAIL: ${e}`);
    process.exitCode = errors.length ? 1 : 0;
  } else if (process.argv[2] === 'toolchain') {
    // CI, before the build: node scripts/audit-listing.mjs toolchain <lean-toolchain contents>
    const bad = toolchainError(process.argv[3]);
    console.log(bad ? `FAIL: lean-toolchain: ${bad}` : `toolchain: ${process.argv[3]}`);
    process.exitCode = bad ? 1 : 0;
  } else if (process.argv[2] === 'lakefile') {
    // CI, before the build: node scripts/audit-listing.mjs lakefile <dir> [requireName]
    const errors = checkLakefile(resolve(process.argv[3]), process.argv[4] || null);
    console.log(errors.length ? errors.map((e) => `FAIL: ${e}`).join('\n') :'lakefile: no path dependencies, name matches, no prelude files');
    process.exitCode = errors.length ? 1 : 0;
  } else {
    const repo = resolve(process.argv[2] ?? '.');
    const outAt = process.argv.indexOf('--out');
    // the closure's module paths are this machine's; the receipt keeps the counts, packages and digest
    const toolchain = existsSync(join(repo, 'lean-toolchain')) ? readFileSync(join(repo, 'lean-toolchain'), 'utf8').trim() : null;
    // CI's audit job installs $TC, but elan runs the lean this folder's lean-toolchain names (a file from the build job,
    // after the listing's own build ran): they must agree for the receipt to name the toolchain that ran.
    if (process.env.TC && process.env.TC !== toolchain) throw new Error(`lean-toolchain names ${toolchain}, the audit job installed ${process.env.TC}`);
    if (toolchainError(toolchain)) throw new Error(`lean-toolchain: ${toolchainError(toolchain)}`);
    const { mods: _closure, ...res } = audit(repo);
    // CI's audit step sets SLUG, REPO, REF, SUBDIR and COMMIT, and Actions sets GITHUB_REPOSITORY and GITHUB_RUN_ID, so the
    // receipt names its subject and its run, and `record` can check both before folding it into registry/kernel-checks.json.
    const runId = /^\d+$/.test(process.env.GITHUB_RUN_ID ?? '') ? Number(process.env.GITHUB_RUN_ID) : null;
    const receipt = {
      slug: process.env.SLUG ?? null, repo: process.env.REPO ?? null, ref: process.env.REF ?? null, subdir: process.env.SUBDIR ?? '', commit: process.env.COMMIT ?? null, toolchain,
      ...res, allowed: ALLOWED, checkedAt: new Date().toISOString(),
      runId, run: runId ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${runId}` : null,
    };
    if (outAt > 0) writeFileSync(process.argv[outAt + 1], JSON.stringify(receipt, null, 2) + '\n');
    console.log(`${res.ok ? 'PASS' : 'FAIL'}: ${res.theorems} theorems (${res.named} named) in ${res.modules} modules, ${res.bad.length} on non-standard axioms`);
    console.log(`  audited and replayed ${res.checkedModules} modules from the listing${res.dependencies.map((d) => `, ${d}`).join('')}; trusted as built: the Lean toolchain${res.exempt.map((e) => `, ${e.name} at ${e.rev}`).join('')}`);
    for (const b of res.bad.slice(0, 50)) console.log(`  ${JSON.stringify(b.theorem)} uses ${JSON.stringify(b.axiom)}`);
    for (const d of res.init.slice(0, 50)) console.log(`  ${d} is [init] code, which would run on import: refused`);
    for (const d of res.odd.slice(0, 50)) console.log(`  module ${JSON.stringify(d)} has a name leanchecker could read differently: refused`);
    for (const d of res.malformed.slice(0, 50)) console.log(`  audit output did not parse: ${JSON.stringify(d.slice(0, 200))}`);
    for (const d of res.dup.slice(0, 50)) console.log(`  ${d} has an .olean in more than one folder: refused`);
    for (const d of res.unresolved.slice(0, 50)) console.log(`  ${d} did not load from the listing's own build: refused`);
    if (!res.replay.ok) console.log(`  kernel replay (leanchecker) failed on ${res.replay.failedModule}, exit ${res.replay.exitCode}:\n${res.replay.log}`);
    process.exitCode = res.ok ? 0 : 1;
  }
}
