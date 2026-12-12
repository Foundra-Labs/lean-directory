import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.mjs';
import { REGISTRY } from '../../../registry/index.mjs';

const get = (path, headers = {}) => worker.fetch(new Request(`https://lean.directory${path}`, { headers }), {});

test('every registry tool has a page with its slug, summary and an X card', async () => {
  for (const t of REGISTRY.tools) {
    const res = await get(`/tools/${t.slug}`);
    assert.equal(res.status, 200, t.slug);
    const html = await res.text();
    assert.match(html, /twitter:card/);
    assert.ok(html.includes(`/tools/${t.slug}`), t.slug);
    assert.ok(!/>(undefined|NaN|null)<|"(undefined|NaN)"/.test(html), t.slug);
  }
});

test('page escapes registry text', async () => {
  const html = await (await get('/tools/percolator-lean')).text();
  assert.ok(!/<script>/i.test(html.replace(/<script src="\/theme\.js"><\/script>/, '')));
});

test('a browser opening /v1/tools/:slug is sent to the page; scripts and ?format=json get JSON', async () => {
  const nav = await get('/v1/tools/percolator-lean', { 'sec-fetch-dest': 'document' });
  assert.equal(nav.status, 302);
  assert.equal(nav.headers.get('location'), 'https://lean.directory/tools/percolator-lean');
  const bot = await get('/v1/tools/percolator-lean', { 'user-agent': 'Twitterbot/1.0' });
  assert.equal(bot.status, 302);
  const api = await get('/v1/tools/percolator-lean');
  assert.equal(api.status, 200);
  assert.equal((await api.json()).tool.slug, 'percolator-lean');
  const forced = await get('/v1/tools/percolator-lean?format=json', { 'sec-fetch-dest': 'document' });
  assert.equal(forced.status, 200);
  const verify = await get('/v1/tools/percolator-lean/verify', { 'sec-fetch-dest': 'document' });
  assert.equal(verify.status, 200);
});

test('a non-Lean tool (lakeRequire is a "#" note) gets no lakefile block and points at its README', async () => {
  const html = await (await get('/tools/aeneas')).text();
  assert.ok(!html.includes('lakefile.toml'));
  assert.ok(!html.includes('run <code>lake build</code>'));
  assert.ok(html.includes('Lean Directory lists this tool from its GitHub repository and has not built it. Follow its README to build it.'));
  assert.ok(html.includes('git clone https://github.com/AeneasVerif/aeneas.git'));
});

test('a kernel check with no CI run says it was checked locally', async () => {
  const html = await (await get('/tools/percolator-lean')).text();
  assert.ok(html.includes('Checked locally; no public CI run.'));
  const withRun = await (await get('/tools/hedgehog-lean')).text();
  assert.ok(!withRun.includes('Checked locally'));
  assert.ok(withRun.includes('The CI run that checked it'));
});

test('a kernel check shows what it trusted and when it needs a re-audit', async () => {
  const { checkOf } = await import('../src/tool-page.mjs');
  const base = { commit: 'c'.repeat(40), theorems: 3, named: 2, modules: 1, ok: true, axioms: [], run: null };
  const rows = (k) => Object.fromEntries(checkOf({ kernelCheck: k }).rows);
  const now = checkOf({ kernelCheck: { ...base, policy: 2, exempt: [{ name: 'mathlib', rev: 'e'.repeat(40) }] } });
  assert.equal(now.depsChecked, true);
  assert.equal(Object.fromEntries(now.rows).Trusted, `Lean toolchain, mathlib ${'e'.repeat(12)}`);
  assert.equal(rows({ ...base, policy: 2, exempt: [] }).Trusted, 'Lean toolchain');
  const old = checkOf({ kernelCheck: { ...base, reaudit: ['audit policy 1, current 2'] } });
  assert.equal(old.depsChecked, false);
  assert.equal(Object.fromEntries(old.rows)['Re-audit'], 'Pending: audit policy 1, current 2');
  assert.equal(old.stale, true);
  assert.equal(checkOf({ kernelCheck: { ...base, policy: 2, exempt: [] } }).stale, false);
  // a receipt from before the dependency audit keeps the old sentence; a current one says dependencies were checked
  const legacy = await (await get('/tools/hedgehog-lean')).text();
  assert.ok(legacy.includes('Packages it imports are trusted as built and not checked again.'));
  assert.ok(legacy.includes('Re-audit'));
});

test('a third-party kernel check is labelled apart from Core, and shows no badge while it waits for a re-audit', async () => {
  const eco = await (await get('/tools/hedgehog-lean')).text();
  // hedgehog-lean's record predates audit policy 3 (11 Dec 2026 audit findings C1, C2, M4, M5)
  assert.ok(eco.includes('Kernel check pending re-audit'));
  assert.ok(!eco.includes('Builds; kernel check by us'));
  assert.ok(eco.includes('third-party, not reviewed'));
  assert.ok(!eco.includes('Kernel check passed'));
  const core = await (await get('/tools/svm-model')).text();
  assert.ok(core.includes('Kernel check passed'));
  assert.ok(!core.includes('not reviewed'));
});

test('a kernel-checked listing shows its hygiene receipt: core and proof lines, escape hatches, not-proven list, what was not measured', async () => {
  const t = REGISTRY.tools.find((x) => x.slug === 'percolator-lean');
  const html = await (await get('/tools/percolator-lean')).text();
  assert.ok(html.includes('id="hygiene-h"'));
  assert.ok(html.includes(`${t.hygiene.coreLines.toLocaleString('en-GB')} core lines`));
  assert.ok(html.includes(`${t.hygiene.proofLines.toLocaleString('en-GB')} proof lines`));
  for (const k of ['sorry', 'native_decide', 'bv_decide', 'decide +kernel', 'ofReduceBool', 'trustCompiler', 'set_option maxHeartbeats', 'set_option maxRecDepth']) assert.ok(html.includes(`>${k}<`), k);
  assert.ok(html.includes('not measured'));
  for (const n of t.hygiene.notProven) assert.ok(html.includes(`href="${n.url}"`), n.url);
  assert.ok(html.includes(t.hygiene.rule));
  const api = await (await get('/v1/tools/percolator-lean')).json();
  assert.deepEqual(api.tool.hygiene, t.hygiene);
  const list = await (await get('/v1/tools?tier=core')).json();
  assert.ok(list.tools.every((x) => x.hygiene && Array.isArray(x.hygiene.axiomCensus)));
});

test('a core library shows its axiom census; a listing with no kernel check has no hygiene section', async () => {
  const core = await (await get('/tools/borsh-lean')).text();
  assert.ok(core.includes('id="hygiene-h"'));
  assert.match(core, /Axiom census/);
  const plain = await (await get('/tools/aeneas')).text();
  assert.ok(!plain.includes('id="hygiene-h"'));
});
