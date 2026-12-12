// Contract: registrySha256 in the served registry is the digest build-registry.mjs defines over the served tools,
// ignores a refresh that moves only timestamps, and moves with any content change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REGISTRY } from '../../registry/index.mjs';
import { registryDigest } from '../build-registry.mjs';

const digest = registryDigest;
const clone = () => structuredClone(REGISTRY.tools);
const TS = new Set(['pushedAt', 'indexedAt', 'checkedAt', 'generatedAt', 'verifiedAt', 'lakeBuildMs', 'axiomAuditMs']);
const retime = (v) => { if (Array.isArray(v)) v.forEach(retime); else if (v && typeof v === 'object') for (const k of Object.keys(v)) { if (TS.has(k)) v[k] = typeof v[k] === 'number' ? v[k] + 1 : '2099-01-01T00:00:00Z'; else retime(v[k]); } };

test('the shipped registrySha256 equals the digest recomputed from the shipped tools', () => {
  // Catches: hashable() or the hashed set drifting from what index.json was built with (the digest no longer proves the served tool set).
  assert.equal(digest(REGISTRY.tools), REGISTRY.registrySha256);
});

test('a timestamp-only refresh keeps the digest and any content change moves it', () => {
  // Catches: hashable() hashing refresh times (every ecosystem refresh churns the digest) or ignoring real content.
  const eco = (t) => t.tier === 'ecosystem';
  const hasTs = REGISTRY.tools.filter(eco).some((t) => /"(pushedAt|indexedAt|checkedAt)"/.test(JSON.stringify(t)));
  assert.ok(hasTs, 'fixture is not vacuous: a shipped listing carries refresh timestamps');
  const a = clone(); retime(a);
  assert.notDeepEqual(a, REGISTRY.tools);
  assert.equal(digest(a), REGISTRY.registrySha256);

  const mutate = { summary: (t) => { t.summary += ' x'; }, stars: (t) => { t.github = { ...(t.github ?? {}), stars: (t.github?.stars ?? 0) + 1 }; }, slug: (t) => { t.slug += '2'; }, kernel: (t) => { t.kernelCheck = { ...(t.kernelCheck ?? {}), commit: 'f'.repeat(40) }; } };
  for (const [name, f] of Object.entries(mutate)) {
    const b = clone(); f(b.find(eco)); assert.notEqual(digest(b), REGISTRY.registrySha256, name);
  }
  const core = clone(); core.find((t) => t.tier === 'core').verification.sourceSha256 = '0'.repeat(64);
  assert.notEqual(digest(core), REGISTRY.registrySha256, 'core source hash');
  const reordered = clone(); const i = reordered.findIndex(eco); [reordered[i], reordered[i + 1]] = [reordered[i + 1], reordered[i]];
  assert.notEqual(digest(reordered), REGISTRY.registrySha256, 'order');
});
