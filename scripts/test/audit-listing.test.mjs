// The listing audit cannot be fooled by debug.skipKernelTC (leanchecker replay) or by [init] code printing a fake result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit, auditSource, oleanDigest, packageDirs, parseAudit, TRUSTED_DEPS } from '../audit-listing.mjs';

const NONCE = 'ab'.repeat(16);

const hx = (s) => Buffer.from(s, 'utf8').toString('hex');
/** The program's output (policy 3) from readable lines: `LDBAD n name axiom`, `LDINIT n name`, `LDDUP n name`,
 *  `LDAX n a,b|-`, `LDMOD n c module\troot\tpath`, closed by `LDAUDIT n theorems=T named=N`. Names are hex-encoded,
 *  missing LDAX lines are padded with "-" up to N, and LDAUDIT gets the counts of what was emitted. */
function v3(text, n = NONCE) {
  const out = [];
  const count = { LDBAD: 0, LDINIT: 0, LDMOD: 0, LDDUP: 0, LDAX: 0 };
  let audit = null;
  for (const line of text.split('\n')) {
    const [tag, nonce, ...rest] = line.split(' ');
    if (nonce !== n) { out.push(line); continue; }
    if (tag === 'LDAUDIT') { audit = rest.join(' ').match(/theorems=(\d+) named=(\d+)/); continue; }
    count[tag]++;
    if (tag === 'LDMOD') { const [m, root, path] = rest.slice(1).join(' ').split('\t'); out.push(`LDMOD ${n} ${rest[0]} ${hx(m)} ${hx(root)} ${hx(path)}`); }
    else if (tag === 'LDAX') out.push(`LDAX ${n} ${rest[0] === '-' ? '-' : rest[0].split(',').map(hx).join(',')}`);
    else out.push(`${tag} ${n} ${rest.map(hx).join(' ')}`);
  }
  if (!audit) return out.join('\n');
  for (; count.LDAX < Number(audit[2]); count.LDAX++) out.push(`LDAX ${n} -`);
  out.push(`LDAUDIT ${n} theorems=${audit[1]} named=${audit[2]} bad=${count.LDBAD} init=${count.LDINIT} mods=${count.LDMOD} dup=${count.LDDUP}`);
  return out.join('\n');
}

test('every audit marker carries the nonce, and [init] declarations are reported from the environment', () => {
  const src = auditSource(NONCE, ['A']);
  for (const tag of ['LDAUDIT', 'LDBAD', 'LDINIT', 'LDMOD', 'LDDUP', 'LDAX']) assert.ok(src.includes(`s!"${tag} ${NONCE} `), tag);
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
  assert.equal(parseAudit(v3(`LDAUDIT ${'cd'.repeat(16)} theorems=1 named=1`), NONCE), null);
  // The forgery comes first, the real result after: the real one wins.
  assert.deepEqual(parseAudit(v3(`${forged}\nLDBAD ${NONCE} cheat sorryAx\nLDAUDIT ${NONCE} theorems=1 named=1`), NONCE).bad, [{ theorem: 'cheat', axiom: 'sorryAx' }]);
});

/** LDMOD lines for the closure: [module, checked, root, path]. */
const modLines = (n, mods) => mods.map(([m, c, root, path]) => `LDMOD ${n} ${c ? 1 : 0} ${m}\t${root}\t${path}`).join('\n');

/** A fake built repo and a fake lean/leanchecker. `lean` answers leanOut(nonce, source, lib): stdout text (exit 0) or a whole
 *  spawnSync result; text gets the closure lines for the listing's own modules first unless it prints its own LDMOD lines.
 *  setup(repo) may add dependency folders and a lake-manifest.json before the audit runs. */
function fakeAudit(leanOut, checkerStatus = () => 0, setup = () => {}, trusted = {}) {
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
      const withMods = (t) => v3(/LDMOD/.test(t) ? t : `${own}\n${t}`, nonce);
      return typeof r === 'string' ? { status: 0, stdout: withMods(r), stderr: '' } : { ...r, stdout: withMods(r.stdout ?? '') };
    };
    return { res: audit(repo, spawn, trusted), calls, repo };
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

// M4 (11 Dec audit): the registrar exception read the kernel value, but import runs the compiled code, which
// implemented_by, extern or a forged IR entry can swap. Policy 3 refuses every [init], attribute setup included.
test('attribute setup is [init] code like any other and is refused', () => {
  const src = auditSource('0'.repeat(32), ['Poc']);
  assert.doesNotMatch(src, /ldRegistrars|ldAttrSetup|LDATTR/);
  assert.ok(!/IO\.Process/.test(src));
  // the program prints only its own marker lines, each with the nonce
  for (const l of src.split('\n').filter((x) => x.includes('IO.println'))) assert.match(l, /IO\.println s!"LD[A-Z]+ 0{32} /, l);
  const { res } = fakeAudit((n) => `LDINIT ${n} ext._@.Poc.1._hyg.3\nLDAUDIT ${n} theorems=1 named=1`);
  assert.equal(res.ok, false);
  assert.deepEqual(res.init, ['ext._@.Poc.1._hyg.3']);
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
  assert.deepEqual(parseAudit(v3(out), NONCE), {
    theorems: 0, named: 0, init: [], mods: [], dup: [], census: [], malformed: [],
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

// M5 (11 Dec audit): a manifest rev proves nothing about .olean files written by the build job, where the listing's
// lakefile ran. A package is trusted only at a pinned rev whose files hash to that rev's pinned digest.
test('only allowlisted packages at a pinned rev whose .olean files match the pinned digest are trusted', () => {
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
      git('plausible', 'https://github.com/leanprover-community/plausible', 'deadbeef'.repeat(5)),
    ], ['mathlib', 'batteries', 'aesop', 'foo', 'Qq', 'LeanSearchClient', 'plausible', 'unlisted']);
    const pin = (name) => ({ [REV]: oleanDigest(pkgLib(repo, name)) });
    const allow = {
      mathlib: { url: 'https://github.com/leanprover-community/mathlib4', pins: pin('mathlib') },
      batteries: { url: 'https://github.com/leanprover-community/batteries', pins: pin('batteries') },
      aesop: { url: 'https://github.com/leanprover-community/aesop', pins: pin('aesop') },
      Qq: { url: 'https://github.com/leanprover-community/quote4', pins: pin('Qq') },
      LeanSearchClient: { url: 'https://github.com/leanprover-community/leansearchclient', pins: { [REV]: '0'.repeat(64) } },
      plausible: { url: 'https://github.com/leanprover-community/plausible', pins: pin('plausible') },
    };
    const got = Object.fromEntries(packageDirs(repo, allow).map((d) => [d.name, d.trusted]));
    assert.deepEqual(got, {
      null: null,
      LeanSearchClient: null, // pinned rev, but its .olean files are not the pinned build
      Qq: null, // a path dependency, not a pinned git rev
      aesop: null, // a fork, not leanprover-community/aesop
      batteries: null, // a branch, not an exact rev
      foo: null, // not on the allowlist
      mathlib: { name: 'mathlib', rev: REV },
      plausible: null, // an exact rev, but not a pinned one
      unlisted: null, // no manifest entry
    });
    // the shipped allowlist is empty: nothing is trusted until a digest is pinned from a clean build
    assert.deepEqual(TRUSTED_DEPS, {});
    assert.ok(packageDirs(repo).every((d) => d.trusted === null));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the program prints the closure with each module\'s folder and audits only the untrusted folders', () => {
  const src = auditSource(NONCE, ['Poc'], ['Poc'], ['/b', '/m'], ['/b']);
  assert.match(src, /def ldUntrusted : List System\.FilePath := \["\/b"\]/);
  assert.match(src, /let checked := ldUntrusted\.contains root/);
  assert.ok(src.includes('IO.println s!"LDMOD ' + NONCE + ' {if checked then 1 else 0} {ldN m} {ldHex root.toString} {ldHex (modToFilePath root m "olean").toString}"'));
  assert.ok(src.includes('IO.println s!"LDDUP ' + NONCE + ' {ldN m}"'));
  const lines = src.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  assert.ok(at(/unless checked do continue/) < at(/regularInitAttr\.ext\.getModuleEntries/), 'init and axiom checks follow the folder check');
  assert.ok(at(/unless ldMods\.contains m do continue/) > at(/ldAxioms env name/), 'only the listing\'s own theorems are counted');
  const out = `LDMOD ${NONCE} 1 Poc\t/b\t/b/Poc.olean\nLDMOD ${NONCE} 0 Init.Prelude\t/sys/lib/lean\t/sys/lib/lean/Init/Prelude.olean\nLDDUP ${NONCE} Foo\nLDAUDIT ${NONCE} theorems=1 named=1`;
  const p = parseAudit(v3(out), NONCE);
  assert.deepEqual(p.mods, [{ module: 'Poc', checked: true, root: '/b', path: '/b/Poc.olean' }, { module: 'Init.Prelude', checked: false, root: '/sys/lib/lean', path: '/sys/lib/lean/Init/Prelude.olean' }]);
  assert.deepEqual(p.dup, ['Foo']);
});

test('audit replays and audits an untrusted dependency, records the trusted ones with their revs, and digests what it checked', () => {
  let roots;
  const allow = { batteries: { url: 'https://github.com/leanprover-community/batteries', pins: {} } };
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
  }, () => 0, (repo) => {
    withDeps(repo, [git('batteries', 'https://github.com/leanprover-community/batteries'), git('foo', 'https://github.com/x/foo')]);
    allow.batteries.pins[REV] = oleanDigest(pkgLib(repo, 'batteries'));
  }, allow);
  assert.ok(roots.includes('foo') && !roots.includes('batteries'), roots);
  assert.deepEqual(calls.filter(([b]) => /leanchecker/.test(b)).map(([, a]) => a[0]), ['Foo.M', 'Poc.Init', 'Poc', 'M']);
  // M.olean is foo's only file: replayed under its own name even though the closure listed it as Foo.M
  assert.deepEqual(res.exempt, [{ name: 'batteries', rev: REV }]);
  assert.deepEqual(res.dependencies, ['foo']);
  assert.equal(res.modules, 2, 'the listing\'s own modules');
  assert.equal(res.checkedModules, 4, 'everything audited and replayed');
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

// C1 (11 Dec audit): an axiom named Name.mkSimple "\n»" printed raw split its LDBAD line, so no regex saw it and
// `1 = 2` passed. Names are now hex on the wire, and a nonce line that does not parse, or a count LDAUDIT does not
// match, fails the audit.
test('a bad axiom with a newline or » in its name is read and fails the audit', () => {
  const weird = '\n»';
  const line = `LDBAD ${NONCE} ${hx('Weird.visible')} ${hx(weird)}`;
  const p = parseAudit(`${line}\nLDAX ${NONCE} ${hx(weird)}\nLDAUDIT ${NONCE} theorems=1 named=1 bad=1 init=0 mods=0 dup=0`, NONCE);
  assert.deepEqual(p.bad, [{ theorem: 'Weird.visible', axiom: weird }]);
  assert.deepEqual(p.census, [{ axioms: [weird], theorems: 1 }]);
  assert.deepEqual(p.malformed, []);
  const { res } = fakeAudit((n) => `LDBAD ${n} Weird.visible ${weird.replace('\n', '')}\nLDAUDIT ${n} theorems=1 named=1`);
  assert.equal(res.ok, false);
});

test('a nonce line that does not parse, or a marker count LDAUDIT does not match, fails the audit', () => {
  // the pre-fix wire format: a raw name with a newline, as the old program printed it
  const raw = `LDBAD ${NONCE} Weird.visible \n»\nLDAUDIT ${NONCE} theorems=1 named=0 bad=1 init=0 mods=0 dup=0`;
  const p = parseAudit(raw, NONCE);
  assert.deepEqual(p.bad, []);
  assert.equal(p.malformed.length, 2, JSON.stringify(p.malformed)); // the unparsable line and the bad= count
  const { res } = fakeAudit((n) => `LDAUDIT ${n} theorems=1 named=1\nLDWHAT ${n} x`);
  assert.equal(res.ok, false);
  assert.ok(res.malformed.length > 0);
  // a hidden marker: LDAUDIT says one init, none was read
  assert.ok(parseAudit(`LDAUDIT ${NONCE} theorems=0 named=0 bad=0 init=1 mods=0 dup=0`, NONCE).malformed.length);
  // two LDAUDIT lines: no summary
  assert.equal(parseAudit(v3(`LDAUDIT ${NONCE} theorems=0 named=0`) + '\n' + v3(`LDAUDIT ${NONCE} theorems=0 named=0`), NONCE), null);
});

// C2 (11 Dec audit): a dependency module named «Dep Evil» never matched LDMOD's \S+, so it was neither audited nor
// replayed. Now its line parses, its odd name fails the audit, and every .olean of an untrusted package is replayed.
test('a closure module with a space in its name fails, and every .olean of an untrusted package is replayed', () => {
  const { res, calls } = fakeAudit((n, _input, lib) => {
    const dep = join(lib, '..', '..', '..', '..', '.lake', 'packages', 'depevil', '.lake', 'build', 'lib', 'lean');
    return `${modLines(n, [['«Dep Evil»', true, dep, join(dep, 'Dep Evil.olean')], ['Poc.Init', true, lib, join(lib, 'Poc', 'Init.olean')], ['Poc', true, lib, join(lib, 'Poc.olean')]])}\nLDAUDIT ${n} theorems=1 named=1`;
  }, () => 0, (repo) => {
    withDeps(repo, [git('depevil', 'https://github.com/x/depevil')], []);
    mkdirSync(pkgLib(repo, 'depevil'), { recursive: true });
    writeFileSync(join(pkgLib(repo, 'depevil'), 'Dep Evil.olean'), 'evil');
    writeFileSync(join(pkgLib(repo, 'depevil'), 'Helper.olean'), 'helper');
  });
  assert.deepEqual(res.odd, ['«Dep Evil»', 'Dep Evil']);
  assert.equal(res.ok, false);
  // Helper is not in the closure, and is replayed anyway; the odd names are refused, never passed to leanchecker
  assert.deepEqual(calls.filter(([b]) => /leanchecker/.test(b)).map(([, a]) => a[0]), ['Poc.Init', 'Poc', 'Helper']);
});

test('auditSource refuses a module name that is not plain, so no file name reaches the Lean source', () => {
  for (const m of ['Dep Evil', '«x»', 'A.`b', 'a\nb', 'A..B', 'x» }]\n#eval 1']) assert.throws(() => auditSource(NONCE, [m]), /not plain/, m);
});

// A dependency required with subDir (Aeneas: backends/lean) builds under <package>/<subDir>/.lake; Lean must find it.
test('packageDirs finds a dependency built under its manifest subDir, and ignores a subDir that leaves the package', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ld-subdir-'));
  try {
    mkdirSync(join(repo, '.lake', 'build', 'lib', 'lean'), { recursive: true });
    const lib = join(repo, '.lake', 'packages', 'aeneas', 'backends', 'lean', '.lake', 'build', 'lib', 'lean');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(repo, '.lake', 'packages', 'evil'), { recursive: true });
    writeFileSync(join(repo, 'lake-manifest.json'), JSON.stringify({ version: '1.1.0', packages: [
      { ...git('aeneas', 'https://github.com/AeneasVerif/aeneas'), subDir: 'backends/lean' },
      { ...git('evil', 'https://github.com/x/evil'), subDir: '../../../..' },
    ] }));
    const dirs = packageDirs(repo).map((d) => [d.name, d.dir]);
    assert.deepEqual(dirs, [[null, join(repo, '.lake', 'build', 'lib', 'lean')], ['aeneas', lib]]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
