// JSON-RPC 2.0 core plus the Streamable HTTP transport (MCP 2025-06-18 basic/transports).
// Stateless: no Mcp-Session-Id is issued (sessions are optional in the spec), every POST stands alone,
// and GET answers 405 because this server never opens an SSE stream.
import { TOOLS, TOOL_BY_NAME, validateArgs, DEFAULT_RPC_URL } from './tools.mjs';
// The npm package lean-solana (packages/cli) ships this server; server.json carries the same version.
import CLI_PACKAGE from '../../cli/package.json' with { type: 'json' };

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
// Spec: with no header and no other way to know, assume 2025-03-26.
const DEFAULT_HEADER_VERSION = '2025-03-26';
export const MAX_MESSAGE_BYTES = 128 * 1024;
// Half the upstream budget's 8 concurrent slots, so one batch cannot take them all.
const MAX_BATCH = 4;
export const SERVER_INFO = { name: 'lean-directory', title: 'Lean Directory', version: CLI_PACKAGE.version };
const INSTRUCTIONS =
  'Registry and inspection tools for Lean 4 proofs about Solana. Each tool description states what it trusts; repeat those limits when you report results. ' +
  'To work on a proof bounty, call list_bounties, then get_bounty, and follow its brief; the proof check runs locally in Lean, not over MCP. Ask your user for the Solana payout address; never invent one.';

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data && { data }) } });
const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });

// Never let the configured RPC URL (it can carry an API key) reach a client, in any encoding.
function redact(value, secret) {
  if (!secret || secret === DEFAULT_RPC_URL) return value;
  let text = JSON.stringify(value);
  for (const form of new Set([secret, encodeURIComponent(secret), encodeURI(secret), JSON.stringify(secret).slice(1, -1)])) {
    text = text.split(form).join('[redacted]');
  }
  return JSON.parse(text);
}

async function callTool(params, ctx) {
  const tool = TOOL_BY_NAME.get(params?.name);
  if (!tool) return { error: [-32602, `Unknown tool: ${String(params?.name).slice(0, 64)}`] };
  const args = params.arguments ?? {};
  const errors = validateArgs(tool.inputSchema, args);
  if (errors.length) return { error: [-32602, `Invalid arguments for ${tool.name}`, { errors: errors.slice(0, 20) }] };
  let out;
  try {
    out = await tool.run(args, ctx);
  } catch {
    // Unexpected failure: say nothing about it, the message may name the RPC.
    out = { structured: { ok: false, error: 'Tool failed.' }, text: `${tool.name} failed.`, isError: true };
  }
  // Clients that read only text (protocol versions before 2025-06-18) get the full result as JSON too.
  const content = [{ type: 'text', text: out.text }, { type: 'text', text: JSON.stringify(out.structured) }];
  return { value: redact({ content, structuredContent: out.structured, isError: out.isError === true }, ctx.rpcUrl) };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (id) => typeof id === 'string' || Number.isInteger(id);
const has = Object.hasOwn;

/** Envelope check for a request, notification or response. Returns an error message or null. */
function envelopeError(msg) {
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return 'Invalid Request';
  if (has(msg, 'method')) {
    if (typeof msg.method !== 'string' || !msg.method) return 'Invalid Request: method must be a non-empty string';
    if (has(msg, 'id') && !isId(msg.id)) return 'Invalid Request: id must be a string or integer';
    if (has(msg, 'params') && !isObject(msg.params)) return 'Invalid Request: params must be an object';
    return null;
  }
  // A response to a server request (we send none, but a well-formed one is accepted and ignored).
  if (!isId(msg.id)) return 'Invalid Request: response id must be a string or integer';
  if (has(msg, 'result') === has(msg, 'error')) return 'Invalid Request: response needs exactly one of result or error';
  if (has(msg, 'error') && !(isObject(msg.error) && Number.isInteger(msg.error.code) && typeof msg.error.message === 'string')) {
    return 'Invalid Request: malformed error object';
  }
  return null;
}

function initializeParamsError(p) {
  if (!isObject(p)) return 'params must be an object';
  if (typeof p.protocolVersion !== 'string' || p.protocolVersion.length > 32) return 'params.protocolVersion must be a string';
  if (!isObject(p.capabilities)) return 'params.capabilities must be an object';
  if (!isObject(p.clientInfo) || typeof p.clientInfo.name !== 'string' || typeof p.clientInfo.version !== 'string') {
    return 'params.clientInfo must be an object with string name and version';
  }
  return null;
}

/**
 * Handle one parsed JSON-RPC message. Returns the response object, or null for notifications and
 * well-formed client responses (which get no reply).
 * ctx: { env, fetchImpl, cache, entries, rpcUrl, session } (see makeContext).
 */
export async function handleJsonRpcMessage(msg, ctx) {
  const bad = envelopeError(msg);
  if (bad) return rpcError(isId(msg?.id) ? msg.id : null, -32600, bad);
  if (!has(msg, 'method') || !has(msg, 'id')) return null; // response, or notification: nothing to do statelessly
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize': {
      const invalid = initializeParamsError(params);
      if (invalid) return rpcError(id, -32602, `Invalid initialize params: ${invalid}`);
      // A well-formed but unsupported version gets our latest; the client decides whether to continue.
      const version = SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LATEST_PROTOCOL_VERSION;
      ctx.session.version = version;
      return result(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: TOOLS.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema })) });
    case 'tools/call': {
      const r = await callTool(params, ctx);
      return r.error ? rpcError(id, ...r.error) : result(id, r.value);
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method.slice(0, 64)}`);
  }
}

// JSON-RPC batches exist only in 2025-03-26: 2024-11-05 never had them and 2025-06-18 removed them.
const BATCH_VERSIONS = ['2025-03-26'];

/**
 * Process a parsed body (one message or a batch). Returns a response value or null when nothing is owed.
 * Batches are accepted only when ctx.session.version allows them, and may not contain initialize.
 */
export async function handleJsonRpcPayload(payload, ctx) {
  if (!Array.isArray(payload)) return handleJsonRpcMessage(payload, ctx);
  const version = ctx.session.version;
  if (!BATCH_VERSIONS.includes(version)) {
    return rpcError(null, -32600, `JSON-RPC batches are not supported in protocol version ${version ?? '(not negotiated)'}`);
  }
  if (payload.length === 0 || payload.length > MAX_BATCH) return rpcError(null, -32600, `Batch must hold 1 to ${MAX_BATCH} messages`);
  if (payload.some((m) => m?.method === 'initialize')) return rpcError(null, -32600, 'initialize must not be part of a batch');
  const out = (await Promise.all(payload.map((m) => handleJsonRpcMessage(m, ctx)))).filter(Boolean);
  return out.length ? out : null;
}

/** session.version: the protocol version in force (HTTP: the header; stdio: what initialize negotiated). */
export function makeContext(env = {}, { fetchImpl, cache = null, entries = [], version = null, mintCacheKey, programCacheKey } = {}) {
  return {
    env,
    fetchImpl: fetchImpl ?? ((...a) => globalThis.fetch(...a)),
    cache,
    entries,
    mintCacheKey,
    programCacheKey,
    session: { version },
    rpcUrl: env.SOLANA_RPC_URL || DEFAULT_RPC_URL,
  };
}

// ---- Streamable HTTP ------------------------------------------------------------------------

const ORIGIN_PATTERNS = [/^https:\/\/lean\.directory$/, /^http:\/\/127\.0\.0\.1(:\d{1,5})?$/, /^http:\/\/localhost(:\d{1,5})?$/];

/** A missing Origin (CLI and agent clients) is allowed; a browser Origin must be on the list. */
export function isAllowedOrigin(origin) {
  return origin == null || ORIGIN_PATTERNS.some((re) => re.test(origin));
}

function corsHeaders(origin) {
  return origin ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-expose-headers': 'mcp-protocol-version' } : {};
}

function json(body, status, origin, extra = {}) {
  return new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: {
      ...(body != null && { 'content-type': 'application/json; charset=utf-8' }),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...corsHeaders(origin),
      ...extra,
    },
  });
}

/** OPTIONS /mcp. Mount before any generic OPTIONS handler so the protocol header is allowed. */
export function handleMcpPreflight(request) {
  const origin = request.headers.get('origin');
  if (!isAllowedOrigin(origin)) return json({ error: 'Origin not allowed' }, 403, null);
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(origin),
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type, mcp-protocol-version, accept',
      'access-control-max-age': '600',
    },
  });
}

/**
 * Handle a request to /mcp (POST, OPTIONS; anything else 405).
 * opts.readJsonLimited: apps/workbench/src/body-limit.mjs readJsonLimited (required; injected so
 *   this package never imports apps/workbench).
 * opts.fetchImpl: upstream fetch, normally the isolate's createUpstreamBudget() fetch.
 * opts.cache: Cache API object (caches.default) shared with /v1/mint and /v1/programs.
 * opts.entries: generated programs index entries for check_program.
 * opts.mintCacheKey, opts.programCacheKey: the key builders exported by mint-route.mjs and programs.mjs.
 */
export async function handleMcpRequest(request, env = {}, opts = {}) {
  if (request.method === 'OPTIONS') return handleMcpPreflight(request);
  const origin = request.headers.get('origin');
  if (!isAllowedOrigin(origin)) return json({ error: 'Origin not allowed' }, 403, null);
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, origin, { allow: 'POST, OPTIONS' });

  const headerVersion = request.headers.get('mcp-protocol-version');
  if (headerVersion != null && !SUPPORTED_PROTOCOL_VERSIONS.includes(headerVersion)) {
    return json(
      rpcError(null, -32600, 'Unsupported MCP-Protocol-Version', { supported: SUPPORTED_PROTOCOL_VERSIONS, requested: headerVersion.slice(0, 32) }),
      400,
      origin
    );
  }

  if (typeof opts.readJsonLimited !== 'function') throw new TypeError('handleMcpRequest needs opts.readJsonLimited');
  const body = await opts.readJsonLimited(request, { maxBytes: MAX_MESSAGE_BYTES });
  if (!body.ok) {
    return json(body.status === 413 ? rpcError(null, -32600, body.error) : rpcError(null, -32700, 'Parse error'), body.status, origin);
  }

  const ctx = makeContext(env, { ...opts, version: headerVersion ?? DEFAULT_HEADER_VERSION });
  const response = await handleJsonRpcPayload(body.value, ctx);
  const versionHeader = { 'mcp-protocol-version': ctx.session.version }; // initialize updates it
  // Only notifications or client responses: 202 with no body.
  if (response == null) return json(null, 202, origin, versionHeader);
  const invalid = !Array.isArray(response) && response.error?.code === -32600;
  return json(response, invalid ? 400 : 200, origin, versionHeader);
}
