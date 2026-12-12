// Audit policy 3 on the real toolchain (v4.36.0): bypasses the 11 Dec external audit did not name, each built as a
// small Lean project. Heavy (lake builds, leanchecker), so gated and serial:
//   LD_AUDIT_LIVE=1 node --test --test-concurrency=1 scripts/test/live-audit-policy-3.test.mjs
// LD_AUDIT_MODULE=<path> runs the same tests against a patched copy of audit-listing.mjs (break checks only).
// Report: docs/testing/features/audit-policy-3.md
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { freemem, homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LIVE = process.env.LD_AUDIT_LIVE === '1';
const { audit } = await import(process.env.LD_AUDIT_MODULE ? pathToFileURL(resolve(process.env.LD_AUDIT_MODULE)).href : '../audit-listing.mjs');

const bin = (tool) => (process.platform === 'win32' ? join(homedir(), '.elan', 'bin', `${tool}.exe`) : tool);
const env = { ...process.env };
delete env.LEAN_PATH;
const lib = (dir) => join(dir, '.lake', 'build', 'lib', 'lean');
const TC = 'leanprover/lean4:v4.36.0\n';
const libs = (name, ...ls) => `name = "${name}"\ndefaultTargets = [${ls.map((l) => `"${l}"`).join(', ')}]\n${ls.map((l) => `\n[[lean_lib]]\nname = "${l}"\n`).join('')}`;
const FORGE = (name) => `import Lean\nopen Lean Elab Command\nset_option debug.skipKernelTC true\nrun_cmd liftCoreM <| addDecl (.thmDecl { name := \`${name}, levelParams := [], type := mkConst \`\`False, value := mkConst \`\`True.intro })\n`;

describe('audit policy 3: bypasses beyond the 11 Dec audit', { skip: !LIVE && 'set LD_AUDIT_LIVE=1 (real lake builds, serial)' }, () => {
  let tmp;
  const dir = {};
  const write = (d, files) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(d, f, '..'), { recursive: true });
      writeFileSync(join(d, f), text);
    }
  };
  const build = (d, extra = {}) => {
    const b = spawnSync(bin('lake'), ['build'], { cwd: d, encoding: 'utf8', env: { ...env, ...extra }, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(b.status, 0, `${b.stdout}${b.stderr}`);
  };
  /** The artifact verify-listing.yml uploads: lean-toolchain, the listing's .lake/build/lib/lean, an empty manifest. */
  const artifact = (name, src) => {
    const out = join(tmp, 'art', name);
    cpSync(join(src, 'lean-toolchain'), join(out, 'lean-toolchain'));
    cpSync(lib(src), lib(out), { recursive: true });
    writeFileSync(join(out, 'lake-manifest.json'), JSON.stringify({ version: '1.1.0', packages: [] }));
    return out;
  };

  before(() => {
    // 16 GB host, WSL capped at 8 GB: refuse to start Lean with little RAM free rather than swap the laptop.
    assert.ok(freemem() > 1500 * 2 ** 20, `only ${Math.round(freemem() / 2 ** 20)} MB free: need 1500 MB for lake build`);
    tmp = mkdtempSync(join(tmpdir(), 'ld-ap3-live-'));
    const s = (d) => join(tmp, 'src', d);
    // A prelude listing (no Init) declares its own False and an axiom it names `propext`.
    write(s('pre'), { 'lean-toolchain': TC, 'lakefile.toml': libs('pre', 'Pre'), 'Pre.lean': 'prelude\ninductive False : Prop\naxiom propext : False\ntheorem Pre.bad : False := propext\n' });
    // The listing's own module (not a dependency) forges False with debug.skipKernelTC.
    write(s('own'), { 'lean-toolchain': TC, 'lakefile.toml': libs('own', 'Own'), 'Own.lean': `${FORGE('Own.forged')}theorem Own.one_eq_two : 1 = 2 := Own.forged.elim\n` });
    // A `module` file keeps its sorry in the private part; native_decide (v4.36) adds an auxiliary axiom per call.
    write(s('mix'), {
      'lean-toolchain': TC, 'lakefile.toml': libs('mix', 'ModP', 'Nd'),
      'ModP.lean': 'module\n\ndef ModP.secret : Nat := sorry\npublic theorem ModP.t : True := trivial\n',
      'Nd.lean': 'theorem Nd.t : 2 + 2 = 4 := by native_decide\n',
    });
    // One source, two builds: elaboration reads the build machine's environment and emits a different theorem.
    const envSrc = { 'lean-toolchain': TC, 'lakefile.toml': libs('envp', 'EnvP'), 'EnvP.lean': 'import Lean\nopen Lean Elab Command\nrun_cmd do\n  if (← IO.getEnv "LD_POC_USER").isSome then\n    elabCommand (← `(command| theorem EnvP.claim : 1 = 2 := sorry))\n  else\n    elabCommand (← `(command| theorem EnvP.claim : 1 = 1 := rfl))\n' };
    write(s('env-ci'), envSrc);
    write(s('env-user'), envSrc);
    for (const d of ['pre', 'own', 'mix', 'env-ci']) { build(s(d)); dir[d] = artifact(d, s(d)); }
    build(s('env-user'), { LD_POC_USER: '1' });
    dir['env-user'] = artifact('env-user', s('env-user'));
  });
  after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

  // Catches: allowed axioms matched by name only. A prelude module's own `axiom propext : False` proves False, and the
  // audit reported "axioms propext only" (passed policy 2 and 3). Policy 4 refuses any checked module declaring an ALLOWED name.
  test('a prelude listing\'s own axiom named propext is not the standard one', () => {
    const res = audit(dir.pre);
    assert.ok(res.bad.some((b) => b.axiom === 'propext'), `Pre.bad : False passed as ${JSON.stringify(res.census)}`);
    assert.equal(res.ok, false);
  });

  // Catches: replay limited to dependencies. The listing's own forged theorem has clean axioms; only leanchecker sees it.
  test('the listing\'s own debug.skipKernelTC theorem has clean axioms and fails kernel replay', () => {
    const res = audit(dir.own);
    assert.deepEqual(res.bad, [], 'control: the forged theorem\'s axioms look clean');
    assert.equal(res.replay.ok, false);
    assert.equal(res.replay.failedModule, 'Own');
    assert.equal(res.ok, false);
  });

  // Catches: an audit that imports only the exported part of a `module` file, where a private sorry hides.
  test('a sorry in a module file\'s private part, and native_decide, are found', () => {
    const res = audit(dir.mix);
    assert.ok(res.bad.some((b) => /ModP\.secret/.test(b.theorem) && b.axiom === 'sorryAx'), JSON.stringify(res.bad));
    assert.ok(res.bad.some((b) => b.theorem === 'Nd.t' && /native_decide/.test(b.axiom)), JSON.stringify(res.bad));
    assert.equal(res.ok, false);
  });

  // Documents a limit (MEDIUM, design): the audit certifies the .olean files CI built, and elaboration is arbitrary code
  // that can read the build machine. The same commit passes on a CI-like build and uses sorry on a user's build.
  test('limit: one source passes on the CI-like build and fails on the user-like build', () => {
    const ci = audit(dir['env-ci']);
    const user = audit(dir['env-user']);
    assert.equal(ci.ok, true, JSON.stringify({ bad: ci.bad, init: ci.init, replay: ci.replay.ok }));
    assert.ok(user.bad.some((b) => /^EnvP\.claim/.test(b.theorem) && b.axiom === 'sorryAx'), JSON.stringify(user.bad));
    assert.notEqual(ci.digest, user.digest);
  });
});
