import { it } from 'node:test';
import assert from 'node:assert/strict';
import worker, { isRateLimited } from '../src/worker.mjs';

const PROG = '/v1/programs/TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

it('isRateLimited covers POSTs and live lookups, not badges or registry reads', () => {
  assert.equal(isRateLimited('POST', '/mcp'), true);
  assert.equal(isRateLimited('POST', '/v1/firewall/check'), true);
  assert.equal(isRateLimited('GET', '/v1/mint/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), true);
  assert.equal(isRateLimited('GET', '/api/inspect'), true);
  assert.equal(isRateLimited('GET', PROG), true);
  assert.equal(isRateLimited('GET', '/v1/github/toolchain'), true);
  assert.equal(isRateLimited('GET', '/v1/github/pins'), true);
  assert.equal(isRateLimited('OPTIONS', '/v1/github/toolchain'), false);
  assert.equal(isRateLimited('GET', `${PROG}/badge.svg`), false);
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
