// The listing audit cannot be fooled by debug.skipKernelTC (leanchecker replay) or by [init] code printing a fake result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit, auditSource, packageDirs, parseAudit } from '../audit-listing.mjs';

const NONCE = 'ab'.repeat(16);

test('every audit marker carries the nonce, and [init] declarations are reported from the environment', () => {
  const src = auditSource(NONCE, ['A']);
  for (const tag of ['LDAUDIT', 'LDBAD', 'LDINIT', 'LDATTR']) assert.ok(src.includes(`s!"${tag} ${NONCE} `), tag);
  // The inventory is what Lean's runInitAttrs would run on import: regular and IR entries, plus builtin ones.
  assert.match(src, /regularInitAttr\.ext\.getModuleEntries env i/);
  assert.match(src, /regularInitAttr\.ext\.getModuleIREntries env i/);
  assert.match(src, /builtinInitAttr\.ext\.getModuleEntries env i/);
  assert.throws(() => auditSource('', ['A']), /nonce/);
  assert.throws(() => parseAudit('LDAUDIT  theorems=1 named=1', ''), /nonce/);
});

test('a forged LDAUDIT line without the nonce (printed by an [init] block) is ignored', () => {
  const forged = 'LDAUDIT theorems=1 named=1';
  assert.equal(parseAudit(forged, NONCE), null);
  assert.equal(parseAudit(`LDAUDIT ${'cd'.repeat(16)} theorems=1 named=1`, NONCE), null);
  // The forgery comes first, the real result after: the real one wins.
  assert.deepEqual(parseAudit(`${forged}\nLDBAD ${NONCE} cheat sorryAx\nLDAUDIT ${NONCE} theorems=1 named=1`, NONCE).bad, [{ theorem: 'cheat', axiom: 'sorryAx' }]);
});

/** LDMOD lines for the closure: [module, checked, root, path]. */
const modLines = (n, mods) => mods.map(([m, c, root, path]) => `LDMOD ${n} ${c ? 1 : 0} ${m}\t${root}\t${path}`).join('\n');

/** A fake built repo and a fake lean/leanchecker. `lean` answers leanOut(nonce, source, lib): stdout text (exit 0) or a whole
 *  spawnSync result; text gets the closure lines for the listing's own modules first unless it prints its own LDMOD lines.
 *  setup(repo) may add dependency folders and a lake-manifest.json before the audit runs. */
function fakeAudit(leanOut, checkerStatus = () => 0, setup = () => {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ld-fake-audit-'));
  try {
    const lib = join(repo, '.lake', 'build', 'lib', 'lean');
    mkdirSync(join(lib, 'Poc'), { recursive: true });
    writeFileSync(join(lib, 'Poc.olean'), 'poc');
    writeFileSync(join(lib, 'Poc', 'Init.olean'), 'init');
    setup(repo);
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push([bin, args, opts]);
      if (/leanchecker/.test(bin)) return { status: checkerStatus(args[0]), stdout: '', stderr: 'replay log' };
      const nonce = opts.input.match(/LDAUDIT ([0-9a-f]{32})/)[1];
      const own = modLines(nonce, [['Poc.Init', true, lib, join(lib, 'Poc', 'Init.olean')], ['Poc', true, lib, join(lib, 'Poc.olean')]]);
      const r = leanOut(nonce, opts.input, lib);
      const withMods = (t) => (/LDMOD/.test(t) ? t : `${own}\n${t}`);
      return typeof r === 'string' ? { status: 0, stdout: withMods(r), stderr: '' } : { ...r, stdout: withMods(r.stdout ?? '') };
    };
    return { res: audit(repo, spawn), calls, repo };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('audit passes a clean repo only after leanchecker replays every module, source on stdin', () => {
  const { res, calls } = fakeAudit((n) => `LDAUDIT ${n} theorems=2 named=2`);
  assert.equal(res.ok, true);
  assert.deepEqual(calls.filter(([b]) => /leanchecker/.test(b)).map(([, a]) => a), [['Poc.Init'], ['Poc']]);
  assert.deepEqual(calls.find(([b]) => !/leanchecker/.test(b))[1], ['--stdin', '--run']);
});

test('audit refuses a module that declares [init] code', () => {
  const { res } = fakeAudit((n) => `LDINIT ${n} Poc.Init.initFn\nLDAUDIT ${n} theorems=1 named=1`);
  assert.equal(res.ok, false);
  assert.deepEqual(res.init, ['Poc.Init.initFn']);
});

test('attribute setup (register_simp_attr) passes and is reported; other [init] still fails', () => {
  const ok = fakeAudit((n) => `LDATTR ${n} ext._@.Poc.1._hyg.3
LDAUDIT ${n} theorems=1 named=1`).res;
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.attrs, ['ext._@.Poc.1._hyg.3']);
  const bad = fakeAudit((n) => `LDATTR ${n} ext
LDINIT ${n} sneaky
LDAUDIT ${n} theorems=1 named=1`).res;
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.init, ['sneaky']);
});

test('the template allows only simp/label registrars with name literals', () => {
  const src = auditSource('0'.repeat(32), ['Poc']);
  assert.ok(src.includes('def ldRegistrars : List Name := [``Lean.Meta.registerSimpAttr, ``Lean.Meta.Simp.registerSimprocAttr, ``Lean.registerLabelAttr]'));
  assert.ok(src.includes('uses.any ldRegistrars.contains && uses.all'));
  assert.ok(!/IO\.Process/.test(src));
  // the program prints only its own marker lines, each with the nonce
  for (const l of src.split('\n').filter((x) => x.includes('IO.println'))) assert.match(l, /IO\.println s!"LD[A-Z]+ 0{32} /, l);
});

test('audit fails when leanchecker rejects a module (a debug.skipKernelTC proof)', () => {
  const { res } = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`, (m) => (m === 'Poc.Init' ? 1 : 0));
  assert.equal(res.ok, false);
  assert.equal(res.replay.failedModule, 'Poc.Init');
});

test('audit never passes on a forged LDAUDIT line that lacks the nonce', () => {
  assert.throws(() => fakeAudit(() => 'LDAUDIT theorems=1 named=1'), /did not finish/);
});

// Finding 5 (Astra): a summary counts only from a lean run that exited 0, with no signal and no spawn error.
const imports = (input) => input.match(/^def ldImports : Array Import := (.*)$/m)[1];
const combined = (input) => imports(input) === '#[{ module := `Poc.Init }, { module := `Poc }]';
const failures = {
  'exit 1': (out) => ({ status: 1, stdout: out, stderr: 'error: boom' }),
  'killed by SIGKILL': (out) => ({ status: null, signal: 'SIGKILL', stdout: out, stderr: '' }),
  'spawn error (ENOBUFS)': (out) => ({ status: null, error: new Error('spawnSync lean ENOBUFS'), stdout: out, stderr: '' }),
};

test('audit refuses a summary from a lean run that failed, was killed or did not spawn, combined and per-module', () => {
  for (const [why, fail] of Object.entries(failures)) {
    assert.throws(() => fakeAudit((n) => fail(`LDAUDIT ${n} theorems=1 named=1`)), /did not finish/, why);
  }
});

test('a failed combined run falls back to per-module runs, and every per-module run must exit cleanly', () => {
  for (const [why, fail] of Object.entries(failures)) {
    const { res } = fakeAudit((n, input) => (combined(input) ? fail(`LDAUDIT ${n} theorems=2 named=2`) : `LDAX ${n} propext\nLDAUDIT ${n} theorems=1 named=1`));
    assert.equal(res.ok, true, why);
    assert.equal(res.perModule, true, why);
    assert.equal(res.theorems, 2, why);
    // each module's census adds up, one entry per axiom set
    assert.deepEqual(res.census, [{ axioms: ['propext'], theorems: 2 }], why);
    assert.throws(() => fakeAudit((n, input) => (imports(input).includes('`Poc.Init }') ? fail(`LDAUDIT ${n} theorems=1 named=1`) : `LDAUDIT ${n} theorems=1 named=1`)), /Poc\.Init did not finish/, why);
  }
});

// Finding 2 (Astra): every declaration of the listing's modules goes through the axiom walk; only theorems are counted.
test('the audit template checks axioms on every declaration but counts only theorems', () => {
  const src = auditSource(NONCE, ['A']);
  const lines = src.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  const filter = at(/unless \(env\.find\? name\) matches some \(\.thmInfo _\) do continue/);
  assert.ok(filter > 0, 'theorem filter present');
  assert.ok(at(/ldAxioms env name/) > 0 && at(/ldAxioms env name/) < filter, 'the axiom walk runs before the theorem-only filter');
  assert.ok(at(/LDBAD/) < filter, 'bad-axiom report runs before the theorem-only filter');
  assert.ok(at(/LDINIT/) < filter, 'init check runs before the theorem-only filter');
  assert.ok(at(/n := n \+ 1/) > filter && at(/pub := pub \+ 1/) > filter, 'counters stay theorem-only');
  // Valid on v4.36 and nightly: per-module constNames, typed counters, no isInternal filter on the axiom walk.
  assert.match(src, /for name in env\.header\.moduleData\[i\]!\.constNames do/);
  assert.match(src, /let mut n : Nat := 0/);
  assert.match(src, /let mut pub : Nat := 0/);
  assert.doesNotMatch(lines.slice(0, filter).join('\n'), /isInternal/);
});

// Open item 4: inspect the built modules without running their initializers.
test('the audit is a program that imports with initializers off and reads no axiom table from the oleans', () => {
  const src = auditSource(NONCE, ['Poc', 'Poc.Init'], ['Poc', 'Poc.Init'], ['/b']);
  // Only the toolchain's Lean is imported at elaboration time; the listing's modules load inside main.
  assert.deepEqual(src.split('\n').filter((l) => l.startsWith('import ')), ['import Lean']);
  assert.match(src, /^def main : IO UInt32 := do$/m);
  assert.match(src, /importModules ldImports \{\} \(loadExts := false\)/);
  assert.match(src, /if ← isInitializerExecutionEnabled then throw/);
  assert.match(src, /def ldImports : Array Import := #\[\{ module := `Poc \}, \{ module := `Poc\.Init \}\]/);
  // The toolchain's own folder comes first, so no listing .olean can stand in for Init, Std or Lean.
  assert.match(src, /searchPathRef\.set \(\(← findSysroot\) \/ "lib" \/ "lean" :: ldRoots\)/);
  assert.match(src, /def ldRoots : List System\.FilePath := \["\/b"\]/);
  // collectAxioms trusts each module's precomputed axiom table once extensions load; the audit walks the bodies itself.
  assert.doesNotMatch(src, /collectAxioms/);
  assert.match(src, /partial def ldAxioms/);
});

test('lean runs the audit program with --stdin --run and no LEAN_PATH; leanchecker gets the olean folders', () => {
  const saved = process.env.LEAN_PATH;
  process.env.LEAN_PATH = '/planted';
  try {
    const { calls } = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`);
    const lean = calls.find(([b]) => !/leanchecker/.test(b));
    assert.deepEqual(lean[1], ['--stdin', '--run']);
    assert.equal(lean[2].env.LEAN_PATH, undefined);
    assert.match(lean[2].input, /def ldRoots : List System\.FilePath := \[".*build.*lean"\]/);
    for (const [, , opts] of calls.filter(([b]) => /leanchecker/.test(b))) assert.match(opts.env.LEAN_PATH, /build.lib.lean/);
  } finally {
    if (saved === undefined) delete process.env.LEAN_PATH; else process.env.LEAN_PATH = saved;
  }
});

test('the parser reports a bad axiom on a def, an axiom or a private declaration, not only a theorem', () => {
  const out = [
    `LDBAD ${NONCE} Poc.helper sorryAx`,
    `LDBAD ${NONCE} Poc.myAxiom Poc.myAxiom`,
    `LDBAD ${NONCE} _private.Poc.0.Poc.hidden sorryAx`,
    `LDAUDIT ${NONCE} theorems=0 named=0`,
  ].join('\n');
  assert.deepEqual(parseAudit(out, NONCE), {
    theorems: 0, named: 0, init: [], attrs: [], mods: [], dup: [], census: [],
    bad: [{ theorem: 'Poc.helper', axiom: 'sorryAx' }, { theorem: 'Poc.myAxiom', axiom: 'Poc.myAxiom' }, { theorem: '_private.Poc.0.Poc.hidden', axiom: 'sorryAx' }],
  });
  const { res } = fakeAudit((n) => `LDBAD ${n} Poc.myAxiom Poc.myAxiom\nLDAUDIT ${n} theorems=0 named=0`);
  assert.equal(res.ok, false);
});

// Open item 1: every module the listing imports is audited and replayed, except pinned packages on the allowlist.
const REV = '0123456789abcdef0123456789abcdef01234567';
const pkgLib = (repo, name) => join(repo, '.lake', 'packages', name, '.lake', 'build', 'lib', 'lean');
function withDeps(repo, packages, dirs = packages.map((p) => p.name)) {
  for (const d of dirs) {
    mkdirSync(pkgLib(repo, d), { recursive: true });
    writeFileSync(join(pkgLib(repo, d), 'M.olean'), d);
  }
  writeFileSync(join(repo, 'lake-manifest.json'), JSON.stringify({ version: '1.1.0', packages }));
}
const git = (name, url, rev = REV) => ({ name, type: 'git', url, rev, inputRev: 'main' });

test('only allowlisted packages pinned to an exact rev from their own repository are trusted', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ld-deps-'));
  try {
    mkdirSync(join(repo, '.lake', 'build', 'lib', 'lean'), { recursive: true });
    withDeps(repo, [
      git('mathlib', 'https://github.com/leanprover-community/mathlib4.git'),
      git('batteries', 'https://github.com/leanprover-community/batteries', 'main'),
      git('aesop', 'https://github.com/someone/aesop'),
      git('foo', 'https://github.com/x/foo'),
      { name: 'Qq', type: 'path', dir: '../quote4' },
      git('LeanSearchClient', 'https://github.com/LeanProver-Community/LeanSearchClient/'),
    ], ['mathlib', 'batteries', 'aesop', 'foo', 'Qq', 'LeanSearchClient', 'unlisted']);
    const got = Object.fromEntries(packageDirs(repo).map((d) => [d.name, d.trusted]));
    assert.deepEqual(got, {
      null: null,
      LeanSearchClient: { name: 'LeanSearchClient', rev: REV },
      Qq: null, // a path dependency, not a pinned git rev
      aesop: null, // a fork, not leanprover-community/aesop
      batteries: null, // a branch, not an exact rev
      foo: null, // not on the allowlist
      mathlib: { name: 'mathlib', rev: REV },
      unlisted: null, // no manifest entry
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the program prints the closure with each module\'s folder and audits only the untrusted folders', () => {
  const src = auditSource(NONCE, ['Poc'], ['Poc'], ['/b', '/m'], ['/b']);
  assert.match(src, /def ldUntrusted : List System\.FilePath := \["\/b"\]/);
  assert.match(src, /let checked := ldUntrusted\.contains root/);
  assert.match(src, /IO\.println s!"LDMOD (ab){16} \{if checked then 1 else 0\} \{m\}\\t\{root\}\\t\{modToFilePath root m "olean"\}"/);
  assert.match(src, /if roots\.length != 1 then IO\.println s!"LDDUP (ab){16} \{m\}"/);
  const lines = src.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  assert.ok(at(/unless checked do continue/) < at(/regularInitAttr\.ext\.getModuleEntries/), 'init and axiom checks follow the folder check');
  assert.ok(at(/unless ldMods\.contains m do continue/) > at(/ldAxioms env name/), 'only the listing\'s own theorems are counted');
  const out = `LDMOD ${NONCE} 1 Poc\t/b\t/b/Poc.olean\nLDMOD ${NONCE} 0 Init.Prelude\t/sys/lib/lean\t/sys/lib/lean/Init/Prelude.olean\nLDDUP ${NONCE} Foo\nLDAUDIT ${NONCE} theorems=1 named=1`;
  const p = parseAudit(out, NONCE);
  assert.deepEqual(p.mods, [{ module: 'Poc', checked: true, root: '/b', path: '/b/Poc.olean' }, { module: 'Init.Prelude', checked: false, root: '/sys/lib/lean', path: '/sys/lib/lean/Init/Prelude.olean' }]);
  assert.deepEqual(p.dup, ['Foo']);
});

test('audit replays and audits an untrusted dependency, records the trusted ones with their revs, and digests what it checked', () => {
  let roots;
  const { res, calls } = fakeAudit((n, input, lib) => {
    roots = input.match(/^def ldUntrusted : List System\.FilePath := (.*)$/m)[1];
    const repo = join(lib, '..', '..', '..', '..');
    return [
      modLines(n, [
        ['Init.Prelude', false, '/sys/lib/lean', '/sys/lib/lean/Init/Prelude.olean'],
        ['Batteries.M', false, pkgLib(repo, 'batteries'), join(pkgLib(repo, 'batteries'), 'M.olean')],
        ['Foo.M', true, pkgLib(repo, 'foo'), join(pkgLib(repo, 'foo'), 'M.olean')],
        ['Poc.Init', true, lib, join(lib, 'Poc', 'Init.olean')],
        ['Poc', true, lib, join(lib, 'Poc.olean')],
      ]),
      `LDBAD ${n} Foo.bad sorryAx`,
      `LDAUDIT ${n} theorems=2 named=2`,
    ].join('\n');
  }, () => 0, (repo) => withDeps(repo, [git('batteries', 'https://github.com/leanprover-community/batteries'), git('foo', 'https://github.com/x/foo')]));
  assert.ok(roots.includes('foo') && !roots.includes('batteries'), roots);
  assert.deepEqual(calls.filter(([b]) => /leanchecker/.test(b)).map(([, a]) => a[0]), ['Foo.M', 'Poc.Init', 'Poc']);
  assert.deepEqual(res.exempt, [{ name: 'batteries', rev: REV }]);
  assert.deepEqual(res.dependencies, ['foo']);
  assert.equal(res.modules, 2, 'the listing\'s own modules');
  assert.equal(res.checkedModules, 3, 'everything audited and replayed');
  assert.match(res.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(res.bad, [{ theorem: 'Foo.bad', axiom: 'sorryAx' }]);
  assert.equal(res.ok, false);
});

test('audit fails when a module resolves in two folders or a listing module is not loaded from its own build', () => {
  const dup = fakeAudit((n) => `LDDUP ${n} Poc.Init\nLDAUDIT ${n} theorems=1 named=1`).res;
  assert.deepEqual(dup.dup, ['Poc.Init']);
  assert.equal(dup.ok, false);
  const moved = fakeAudit((n, _input, lib) => `${modLines(n, [['Poc.Init', false, '/sys/lib/lean', '/sys/lib/lean/Poc/Init.olean'], ['Poc', true, lib, join(lib, 'Poc.olean')]])}\nLDAUDIT ${n} theorems=1 named=1`).res;
  assert.deepEqual(moved.unresolved, ['Poc.Init']);
  assert.equal(moved.ok, false);
});

test('the digest changes when a checked .olean changes', () => {
  const a = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`).res.digest;
  const b = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`, () => 0, (repo) => writeFileSync(join(repo, '.lake', 'build', 'lib', 'lean', 'Poc.olean'), 'changed')).res.digest;
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

// lean4#17082: leanchecker can segfault while importing; one --fresh retry, and only after a crash.
test('a leanchecker crash gets one --fresh retry, which must pass', () => {
  const ok = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`, (a) => (a === 'Poc' ? 139 : 0));
  assert.equal(ok.res.replay.ok, true);
  assert.deepEqual(ok.res.replay.fresh, ['Poc']);
  assert.ok(ok.calls.some(([b, a]) => /leanchecker/.test(b) && a[0] === '--fresh' && a[1] === 'Poc'));
  const bad = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`, (a) => (a === 'Poc' || a === '--fresh' ? 139 : 0));
  assert.equal(bad.res.ok, false);
  const rejected = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1`, (a) => (a === 'Poc' ? 1 : 0));
  assert.equal(rejected.res.ok, false);
  assert.ok(!rejected.calls.some(([, a]) => a?.[0] === '--fresh'));
});
