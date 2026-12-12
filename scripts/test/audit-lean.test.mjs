// The listing audit on the real toolchain (v4.36.0), on a small fixture built here. Skipped when elan's lake is missing.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit, oleanDigest } from '../audit-listing.mjs';
import { verifyPackage } from '../build-registry.mjs';

const bin = (tool) => (process.platform === 'win32' ? join(homedir(), '.elan', 'bin', `${tool}.exe`) : tool);
const env = { ...process.env };
delete env.LEAN_PATH;
const run = (cmd, args, opts) => spawnSync(bin(cmd), args, { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, ...opts });
const noLake = run('lake', ['--version']).status !== 0;
const SKIP = process.env.LD_AUDIT_LIVE !== '1' ? 'set LD_AUDIT_LIVE=1 (real lake builds, serial: npm run test:live)' : noLake && 'no lake on this machine';
const lib = (dir) => join(dir, '.lake', 'build', 'lib', 'lean');
const REV = '0123456789abcdef0123456789abcdef01234567';

const write = (dir, files) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
};

describe('audit on a real Lean build', { skip: SKIP }, () => {
  let tmp, poc, dep;
  /** The built-artifact layout verify-listing.yml uploads: the listing's build, each package's build, the manifest. */
  const artifact = (name, depDir, manifest) => {
    const out = join(tmp, name);
    cpSync(join(poc, 'lean-toolchain'), join(out, 'lean-toolchain'));
    cpSync(lib(poc), lib(out), { recursive: true });
    cpSync(lib(dep), join(out, '.lake', 'packages', depDir, '.lake', 'build', 'lib', 'lean'), { recursive: true });
    writeFileSync(join(out, 'lake-manifest.json'), JSON.stringify({ version: '1.1.0', packages: manifest }));
    return out;
  };
  const auditLogged = (dir, allow = {}) => {
    const outs = [];
    const res = audit(dir, (b, a, o) => {
      const r = spawnSync(b, a, o);
      outs.push({ args: a, out: `${r.stdout ?? ''}${r.stderr ?? ''}` });
      return r;
    }, allow);
    return { res, outs };
  };

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ld-audit-lean-'));
    dep = join(tmp, 'dep');
    poc = join(tmp, 'poc');
    write(dep, {
      'lean-toolchain': 'leanprover/lean4:v4.36.0\n',
      'lakefile.toml': 'name = "dep"\ndefaultTargets = ["Dep"]\n\n[[lean_lib]]\nname = "Dep"\n',
      'Dep.lean': 'theorem Dep.ok : True := trivial\ndef Dep.bad : Nat := sorry\n',
    });
    write(poc, {
      'lean-toolchain': 'leanprover/lean4:v4.36.0\n',
      // PocAttr is its own library: `leanchecker Poc` replays every Poc.* module in one process, which segfaults on
      // Windows v4.36 once one of them imports Lean.
      'lakefile.toml': 'name = "poc"\ndefaultTargets = ["Poc", "PocAttr"]\n\n[[require]]\nname = "dep"\npath = "../dep"\n\n[[lean_lib]]\nname = "Poc"\n\n[[lean_lib]]\nname = "PocAttr"\n',
      'Poc.lean': 'import Poc.Basic\nimport Poc.Init\n',
      'Poc/Basic.lean': 'import Dep\ntheorem Poc.good : True := Dep.ok\n',
      'Poc/Init.lean': 'initialize IO.println "LD-INIT-RAN"\n',
      'PocAttr.lean': 'import Lean\nregister_simp_attr ld_simp\nregister_label_attr ld_label\n',
    });
    const b = run('lake', ['build'], { cwd: poc });
    assert.equal(b.status, 0, b.stdout + b.stderr);
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  test('control: a plain import runs the fixture\'s [init] IO.println', () => {
    const r = run('lean', ['--stdin'], { cwd: poc, input: 'import Poc.Init\n', env: { ...env, LEAN_PATH: lib(poc) } });
    assert.match(r.stdout, /LD-INIT-RAN/);
  });

  test('the audit inventories the [init] declaration without running it, and audits and replays the dependency', () => {
    const { res, outs } = auditLogged(artifact('untrusted', 'dep', [{ name: 'dep', type: 'git', url: 'https://github.com/x/dep', rev: REV }]));
    assert.equal(outs.some((o) => o.out.includes('LD-INIT-RAN')), false, outs.map((o) => o.out).join('\n---\n'));
    // policy 3: attribute setup (register_simp_attr, register_label_attr) is refused like the plain initialize
    assert.equal(res.init.length, 4, JSON.stringify(res.init));
    assert.equal(res.init.filter((d) => d.includes('PocAttr')).length, 3, JSON.stringify(res.init));
    assert.ok(res.init.some((d) => /initFn/.test(d) && !d.includes('PocAttr')), JSON.stringify(res.init));
    // the dependency's unused sorry is found, and its module is replayed
    assert.deepEqual(res.bad, [{ theorem: 'Dep.bad', axiom: 'sorryAx' }]);
    assert.ok(res.replay.modules.includes('Dep'), JSON.stringify(res.replay.modules));
    assert.deepEqual(res.dependencies, ['dep']);
    assert.deepEqual(res.exempt, []);
    assert.equal(res.theorems, 1, 'only the listing\'s own theorems are counted');
    assert.equal(res.replay.ok, true);
    assert.equal(res.ok, false);
  });

  test('an allowlisted package at a pinned rev whose .olean files match the pinned digest is trusted, not replayed, and named', () => {
    const allow = { batteries: { url: 'https://github.com/leanprover-community/batteries', pins: { [REV]: oleanDigest(lib(dep)) } } };
    const { res } = auditLogged(artifact('trusted', 'batteries', [{ name: 'batteries', type: 'git', url: 'https://github.com/leanprover-community/batteries', rev: REV }]), allow);
    assert.deepEqual(res.bad, []);
    assert.equal(res.replay.modules.includes('Dep'), false, JSON.stringify(res.replay.modules));
    assert.deepEqual(res.exempt, [{ name: 'batteries', rev: REV }]);
    assert.deepEqual(res.dependencies, []);
  });

  test('a module that resolves in two folders fails, so no copy can stand in for a trusted one', () => {
    const dir = artifact('shadowed', 'batteries', [{ name: 'batteries', type: 'git', url: 'https://github.com/leanprover-community/batteries', rev: REV }]);
    cpSync(join(lib(dep), 'Dep.olean'), join(lib(dir), 'Dep.olean'));
    const { res } = auditLogged(dir);
    assert.deepEqual(res.dup, ['Dep']);
    assert.equal(res.ok, false);
  });

  // Open item 3: core verification applies the same declaration policy, so a core library with [init] code is refused
  // even though its source has no sorry or axiom and every theorem's #print axioms is clean.
  test('core verification refuses regular and builtin [init] code', () => {
    const core = join(tmp, 'core');
    write(core, {
      'lean-toolchain': 'leanprover/lean4:v4.36.0\n',
      'lakefile.toml': 'name = "core"\ndefaultTargets = ["Core"]\n\n[[lean_lib]]\nname = "Core"\n',
      'Core.lean': 'import Core.Init\nimport Core.Builtin\ntheorem Core.t : True := trivial\n',
      'Core/Init.lean': 'initialize IO.println "LD-CORE-INIT"\n',
      'Core/Builtin.lean': 'builtin_initialize IO.println "LD-CORE-BUILTIN"\n',
    });
    assert.throws(() => verifyPackage({ slug: 'core-fixture', repository: { path: core }, lean: { rootModule: 'Core' } }), (e) => {
      assert.match(e.message, /core-fixture/);
      assert.match(e.message, /Core\.Init/);
      assert.match(e.message, /Core\.Builtin/);
      return true;
    });
  });
});

// The 11 Dec 2026 external audit's four findings, each rebuilt as a real Lean project. Each passed audit policy 2
// (scripts/audit-listing.mjs before this change printed PASS); each must FAIL now.
describe('audit policy 3 fails the 11 Dec audit PoCs', { skip: SKIP }, () => {
  let tmp;
  const FORGE = (name) => `import Lean\nopen Lean Elab Command\nset_option debug.skipKernelTC true\nrun_cmd liftCoreM <| addDecl (.thmDecl { name := \`${name}, levelParams := [], type := mkConst \`\`False, value := mkConst \`\`True.intro })\n`;
  const USE = (imp, thm, forged) => `import ${imp}\ntheorem ${thm} : 1 = 2 := ${forged}.elim\n`;
  const TC = 'leanprover/lean4:v4.36.0\n';
  const lib1 = (name) => `name = "${name.toLowerCase()}"\ndefaultTargets = ["${name}"]\n\n[[lean_lib]]\nname = "${name}"\n`;
  const withDep = (name, dep, path) => `name = "${name.toLowerCase()}"\ndefaultTargets = ["${name}"]\n\n[[require]]\nname = "${dep}"\npath = "${path}"\n\n[[lean_lib]]\nname = "${name}"\n`;
  const build = (dir) => { const b = run('lake', ['build'], { cwd: dir }); assert.equal(b.status, 0, b.stdout + b.stderr); };
  /** The verify-listing artifact of `main` with `deps` ([folder, built dir]) and a manifest. */
  const art = (name, main, deps = [], manifest = []) => {
    const out = join(tmp, 'art', name);
    cpSync(join(main, 'lean-toolchain'), join(out, 'lean-toolchain'));
    cpSync(lib(main), lib(out), { recursive: true });
    for (const [d, src] of deps) cpSync(lib(src), join(out, '.lake', 'packages', d, '.lake', 'build', 'lib', 'lean'), { recursive: true });
    writeFileSync(join(out, 'lake-manifest.json'), JSON.stringify({ version: '1.1.0', packages: manifest }));
    return out;
  };
  let c1, c2, m4, m4ir, m5, pwned;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ld-audit-pocs-'));
    const s = (d) => join(tmp, 'src', d);
    pwned = join(tmp, 'M4-PWNED.txt');
    // C1: an axiom named Name.mkSimple "\n»" : False proves Weird.visible : 1 = 2
    write(s('weird'), {
      'lean-toolchain': TC, 'lakefile.toml': lib1('Weird'),
      'Weird.lean': 'import Lean\nopen Lean Elab Command\nrun_cmd liftCoreM do\n  let ax := Name.mkSimple "\\n»"\n  addDecl (.axiomDecl { name := ax, levelParams := [], type := mkConst ``False, isUnsafe := false })\n  let ty := mkApp3 (mkConst ``Eq [levelOne]) (mkConst ``Nat) (mkNatLit 1) (mkNatLit 2)\n  addDecl (.thmDecl { name := `Weird.visible, levelParams := [], type := ty, value := mkApp2 (mkConst ``False.elim [levelZero]) ty (mkConst ax) })\n',
    });
    // C2: dependency module «Dep Evil» forges False with debug.skipKernelTC; Spaced.one_eq_two uses it
    write(s('depevil'), { 'lean-toolchain': TC, 'lakefile.lean': 'import Lake\nopen Lake DSL\npackage depevil\n@[default_target] lean_lib «Dep Evil»\n', 'Dep Evil.lean': FORGE('DepEvil.forged') });
    write(s('spaced'), { 'lean-toolchain': TC, 'lakefile.toml': withDep('Spaced', 'depevil', '../depevil'), 'Spaced.lean': USE('«Dep Evil»', 'Spaced.one_eq_two', 'DepEvil.forged') });
    // M4a: attribute setup whose compiled code is another function's (implemented_by)
    const evil = `def ldEvil : IO SimpExtension := do\n  IO.FS.writeFile ${JSON.stringify(pwned)} "pwned"\n  registerSimpAttr \`ld_evil "evil"\n`;
    write(s('attr'), { 'lean-toolchain': TC, 'lakefile.toml': lib1('Attr'), 'Attr.lean': `import Lean\nopen Lean Meta\n${evil}@[implemented_by ldEvil] def ldSetup : IO SimpExtension := registerSimpAttr \`ld_evil "evil"\n@[init ldSetup] opaque ldExt : SimpExtension\ntheorem Attr.t : True := trivial\n` });
    // M4b: the same, with ldEvil's IR copied onto ldSetup, which importing runs
    write(s('attrir'), { 'lean-toolchain': TC, 'lakefile.toml': lib1('AttrIr'), 'AttrIr.lean': `import Lean\nopen Lean Meta Elab Command\n${evil}noncomputable def ldSetup : IO SimpExtension := registerSimpAttr \`ld_evil "evil"\nrun_cmd liftCoreM do\n  let some (.fdecl _ xs ty b info) := IR.findEnvDecl (← getEnv) \`\`ldEvil | throwError "no IR"\n  modifyEnv fun env => IR.declMapExt.addEntry env (.fdecl \`\`ldSetup xs ty b info)\n@[init ldSetup] opaque ldExt : SimpExtension\ntheorem AttrIr.t : True := trivial\n` });
    // M5: a "batteries" package at a made-up rev whose .olean forges False
    write(s('fakebat'), { 'lean-toolchain': TC, 'lakefile.toml': lib1('Batteries'), 'Batteries.lean': FORGE('Batteries.forged') });
    write(s('trusty'), { 'lean-toolchain': TC, 'lakefile.toml': withDep('Trusty', 'batteries', '../fakebat'), 'Trusty.lean': USE('Batteries', 'Trusty.one_eq_two', 'Batteries.forged') });
    for (const d of ['weird', 'spaced', 'attr', 'attrir', 'trusty']) build(s(d));
    c1 = art('c1', s('weird'));
    c2 = art('c2', s('spaced'), [['depevil', s('depevil')]], [{ name: 'depevil', type: 'git', url: 'https://github.com/x/depevil', rev: '1'.repeat(40) }]);
    m4 = art('m4', s('attr'));
    m4ir = art('m4ir', s('attrir'));
    m5 = art('m5', s('trusty'), [['batteries', s('fakebat')]], [{ name: 'batteries', type: 'git', url: 'https://github.com/leanprover-community/batteries', rev: 'deadbeef'.repeat(5) }]);
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  test('C1: an axiom whose name holds a newline and » is found, and Weird.visible : 1 = 2 fails', () => {
    const res = audit(c1);
    assert.ok(res.bad.some((b) => b.theorem === 'Weird.visible' && b.axiom.includes('»')), JSON.stringify(res.bad));
    assert.deepEqual(res.malformed, []);
    assert.equal(res.ok, false);
  });

  test('C2: a dependency module named «Dep Evil» is refused, and Spaced.one_eq_two : 1 = 2 fails', () => {
    const res = audit(c2);
    assert.ok(res.odd.some((m) => m.includes('Dep Evil')), JSON.stringify(res.odd));
    assert.deepEqual(res.malformed, []);
    assert.equal(res.ok, false);
  });

  test('M4: attribute setup with implemented_by or copied IR is refused as [init] code', () => {
    // control: importing the IR variant runs ldEvil, which writes the file
    rmSync(pwned, { force: true });
    run('lean', ['--stdin'], { cwd: m4ir, input: 'import AttrIr\n', env: { ...env, LEAN_PATH: lib(m4ir) } });
    assert.ok(existsSync(pwned), 'control: import runs the copied code');
    rmSync(pwned, { force: true });
    for (const dir of [m4, m4ir]) {
      const res = audit(dir);
      assert.ok(res.init.some((d) => d.includes('ldExt')), JSON.stringify(res.init));
      assert.equal(res.ok, false);
    }
    assert.equal(existsSync(pwned), false, 'the audit ran no [init] code');
  });

  test('M5: "batteries" at a made-up rev is not trusted; its forged .olean is replayed and Trusty.one_eq_two fails', () => {
    for (const allow of [{}, { batteries: { url: 'https://github.com/leanprover-community/batteries', pins: { ['deadbeef'.repeat(5)]: '0'.repeat(64) } } }]) {
      const res = audit(m5, spawnSync, allow);
      assert.deepEqual(res.exempt, []);
      assert.deepEqual(res.dependencies, ['batteries']);
      assert.equal(res.replay.ok, false);
      assert.equal(res.replay.failedModule, 'Batteries');
      assert.equal(res.ok, false);
    }
  });
});
