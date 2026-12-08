import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PRESET_MINTS } from '../../../packages/mint-proof/src/index.mjs';
import { handleMintRequest, mintCacheKey, parseMintRequest } from '../src/mint-route.mjs';
import { createUpstreamBudget, requestKey } from '../src/upstream-budget.mjs';
import { readBodyLimited, readJsonLimited } from '../src/body-limit.mjs';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const OTHERS = Object.keys(PRESET_MINTS).filter((k) => k !== USDC && k !== BONK);
const SECRET = 'SECRETKEY123';
const ENV = { SOLANA_RPC_URL: `https://rpc.example.test/v1/?api-key=${SECRET}` };

// Fake Solana RPC: preset mints exist, every other account is absent.
function fakeRpc({ delayMs = 0, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (status !== 200) return new Response('slow down', { status });
    const { method, params } = JSON.parse(init.body);
    assert.equal(method, 'getMultipleAccounts');
    const value = params[0].map((a) =>
      PRESET_MINTS[a] ? { owner: PRESET_MINTS[a].programId, lamports: 1, data: [PRESET_MINTS[a].dataBase64, 'base64'] } : null
    );
    return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 480000000 }, value } });
  };
  return { fetchImpl, calls };
}

function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(key) {
      const r = store.get(key);
      return r ? r.clone() : undefined;
    },
    async put(key, res) {
      store.set(key, res.clone());
    },
  };
}

const get = (path, opts, env = ENV) => handleMintRequest(new Request(`http://127.0.0.1${path}`), env, opts);

async function assertNoSecret(res) {
  const text = await res.clone().text();
  assert.ok(!text.includes(SECRET) && !text.includes('rpc.example.test'), `body leaked RPC URL: ${text}`);
  for (const [k, v] of res.headers) assert.ok(!v.includes(SECRET) && !v.includes('rpc.example.test'), `header ${k} leaked`);
}

describe('upstream budget', () => {
  it('cache-miss budget exhaustion returns 503 + Retry-After without calling upstream', async () => {
    const rpc = fakeRpc();
    const fetchImpl = createUpstreamBudget({ fetchImpl: rpc.fetchImpl, maxCalls: 2 });
    const cache = fakeCache();
    assert.equal((await get(`/v1/mint/${USDC}`, { fetchImpl, cache })).status, 200);
    assert.equal((await get(`/v1/mint/${BONK}`, { fetchImpl, cache })).status, 200);
    const res = await get(`/v1/mint/${OTHERS[0]}`, { fetchImpl, cache });
    assert.equal(res.status, 503);
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.errorCode, 'UPSTREAM_BUDGET_EXHAUSTED');
    assert.equal(rpc.calls.length, 2);
    assert.equal(cache.store.has(mintCacheKey(parseMintRequest(new URL(`http://x/v1/mint/${OTHERS[0]}`)))), false);
  });

  it('a concurrent duplicate burst is coalesced to one upstream fetch', async () => {
    const rpc = fakeRpc({ delayMs: 20 });
    const fetchImpl = createUpstreamBudget({ fetchImpl: rpc.fetchImpl });
    const responses = await Promise.all(Array.from({ length: 20 }, () => get(`/v1/mint/${USDC}`, { fetchImpl, cache: fakeCache() })));
    assert.equal(rpc.calls.length, 1);
    for (const r of responses) assert.equal(r.status, 200);
    assert.equal(fetchImpl.stats.coalesced, 19);
  });

  it('concurrency cap fails fast with 503', async () => {
    const rpc = fakeRpc({ delayMs: 20 });
    const fetchImpl = createUpstreamBudget({ fetchImpl: rpc.fetchImpl, maxConcurrent: 1 });
    const both = await Promise.all([get(`/v1/mint/${USDC}`, { fetchImpl }), get(`/v1/mint/${BONK}`, { fetchImpl })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 503]);
    const rejected = both.find((r) => r.status === 503);
    assert.equal((await rejected.json()).errorCode, 'UPSTREAM_CONCURRENCY_LIMIT');
    assert.equal(rpc.calls.length, 1);
  });

  it('upstream 429: zero retries, 503 + Retry-After, failure negative-cached', async () => {
    const rpc = fakeRpc({ status: 429 });
    const fetchImpl = createUpstreamBudget({ fetchImpl: rpc.fetchImpl });
    const res = await get(`/v1/mint/${USDC}`, { fetchImpl, cache: fakeCache() });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    assert.equal((await res.json()).errorCode, 'RPC_RATE_LIMITED');
    assert.equal(rpc.calls.length, 1);
    assert.equal((await get(`/v1/mint/${USDC}`, { fetchImpl })).status, 503);
    assert.equal(rpc.calls.length, 1, 'negative cache replays the 429 without a new call');
  });

  it('negative cache expires', async () => {
    let t = 0;
    const rpc = fakeRpc({ status: 500 });
    const fetchImpl = createUpstreamBudget({ fetchImpl: rpc.fetchImpl, negativeTtlMs: 1000, now: () => t });
    await get(`/v1/mint/${USDC}`, { fetchImpl });
    t = 1500;
    await get(`/v1/mint/${USDC}`, { fetchImpl });
    assert.equal(rpc.calls.length, 2);
  });

  it('cancels an oversized upstream stream before buffering a response snapshot', async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(9)); },
      cancel() { cancelled = true; },
    });
    const fetchImpl = createUpstreamBudget({ fetchImpl: async () => new Response(body), maxResponseBytes: 8 });
    const res = await fetchImpl('https://example.test/body');
    assert.equal(res.status, 413);
    assert.equal(res.body, null);
    assert.equal(cancelled, true);
  });
});

describe('mint route', () => {
  it('requestKey normalises string, URL and Request inputs', () => {
    const u = 'https://rpc.example.test/x';
    const body = '{"a":1}';
    const k = requestKey(u, { method: 'POST', body });
    assert.equal(requestKey(new URL(u), { method: 'post', body }), k);
    assert.equal(requestKey(new Request(u), { method: 'POST', body }), k);
    assert.equal(requestKey(u), requestKey(new URL(u)));
    assert.equal(requestKey(u), requestKey(new Request(u)));
    assert.notEqual(requestKey(u, { method: 'POST', body: '{"a":2}' }), k);
    assert.notEqual(requestKey('https://rpc.example.test/y', { method: 'POST', body }), k);
    assert.notEqual(requestKey(u, { method: 'POST', body, headers: { authorization: 'b' } }), k);
    assert.equal(requestKey(new Request(u, { method: 'POST', body: 'A' })), null, 'embedded body is not read');
    assert.equal(requestKey(u, { method: 'POST', body: new Uint8Array([1]) }), null);
  });

  it('does not merge different Request bodies or different URL objects', async () => {
    const seen = [];
    const fetchImpl = createUpstreamBudget({
      fetchImpl: async (input, init) => {
        const text = input instanceof Request ? await input.text() : String(input);
        seen.push(text);
        await new Promise((r) => setTimeout(r, 10));
        return new Response(text);
      },
    });
    const u = 'https://rpc.example.test/';
    const [a, b] = await Promise.all([
      fetchImpl(new Request(u, { method: 'POST', body: 'RPC_A' })),
      fetchImpl(new Request(u, { method: 'POST', body: 'RPC_B' })),
    ]);
    assert.deepEqual([await a.text(), await b.text()], ['RPC_A', 'RPC_B']);
    const [c, d, e] = await Promise.all([
      fetchImpl(new URL(u + 'one')),
      fetchImpl(new URL(u + 'two')),
      fetchImpl(new URL(u + 'one')),
    ]);
    assert.deepEqual([await c.text(), await d.text(), await e.text()], [u + 'one', u + 'two', u + 'one']);
    assert.equal(seen.length, 4);
    assert.equal(fetchImpl.stats.coalesced, 1);
  });

  it('negative cache stays bounded under distinct-key failure traffic', async () => {
    let t = 0;
    const fetchImpl = createUpstreamBudget({
      fetchImpl: async () => new Response('x'.repeat(10000), { status: 503 }),
      maxCalls: 1e9,
      maxNegativeEntries: 10,
      maxNegativeBytes: 2000,
      negativeTtlMs: 1000,
      now: () => t,
    });
    for (let i = 0; i < 500; i++) {
      t += 1;
      await fetchImpl('https://rpc.example.test/', { method: 'POST', body: `{"id":${i},"pad":"${'p'.repeat(100)}"}` });
      assert.ok(fetchImpl.stats.negativeEntries <= 10);
      assert.ok(fetchImpl.stats.negativeBytes <= 2000);
    }
    t += 5000;
    await fetchImpl('https://rpc.example.test/', { method: 'POST', body: 'fresh' });
    assert.equal(fetchImpl.stats.negativeEntries, 1, 'expired entries pruned without key reuse');
    const replayed = await fetchImpl('https://rpc.example.test/', { method: 'POST', body: 'fresh' });
    assert.equal(replayed.status, 503);
    assert.equal(await replayed.text(), '', 'no upstream body retained');
  });
});

describe('mint route secrets', () => {
  it('never leaks the secret RPC URL in any body or header', async () => {
    const throwing = async (url) => {
      throw new Error(`connect ECONNREFUSED ${url}`);
    };
    const scenarios = [
      [`/v1/mint/${USDC}`, { fetchImpl: fakeRpc().fetchImpl }],
      [`/v1/mint/${OTHERS[0].slice(0, -4)}1111`, { fetchImpl: fakeRpc().fetchImpl }],
      ['/v1/mint/not-an-address', { fetchImpl: fakeRpc().fetchImpl }],
      [`/v1/mint/${USDC}`, { fetchImpl: fakeRpc({ status: 429 }).fetchImpl }],
      [`/v1/mint/${USDC}`, { fetchImpl: throwing }],
      [`/v1/mint/${USDC}`, { fetchImpl: createUpstreamBudget({ fetchImpl: throwing }) }],
      [`/v1/mint/${USDC}`, { fetchImpl: createUpstreamBudget({ fetchImpl: throwing, maxCalls: 0 }) }],
      [`/api/inspect?mint=${BONK}`, { fetchImpl: throwing }],
      [`/v1/mint/${USDC}`, { fetchImpl: async () => Response.json({ error: { code: -1, message: `bad ${ENV.SOLANA_RPC_URL}` } }) }],
    ];
    const statuses = [];
    for (const [path, opts] of scenarios) {
      const res = await get(path, opts);
      statuses.push(res.status);
      await assertNoSecret(res);
    }
    assert.ok(statuses.includes(200) && statuses.includes(400) && statuses.includes(503));
  });

  it('never surfaces provider text carrying the credential, strict or legacy route', async () => {
    const leaky = [
      ['encoded URL', async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `bad endpoint ${encodeURIComponent(ENV.SOLANA_RPC_URL)}` } })],
      ['bare token', async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: `Invalid key ${SECRET}` } })],
      ['429 JSON-RPC with token', async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: 429, message: `quota for ${SECRET} exceeded` } })],
      ['thrown with token', async () => { throw new Error(`401 for token ${SECRET}`); }],
    ];
    for (const [name, provider] of leaky) {
      for (const fetchImpl of [provider, createUpstreamBudget({ fetchImpl: provider })]) {
        const strict = await get(`/v1/mint/${USDC}`, { fetchImpl });
        assert.equal(strict.status, 503, name);
        await assertNoSecret(strict);
        const sb = await strict.json();
        assert.ok(['RPC_UNAVAILABLE', 'RPC_RATE_LIMITED', 'UPSTREAM_UNAVAILABLE'].includes(sb.errorCode), name);
        assert.match(sb.error, /^Solana RPC is (unavailable|rate limited). Retry later.$/);

        const legacy = await get(`/api/inspect?mint=${BONK}`, { fetchImpl });
        assert.equal(legacy.status, 200, name);
        await assertNoSecret(legacy);
        const lb = await legacy.json();
        assert.equal(lb.source, 'cached-snapshot');
        assert.equal(lb.fallbackReason, 'Live RPC unavailable; served bundled snapshot bytes.');
      }
    }
  });

  it('rejects a bad address with zero upstream calls', async () => {
    const rpc = fakeRpc();
    for (const bad of ['bad', '0OIl' + USDC.slice(4), USDC + '1', '1'.repeat(31), `${USDC}?x`]) {
      const res = await get(`/v1/mint/${encodeURIComponent(bad)}`, { fetchImpl: rpc.fetchImpl });
      assert.equal(res.status, 400, bad);
    }
    assert.equal((await get('/api/inspect?mint=bad', { fetchImpl: rpc.fetchImpl })).status, 400);
    assert.equal((await get(`/v1/mint/${USDC}?feeConfig=nope`, { fetchImpl: rpc.fetchImpl })).status, 400);
    assert.equal(rpc.calls.length, 0);
  });

  it('cache key ignores unknown params and is shared by both routes', async () => {
    const key = (p) => mintCacheKey(parseMintRequest(new URL(`http://x${p}`)));
    assert.equal(key(`/v1/mint/${USDC}`), key(`/v1/mint/${USDC}?utm=1&includeLean=0&fallback=nope&z=9`));
    assert.equal(key(`/v1/mint/${USDC}?includeLean=1&fallback=snapshot`), key(`/api/inspect?fallback=snapshot&mint=${USDC}&includeLean=1&cb=2`));
    assert.equal(key(`/api/inspect?mint=${USDC}`), key(`/v1/mint/${USDC}?fallback=snapshot&includeLean=1`));
    assert.notEqual(key(`/v1/mint/${USDC}`), key(`/v1/mint/${USDC}?includeLean=1`));

    const rpc = fakeRpc();
    const cache = fakeCache();
    const first = await get(`/v1/mint/${USDC}?a=1`, { fetchImpl: rpc.fetchImpl, cache });
    assert.equal(first.headers.get('cache-control'), 'public, max-age=60');
    const second = await get(`/v1/mint/${USDC}?b=2`, { fetchImpl: rpc.fetchImpl, cache });
    assert.equal(second.headers.get('x-mint-cache'), 'HIT');
    assert.equal(rpc.calls.length, 1);
  });

  it('caches 404 as 404, never caches 503 or a snapshot fallback', async () => {
    const cache = fakeCache();
    const missing = OTHERS[0].slice(0, -4) + '1111';
    const nf = await get(`/v1/mint/${missing}`, { fetchImpl: fakeRpc().fetchImpl, cache });
    assert.equal(nf.status, 404);
    const hit = await get(`/v1/mint/${missing}`, { fetchImpl: fakeRpc().fetchImpl, cache });
    assert.equal(hit.status, 404);
    assert.equal(hit.headers.get('x-mint-cache'), 'HIT');

    const down = fakeRpc({ status: 429 }).fetchImpl;
    assert.equal((await get(`/v1/mint/${USDC}`, { fetchImpl: down, cache })).status, 503);
    const snap = await get(`/v1/mint/${USDC}?fallback=snapshot`, { fetchImpl: down, cache });
    assert.equal(snap.status, 200);
    assert.equal((await snap.json()).source, 'cached-snapshot');
    assert.equal(snap.headers.get('cache-control'), 'no-store');
    assert.equal(cache.store.size, 1);
  });

  it('reports an active-authority mint as factual flags, never a verdict', async () => {
    const res = await get(`/v1/mint/${USDC}`, { fetchImpl: fakeRpc().fetchImpl });
    assert.equal(res.status, 200);
    const text = await res.clone().text();
    const body = JSON.parse(text);
    assert.equal(body.mint.mintAuthorityRevoked, false);
    const ids = body.flags.map((f) => f.id);
    assert.ok(ids.includes('mint_authority_active') && ids.includes('freeze_authority_active'));
    assert.ok(body.flags.every((f) => f.severity !== 'fail'));
    assert.equal(body.verdict, undefined);
    assert.ok(!/"(pass|fail)"/.test(text));
    assert.ok(!/\bsafe\b/i.test(text));
    assert.ok(!/kernel-checked/i.test(text));
    assert.equal(body.leanSource, undefined, 'v1 includes Lean only on ?includeLean=1');
  });

  it('legacy /api/inspect keeps snapshot fallback and Lean source by default', async () => {
    const res = await get(`/api/inspect?mint=${BONK}`, { fetchImpl: async () => { throw new Error('offline'); } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, 'cached-snapshot');
    assert.ok(body.leanSource.includes('theorem'));
  });

  it('ignores non-mint paths', async () => {
    assert.equal(await get('/v1/tools', {}), null);
  });
});

describe('body limit', () => {
  function chunkedRequest(chunks, size) {
    let pulled = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (pulled === chunks) return controller.close();
        pulled++;
        controller.enqueue(new Uint8Array(size).fill(0x20));
      },
    });
    const req = new Request('http://127.0.0.1/v1/firewall/check', { method: 'POST', body: stream, duplex: 'half' });
    return { req, pulled: () => pulled };
  }

  it('returns 413 on a streamed body with no Content-Length and stops reading', async () => {
    const { req, pulled } = chunkedRequest(100, 16 * 1024);
    assert.equal(req.headers.get('content-length'), null);
    const out = await readBodyLimited(req, 64 * 1024);
    assert.equal(out.status, 413);
    assert.ok(pulled() < 10, `read ${pulled()} chunks`);
  });

  it('rejects a declared oversize Content-Length before reading', async () => {
    const req = new Request('http://x/', { method: 'POST', body: 'x'.repeat(10), headers: { 'content-length': '999999' } });
    assert.equal((await readBodyLimited(req, 1024)).status, 413);
  });

  it('parses JSON within limits and rejects deep nesting and bad JSON', async () => {
    const ok = await readJsonLimited(new Request('http://x/', { method: 'POST', body: '{"a":[1,{"b":2}]}' }));
    assert.deepEqual(ok, { ok: true, value: { a: [1, { b: 2 }] } });
    const deep = await readJsonLimited(new Request('http://x/', { method: 'POST', body: '['.repeat(40) + ']'.repeat(40) }));
    assert.equal(deep.status, 400);
    const bad = await readJsonLimited(new Request('http://x/', { method: 'POST', body: '{nope' }));
    assert.equal(bad.status, 400);
    const big = await readJsonLimited(new Request('http://x/', { method: 'POST', body: JSON.stringify({ s: 'a'.repeat(70000) }) }));
    assert.equal(big.status, 413);
  });

  it('reads a Node-style async-iterable body (dev server)', async () => {
    const nodeReq = {
      headers: {},
      on() {},
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"x":');
        yield Buffer.from('1}');
      },
    };
    assert.deepEqual(await readJsonLimited(nodeReq), { ok: true, value: { x: 1 } });
  });
});
