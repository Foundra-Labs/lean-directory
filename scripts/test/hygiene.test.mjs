import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bountyBuild, ciBuildSeconds, CLASSIFY_RULE, codeOnly, hygieneOf, NOT_MEASURED, readTree, scanCommit, scanDocs, scanLean } from '../hygiene.mjs';
import { auditSource, parseAudit } from '../audit-listing.mjs';
import { REGISTRY } from '../../registry/index.mjs';

const N = 'a'.repeat(32);

test('codeOnly blanks nested block comments, line comments and string contents, keeps lines and char literals', () => {
  const src = 'def a := 1 /- sorry /- nested -/ sorry -/ -- sorry\ndef b := "sorry \\" sorry"\ndef c := \'"\' -- x\ntheorem h\' : True := trivial';
  const out = codeOnly(src);
  assert.equal(out.split('\n').length, 4);
  assert.ok(!/sorry/.test(out), out);
  assert.match(out, /def c := '"'/);
  assert.match(out, /theorem h' : True/);
  assert.match(codeOnly('x := "a" ++ "sorry"', { strings: false }), /sorry/);
});

test('scanLean counts escape hatches and options on code only, with the values set', () => {
  const r = scanLean([{ path: 'A.lean', src: [
    'def f := 1 -- sorry native_decide',
    '/-- admit bv_decide -/',
    'def s := "ofReduceBool trustCompiler sorry"',
    'set_option maxHeartbeats 400000 in',
    'theorem t : 1 = 1 := by native_decide',
    'theorem u : 1 = 1 := by decide +kernel',
    'set_option maxHeartbeats 800000',
    'set_option maxRecDepth 2000',
    'theorem v : True := sorry',
    'theorem w : True := by admit',
    'theorem x : 2 = 2 := by bv_decide',
    'theorem y := Lean.ofReduceBool',
    'theorem z := Lean.trustCompiler',
    'set_option maxHeartbeats 400000 in',
    'theorem q : True := trivial',
  ].join('\n') }]);
  assert.deepEqual(r.counts, { sorry: 1, admit: 1, native_decide: 1, bv_decide: 1, 'decide +kernel': 1, ofReduceBool: 1, trustCompiler: 1, 'set_option maxHeartbeats': 3, 'set_option maxRecDepth': 1 });
  assert.deepEqual(r.maxHeartbeats, [400000, 800000]);
  assert.deepEqual(r.maxRecDepth, [2000]);
  assert.equal(r.hits.length, 11);
  assert.deepEqual(r.hits.find((h) => h.token === 'native_decide'), { token: 'native_decide', file: 'A.lean', line: 5 });
  assert.deepEqual(r.hits.find((h) => h.line === 4), { token: 'set_option maxHeartbeats 400000', file: 'A.lean', line: 4 });
  // a def the repo names admit is a name, not the tactic
  const named = scanLean([{ path: 'B.lean', src: 'def admit (n : Nat) := n\ntheorem t : admit 1 = 1 := by simp [admit]' }]);
  assert.equal(named.counts.admit, 0);
});

test('scanLean splits core and proof lines by the stated rule', () => {
  const r = scanLean([
    // mixed file: import and def lines are core, theorem lines are proof, comment and blank lines are neither
    { path: 'Pkg/Core.lean', src: 'import Foo\n\n-- a comment\ndef f (n : Nat) : Nat :=\n  n + 1\n\ntheorem f_pos : 0 < f 0 := by\n  simp [f]\ndef g := 2' },
    // a file under Verify/ is all proof
    { path: 'Pkg/Verify/Spec.lean', src: 'import Pkg.Core\ndef spec := 1\ntheorem a : spec = 1 := rfl' },
    // a file that declares only theorems is all proof, its import included
    { path: 'Pkg/Lemmas.lean', src: 'import Pkg.Core\nnamespace X\n@[simp] theorem b : True := trivial\nend X' },
  ]);
  assert.equal(r.leanFiles, 3);
  assert.equal(r.coreLines, 4);
  assert.equal(r.proofLines, 2 + 3 + 4);
  assert.match(CLASSIFY_RULE, /Verify\//);
});

test('scanDocs finds the repo\'s own "not proven" headings and a stated core size, with file and line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hyg-'));
  writeFileSync(join(dir, 'README.md'), '# Thing\n\nThe core is 2,700 lines of Lean.\n\n## What is not promised\n\n- oracle\n');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'SCOPE.md'), 'intro\n### Limitations\n');
  mkdirSync(join(dir, '.lake'));
  writeFileSync(join(dir, '.lake', 'X.md'), '## Not proven\n');
  const r = scanDocs(readTree(dir, '.md'), 'https://github.com/o/r', 'c'.repeat(40));
  assert.deepEqual(r.notProven, [
    { heading: 'What is not promised', file: 'README.md', line: 5, url: `https://github.com/o/r/blob/${'c'.repeat(40)}/README.md#L5` },
    { heading: 'Limitations', file: 'docs/SCOPE.md', line: 2, url: `https://github.com/o/r/blob/${'c'.repeat(40)}/docs/SCOPE.md#L2` },
  ]);
  assert.deepEqual(r.statedCore, { text: 'The core is 2,700 lines of Lean.', file: 'README.md', line: 3, url: `https://github.com/o/r/blob/${'c'.repeat(40)}/README.md#L3` });
  const none = scanDocs(readTree(mkdtempSync(join(tmpdir(), 'hyg-')), '.md'), null, null);
  assert.deepEqual(none, { notProven: [], statedCore: null });
});

test('ciBuildSeconds reads the build step of a verify-listing run, or null', () => {
  const jobs = { jobs: [{ name: 'build', steps: [
    { name: 'Pick the listing to build', started_at: '2026-12-06T09:08:10Z', completed_at: '2026-12-06T09:08:10Z' },
    { name: 'Build the listed repository', started_at: '2026-12-06T09:08:10Z', completed_at: '2026-12-06T09:09:38Z' },
  ] }] };
  assert.equal(ciBuildSeconds(jobs), 88);
  assert.equal(ciBuildSeconds({ jobs: [] }), null);
});

test('hygieneOf fills what was not measured', () => {
  const h = hygieneOf({ leanFiles: 1, coreLines: 2, proofLines: 3, counts: {}, maxHeartbeats: [], maxRecDepth: [], notProven: [], statedCore: null }, null);
  assert.equal(h.rule, CLASSIFY_RULE);
  assert.equal(h.axiomCensus, NOT_MEASURED);
  assert.deepEqual(h.build, { slowestFile: NOT_MEASURED, lakeBuild: NOT_MEASURED, ciBuildStepSeconds: NOT_MEASURED });
  const census = [{ axioms: [], theorems: 2 }];
  assert.deepEqual(hygieneOf({ build: { ciBuildStepSeconds: 88, run: 'r' } }, census).build, { slowestFile: NOT_MEASURED, lakeBuild: NOT_MEASURED, ciBuildStepSeconds: 88, run: 'r' });
  assert.deepEqual(hygieneOf({}, census).axiomCensus, census);
});

test('the audit program prints an axiom census line per named theorem, read only with the nonce', () => {
  const hx = (x) => Buffer.from(x).toString('hex');
  assert.match(auditSource(N, ['M']), new RegExp(`LDAX ${N}`));
  const out = [
    `LDAX ${N} ${hx('propext')},${hx('Quot.sound')}`, `LDAX ${N} -`, `LDAX ${N} ${hx('Quot.sound')},${hx('propext')}`, `LDAX ${'b'.repeat(32)} sorryAx`,
    `LDAUDIT ${N} theorems=4 named=3 bad=0 init=0 mods=0 dup=0`,
  ].join('\n');
  assert.deepEqual(parseAudit(out, N).census, [{ axioms: [], theorems: 1 }, { axioms: ['Quot.sound', 'propext'], theorems: 2 }]);
});

test('every core library and kernel-checked listing carries a hygiene section from the scan', () => {
  const withSection = REGISTRY.tools.filter((t) => t.tier === 'core' || t.kernelCheck);
  assert.ok(withSection.length >= 20);
  for (const t of withSection) {
    const h = t.hygiene;
    assert.ok(h, t.slug);
    assert.equal(h.rule, CLASSIFY_RULE, t.slug);
    assert.ok(Number.isInteger(h.coreLines) && Number.isInteger(h.proofLines) && h.leanFiles > 0, t.slug);
    assert.equal(Object.keys(h.counts).length, 9, t.slug);
    assert.equal(h.build.slowestFile, NOT_MEASURED, t.slug);
    if (t.kernelCheck) assert.equal(h.commit, t.kernelCheck.commit, t.slug);
    // Core libraries refuse sorry at build time, and the audit that runs on them prints the census.
    if (t.tier === 'core') { assert.equal(h.counts.sorry, 0, t.slug); assert.ok(Array.isArray(h.axiomCensus), t.slug); }
  }
  for (const t of REGISTRY.tools.filter((x) => x.tier !== 'core' && !x.kernelCheck)) assert.equal(t.hygiene, undefined, t.slug);
});

// Review findings (listing receipts red team, report private): raw strings, name suppression, scans of committed blobs only.
test('raw strings end at their own delimiter, so an embedded quote cannot hide later code (sol 1, astra 2)', () => {
  const r = scanLean([{ path: 'A.lean', src: 'def msg := r#"contains " a quote"#\ntheorem bad : False := by sorry' }]);
  assert.equal(r.counts.sorry, 1);
  assert.deepEqual(r.hits, [{ token: 'sorry', file: 'A.lean', line: 2 }]);
  const src = 'def a := r##"x "# /- -- \\" sorry"##\ndef b := r"\\"\ndef c := r"-- /-"\ndef tail := 0';
  const out = codeOnly(src);
  assert.equal(out.split('\n').length, 4);
  assert.ok(!/sorry|--|\/-/.test(out), out);
  assert.match(out, /def tail := 0/);
  assert.match(codeOnly(src, { strings: false }), /r##"x "# \/- -- \\" sorry"##/);
  assert.match(codeOnly('def r := "sorry"'), /def r := " {5}"/);
});

test('a declaration named like a tactic hides only itself and references to it, not the tactic elsewhere (sol 2, astra 1)', () => {
  const r = scanLean([
    { path: 'Helper.lean', src: 'namespace X\ndef admit := 0\nend X' },
    { path: 'Bad.lean', src: 'theorem bad : False := by admit' },
  ]);
  assert.equal(r.counts.admit, 1);
  assert.deepEqual(r.hits, [{ token: 'admit', file: 'Bad.lean', line: 1 }]);
  const refs = scanLean([
    { path: 'Helper.lean', src: 'namespace X\ndef admit (n : Nat) := n\ntheorem t : admit 1 = 1 := rfl\nend X' },
    { path: 'Use.lean', src: 'theorem u : X.admit 1 = 1 := rfl\nopen X in\ntheorem v : admit 1 = 1 := rfl\ntheorem w : True := by admit' },
  ]);
  assert.equal(refs.counts.admit, 1);
  assert.deepEqual(refs.hits, [{ token: 'admit', file: 'Use.lean', line: 4 }]);
});

test('scanCommit reads only the blobs committed at the commit: edited and untracked files never count (sol 3, astra 3)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'hyg-git-'));
  const git = (...a) => { const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q');
  mkdirSync(join(repo, 'pkg'));
  writeFileSync(join(repo, 'pkg', 'A.lean'), 'def a := 1\ntheorem t : a = 1 := rfl\n');
  writeFileSync(join(repo, 'pkg', 'README.md'), '# A\n\nThe core is 1 lines.\n');
  git('add', '.');
  git('commit', '-q', '-m', 'c');
  const commit = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'pkg', 'A.lean'), 'def a := 1\ndef b := 2\ntheorem t : a = 1 := sorry\n');
  writeFileSync(join(repo, 'pkg', 'B.lean'), 'theorem u : False := by admit\n');
  writeFileSync(join(repo, 'pkg', 'README.md'), '# A\n\n## Not proven\n\nThe core is 9 lines.\n');
  writeFileSync(join(repo, 'pkg', 'EXTRA.md'), '## Limitations\n');
  const r = scanCommit(repo, commit, 'pkg', 'https://github.com/o/r');
  assert.equal(r.leanFiles, 1);
  assert.equal(r.coreLines, 1);
  assert.equal(r.proofLines, 1);
  assert.equal(r.counts.sorry + r.counts.admit, 0);
  assert.deepEqual(r.notProven, []);
  assert.deepEqual(r.statedCore, { text: 'The core is 1 lines.', file: 'README.md', line: 3, url: `https://github.com/o/r/blob/${commit}/README.md#L3` });
  assert.equal(scanCommit(repo, commit, '', null).leanFiles, 1);
  assert.throws(() => scanCommit(repo, 'f'.repeat(40), '', null));
});

test('bountyBuild takes a bounty build time only from a successful build step of a dispatched verify-listing run on its target', () => {
  const b = { id: 'b-029', repo: 'https://github.com/kaylum54/lean-directory', commit: 'c'.repeat(40), package_dir: 'docs/case-studies/spl-stake-pool/lean' };
  const run = { repository: { full_name: 'kaylum54/lean-directory' }, path: '.github/workflows/verify-listing.yml', event: 'workflow_dispatch', display_title: `Re-check spl-stake-pool at ${b.commit}`, html_url: 'https://github.com/kaylum54/lean-directory/actions/runs/1' };
  const jobs = (conclusion) => ({ jobs: [{ name: 'build', steps: [{ name: 'Build the listed repository', conclusion, started_at: '2026-12-13T09:00:00Z', completed_at: '2026-12-13T09:07:01Z' }] }, { name: 'audit', conclusion: 'failure', steps: [] }] });
  assert.deepEqual(bountyBuild(run, jobs('success'), b), { ci_build_seconds: 421, ci_build_run: run.html_url });
  assert.throws(() => bountyBuild(run, jobs('failure'), b), /did not succeed/);
  assert.throws(() => bountyBuild({ ...run, display_title: `Re-check orca-whirlpools at ${b.commit}` }, jobs('success'), b), /slug=spl-stake-pool/);
  assert.throws(() => bountyBuild({ ...run, display_title: 'Re-check spl-stake-pool at main' }, jobs('success'), b), /expected/);
  assert.throws(() => bountyBuild({ ...run, path: '.github/workflows/verify.yml' }, jobs('success'), b), /verify-listing/);
  assert.throws(() => bountyBuild({ ...run, repository: { full_name: 'someone/lean-directory' } }, jobs('success'), b), /verify-listing/);
  assert.throws(() => bountyBuild(run, jobs('success'), { ...b, repo: 'https://github.com/x/y' }), /only targets/);
});

test('verify-listing fetches the Mathlib cache before lake build, and times the build step without the copy', () => {
  const w = readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'verify-listing.yml'), 'utf8').replace(/\r\n/g, '\n');
  const build = w.slice(w.indexOf('- name: Build the listed repository'), w.indexOf('- name: Collect the built files'));
  assert.ok(build.indexOf('lake exe cache get') > 0 && build.indexOf('lake exe cache get') < build.indexOf('timeout 45m lake build'));
  assert.match(build, /p\.name === 'mathlib'/);
  assert.doesNotMatch(build, /cp -r/);
});
