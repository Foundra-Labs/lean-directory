import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { PRESET_MINTS } from '../../mint-proof/src/index.mjs';
import { readJsonLimited } from '../../../apps/workbench/src/body-limit.mjs';
import { createUpstreamBudget } from '../../../apps/workbench/src/upstream-budget.mjs';
import { handleMintRequest } from '../../../apps/workbench/src/mint-route.mjs';
import { handleProgramsRequest } from '../../../apps/workbench/src/programs.mjs';
import {
  handleMcpRequest,
  runStdio,
  TOOLS,
  validateArgs,
  SUPPORTED_PROTOCOL_VERSIONS,
  MAX_MESSAGE_BYTES,
} from '../src/index.mjs';
import { SCHEMA_KEYWORDS } from '../src/tools.mjs';
import { handleApiRequest } from '../../../apps/workbench/src/worker.mjs';
import { verifyProgram } from '../../../registry/verify.mjs';
import { fakeChain, upgradeable, TOURNAMENT, TOURNAMENT_PD } from '../../../apps/workbench/test/fake-chain.mjs';

const PKG = resolve(import.meta.dirname, '..');
const TXS = JSON.parse(readFileSync(resolve(PKG, '../agent-guard/test/fixtures/mainnet-txs.json'), 'utf8')).transactions;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SECRET = 'SECRETKEY123';
const RPC_URL = `https://rpc.example.test/v1/?api-key=${SECRET}`;
const ENV = { SOLANA_RPC_URL: RPC_URL };

// One mocked upstream: Solana RPC (getMultipleAccounts, getAccountInfo) and OtterSec /status.
function fakeUpstream({ rpcError = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(String(url));
    if (String(url).includes('osec.io')) return Response.json({ is_verified: false });
    assert.equal(String(url), RPC_URL);
    const { method, params } = JSON.parse(init.body);
    // An RPC that echoes its own URL in an error: the tools must still never return it.
    if (rpcError) return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `bad key for ${RPC_URL}` } });
    if (method === 'getAccountInfo') return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: null } });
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
  const k = (key) => (typeof key === 'string' ? key : key.url);
  return {
    store,
    async match(key) {
      return store.get(k(key))?.clone();
    },
    async put(key, res) {
      store.set(k(key), res.clone());
    },
  };
}

// One call per tool, run over both transports.
const CALLS = {
  search_tools: { query: 'mint' },
  get_tool: { slug: 'mint-proof' },
  verify_tool: { slug: 'agent-guard' },
  init_project: { template: 'mint-proof', projectName: 'demo' },
  diff_tool: { slug: 'agent-guard', from: '0.1.0', to: '0.2.0' },
  check_mint: { address: USDC },
  check_program: { programId: PROGRAM },
  verify_program: { programId: PROGRAM },
  check_transaction: { transaction: TXS[0].raw },
  list_bounties: {},
  get_bounty: { id: 'b-003' },
};

const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } };
const NOTE = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) });
const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args });

function post(body, { headers = {}, opts = {}, env = ENV } = {}) {
  const req = new Request('http://127.0.0.1:4321/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });
  return handleMcpRequest(req, env, { readJsonLimited, ...opts });
}

async function stdio(lines, opts = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (c) => chunks.push(c));
  const done = runStdio(input, output, { env: ENV, ...opts });
  for (const l of lines) input.write(typeof l === 'string' ? `${l}\n` : l);
  input.end();
  await done;
  const text = Buffer.concat(chunks).toString('utf8');
  assert.ok(text === '' || text.endsWith('\n'));
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function assertToolResult(name, res) {
  assert.ok(res.result, `${name}: ${JSON.stringify(res.error)}`);
  const { content, structuredContent, isError } = res.result;
  assert.equal(isError, false, `${name} errored: ${content[0].text}`);
  assert.equal(content[0].type, 'text');
  assert.ok(content[0].text.length > 0);
  assert.equal(typeof structuredContent, 'object');
  // Text-only clients get the whole result in the second block.
  assert.deepEqual(JSON.parse(content[1].text), structuredContent);
  const s = JSON.stringify(res);
  assert.ok(!s.includes(SECRET) && !s.includes('rpc.example.test'), `${name} leaked the RPC URL`);
}

describe('static', () => {
  it('has zero dependencies and no apps/workbench imports in src or bin', () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
    for (const dir of ['src', 'bin']) {
      for (const f of readdirSync(resolve(PKG, dir))) {
        const src = readFileSync(resolve(PKG, dir, f), 'utf8');
        for (const [, spec] of src.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
          assert.ok(spec.startsWith('.') || spec.startsWith('node:'), `${dir}/${f}: ${spec}`);
          assert.ok(!spec.includes('apps/'), `${dir}/${f} imports ${spec}`);
        }
      }
    }
  });

  it('declares 11 tools with strict bounded schemas and a trust sentence each', () => {
    assert.deepEqual(TOOLS.map((t) => t.name).sort(), Object.keys(CALLS).sort());
    // Every node of every schema: only keywords the validator enforces, and every collection bounded.
    const walk = (s, at) => {
      for (const k of Object.keys(s)) assert.ok(SCHEMA_KEYWORDS.has(k), `${at}: unenforced keyword ${k}`);
      const types = [].concat(s.type ?? []);
      assert.ok(types.length, `${at}: no type`);
      if (types.includes('string') && !s.enum) assert.ok(s.maxLength > 0, `${at}: unbounded string`);
      if (types.includes('integer') || types.includes('number')) assert.ok(s.minimum != null && s.maximum != null, `${at}: unbounded number`);
      if (types.includes('array')) {
        assert.ok(s.maxItems > 0 && s.items, `${at}: unbounded array`);
        walk(s.items, `${at}[]`);
      }
      if (types.includes('object')) {
        assert.ok(s.additionalProperties === false || (s.maxProperties > 0 && s.propertyNames), `${at}: open object`);
        for (const k of s.required ?? []) assert.ok(Object.hasOwn(s.properties, k), `${at}.${k} required but undeclared`);
        for (const [k, p] of Object.entries(s.properties ?? {})) walk(p, `${at}.${k}`);
        if (typeof s.additionalProperties === 'object') walk(s.additionalProperties, `${at}.*`);
        if (s.propertyNames) walk(s.propertyNames, `${at} keys`);
      }
    };
    for (const t of TOOLS) {
      walk(t.inputSchema, t.name);
      const sentences = t.description.split(/(?<=\.)\s+/);
      assert.ok(sentences.length >= 2, t.name);
      assert.match(sentences.at(-1), /trust|not |only|nothing|rebuilds/i, `${t.name} trust sentence`);
    }
  });
});

describe('verify_tool on ecosystem entries', () => {
  it('answers for an indexed-external tool instead of failing', async () => {
    const res = await (await post(call(1, 'verify_tool', { slug: 'lean-svm' }))).json();
    assertToolResult('verify_tool', res);
    assert.match(res.result.content[0].text, /not kernel-checked by Lean Directory/);
    assert.doesNotMatch(res.result.content[0].text, /undefined/);
  });
});

describe('HTTP transport', () => {
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    it(`initialize negotiates ${version} and accepts it as a header`, async () => {
      const res = await post(rpc(1, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('mcp-protocol-version'), version);
      const body = await res.json();
      assert.equal(body.result.protocolVersion, version);
      assert.deepEqual(body.result.capabilities, { tools: { listChanged: false } });
      assert.equal(res.headers.get('mcp-session-id'), null, 'stateless: no session id');

      const list = await post(rpc(2, 'tools/list'), { headers: { 'mcp-protocol-version': version } });
      assert.equal(list.status, 200);
      assert.equal(list.headers.get('mcp-protocol-version'), version);
      assert.equal((await list.json()).result.tools.length, 11);
    });
  }

  it('answers a well-formed unknown client version with the latest supported one', async () => {
    const res = await post(rpc(1, 'initialize', { ...INIT, protocolVersion: '2099-01-01' }));
    assert.equal((await res.json()).result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
    assert.equal(res.headers.get('mcp-protocol-version'), SUPPORTED_PROTOCOL_VERSIONS[0]);
  });

  it('rejects an unsupported MCP-Protocol-Version header with 400', async () => {
    const res = await post(rpc(1, 'ping'), { headers: { 'mcp-protocol-version': '2024-01-01' } });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32600);
  });

  it('defaults a missing version header to 2025-03-26', async () => {
    const res = await post(rpc(1, 'ping'));
    assert.equal(res.headers.get('mcp-protocol-version'), '2025-03-26');
    assert.deepEqual((await res.json()).result, {});
  });

  it('rejects a disallowed Origin with 403 and allows lean.directory and localhost', async () => {
    assert.equal((await post(rpc(1, 'ping'), { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await post(rpc(1, 'ping'), { headers: { origin: 'http://localhost.evil.example' } })).status, 403);
    for (const origin of ['https://lean.directory', 'http://localhost:5173', 'http://127.0.0.1:4321']) {
      const res = await post(rpc(1, 'ping'), { headers: { origin } });
      assert.equal(res.status, 200, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
      assert.match(res.headers.get('access-control-expose-headers'), /mcp-protocol-version/);
    }
  });

  it('answers a browser preflight that asks for the protocol header', async () => {
    const pre = (origin) =>
      handleMcpRequest(
        new Request('http://127.0.0.1/mcp', {
          method: 'OPTIONS',
          headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, mcp-protocol-version' },
        }),
        ENV,
        { readJsonLimited }
      );
    const ok = await pre('https://lean.directory');
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://lean.directory');
    assert.equal(ok.headers.get('vary'), 'Origin');
    assert.match(ok.headers.get('access-control-allow-headers'), /mcp-protocol-version/);
    assert.match(ok.headers.get('access-control-allow-methods'), /POST/);
    assert.equal((await pre('https://evil.example')).status, 403);
  });

  it('returns 405 on GET', async () => {
    const res = await handleMcpRequest(new Request('http://127.0.0.1/mcp'), ENV, { readJsonLimited });
    assert.equal(res.status, 405);
  });

  it('caps a chunked body with no Content-Length at 128 KB (413)', async () => {
    const chunk = new TextEncoder().encode(' '.repeat(16 * 1024));
    let sent = 0;
    const body = new ReadableStream({
      pull(c) {
        if (sent++ < 20) c.enqueue(chunk);
        else c.close();
      },
    });
    const req = new Request('http://127.0.0.1/mcp', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' } });
    assert.equal(req.headers.get('content-length'), null);
    const res = await handleMcpRequest(req, ENV, { readJsonLimited });
    assert.equal(res.status, 413);
    assert.ok(sent * chunk.length < 20 * chunk.length, 'stopped reading early');
  });

  it('returns 202 for notifications and -32700 for bad JSON', async () => {
    const n = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    assert.equal(n.status, 202);
    assert.equal(await n.text(), '');
    const bad = await post('{nope');
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, -32700);
  });

  it('gives JSON-RPC errors for unknown methods, unknown tools and bad arguments', async () => {
    const body = async (b) => (await post(b)).json();
    assert.equal((await body(rpc(1, 'resources/list'))).error.code, -32601);
    assert.equal((await body(call(2, 'no_such_tool', {}))).error.code, -32602);
    const bad = await body(call(3, 'get_tool', { slug: 'BAD SLUG', extra: 1 }));
    assert.equal(bad.error.code, -32602);
    assert.equal(bad.error.data.errors.length, 2);
    assert.equal((await body(call(4, 'check_mint', {}))).error.code, -32602);
    assert.equal((await body(call(5, 'check_transaction', { transaction: 'A'.repeat(5000) }))).error.code, -32602);
    assert.equal((await body(call(6, 'check_transaction', { transaction: TXS[0].raw, resolveAltsViaRpc: true }))).error.code, -32602);
  });

  for (const [name, args] of Object.entries(CALLS)) {
    it(`tools/call ${name}`, async () => {
      const up = fakeUpstream();
      const res = await post(call(7, name, args), { opts: { fetchImpl: up.fetchImpl }, headers: { 'mcp-protocol-version': '2025-06-18' } });
      assert.equal(res.status, 200);
      assertToolResult(name, await res.json());
    });
  }

  it('init_project returns the files and check_transaction reports top-level only', async () => {
    const init = (await (await post(call(1, 'init_project', { template: 'full' }))).json()).result.structuredContent;
    assert.ok(init.files.some((f) => f.path === 'lakefile.toml' && f.content.includes('[[require]]')));
    const fw = (await (await post(call(2, 'check_transaction', { transaction: TXS[1].raw }))).json()).result;
    assert.ok(['no_top_level_violation', 'block'].includes(fw.structuredContent.verdict));
    assert.match(fw.content[0].text, /top-level/);
  });

  it('check_transaction accepts the debitBounds the firewall asks for, and validates its keys', async () => {
    const okRes = (await (await post(call(1, 'check_transaction', { transaction: TXS[1].raw, debitBounds: { 0: '5', 12: 7 } }))).json());
    assert.equal(okRes.error, undefined, JSON.stringify(okRes.error));
    assert.ok(['no_top_level_violation', 'block'].includes(okRes.result.structuredContent.verdict));
    assert.equal((await (await post(call(2, 'check_transaction', { transaction: TXS[1].raw, debitBounds: { x: '5' } }))).json()).error.code, -32602);
  });

  it('verify_program returns the same report as verifyProgram and GET /v1/verify, over HTTP and stdio', async () => {
    const chain = fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) });
    const mcp = (await (await post(call(1, 'verify_program', { programId: TOURNAMENT }), { opts: { fetchImpl: chain.fetchImpl } })).json()).result;
    assert.equal(mcp.isError, false);
    const api = await (await handleApiRequest(new Request(`https://x/v1/verify/${TOURNAMENT}`), ENV, { fetchImpl: chain.fetchImpl, cache: null })).json();
    const direct = await verifyProgram({ programId: TOURNAMENT, fetchImpl: chain.fetchImpl, rpcUrl: RPC_URL });
    const same = (r) => ({ ...r, readAt: 0 });
    assert.deepEqual(same(mcp.structuredContent), same(api));
    assert.deepEqual(same(mcp.structuredContent), same(direct));
    assert.equal(mcp.structuredContent.builds.registry.match, true);
    assert.equal(mcp.structuredContent.builds.published.match, true);
    const [, out] = await stdio([rpc(1, 'initialize', INIT), NOTE, call(2, 'verify_program', { programId: TOURNAMENT, cluster: 'mainnet-beta' })], { fetchImpl: chain.fetchImpl });
    assert.deepEqual(same(out.result.structuredContent), same(direct));
    const bad = await (await post(call(3, 'verify_program', { programId: TOURNAMENT, cluster: 'testnet' }))).json();
    assert.equal(bad.error.code, -32602);
    const down = (await (await post(call(4, 'verify_program', { programId: TOURNAMENT }), { opts: { fetchImpl: fakeChain({ fail: 429 }).fetchImpl } })).json()).result;
    assert.equal(down.isError, true);
    assert.equal(down.structuredContent.reason, 'rpc http 429');
  });

  it('check_mint and check_program match their /v1 routes', async () => {
    const up = fakeUpstream();
    const mcpMint = (await (await post(call(1, 'check_mint', { address: BONK }), { opts: { fetchImpl: up.fetchImpl } })).json()).result.structuredContent;
    const v1Mint = await (await handleMintRequest(new Request(`http://x/v1/mint/${BONK}`), ENV, { fetchImpl: up.fetchImpl })).json();
    const drop = ({ fetchedAt, ...rest }) => rest;
    assert.deepEqual(drop(mcpMint), drop(v1Mint));

    const mcpProg = (await (await post(call(2, 'check_program', { programId: PROGRAM }), { opts: { fetchImpl: up.fetchImpl } })).json()).result.structuredContent;
    const v1Prog = await (await handleProgramsRequest(new Request(`http://x/v1/programs/${PROGRAM}`), ENV, { fetchImpl: up.fetchImpl })).json();
    const dropP = ({ checkedAt, ...rest }) => rest;
    assert.deepEqual(dropP(mcpProg), dropP(v1Prog));
  });

  it('shares the edge cache and the upstream budget', async () => {
    const up = fakeUpstream();
    const cache = fakeCache();
    const fetchImpl = createUpstreamBudget({ fetchImpl: up.fetchImpl, maxCalls: 1 });
    const first = await (await post(call(1, 'check_mint', { address: USDC }), { opts: { fetchImpl, cache } })).json();
    assert.equal(first.result.isError, false);
    assert.ok(cache.store.has(`https://mint-cache.invalid/v1/mint/${USDC}`));
    const again = await (await post(call(2, 'check_mint', { address: USDC }), { opts: { fetchImpl, cache } })).json();
    assert.equal(again.result.isError, false);
    assert.equal(up.calls.length, 1, 'cache hit made no upstream call');
    const over = await (await post(call(3, 'check_mint', { address: BONK }), { opts: { fetchImpl, cache } })).json();
    assert.equal(over.result.isError, true);
    assert.equal(over.result.structuredContent.errorCode, 'RPC_UNAVAILABLE');
    assert.equal(up.calls.length, 1, 'budget refused the second upstream call');
  });

  it('never returns the RPC URL, even when the RPC echoes it', async () => {
    const up = fakeUpstream({ rpcError: true });
    for (const [name, args] of Object.entries(CALLS)) {
      const text = await (await post(call(1, name, args), { opts: { fetchImpl: up.fetchImpl } })).text();
      assert.ok(!text.includes(SECRET) && !text.includes('rpc.example.test'), `${name}: ${text.slice(0, 300)}`);
    }
    // Last line of defence: a misconfiguration that copies the URL into output is still redacted.
    const env = { ...ENV, PUBLIC_ORIGIN: RPC_URL };
    const text = await (await post(call(1, 'check_program', { programId: PROGRAM }), { env, opts: { fetchImpl: fakeUpstream().fetchImpl } })).text();
    assert.ok(text.includes('[redacted]') && !text.includes(SECRET), text.slice(0, 300));
  });

  it('accepts a bounded batch only under 2025-03-26 (the default for a missing header)', async () => {
    const batch = `[${rpc(1, 'ping')},${NOTE},${rpc(2, 'ping')}]`;
    for (const headers of [{}, { 'mcp-protocol-version': '2025-03-26' }]) {
      const res = await post(batch, { headers });
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).map((r) => r.id), [1, 2]);
    }
    for (const v of ['2025-06-18', '2024-11-05']) {
      const res = await post(batch, { headers: { 'mcp-protocol-version': v } });
      assert.equal(res.status, 400, v);
      assert.equal((await res.json()).error.code, -32600);
    }
    assert.equal((await post(`[${Array(4).fill(rpc(1, 'ping')).join(',')}]`)).status, 200);
    assert.equal((await post(`[${Array(5).fill(rpc(1, 'ping')).join(',')}]`)).status, 400);
    assert.equal((await post(`[${rpc(1, 'initialize', INIT)}]`)).status, 400);
  });
});

const INIT_LINE = (v) => rpc(1, 'initialize', { ...INIT, protocolVersion: v });

// Send each line over HTTP (one POST per line) and over stdio; return both reply lists.
async function both(lines, { fetchImpl = fakeUpstream().fetchImpl } = {}) {
  const http = [];
  for (const l of lines) {
    const res = await post(l, { opts: { fetchImpl } });
    if (res.status !== 202) http.push(await res.json());
  }
  return { http, stdio: await stdio(lines, { fetchImpl }) };
}

describe('both transports', () => {
  it('reject inherited property names as arguments', async () => {
    const lines = [
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_tools","arguments":{"__proto__":{"query":"x"}}}}',
      call(2, 'search_tools', { constructor: 'x' }),
      call(3, 'search_tools', { toString: 'x' }),
      call(4, 'get_tool', { hasOwnProperty: 'mint-proof' }),
      '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"check_transaction","arguments":{"transaction":"AA==","policy":{"__proto__":{"enforceAllowlist":false}}}}}',
      call(6, 'constructor', {}),
      call(7, 'toString', {}),
    ];
    for (const [via, out] of Object.entries(await both(lines))) {
      assert.equal(out.length, lines.length, via);
      for (const r of out) assert.equal(r.error?.code, -32602, `${via} id ${r.id}: ${JSON.stringify(r)}`);
    }
  });

  it('return -32600 for malformed envelopes and ignore well-formed responses', async () => {
    const lines = [
      '{"jsonrpc":"2.0","id":1}',
      '{"jsonrpc":"2.0","id":2,"method":1}',
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      '{"jsonrpc":"2.0","id":1.5,"method":"ping"}',
      '{"jsonrpc":"2.0","id":3,"method":"ping","params":[1]}',
      '{"jsonrpc":"2.0","id":4,"result":{},"error":{"code":1,"message":"x"}}',
      '{"jsonrpc":"2.0","id":5,"error":{"code":"x"}}',
      '{"jsonrpc":"1.0","id":6,"method":"ping"}',
      '{"jsonrpc":"2.0","method":7}',
      '{"jsonrpc":"2.0","id":8,"result":{}}', // valid response: no reply
      '{"jsonrpc":"2.0","method":"notifications/initialized"}', // valid notification: no reply
    ];
    for (const [via, out] of Object.entries(await both(lines))) {
      assert.equal(out.length, 9, via);
      for (const r of out) assert.equal(r.error?.code, -32600, `${via}: ${JSON.stringify(r)}`);
      assert.deepEqual(out.map((r) => r.id), [1, 2, null, null, 3, 4, 5, 6, null], via);
    }
    // HTTP: malformed single messages get 400, valid response/notification get 202.
    assert.equal((await post('{"jsonrpc":"2.0","id":1}')).status, 400);
    assert.equal((await post('{"jsonrpc":"2.0","id":8,"result":{}}')).status, 202);
  });

  it('validate initialize params with -32602', async () => {
    const lines = [
      rpc(1, 'initialize'),
      rpc(2, 'initialize', { protocolVersion: 42, capabilities: null, clientInfo: [] }),
      rpc(3, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } }),
      rpc(4, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 't', version: '1' } }),
      rpc(5, 'initialize', { ...INIT, protocolVersion: '1999-01-01' }),
    ];
    for (const [via, out] of Object.entries(await both(lines))) {
      assert.deepEqual(out.slice(0, 4).map((r) => r.error?.code), [-32602, -32602, -32602, -32602], via);
      assert.equal(out[4].result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0], via);
    }
  });

  it('check_transaction: input errors are tool errors, a policy block is a successful check', async () => {
    const lines = [
      call(1, 'check_transaction', { transaction: 'AAAA' }), // decodes to garbage
      call(2, 'check_transaction', { transaction: TXS[0].raw, policy: { enforceAllowlist: true, allowedPrograms: [] } }),
      call(3, 'check_transaction', { transaction: TXS[0].raw, policy: { blockNonceWithAdmin: false } }),
      call(4, 'check_transaction', { transaction: TXS[0].raw, signerBalanceLamports: -1 }),
      call(5, 'check_transaction', { transaction: TXS[0].raw, signerBalanceLamports: '12a' }),
      call(6, 'check_transaction', { transaction: TXS[0].raw, policy: { unknownFlag: true } }),
      call(7, 'check_transaction', { transaction: TXS[0].raw, addressLookupTables: { 'not-an-address': [] } }),
    ];
    for (const [via, out] of Object.entries(await both(lines))) {
      assert.equal(out[0].result.isError, true, via);
      assert.equal(out[0].result.structuredContent.inputError, true);
      assert.equal(out[1].result.isError, false, via);
      assert.equal(out[1].result.structuredContent.verdict, 'block');
      assert.ok(out[1].result.structuredContent.violations.some((v) => v.rule === 'programNotAllowed'));
      for (const r of out.slice(2)) assert.equal(r.error?.code, -32602, `${via} id ${r.id}`);
    }
  });

  it('init_project gives text-only clients every file', async () => {
    for (const [via, [r]] of Object.entries(await both([call(1, 'init_project', { template: 'full' })]))) {
      const full = JSON.parse(r.result.content[1].text);
      assert.ok(full.files.find((f) => f.path === 'lakefile.toml').content.includes('[[require]]'), via);
    }
  });

  it('validator enforces const, minimum, maximum and propertyNames', () => {
    assert.equal(validateArgs({ type: 'boolean', const: true }, false).length, 1);
    assert.equal(validateArgs({ type: 'integer', minimum: 0, maximum: 5 }, 6).length, 1);
    assert.equal(validateArgs({ type: 'integer', minimum: 0, maximum: 5 }, -1).length, 1);
    assert.equal(validateArgs({ type: 'object', propertyNames: { type: 'string', maxLength: 2 } }, { abc: 1 }).length, 1);
  });
});

describe('stdio transport', () => {
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    it(`initialize negotiates ${version}`, async () => {
      const [init, list] = await stdio([
        rpc(1, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        rpc(2, 'tools/list'),
      ]);
      assert.equal(init.result.protocolVersion, version);
      assert.equal(list.result.tools.length, 11);
    });
  }

  it('remembers the negotiated version: batches only after a 2025-03-26 initialize', async () => {
    const batch = `[${rpc(7, 'ping')},${rpc(8, 'ping')}]`;
    for (const v of SUPPORTED_PROTOCOL_VERSIONS) {
      const out = await stdio([batch, INIT_LINE(v), NOTE, batch]);
      assert.equal(out[0].error.code, -32600, 'no batch before initialize');
      assert.equal(out[1].result.protocolVersion, v);
      if (v === '2025-03-26') assert.deepEqual(out[2].map((r) => r.id), [7, 8]);
      else assert.equal(out[2].error.code, -32600, v);
    }
  });

  it('runs every tool', async () => {
    const up = fakeUpstream();
    const entries = Object.entries(CALLS);
    const out = await stdio(entries.map(([n, a], i) => call(i + 1, n, a)), { fetchImpl: up.fetchImpl });
    assert.equal(out.length, entries.length);
    for (const [i, [name]] of entries.entries()) assertToolResult(name, out.find((r) => r.id === i + 1));
  });

  it('drops a frame over the cap without buffering it and keeps serving', async () => {
    const big = Buffer.alloc(MAX_MESSAGE_BYTES + 10, 0x20);
    const out = await stdio([rpc(1, 'ping'), big, Buffer.from(' more of the same line\n'), rpc(2, 'ping')]);
    assert.deepEqual(out.map((r) => r.id), [1, null, 2]);
    assert.equal(out[1].error.code, -32600);
    const small = await stdio([`${rpc(3, 'ping').padEnd(300, ' ')}`], { maxFrameBytes: 100 });
    assert.equal(small[0].error.code, -32600);
  });

  it('handles CRLF, split chunks, parse errors and JSON-RPC errors', async () => {
    const line = rpc(1, 'ping');
    const out = await stdio([Buffer.from(line.slice(0, 10)), Buffer.from(`${line.slice(10)}\r\n`), 'not json', call(2, 'nope', {}), call(3, 'verify_tool', {})]);
    assert.deepEqual(out[0].result, {});
    assert.equal(out[1].error.code, -32700);
    assert.equal(out[2].error.code, -32602);
    assert.equal(out[3].error.code, -32602);
  });

  it('works as a subprocess (bin/stdio.mjs)', () => {
    const input = [
      rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      call(2, 'search_tools', { tier: 'core' }),
      call(3, 'check_transaction', { transaction: TXS[0].raw }),
      ' '.repeat(MAX_MESSAGE_BYTES + 1),
      rpc(4, 'ping'),
    ].join('\n');
    const r = spawnSync(process.execPath, [resolve(PKG, 'bin', 'stdio.mjs')], { input: `${input}\n`, encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(out.map((m) => m.id), [1, 2, 3, null, 4]);
    assert.equal(out[1].result.structuredContent.count, out[1].result.structuredContent.tools.length);
    assert.ok(out[1].result.structuredContent.tools.every((t) => t.tier === 'core'));
    assert.equal(r.stderr, '');
  });
});
