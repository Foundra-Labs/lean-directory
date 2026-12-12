import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkEcosystem } from '../../registry/ecosystem-check.mjs';
import { auditSource, parseAudit } from '../audit-listing.mjs';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const listed = read('../../registry/ecosystem.json');
// The first three community submissions (lean-directory PRs 2-4), exactly as submitted.
const subs = read('./fixtures/submissions-2026-12-06.json').map((s) => s.entry);
// The live list without the fixture slugs, so these tests hold after the submissions are listed.
const base = listed.filter((e) => !subs.some((s) => s.slug === e.slug));
const fixed = (e) => ({ ...e, install: { ...e.install, lakeRequire: e.install.lakeRequire.replaceAll('\\n', '\n') } });

test('every listed tool passes', () => {
  assert.deepEqual(checkEcosystem(listed, ['svm-model']), []);
});

test('the double-escaped lakeRequire in the first submissions is caught, and passes once fixed', () => {
  for (const e of subs) {
    assert.match(checkEcosystem([e]).join('\n'), /literal \\n/);
    assert.deepEqual(checkEcosystem([fixed(e)]), []);
  }
});

test('each rule bites', () => {
  const base = fixed(subs[0]);
  const errs = (patch) => checkEcosystem([{ ...base, ...patch }]).join('\n');
  assert.match(errs({ slug: 'Bad_Slug' }), /slug must be/);
  assert.match(checkEcosystem([base, base]).join('\n'), /already taken/);
  assert.match(checkEcosystem([base], [base.slug]).join('\n'), /already taken/);
  assert.match(errs({ category: 'misc' }), /category/);
  assert.match(errs({ license: 'GPL-3.0' }), /license/);
  assert.match(errs({ summary: 'The official sBPF model.' }), /must not say/);
  assert.match(errs({ summary: 'An audited sBPF model.' }), /must not say/);
  assert.equal(errs({ summary: 'An unaudited sBPF model, not audited.' }), '');
  assert.match(errs({ packageName: 'someone/else' }), /packageName/);
  assert.match(errs({ repository: { ...base.repository, url: 'https://evil.example/x' } }), /repository.url/);
  assert.match(errs({ version: 'v1.0.0' }), /rev "main" must equal version/);
  assert.match(errs({ summary: undefined }), /missing "summary"/);
});

test('the axiom audit names the right modules and reads its own output', () => {
  const n = 'ab'.repeat(16);
  const src = auditSource(n, ['Sbpf.Alu64', 'proofs.DarkPool']);
  assert.match(src, /\{ module := `Sbpf\.Alu64 \}/);
  assert.match(src, /\{ module := `proofs\.DarkPool \}/);
  const hx = (x) => Buffer.from(x).toString('hex');
  assert.deepEqual(parseAudit(`LDBAD ${n} ${hx('foo')} ${hx('sorryAx')}\nLDAX ${n} -\nLDAX ${n} -\nLDAUDIT ${n} theorems=3 named=2 bad=1 init=0 mods=0 dup=0`, n), { theorems: 3, named: 2, bad: [{ theorem: 'foo', axiom: 'sorryAx' }], init: [], mods: [], dup: [], census: [{ axioms: [], theorems: 2 }], malformed: [] });
  assert.equal(parseAudit('error: unknown module', n), null);
});

test('a pull request builds exactly the one entry it adds, and unsafe values never reach the shell', async () => {
  const { listingTarget, checkTarget } = await import('../audit-listing.mjs');
  const pq = fixed(subs[1]);
  assert.deepEqual(listingTarget(base, [...base, pq]), { slug: 'solana-os-pq', repo: 'Solizardking/solana-os-pq', ref: 'main', subdir: 'formal', name: 'PqRegistry' });
  assert.throws(() => listingTarget(base, base), /found 0/);
  assert.throws(() => listingTarget(base, [...base, pq, fixed(subs[2])]), /found 2/);
  assert.throws(() => checkTarget({ repo: 'a/b; rm -rf ~', ref: 'main', subdir: '' }), /unsafe repo/);
  assert.throws(() => checkTarget({ repo: 'a/b', ref: '--upload-pack=x', subdir: '' }), /unsafe ref/);
  assert.throws(() => checkTarget({ repo: 'a/b', ref: 'main', subdir: '../..' }), /unsafe subdir/);
  assert.throws(() => checkTarget({ repo: 'a/b', ref: 'main', subdir: '/etc' }), /unsafe subdir/);
});

test('pulling from the public mirror adds new slugs only and keeps ours', async () => {
  const { merge } = await import('../pull-public-listings.mjs');
  const changed = { ...base[0], summary: 'edited on public' };
  const r = merge(base, [changed, ...base.slice(1), fixed(subs[2])]);
  assert.deepEqual(r.added.map((e) => e.slug), ['clawd-lean-solana-client']);
  assert.deepEqual(r.differing, [base[0].slug]);
  assert.equal(r.next[0].summary, base[0].summary);
  assert.equal(r.next.length, base.length + 1);
});

test('a listing never names a token; ordinary words and versions pass', () => {
  const base = fixed(subs[0]);
  const errs = (summary) => checkEcosystem([{ ...base, summary }]).join('\n');
  assert.match(errs('sBPF semantics by the $CLAWD team.'), /token ticker/);
  assert.match(errs('Mint So11111111111111111111111111111111111112 model.'), /token ticker/);
  assert.match(errs('Launch on pump.fun with proofs.'), /token ticker/);
  assert.equal(errs('ALU64 proved at u64 word size, v4.36.0, 4,200 cases.'), '');
});

test('a lakeRequire block that uses path is refused offline', () => {
  const e = fixed(subs[0]);
  const lr = '[[require]]\nname = "x"\npath = "../x"';
  assert.match(checkEcosystem([{ ...e, install: { ...e.install, lakeRequire: lr } }]).join('\n'), /not path/);
});

test('a listed lakefile with a path dependency or another package name fails before the build', async () => {
  const { checkLakefile } = await import('../audit-listing.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = (files) => {
    const d = mkdtempSync(join(tmpdir(), 'ld-lake-'));
    for (const [f, t] of Object.entries(files)) writeFileSync(join(d, f), t);
    return d;
  };
  // lean-multisig, PR 8: geppetto required by path.
  const multisig = dir({ 'lakefile.toml': 'name = "lean-multisig"\n\n[[require]]\nname = "geppetto"\npath = "../geppetto"\n' });
  assert.match(checkLakefile(multisig, 'lean-multisig').join(), /path dependencies \(\.\.\/geppetto\)/);
  // percolator-lean: lean-svm required by path from a lakefile.lean.
  const perc = dir({ 'lakefile.lean': 'import Lake\nopen Lake DSL\npackage «perc»\nrequire «lean-svm» from "../lean-svm"\n' });
  assert.match(checkLakefile(perc, 'perc').join(), /path dependencies/);
  const manifestOnly = dir({ 'lakefile.toml': 'name = "x"\n', 'lake-manifest.json': '{"packages":[{"type":"path","name":"dep"}]}' });
  assert.match(checkLakefile(manifestOnly, 'x').join(), /\(dep\)/);
  // geppetto, PR 9: the listing said Geppetto, the lakefile says geppetto.
  const gep = dir({ 'lakefile.toml': 'name = "geppetto"\n\n[[require]]\nname = "lean-svm"\ngit = "https://github.com/aeyakovenko/lean-svm"\nrev = "2cf9ab1"\n' });
  assert.match(checkLakefile(gep, 'Geppetto').join(), /name "Geppetto" must match the lakefile's package name "geppetto"/);
  assert.deepEqual(checkLakefile(gep, 'geppetto'), []);
  assert.deepEqual(checkLakefile(dir({ 'lakefile.lean': 'package «perc» where\nrequire x from git "https://e/x" @ "abc"\n' }), 'perc'), []);
  assert.deepEqual(checkLakefile(dir({}), 'x'), ['no lakefile.toml or lakefile.lean in the listed folder']);
});


test('a passing receipt records under its slug with its provenance; a failed, unnamed, commitless, stale or foreign one is refused', async () => {
  const { AUDIT_POLICY, recordReceipt } = await import('../audit-listing.mjs');
  const run = 'https://github.com/kaylum54/lean-directory/actions/runs/48';
  const listing = { slug: 'geppetto', repository: { owner: 'lean4kim', repo: 'geppetto' }, version: 'main', install: { lakeRequire: 'name = "geppetto"' } };
  const r = {
    slug: 'geppetto', repo: 'lean4kim/geppetto', ref: 'main', subdir: '', commit: 'c'.repeat(40), toolchain: 'leanprover/lean4:v4.36.0', policy: AUDIT_POLICY,
    digest: 'f'.repeat(64), exempt: [{ name: 'mathlib', rev: 'e'.repeat(40) }], dependencies: [], checkedModules: 20, modules: 18, theorems: 261, named: 114,
    ok: true, allowed: ['propext'], checkedAt: '2026-12-07T00:00:00Z', runId: 48, run,
  };
  const out = recordReceipt({ zeta: { commit: 'd'.repeat(40) } }, r, run, listing);
  assert.deepEqual(Object.keys(out), ['geppetto', 'zeta']);
  assert.deepEqual(out.geppetto, {
    repo: r.repo, ref: 'main', subdir: '', commit: r.commit, toolchain: r.toolchain, policy: AUDIT_POLICY, digest: r.digest, exempt: r.exempt, dependencies: [],
    checkedModules: 20, checkedAt: r.checkedAt, modules: 18, theorems: 261, named: 114, ok: true, axioms: ['propext'], run,
  });
  assert.throws(() => recordReceipt({}, { ...r, ok: false }, run, listing), /did not pass/);
  assert.throws(() => recordReceipt({}, { ...r, slug: 'manual' }, run, listing), /names no listing/);
  assert.throws(() => recordReceipt({}, { ...r, commit: null }, run, listing), /no full commit/);
  assert.throws(() => recordReceipt({}, { ...r, policy: AUDIT_POLICY - 1 }, run, listing), /policy/);
  assert.throws(() => recordReceipt({}, { ...r, digest: undefined }, run, listing), /digest/);
  for (const toolchain of [undefined, null, '']) assert.throws(() => recordReceipt({}, { ...r, toolchain }, run, listing), /toolchain/);
  assert.throws(() => recordReceipt({}, r, run, undefined), /no listing/);
  assert.throws(() => recordReceipt({}, { ...r, repo: 'evil/geppetto' }, run, listing), /evil\/geppetto/);
  assert.throws(() => recordReceipt({}, { ...r, subdir: 'x' }, run, listing), /subdir/);
  assert.throws(() => recordReceipt({}, { ...r, ref: 'v2' }, run, listing), /v2/);
  assert.throws(() => recordReceipt({}, { ...r, runId: 49 }, run, listing), /run 48/);
});

test('a CI record is accepted only from a successful verify-listing run whose receipt matches it field for field', async () => {
  const { provenanceError, runError } = await import('../audit-listing.mjs');
  const info = { status: 'completed', conclusion: 'success', path: '.github/workflows/verify-listing.yml', repository: { full_name: 'kaylum54/lean-directory' } };
  assert.equal(runError(info), null);
  assert.match(runError({ ...info, conclusion: 'failure' }), /failure/);
  assert.match(runError({ ...info, status: 'in_progress' }), /in_progress/);
  assert.match(runError({ ...info, path: '.github/workflows/other.yml' }), /other\.yml/);
  assert.match(runError({ ...info, repository: { full_name: 'someone/lean-directory' } }), /someone/);
  const rec = { repo: 'o/r', ref: 'main', subdir: '', commit: 'c'.repeat(40), toolchain: 't', policy: 2, digest: 'd'.repeat(64), exempt: [], dependencies: ['dep'], checkedModules: 2, checkedAt: 'now', modules: 1, theorems: 3, named: 2, ok: true, axioms: ['propext'], run: 'https://github.com/kaylum54/lean-directory/actions/runs/48' };
  const receipt = { ...rec, axioms: undefined, allowed: ['propext'], runId: 48, slug: 'x' };
  assert.equal(provenanceError(rec, info, receipt), null);
  for (const change of [{ axioms: [] }, { dependencies: [] }, { checkedModules: 9 }, { checkedAt: 'later' }]) {
    assert.match(provenanceError({ ...rec, ...change }, info, receipt), new RegExp(Object.keys(change)[0]));
  }
  assert.match(provenanceError(rec, { ...info, conclusion: 'failure' }, receipt), /failure/);
  assert.match(provenanceError(rec, info, { ...receipt, digest: 'e'.repeat(64) }), /digest/);
  assert.match(provenanceError(rec, info, { ...receipt, theorems: 4 }), /theorems/);
  assert.match(provenanceError(rec, info, { ...receipt, exempt: [{ name: 'mathlib', rev: 'a'.repeat(40) }] }), /exempt/);
  assert.match(provenanceError(rec, info, { ...receipt, runId: 47 }), /run/);
  assert.match(provenanceError(rec, info, null), /no receipt/);
});
