import { it } from 'node:test';
import assert from 'node:assert/strict';
import worker, { isRateLimited } from '../src/worker.mjs';

const PROG = '/v1/programs/TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

it('isRateLimited covers POSTs and live lookups, badges included, not registry reads', () => {
  assert.equal(isRateLimited('POST', '/mcp'), true);
  assert.equal(isRateLimited('POST', '/v1/firewall/check'), true);
  assert.equal(isRateLimited('GET', '/v1/mint/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), true);
  assert.equal(isRateLimited('GET', '/api/inspect'), true);
  assert.equal(isRateLimited('GET', PROG), true);
  assert.equal(isRateLimited('GET', `${PROG}/badge.svg`), true);
  assert.equal(isRateLimited('GET', '/v1/tools'), false);
  assert.equal(isRateLimited('OPTIONS', '/mcp'), false);
});

it('a refused limiter answers 429 keyed by client IP; free routes never consult it', async () => {
  const keys = [];
  const env = { RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) } };
  const res = await worker.fetch(new Request('https://lean.directory/v1/firewall/check', {
    method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.7', 'content-type': 'application/json' }, body: '{}',
  }), env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  assert.equal((await res.json()).errorCode, 'RATE_LIMITED');
  assert.deepEqual(keys, ['203.0.113.7']);

  const free = await worker.fetch(new Request('https://lean.directory/v1/tools'), env);
  assert.equal(free.status, 200);
  assert.deepEqual(keys, ['203.0.113.7']);
});

it('a badge counts against the limit on a cache miss and stays free on a cache hit', async () => {
  const keys = [];
  const env = { RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) } };
  const badge = () => worker.fetch(new Request(`https://lean.directory${PROG}/badge.svg`, { headers: { 'cf-connecting-ip': '203.0.113.8' } }), env);
  const saved = globalThis.caches;
  try {
    globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
    assert.equal((await badge()).status, 429);
    assert.deepEqual(keys, ['203.0.113.8']);
    const body = { ok: true, apiVersion: 'v1', programId: PROG.slice(13), cluster: 'mainnet-beta', status: 'unverified' };
    globalThis.caches = { default: { match: async () => new Response(JSON.stringify(body)), put: async () => {} } };
    const hit = await badge();
    assert.equal(hit.status, 200);
    assert.match(hit.headers.get('content-type'), /svg/);
    assert.deepEqual(keys, ['203.0.113.8']);
  } finally {
    globalThis.caches = saved;
  }
});

it('the /programs page counts against the same per-IP limit as /v1/programs', async () => {
  const keys = [];
  const env = { RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) } };
  const res = await worker.fetch(new Request('https://lean.directory/programs', { headers: { 'cf-connecting-ip': '203.0.113.9' } }), env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  assert.deepEqual(keys, ['203.0.113.9']);
});
