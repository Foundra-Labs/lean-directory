import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkTool, parsePin } from '../check-pins.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const REV = 'c9c1ec5cfde2fbe2616e056b944106e34d95c5a7';
const tool = (rev) => ({
  slug: 'demo',
  install: { lakeRequire: `[[require]]\nname = "demo"\ngit = "https://github.com/kaylum54/lean-directory"\nsubDir = "packages/demo"\nrev = "${rev}"` },
  verification: { files: [{ path: 'A.lean', sha256: sha('new') }] },
});

test('checkTool passes when the pinned rev serves the receipted bytes and fails when it does not', async () => {
  const urls = [];
  assert.deepEqual(await checkTool(tool(REV), async (u) => { urls.push(u); return Buffer.from('new'); }), []);
  assert.deepEqual(urls, [`https://raw.githubusercontent.com/kaylum54/lean-directory/${REV}/packages/demo/A.lean`]);
  const bad = await checkTool(tool('v0.6.0'), async () => Buffer.from('old'));
  assert.equal(bad.length, 1);
  assert.match(bad[0].reason, /at v0\.6\.0 sha256/);
  assert.match((await checkTool(tool(REV), async () => { throw new Error('HTTP 404'); }))[0].reason, /fetch .* failed: HTTP 404/);
});

test('every core library pins a full commit sha on the public repo', () => {
  const { tools } = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'index.json'), 'utf8'));
  const core = tools.filter((t) => t.tier === 'core');
  assert.equal(core.length, 8);
  for (const t of core) {
    const pin = parsePin(t.install.lakeRequire);
    assert.equal(pin.git, 'https://github.com/kaylum54/lean-directory', t.slug);
    assert.match(pin.rev, /^[0-9a-f]{40}$/, `${t.slug}: a tag can move or not exist yet; pin the commit the receipt hashes`);
  }
});
