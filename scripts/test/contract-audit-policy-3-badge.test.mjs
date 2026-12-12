// Audit policy 3 contract: a kernel-check record from an older policy shows no "kernel check by us" badge on either
// surface that renders one, the Worker's tool page (tool-page.mjs) and the listing rows in public/app.js.
// LD_APP_JS=<path> reads a patched copy of app.js (break checks only). Report: docs/testing/features/audit-policy-3.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AUDIT_POLICY } from '../audit-listing.mjs';
import { REGISTRY } from '../../registry/index.mjs';
import { renderToolPage } from '../../apps/workbench/src/tool-page.mjs';

const appJs = readFileSync(process.env.LD_APP_JS ? resolve(process.env.LD_APP_JS) : new URL('../../apps/workbench/public/app.js', import.meta.url), 'utf8');
/** app.js's own kernelLine, with the esc and fmt it uses, lifted out of the browser script. */
const kernelLine = (() => {
  const grab = (re) => { const m = appJs.match(re); assert.ok(m, `app.js no longer has ${re}`); return m[0]; };
  const src = [grab(/^const esc = .*$/m), grab(/^const fmt = .*$/m), grab(/^function kernelLine\(t\) \{[\s\S]*?^\}/m)].join('\n');
  return new Function(`${src}\nreturn kernelLine;`)();
})();

const stale = REGISTRY.tools.filter((t) => t.kernelCheck && (t.kernelCheck.policy ?? 1) < AUDIT_POLICY);

// Catches: app.js dropping the reaudit guard, which would put the badge back on every pre-policy-3 listing row.
test('no listing row shows the badge for a record from an older audit policy', () => {
  assert.ok(stale.length > 0, 'control: the registry holds pre-policy-3 records');
  for (const t of stale) assert.equal(kernelLine(t), '', t.slug);
  // control: the lifted kernelLine still draws the badge for a current record
  const k = stale[0].kernelCheck;
  assert.match(kernelLine({ kernelCheck: { ...k, policy: AUDIT_POLICY, reaudit: undefined } }), /kernel check by us/);
});

// Catches: build-registry not flagging an old record, or the tool page ignoring the flag.
test('every pre-policy-3 record is flagged and its tool page says pending re-audit, not kernel check by us', async () => {
  for (const t of stale) {
    assert.ok(t.kernelCheck.reaudit?.some((r) => r.startsWith('audit policy')), t.slug);
    const html = await renderToolPage(t.slug).text();
    assert.ok(html.includes('Kernel check pending re-audit'), t.slug);
    assert.ok(!html.includes('kernel check by us'), t.slug);
  }
});
