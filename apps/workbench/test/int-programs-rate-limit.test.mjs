// Integration: the /programs page and its per-IP limit through the real Worker, with the network stubbed out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.mjs';

const limiter = (success) => { const keys = []; return { keys, RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success }) } }; };
const page = (path, env, ip) => worker.fetch(new Request(`https://lean.directory${path}`, { headers: ip ? { 'cf-connecting-ip': ip } : {} }), env);
async function offline(fn) {
  const real = globalThis.fetch; const calls = [];
  globalThis.fetch = async (u) => { calls.push(String(u)); return new Response('unavailable', { status: 503 }); };
  try { return await fn(calls); } finally { globalThis.fetch = real; }
}

test('a limited client gets 429 before the page reads any upstream, with and without a trailing slash', async () => {
  // Catches: the limiter check moved after renderProgramsPage (upstream OtterSec/RPC reads still spent) or slash path unlimited.
  await offline(async (calls) => {
    for (const p of ['/programs', '/programs/']) {
      const l = limiter(false);
      const res = await page(p, l, '203.0.113.20');
      assert.equal(res.status, 429, p);
      assert.deepEqual(l.keys, ['203.0.113.20']);
    }
    assert.deepEqual(calls, [], 'no upstream request was made for a refused client');
  });
});

test('an allowed client gets the page after exactly one limiter call; a missing IP header shares one key; no binding means no limit', async () => {
  // Catches: the limiter consulted twice per view, a crash without cf-connecting-ip, or a 429 when the binding is absent (local dev).
  await offline(async () => {
    const l = limiter(true);
    const ok = await page('/programs', l);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /html/);
    assert.deepEqual(l.keys, ['unknown']);
    const none = await page('/programs', {});
    assert.equal(none.status, 200);
  });
});

test('the page limit does not spend the limiter on other pages', async () => {
  // Catches: the limit being attached to every GET page (the refactor of the inline check into rateLimitRefusal).
  const l = limiter(false);
  for (const p of ['/statements', '/fund', '/bounties', '/v1/tools']) assert.equal((await page(p, l, '203.0.113.21')).status, 200, p);
  assert.deepEqual(l.keys, []);
});
