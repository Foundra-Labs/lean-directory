import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkEcosystem } from '../../registry/ecosystem-check.mjs';
import { auditSource, parseAudit } from '../audit-listing.mjs';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const listed = read('../../registry/ecosystem.json');
// The first three community submissions (lean-directory PRs 2-4), exactly as submitted.
const subs = read('./fixtures/submissions-2026-12-06.json').map((s) => s.entry);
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
  const src = auditSource(['Sbpf.Alu64', '«proofs».DarkPool']);
  assert.match(src, /^import Sbpf\.Alu64$/m);
  assert.match(src, /`«proofs»\.DarkPool/);
  assert.deepEqual(parseAudit('LDBAD foo sorryAx\nLDAUDIT theorems=3 named=2'), { theorems: 3, named: 2, bad: [{ theorem: 'foo', axiom: 'sorryAx' }] });
  assert.equal(parseAudit('error: unknown module'), null);
});

test('a pull request builds exactly the one entry it adds, and unsafe values never reach the shell', async () => {
  const { listingTarget, checkTarget } = await import('../audit-listing.mjs');
  const pq = fixed(subs[1]);
  assert.deepEqual(listingTarget(listed, [...listed, pq]), { slug: 'solana-os-pq', repo: 'Solizardking/solana-os-pq', ref: 'main', subdir: 'formal' });
  assert.throws(() => listingTarget(listed, listed), /found 0/);
  assert.throws(() => listingTarget(listed, [...listed, pq, fixed(subs[2])]), /found 2/);
  assert.throws(() => checkTarget({ repo: 'a/b; rm -rf ~', ref: 'main', subdir: '' }), /unsafe repo/);
  assert.throws(() => checkTarget({ repo: 'a/b', ref: '--upload-pack=x', subdir: '' }), /unsafe ref/);
  assert.throws(() => checkTarget({ repo: 'a/b', ref: 'main', subdir: '../..' }), /unsafe subdir/);
  assert.throws(() => checkTarget({ repo: 'a/b', ref: 'main', subdir: '/etc' }), /unsafe subdir/);
});

test('pulling from the public mirror adds new slugs only and keeps ours', async () => {
  const { merge } = await import('../pull-public-listings.mjs');
  const changed = { ...listed[0], summary: 'edited on public' };
  const r = merge(listed, [changed, ...listed.slice(1), fixed(subs[2])]);
  assert.deepEqual(r.added.map((e) => e.slug), ['clawd-lean-solana-client']);
  assert.deepEqual(r.differing, [listed[0].slug]);
  assert.equal(r.next[0].summary, listed[0].summary);
  assert.equal(r.next.length, listed.length + 1);
});

test('a listing never names a token; ordinary words and versions pass', () => {
  const base = fixed(subs[0]);
  const errs = (summary) => checkEcosystem([{ ...base, summary }]).join('\n');
  assert.match(errs('sBPF semantics by the $CLAWD team.'), /token ticker/);
  assert.match(errs('Mint So11111111111111111111111111111111111112 model.'), /token ticker/);
  assert.match(errs('Launch on pump.fun with proofs.'), /token ticker/);
  assert.equal(errs('ALU64 proved at u64 word size, v4.36.0, 4,200 cases.'), '');
});
