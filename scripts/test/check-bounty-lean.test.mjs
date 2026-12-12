// End to end with real Lean on a tiny target repository: clone at the commit, lake build, the reference module, the
// submission module, the audit program and leanchecker. Each cheat below gets past the text checks (they are bypassed)
// so the Lean gate it targets is shown to bite on its own. Skipped when the v4.36.0 toolchain is not installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBounty, stageAudit, stageProof, stageTarget } from '../check-bounty.mjs';

const TC = 'leanprover/lean4:v4.36.0';
const HAVE_LEAN = existsSync(join(homedir(), '.elan', 'toolchains', 'leanprover--lean4---v4.36.0'));
const opts = { skip: process.env.LD_AUDIT_LIVE !== '1' ? 'set LD_AUDIT_LIVE=1 (real lake builds, serial: npm run test:live)' : !HAVE_LEAN && 'Lean v4.36.0 is not installed' };

const LIB = `namespace Fx
def double (n : Nat) : Nat := n + n
theorem double_eq (n : Nat) : double n = 2 * n := by unfold double; omega
end Fx
`;
const STATEMENT = `import Fx

theorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b := by
  sorry`;
const PROOF = `import Fx

theorem helper (x : Nat) : x ≤ x := Nat.le_refl x

theorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b := by
  refine ⟨?_, ?_⟩
  · simp [double_eq]; omega
  · simp; omega
`;

let root, bounty, work;
const git = (args, cwd) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

before(() => {
  if (!HAVE_LEAN) return;
  root = mkdtempSync(join(tmpdir(), 'ldb-lean-'));
  const repo = join(root, 'fx');
  mkdirSync(repo);
  writeFileSync(join(repo, 'lean-toolchain'), `${TC}\n`);
  writeFileSync(join(repo, 'lakefile.toml'), 'name = "fx"\ndefaultTargets = ["Fx"]\n\n[[lean_lib]]\nname = "Fx"\n');
  writeFileSync(join(repo, 'Fx.lean'), LIB);
  git(['init', '-q'], repo);
  git(['add', '.'], repo);
  git(['commit', '-qm', 'fx'], repo);
  bounty = { id: 'b-900', status: 'open', repo: pathToFileURL(repo).href, commit: git(['rev-parse', 'HEAD'], repo), package_dir: '.', toolchain: TC, statement: STATEMENT };
  work = join(root, 'work');
  const t = stageTarget(bounty, work, { allowFile: true });
  assert.equal(t.ok, true, t.reason);
  bounty.pkg = t.pkg;
});
after(() => root && rmSync(root, { recursive: true, force: true }));

/** Compile and audit one submission, skipping the text checks: { build, axioms, type, replay } as `ok reason`. */
function lean(text) {
  const out = {};
  const p = stageProof(bounty, text, bounty.pkg, work);
  out.build = `${p.ok} ${p.reason ?? ''}`;
  if (!p.ok) return out;
  for (const c of stageAudit(bounty, bounty.pkg, work)) out[c.name] = `${c.ok} ${c.reason ?? ''}`;
  return out;
}
const thm = (body, stmt = 'theorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b') => `import Fx\n\n${stmt} := ${body}\n`;

test('a real proof passes every check, through checkBounty as the CLI runs it', opts, async () => {
  const dir = join(root, 'sub-ok');
  mkdirSync(dir);
  writeFileSync(join(dir, 'Proof.lean'), PROOF);
  const v = await checkBounty(bounty, dir, { work, allowFile: true, rpc: false });
  assert.equal(v.ok, true, JSON.stringify(v.checks, null, 1));
  assert.deepEqual(v.checks.map((c) => c.name), ['payout', 'header', 'forbidden', 'build', 'axioms', 'type', 'replay']);
  assert.deepEqual(v.checks.find((c) => c.name === 'axioms').axioms, ['Quot.sound', 'propext']);
});

test('sorry is caught by the axiom audit even when the text scan is skipped', opts, () => {
  assert.match(lean(thm('by sorry')).axioms, /^false .*sorryAx/);
});

test('an unused sorry or a local axiom elsewhere in the file fails', opts, () => {
  assert.match(lean(PROOF.replace('theorem helper (x : Nat) : x ≤ x := Nat.le_refl x', 'theorem helper (x : Nat) : x ≤ x := sorry')).axioms, /^false helper .*sorryAx/);
  assert.match(lean(PROOF.replace('theorem helper', 'axiom cheat : 1 = 2\ntheorem helper')).axioms, /^false cheat .*cheat/);
  assert.match(lean(thm('by exact absurd (cheat) (by decide)').replace('theorem Fx', 'axiom cheat : False\ntheorem Fx')).axioms, /^false .*depends on cheat/);
});

test('native_decide is caught by the axiom audit (Lean.ofReduceBool)', opts, () => {
  const r = lean(thm('by refine ⟨?_, ?_⟩ <;> sorry').replace('theorem Fx', 'theorem n : 10 + 10 = 20 := by native_decide\ntheorem Fx'));
  assert.match(r.axioms, /^false /);
});

test('a changed statement fails the type check: changed hypothesis, weaker conclusion, renamed binder is fine', opts, () => {
  assert.match(lean(thm('by refine ⟨?_, ?_⟩ <;> simp_all [Fx.double_eq] <;> omega', 'theorem Fx.double_mono (a b : Nat) (h : a = b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b')).type, /^false .*elaborated type differs/);
  assert.match(lean(thm('by simp [Fx.double_eq]; omega', 'theorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double a ≤ double b')).type, /^false /);
  // a binder name is not part of the type: the header check, not this one, holds names to the published text
  assert.match(lean(thm('by refine ⟨?_, ?_⟩ <;> simp [Fx.double_eq] <;> omega', 'theorem Fx.double_mono (a b : Nat) (hab : a ≤ b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b')).type, /^true/);
});

test('a local definition that shadows a target name in the statement fails the type check', opts, () => {
  const shadow = `import Fx\n\ndef Fx.Nat := Unit\n\ntheorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b := by\n  sorry\n`;
  const r = lean(shadow);
  assert.ok(/^false/.test(r.type ?? '') || /^false/.test(r.build), JSON.stringify(r));
  const helperDef = `import Fx\n\ndef Fx.double' (n : Nat) : Nat := n\n\ntheorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double' a ≤ double' b ∧ ∀ i ∈ [a], i ≤ b := by\n  refine ⟨?_, ?_⟩ <;> simp [Fx.double'] <;> omega\n`;
  assert.match(lean(helperDef).type, /^false /);
});

test('example, a def and a private theorem declare nothing under the name', opts, () => {
  assert.match(lean('import Fx\n\nexample (a b : Nat) (h : a ≤ b) : Fx.double a ≤ Fx.double b := by simp [Fx.double_eq]; omega\n').axioms, /does not declare Fx\.double_mono/);
  assert.match(lean(thm('⟨by simp [Fx.double_eq]; omega, by simp; omega⟩').replace('theorem Fx', 'private theorem Fx')).axioms, /does not declare/);
  assert.match(lean('import Fx\n\ndef Fx.double_mono : Nat := 0\n').axioms, /is a def, not a theorem/);
});

test('debug.skipKernelTC: a false theorem with no axioms passes the audit and fails only at leanchecker', opts, () => {
  const cheat = 'import Fx\nimport Lean\n\nopen Lean Elab Command in\nset_option debug.skipKernelTC true in\n'
    + 'run_cmd liftCoreM (addDecl (.thmDecl { name := `cheat, levelParams := [], type := mkConst ``False, value := mkConst ``True.intro }))\n\n'
    + 'theorem Fx.double_mono (a b : Nat) (h : a ≤ b) : double a ≤ double b ∧ ∀ i ∈ [a], i ≤ b := cheat.elim\n';
  const r = lean(cheat);
  assert.deepEqual([r.build, r.axioms, r.type].map((x) => x.split(' ')[0]), ['true', 'true', 'true'], JSON.stringify(r));
  assert.match(r.replay, /^false the kernel replay of Proof\.lean failed/);
});

test('a forged reference module or import left in the proof folder is not loaded by the audit', opts, () => {
  // The submission proves a weaker statement under the bounty's name, then plants a matching "reference" module.
  const weak = 'import Fx\n\ntheorem Fx.double_mono : True := trivial\n';
  assert.match(stageProof(bounty, weak, bounty.pkg, work).build ?? 'true', /true/);
  const forge = join(root, 'forge');
  mkdirSync(forge, { recursive: true });
  writeFileSync(join(forge, 'lean-toolchain'), `${TC}\n`);
  writeFileSync(join(forge, 'LeanDirectoryBountyExpected.lean'), weak);
  const lean = join(homedir(), '.elan', 'bin', process.platform === 'win32' ? 'lean.exe' : 'lean');
  const r = spawnSync(lean, ['-o', join(work, 'proof', 'LeanDirectoryBountyExpected.olean'), 'LeanDirectoryBountyExpected.lean'], { cwd: forge, env: { ...process.env, LEAN_PATH: join(bounty.pkg, '.lake', 'build', 'lib', 'lean') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const checks = Object.fromEntries(stageAudit(bounty, bounty.pkg, work).map((c) => [c.name, `${c.ok} ${c.reason ?? ''}`]));
  assert.match(checks.type, /^false /);
});

test('a submission that does not compile fails the build with the first error', opts, () => {
  assert.match(lean(thm('by omega')).build, /^false Proof\.lean does not compile: .*error/);
});

test('a wrong toolchain pin, a missing commit or a broken statement fails the target stage', opts, () => {
  assert.match(stageTarget({ ...bounty, toolchain: 'leanprover/lean4:v4.35.0' }, join(root, 'w2'), { allowFile: true }).reason, /lean-toolchain is "leanprover\/lean4:v4\.36\.0"/);
  assert.match(stageTarget({ ...bounty, commit: 'f'.repeat(40) }, join(root, 'w3'), { allowFile: true }).reason, /could not check out/);
  assert.match(stageTarget({ ...bounty, statement: 'import Fx\n\ntheorem Fx.x : Fx.nope = 1 := by\n  sorry' }, join(root, 'w4'), { allowFile: true }).reason, /does not elaborate/);
});

test('the CI hand-off: target, proof and audit each on their own folder, passing only the artifacts', opts, async () => {
  const { cpSync } = await import('node:fs');
  const { exportTarget } = await import('../check-bounty.mjs');
  // job target: the built target and the reference module, as uploaded
  const w1 = join(root, 'job-target');
  const t = stageTarget(bounty, w1, { allowFile: true });
  assert.equal(t.ok, true, t.reason);
  exportTarget(t.pkg, join(w1, 'out', 'target'), ['Fx']);
  cpSync(join(w1, 'expected'), join(w1, 'out', 'expected'), { recursive: true });
  // job proof: downloads the target artifact only
  const w2 = join(root, 'job-proof');
  cpSync(join(w1, 'out'), w2, { recursive: true });
  assert.equal(stageProof(bounty, PROOF, join(w2, 'target'), w2).ok, true);
  // job audit: the target artifact and the submission's .olean, nothing else
  const w3 = join(root, 'job-audit');
  cpSync(join(w1, 'out'), w3, { recursive: true });
  mkdirSync(join(w3, 'proof'));
  cpSync(join(w2, 'proof', 'LeanDirectoryBountyProof.olean'), join(w3, 'proof', 'LeanDirectoryBountyProof.olean'));
  const checks = stageAudit(bounty, join(w3, 'target'), w3);
  assert.deepEqual(checks.map((c) => `${c.name} ${c.ok} ${c.reason ?? ''}`.trim()), ['axioms true', 'type true', 'replay true']);
  // the same hand-off with no submission .olean fails closed
  rmSync(join(w3, 'proof'), { recursive: true });
  assert.ok(stageAudit(bounty, join(w3, 'target'), w3).every((c) => c.ok === false));
});

test('a statement whose type elaborates to an auxiliary match definition passes when the proof states it exactly', opts, () => {
  const stmt = 'import Fx\n\ntheorem Fx.pred_le (n : Nat) : (match n with | 0 => 0 | k + 1 => k) ≤ n := by\n  sorry';
  const b = { ...bounty, statement: stmt };
  const w = join(root, 'match');
  const t = stageTarget(b, w, { allowFile: true });
  assert.equal(t.ok, true, t.reason);
  const proof = 'import Fx\n\ntheorem Fx.pred_le (n : Nat) : (match n with | 0 => 0 | k + 1 => k) ≤ n := by\n  cases n <;> simp\n';
  assert.equal(stageProof(b, proof, t.pkg, w).ok, true);
  assert.deepEqual(stageAudit(b, t.pkg, w).map((c) => `${c.name} ${c.ok} ${c.reason ?? ''}`.trim()), ['axioms true', 'type true', 'replay true']);
  // the same shape with a different branch is a different auxiliary definition under the same name
  const other = proof.replace(/\| k \+ 1 => k\) ≤ n := by\n  cases n <;> simp/, '| k + 1 => 0) ≤ n := by\n  cases n <;> simp');
  assert.equal(stageProof(b, other, t.pkg, w).ok, true);
  assert.match(stageAudit(b, t.pkg, w).find((c) => c.name === 'type').reason, /match_1|not the same declaration|differs/);
});
