import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { handleApiRequest } from '../src/worker.mjs';
import { REGISTRY } from '../../../registry/index.mjs';
import { PRESET_MINTS } from '../../../packages/mint-proof/src/index.mjs';

const CORE = REGISTRY.tools.filter((t) => t.tier === 'core');
const coreTheorems = CORE.reduce((n, t) => n + t.verification.theoremCount, 0);

const PUBLIC = resolve(import.meta.dirname, '..', 'public');

describe('LeanSVM Workbench API', () => {
  it('GET /api/health reports zero sorrys and positive theorem count', async () => {
    const res = await handleApiRequest(new Request('http://127.0.0.1/api/health'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.packages, CORE.length);
    assert.equal(body.sorrys, 0);
    assert.equal(body.theorems, coreTheorems);
  });

  it('GET /api/packages returns every core package, vault mutations, and guard diffs', async () => {
    const res = await handleApiRequest(new Request('http://127.0.0.1/api/packages'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.packages.length, CORE.length);
    assert.ok(body.vaultMutations.length >= 4);
    assert.ok(body.guardDiffs.length >= 3);
    assert.ok(body.mcpConfig?.mcpServers);
  });

  it('GET /api/inspect rejects malformed mint addresses cleanly', async () => {
    const res = await handleApiRequest(new Request('http://127.0.0.1/api/inspect?mint=bad'));
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.ok, false);
  });

  it('GET /api/inspect verifies a preset mint when RPC is unreachable via cached fallback', async () => {
    const offlineFetch = async () => { throw new Error('offline'); };
    const res = await handleApiRequest(
      new Request('http://127.0.0.1/api/inspect?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
      {},
      { fetchImpl: offlineFetch },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.leanSource.includes('theorem'));
    assert.ok(!body.leanSource.includes('sorry'));
  });

  it('POST /api/vault-check passes cleanly with 0 mutations and rejects exploit mutations', async () => {
    const cleanRes = await handleApiRequest(
      new Request('http://127.0.0.1/api/vault-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mutations: [] }),
      }),
    );
    const clean = await cleanRes.json();
    assert.equal(clean.verified, true);
    assert.equal(clean.activeBugs.length, 0);

    const mutRes = await handleApiRequest(
      new Request('http://127.0.0.1/api/vault-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mutations: ['skip_signer_check'] }),
      }),
    );
    const mut = await mutRes.json();
    assert.equal(mut.verified, false);
    assert.deepEqual(mut.activeBugs.map((b) => b.id), ['skip_signer_check']);
  });

  it('POST /api/guard-check validates money invariants', async () => {
    const res = await handleApiRequest(
      new Request('http://127.0.0.1/api/guard-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          poolLamports: '1000000000',
          weights: ['50', '50'],
          reserveLamports: '10000000',
          walletBalanceLamports: '2000000000',
          feeBps: 100,
          quotedPrice: '10050',
          poolPrice: '10000',
          maxSlippageBps: 100,
          nowSec: 2000,
          leaseUntilSec: 1000,
        }),
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  });

  it('POST /api/guard-scan flags float lamport math and passes clean BigInt code', async () => {
    const badRes = await handleApiRequest(
      new Request('http://127.0.0.1/api/guard-scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'const lamports = amount * 1e9;', filename: 'payout.ts' }),
      }),
    );
    assert.equal(badRes.status, 200);
    const bad = await badRes.json();
    assert.equal(bad.ok, false);
    assert.ok(bad.findings.length >= 1);

    const goodRes = await handleApiRequest(
      new Request('http://127.0.0.1/api/guard-scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'const lamports = 250_000_000n;', filename: 'safe.ts' }),
      }),
    );
    assert.equal(goodRes.status, 200);
    const good = await goodRes.json();
    assert.equal(good.ok, true);
  });

  it('POST /api/tx-policy enforces rent floor and tx cap', async () => {
    const res = await handleApiRequest(
      new Request('http://127.0.0.1/api/tx-policy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          amountLamports: '500000',
          maxTxLamports: '1000000000',
          rentFloorLamports: '890880',
          programId: '11111111111111111111111111111111',
          allowedPrograms: ['11111111111111111111111111111111'],
          dest: 'VaultA',
          withdrawTo: 'VaultA',
        }),
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, false);
  });

  it('GET /v1 and /v1/tools serve the permissionless versioned registry with CORS and real kernel receipts', async () => {
    const idxRes = await handleApiRequest(new Request('http://127.0.0.1/v1'));
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers.get('access-control-allow-origin'), '*');
    const idx = await idxRes.json();
    assert.equal(idx.apiVersion, 'v1');
    // counts follow the registry files, so a submission PR doesn't have to edit this test
    const ecoList = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../registry/ecosystem.json'), 'utf8'));
    assert.equal(idx.stats.coreTools, CORE.length);
    assert.equal(idx.stats.ecosystemTools, ecoList.length);
    assert.equal(idx.stats.totalTools, idx.stats.coreTools + ecoList.length);
    assert.equal(idx.stats.totalTheorems, coreTheorems);
    assert.equal(idx.stats.attestedPrograms, 0);
    assert.ok(idx.templates.includes('share-math') && idx.templates.includes('amm-math'));
    assert.equal(idx.stats.totalSorrys, 0);

    const toolsRes = await handleApiRequest(new Request('http://127.0.0.1/v1/tools?tier=core'));
    const tools = await toolsRes.json();
    assert.equal(tools.count, CORE.length);
    assert.ok(tools.tools.every((t) => t.verification.sorryCount === 0 && t.verification.sourceSha256.length === 64));

    const ecoRes = await handleApiRequest(new Request('http://127.0.0.1/v1/tools?tier=ecosystem'));
    const eco = await ecoRes.json();
    assert.equal(eco.count, ecoList.length);

    const verifyRes = await handleApiRequest(new Request('http://127.0.0.1/v1/tools/agent-guard/verify'));
    const ver = await verifyRes.json();
    assert.equal(ver.ok, true);
    assert.equal(ver.verification.theoremCount, CORE.find((t) => t.slug === 'agent-guard').verification.theoremCount);

    const initRes = await handleApiRequest(new Request('http://127.0.0.1/v1/init?template=vault-specs&name=demo-vault'));
    const init = await initRes.json();
    assert.equal(init.ok, true);
    assert.ok(init.files.some((f) => f.path === 'lakefile.toml'));
    assert.ok(init.files.some((f) => f.path === 'leansvm.lock.json'));

    const diffRes = await handleApiRequest(new Request('http://127.0.0.1/v1/diff/vault-specs?from=0.1.0&to=0.2.0'));
    const diff = await diffRes.json();
    assert.equal(diff.ok, true);
    assert.equal(diff.breaking, false);

    // Ecosystem tools carry no changelog; that is an empty diff, not a 400.
    const ecoTool = REGISTRY.tools.find((t) => t.tier === 'ecosystem');
    const ecoDiff = await handleApiRequest(new Request(`http://127.0.0.1/v1/diff/${ecoTool.slug}`));
    assert.equal(ecoDiff.status, 200);
    assert.equal((await ecoDiff.json()).ok, true);
  });
});

describe('Wave 1 routes wired in the Worker', () => {
  const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const ENV = { SOLANA_RPC_URL: 'https://rpc.example.test/?api-key=TESTKEY' };
  const MAINNET_TX = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../packages/agent-guard/test/fixtures/mainnet-txs.json'), 'utf8'))
    .transactions.find((t) => t.version === 'legacy').raw;
  let rpcCalls = 0;
  const rpc = async (url, init) => {
    rpcCalls++;
    const { params } = JSON.parse(init.body);
    const value = params[0].map((a) => (PRESET_MINTS[a] ? { owner: PRESET_MINTS[a].programId, lamports: 1, data: [PRESET_MINTS[a].dataBase64, 'base64'] } : null));
    return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 480000000 }, value } });
  };
  const fakeCache = () => {
    const store = new Map();
    const k = (key) => (typeof key === 'string' ? key : key.url);
    return { store, async match(key) { return store.get(k(key))?.clone(); }, async put(key, res) { store.set(k(key), res.clone()); } };
  };
  const post = (path, body, headers = {}) =>
    new Request(`http://127.0.0.1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const chunked = (path, bytes) =>
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      duplex: 'half',
      body: new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(bytes).fill(32)); c.close(); } }),
    });
  const mcpCall = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

  it('GET /v1/mint/:address answers with facts and no secret, and shares one cache entry with /mcp check_mint', async () => {
    const cache = fakeCache();
    rpcCalls = 0;
    const res = await handleApiRequest(new Request(`http://127.0.0.1/v1/mint/${BONK}`), ENV, { fetchImpl: rpc, cache });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('TESTKEY'));
    assert.equal(JSON.parse(text).address, BONK);
    assert.equal(rpcCalls, 1);

    const mcp = await handleApiRequest(post('/mcp', mcpCall('check_mint', { address: BONK }), { 'mcp-protocol-version': '2025-06-18' }), ENV, { fetchImpl: rpc, cache });
    assert.equal(mcp.status, 200);
    const out = await mcp.json();
    assert.notEqual(out.result.isError, true);
    assert.equal(out.result.structuredContent.address, BONK);
    assert.equal(rpcCalls, 1, '/mcp must reuse the /v1/mint cache entry (same key builder)');
    assert.equal(cache.store.size, 1);
  });

  it('GET /api/inspect goes through the shared mint handler and its status codes', async () => {
    const bad = await handleApiRequest(new Request('http://127.0.0.1/api/inspect?mint=bad'), ENV, { fetchImpl: rpc, cache: fakeCache() });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).errorCode, 'INVALID_ADDRESS');
    const missing = await handleApiRequest(new Request('http://127.0.0.1/api/inspect?mint=11111111111111111111111111111112'), ENV, { fetchImpl: rpc, cache: fakeCache() });
    assert.equal(missing.status, 404);
  });

  it('GET /v1/programs lists 0 attested programs; /v1/programs/:id answers and the badge never shows green', async () => {
    const list = await handleApiRequest(new Request('http://127.0.0.1/v1/programs'));
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.equal(body.count, 0);
    assert.deepEqual(body.programs, []);

    const down = async () => { throw new Error('offline'); };
    const detail = await handleApiRequest(new Request('http://127.0.0.1/v1/programs/TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), ENV, { fetchImpl: down, cache: fakeCache() });
    assert.ok([200, 503].includes(detail.status));
    assert.notEqual(detail.headers.get('cache-control'), null);
    const badge = await handleApiRequest(new Request('http://127.0.0.1/v1/programs/TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA/badge.svg'), ENV, { fetchImpl: down, cache: fakeCache() });
    assert.equal(badge.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.doesNotMatch(await badge.text(), /#1a7f37/);
  });

  it('POST /v1/firewall/check decodes a real mainnet transaction and never says safe', async () => {
    const res = await handleApiRequest(post('/v1/firewall/check', { transaction: MAINNET_TX }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(['no_top_level_violation', 'block'].includes(body.verdict));
    assert.match(JSON.stringify(body), /top-level/);
    assert.doesNotMatch(body.verdict, /safe/);
  });

  it('POST /v1/firewall/check refuses RPC lookup-table resolution, bad JSON, and oversized chunked bodies', async () => {
    const rpcAlt = await handleApiRequest(post('/v1/firewall/check', { transaction: MAINNET_TX, resolveAltsViaRpc: true }));
    assert.equal(rpcAlt.status, 400);
    assert.equal((await handleApiRequest(post('/v1/firewall/check', '{nope'))).status, 400);
    const big = await handleApiRequest(chunked('/v1/firewall/check', 64 * 1024 + 1));
    assert.equal(big.status, 413);
  });

  it('every demo POST route enforces the streamed body cap', async () => {
    for (const path of ['/api/vault-check', '/api/guard-check', '/api/guard-scan', '/api/tx-policy']) {
      const res = await handleApiRequest(chunked(path, 64 * 1024 + 1));
      assert.equal(res.status, 413, path);
    }
  });

  it('OPTIONS /mcp browser preflight allows the MCP protocol header for the site origin only', async () => {
    const ok = await handleApiRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'OPTIONS',
        headers: { origin: 'https://lean.directory', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, mcp-protocol-version' },
      })
    );
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://lean.directory');
    assert.match(ok.headers.get('access-control-allow-methods'), /POST/);
    assert.match(ok.headers.get('access-control-allow-headers'), /mcp-protocol-version/);
    const evil = await handleApiRequest(new Request('http://127.0.0.1/mcp', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }));
    assert.equal(evil.status, 403);
  });

  it('POST /mcp initializes, lists 8 tools, and caps a chunked body at 128 KB', async () => {
    const init = await handleApiRequest(
      post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    );
    assert.equal(init.status, 200);
    assert.equal((await init.json()).result.protocolVersion, '2025-06-18');
    const list = await handleApiRequest(post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' }));
    assert.equal((await list.json()).result.tools.length, 8);
    const big = await handleApiRequest(chunked('/mcp', 128 * 1024 + 1));
    assert.equal(big.status, 413);
    assert.equal((await handleApiRequest(new Request('http://127.0.0.1/mcp'))).status, 405);
  });
});

describe('GitHub toolchain endpoint', () => {
  const path = '/v1/github/toolchain';
  const request = (repo) => new Request(`https://lean.directory${path}?${new URLSearchParams({ repo })}`);
  const commit = '760cef1d4ad4839643bb6e34a7f7fca5ebf73bca';

  it('publishes the endpoint and shares the five-minute cache across valid input formats', async () => {
    const index = await handleApiRequest(new Request('https://lean.directory/v1'));
    assert.equal((await index.json()).endpoints.githubToolchain, `${path}?repo=<owner>/<repo>`);

    const store = new Map();
    const cache = {
      match: async (key) => store.get(key)?.clone(),
      put: async (key, res) => store.set(key, res),
    };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return new Response(calls.length === 1 ? commit : 'leanprover/lean4:v4.36.0\n');
    };

    const first = await handleApiRequest(request('Foundra-Labs/receipt_anchor'), {}, { cache, fetchImpl });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(first.headers.get('access-control-allow-origin'), '*');
    const body = await first.json();
    assert.equal(body.toolchain, 'leanprover/lean4:v4.36.0');
    assert.equal(body.commit, commit);

    const alias = await handleApiRequest(request('https://github.com/Foundra-Labs/Receipt_Anchor/'), {}, { cache, fetchImpl });
    assert.deepEqual(await alias.json(), body);
    assert.equal(calls.length, 2);
  });

  it('rejects bad repository URLs before fetching and reports missing or unavailable upstream results', async () => {
    const invalid = await handleApiRequest(request('https://example.com/owner/repo'), {}, {
      fetchImpl: () => assert.fail('invalid URL must not cause an upstream request'),
    });
    assert.equal(invalid.status, 400);

    for (const [upstream, status, outcome] of [[404, 404, 'not_found'], [429, 503, 'unavailable']]) {
      const res = await handleApiRequest(request('owner/repo'), {}, {
        fetchImpl: async () => new Response(null, { status: upstream }),
      });
      assert.equal(res.status, status);
      assert.equal((await res.json()).status, outcome);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });
});

describe('GitHub pin comparison endpoint', () => {
  const tested = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  const path = '/v1/github/pins';
  const request = (params = {}) => new Request(`https://lean.directory${path}?${new URLSearchParams({
    repo: 'Foundra-Labs/receipt_anchor', tested, candidate, ...params,
  })}`);

  it('advertises the endpoint and rejects mutable references before calling GitHub', async () => {
    const index = await handleApiRequest(new Request('https://lean.directory/v1'));
    assert.equal((await index.json()).endpoints.githubPins, `${path}?repo=<owner>/<repo>&tested=<sha>&candidate=<sha>`);
    const invalid = await handleApiRequest(request({ candidate: 'main' }), {}, {
      fetchImpl: () => assert.fail('branches must not cause upstream requests'),
    });
    assert.equal(invalid.status, 400);
  });

  it('shows a proven mismatch with partial evidence and leaves it uncached', async () => {
    const fetchImpl = async (url) => {
      const { pathname, searchParams } = new URL(url);
      const tail = pathname.split('/').at(-1);
      if (pathname.includes('/commits/')) return new Response(tail);
      if (tail === 'lake-manifest.json') return new Response(null, { status: 429 });
      const bytes = Buffer.from(searchParams.get('ref') === tested ? 'v4.35.0\n' : 'v4.36.0\n');
      return Response.json({ type: 'file', path: tail, encoding: 'base64', content: bytes.toString('base64'), size: bytes.length });
    };
    const response = await handleApiRequest(request(), {}, { fetchImpl });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json();
    assert.equal(result.status, 'different');
    assert.deepEqual(result.files.map((file) => [file.path, file.status]), [
      ['lean-toolchain', 'different'], ['lake-manifest.json', 'indeterminate'],
    ]);
  });

  it('distinguishes an absent commit from an unavailable GitHub API', async () => {
    for (const [upstream, status, evidence] of [[404, 404, 'not_found'], [429, 503, 'indeterminate']]) {
      const response = await handleApiRequest(request(), {}, {
        fetchImpl: async () => new Response(null, { status: upstream }),
      });
      assert.equal(response.status, status);
      assert.equal((await response.json()).status, evidence);
    }
  });
});

describe('UI-BAR.md and DESIGN.md static compliance', () => {
  const html = readFileSync(resolve(PUBLIC, 'index.html'), 'utf8');
  const css = readFileSync(resolve(PUBLIC, 'styles.css'), 'utf8');
  const js = readFileSync(resolve(PUBLIC, 'app.js'), 'utf8');
  const svg = readFileSync(resolve(PUBLIC, 'mark.svg'), 'utf8');

  it('uses zero banned fonts, zero pills, zero uppercase eyebrows, and zero native dialogs', () => {
    assert.ok(!/font-family[^;]*\b(Inter|Roboto|Arial)\b/i.test(css), 'Banned default font found');
    assert.ok(!/border-radius:\s*999/i.test(css), 'Banned pill radius found');
    assert.ok(!/text-transform:\s*uppercase/i.test(css), 'Banned uppercase eyebrow found');
    assert.ok(!/\b(alert|confirm|prompt)\s*\(/.test(js), 'Banned native dialog found');
    assert.ok(!/href="#"/.test(html), 'Dead # link found');
    assert.ok(!/coming soon/i.test(html), 'Banned coming soon text found');
  });

  it('keeps mark.svg purely geometric with zero text elements', () => {
    assert.ok(!/<text\b/i.test(svg), 'Logo mark must contain no text or letters');
  });
});

describe('dev server static files', () => {
  it('serves a nested directory index.html and refuses missing paths', async () => {
    const { staticFile } = await import('../scripts/dev-server.mjs');
    const page = resolve(PUBLIC, 'case-studies', 'raydium-cp-swap', 'index.html');
    assert.equal(staticFile('/'), resolve(PUBLIC, 'index.html'));
    assert.equal(staticFile('/case-studies/raydium-cp-swap/'), page);
    assert.equal(staticFile('/case-studies/raydium-cp-swap'), page);
    assert.equal(staticFile('/styles.css'), resolve(PUBLIC, 'styles.css'));
    assert.equal(staticFile('/case-studies/'), null);
    assert.equal(staticFile('/nope.html'), null);
  });
});
