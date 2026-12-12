// Lean Directory Cloudflare Worker & shared API router
import {
  DEMO_BUGGY_DIFFS,
  checkMoneyInvariants,
  verifyTxPolicy,
  scanSourceForMoneyBugs,
  generateMcpConfig,
  evaluateTxFirewall,
} from '../../../packages/agent-guard/src/index.mjs';
import { VAULT_SPECS, VAULT_MUTATIONS, evaluateVaultConfig } from '../../../packages/vault-specs/src/index.mjs';
import { handleMcpRequest } from '../../../packages/mcp/src/index.mjs';
import { REGISTRY } from '../../../registry/index.mjs';
import { PROGRAMS_INDEX } from '../../../registry/programs.index.mjs';
import { TOOL_SCHEMA } from '../../../registry/schema.mjs';
import { routeOf, isPageView, mcpCall, record } from './usage.mjs';
import { VALID_TEMPLATES, buildStarterProject, buildToolDiff } from '../../../registry/templates.mjs';
import { readJsonLimited } from './body-limit.mjs';
import { handleMintRequest, mintCacheKey } from './mint-route.mjs';
import { handleProgramsRequest, programCacheKey } from './programs.mjs';
import { getStatus } from './status.mjs';
import { renderToolPage } from './tool-page.mjs';
import { renderStatementsPage, STATEMENTS } from './statements-page.mjs';
import { renderProgramsPage } from './programs-page.mjs';
import { renderFundPage, renderBountiesPage, renderBountyPage, fundPayload, bountiesPayload, renderBountyMd, renderPolicyMd } from './fund-page.mjs';
import { findBounty, bountyDetail } from '../../../registry/bounties.mjs';
import { handleBetaApply } from './beta-apply.mjs';
import { proofJson, renderProofPage } from './proof-page.mjs';
import { createUpstreamBudget, RETRY_AFTER_SECONDS } from './upstream-budget.mjs';
import { verifyProgram, verifyInputError, isComplete, formatReport, UpstreamError } from '../../../registry/verify.mjs';

// One upstream budget per isolate, shared by /v1/mint, /api/inspect, /v1/programs, /v1/verify, /v1/proof, /mcp, /programs and /proof.
let isolateBudget = null;
export const upstreamBudget = () => (isolateBudget ??= createUpstreamBudget());

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/** Paths the Worker answers itself; everything else is a static asset. dev-server.mjs uses the same test. */
export const isApiPath = (p) => p === '/mcp' || p === '/v1' || p.startsWith('/v1/') || p.startsWith('/api/');

/** Requests that cost an upstream call or a parse: every POST, plus live mint and program lookups (badges included; see isCachedBadge). */
export const isRateLimited = (method, p) =>
  method === 'POST' || p.startsWith('/v1/mint/') || p === '/api/inspect' || p.startsWith('/v1/verify/') || p.startsWith('/v1/programs/') || p === '/v1/proof';

/** A 429 when the client is over the limit, else null. Does nothing without the RATE_LIMITER binding. */
async function rateLimitRefusal(request, env) {
  if (!env.RATE_LIMITER) return null;
  const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' });
  if (success) return null;
  const res = json({ ok: false, errorCode: 'RATE_LIMITED', error: 'Too many requests. Retry in a minute.', retryAfter: 60 }, 429);
  res.headers.set('retry-after', '60');
  return res;
}

/** A badge whose program status is already in the edge cache stays free: GitHub fetches badges from a few shared IPs. A miss calls OtterSec and RPC, so it counts. */
async function isCachedBadge(url, env) {
  const m = url.pathname.match(/^\/v1\/programs\/([^/]+)\/badge\.svg$/);
  const cache = globalThis.caches?.default;
  if (!m || !cache) return false;
  let id;
  try { id = decodeURIComponent(m[1]); } catch { return false; }
  return Boolean(await cache.match(new Request(programCacheKey(env.SOLANA_CLUSTER || 'mainnet-beta', id))));
}

const DEMO_POST_ROUTES = {
  '/api/vault-check': (body) =>
    json({ ok: true, ...evaluateVaultConfig(Array.isArray(body.mutations) ? body.mutations.map(String) : []) }),
  '/api/guard-check': (body) => json(checkMoneyInvariants(body)),
  '/api/guard-scan': (body) =>
    typeof body.source !== 'string'
      ? json({ ok: false, error: 'Provide { source: string, filename?: string }' }, 400)
      : json(scanSourceForMoneyBugs(body.source, typeof body.filename === 'string' ? body.filename : 'input.ts')),
  '/api/tx-policy': (body) => json(verifyTxPolicy(body)),
};

export function buildPackagesPayload() {
  const core = REGISTRY.tools.filter((t) => t.tier === 'core');
  return {
    totalTheorems: REGISTRY.stats.totalTheorems,
    totalTools: REGISTRY.stats.totalTools,
    coreTools: REGISTRY.stats.coreTools,
    ecosystemTools: REGISTRY.stats.ecosystemTools,
    sorrys: 0,
    toolchain: REGISTRY.toolchain,
    packages: core.map((t) => ({
      name: t.packageName,
      slug: t.slug,
      theorems: t.verification.theoremCount,
      summary: t.summary,
      installCmd: t.install.cli,
      repoUrl: `${t.repository.url}/tree/main/${t.repository.path}`,
    })),
    roadmap: [
      {
        name: '@leansvm/pr-action',
        summary: 'GitHub Action that runs Lean 4 money-math proofs on every pull request in a Solana repository.',
        stage: 'Queued next',
      },
      {
        name: '@leansvm/votor-lean',
        summary: 'Alpenglow 150ms finality certificate verifier implementing SIMD-0326 and SIMD-0387 BLS stake checks.',
        stage: 'Spec phase',
      },
      {
        name: '@leansvm/invariant-wallet',
        summary: 'Prompt-injection-proof spending policies compiled to Lean 4 for autonomous Solana agent wallets and x402 payments.',
        stage: 'Research',
      },
    ],
    vaultSpecs: VAULT_SPECS,
    vaultMutations: VAULT_MUTATIONS,
    guardDiffs: DEMO_BUGGY_DIFFS,
    mcpConfig: generateMcpConfig(),
  };
}

const VERIFY_TTL = 600;

/**
 * GET /v1/verify/:programId: the shared verifyProgram report, edge-cached only when every read answered.
 * ?format=text gives formatReport's text (what lean-solana verify prints) as text/plain; errors stay JSON.
 */
async function handleVerify(rawId, cluster, env, upstream, now, format) {
  let programId;
  try { programId = decodeURIComponent(rawId); } catch { programId = ''; }
  const bad = verifyInputError({ programId, cluster });
  if (bad) return json({ ok: false, error: bad }, 400);
  const key = new Request(`https://verify.cache/v1/${cluster}/${encodeURIComponent(programId)}`);
  const hit = upstream.cache && (await upstream.cache.match(key));
  const nowMs = () => (now ? now() : new Date()).getTime();
  const send = (report) => {
    if (format !== 'text') return json(report);
    return new Response(formatReport(report), { headers: { ...JSON_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
  };
  const cached = (body, age = 0) => {
    const res = send(body);
    res.headers.set('cache-control', `public, max-age=${VERIFY_TTL}`);
    res.headers.set('age', String(Math.min(VERIFY_TTL, age)));
    return res;
  };
  if (hit) {
    // A hit keeps its age, from the cache's Age or the Date stored with it, so it never gets a fresh 600 s.
    const age = Math.max(Number(hit.headers.get('age')) || 0, Math.floor((nowMs() - Date.parse(hit.headers.get('date'))) / 1000) || 0);
    return cached(await hit.json(), age);
  }
  // The configured RPC and provider serve the configured cluster; any other cluster uses the public endpoints.
  const home = cluster === (env.SOLANA_CLUSTER || 'mainnet-beta');
  let report;
  try {
    report = await verifyProgram({
      programId, cluster, fetchImpl: upstream.fetchImpl, now,
      rpcUrl: home ? env.SOLANA_RPC_URL : undefined,
      providerUrl: home ? env.OTTERSEC_VERIFY_API_URL : undefined,
    });
  } catch (err) {
    // Fixed strings only: upstream messages never carry the RPC URL, but an unexpected error might.
    const res = json({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', error: `The chain could not be read just now. Retry in ${RETRY_AFTER_SECONDS} seconds.`, reason: err instanceof UpstreamError ? err.message : 'upstream request failed' }, 503);
    res.headers.set('retry-after', String(RETRY_AFTER_SECONDS)); // json() is already no-store
    return res;
  }
  if (!isComplete(report)) return send(report);
  if (upstream.cache) await upstream.cache.put(key, new Response(JSON.stringify(report), { headers: { 'cache-control': `max-age=${VERIFY_TTL}`, date: new Date(nowMs()).toUTCString() } }));
  return cached(report);
}

export async function handleApiRequest(request, env = {}, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const upstream = {
    fetchImpl: opts.fetchImpl ?? upstreamBudget(),
    cache: opts.cache ?? globalThis.caches?.default ?? null,
    entries: PROGRAMS_INDEX.entries,
  };

  // One check for every route: a path whose percent-encoding does not decode is the client's error.
  try { decodeURIComponent(path); } catch { return json({ ok: false, error: 'The path has malformed percent-encoding.' }, 400); }

  // Before the generic OPTIONS answer: the MCP preflight must allow the protocol header.
  if (path === '/mcp') {
    return handleMcpRequest(request, env, { ...upstream, readJsonLimited, mintCacheKey, programCacheKey });
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: JSON_HEADERS });
  }

  // GET /v1/mint/:address and the legacy GET /api/inspect?mint= share one handler.
  const mintRes = await handleMintRequest(request, env, upstream);
  if (mintRes) return mintRes;

  const programsRes = await handleProgramsRequest(request, env, upstream);
  if (programsRes) return programsRes;

  const verifyMatch = path.match(/^\/v1\/verify\/([^/]+)\/?$/);
  if (verifyMatch) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'Method not allowed' }, 405);
    return handleVerify(verifyMatch[1], url.searchParams.get('cluster') || 'mainnet-beta', env, upstream, opts.now, url.searchParams.get('format'));
  }

  // Not rate limited: at most one source read per RAW_CACHE_MS per cache, the rest is arithmetic.
  // no-store: every answer is evaluated against the clock, so no copy may outlive it.
  if (path === '/v1/status') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'Method not allowed' }, 405);
    return json(await getStatus(env, { cache: upstream.cache, fetchImpl: upstream.fetchImpl, now: opts.now }));
  }

  if (path === '/v1/firewall/check' && request.method === 'POST') {
    const body = await readJsonLimited(request);
    if (!body.ok) return json({ ok: false, error: body.error }, body.status);
    // Stateless and RPC-free: resolveAltsViaRpc is refused by the validator.
    const result = evaluateTxFirewall(body.value);
    return json(result, result.inputError ? 400 : 200);
  }

  // =========================================================================
  // Permissionless Versioned Registry API (/v1/*)
  // =========================================================================
  if ((path === '/v1' || path === '/v1/' || path === '/v1/index') && request.method === 'GET') {
    return json({
      ok: true,
      apiVersion: REGISTRY.apiVersion,
      name: REGISTRY.name,
      origin: REGISTRY.origin,
      tagline: REGISTRY.tagline,
      altTagline: REGISTRY.altTagline,
      toolchain: REGISTRY.toolchain,
      registrySha256: REGISTRY.registrySha256,
      generatedAt: REGISTRY.generatedAt,
      stats: REGISTRY.stats,
      endpoints: REGISTRY.endpoints,
      templates: VALID_TEMPLATES,
    });
  }

  if (path === '/v1/statements' && request.method === 'GET') {
    return json({ ok: true, ...STATEMENTS });
  }

  if (path === '/v1/fund' && request.method === 'GET') return json(fundPayload());
  if (path === '/v1/bounties' && request.method === 'GET') return json(bountiesPayload());
  if (path === '/v1/proof' && request.method === 'GET') return proofJson(env, { fetchImpl: upstream.fetchImpl, cache: upstream.cache, now: opts.now });
  const bountyId = path.match(/^\/v1\/bounties\/([A-Za-z0-9-]{1,64})$/);
  if (bountyId && request.method === 'GET') {
    const b = findBounty(bountyId[1]);
    return b ? json({ ok: true, bounty: await bountyDetail(b) }) : json({ ok: false, error: `No bounty "${bountyId[1]}".` }, 404);
  }
  if (path === '/v1/beta/apply' && request.method === 'POST') { const [status, body] = await handleBetaApply(request, env); return json(body, status); }

  if (path === '/v1/schema' && request.method === 'GET') {
    return json(TOOL_SCHEMA);
  }

  if (path === '/v1/tools' && request.method === 'GET') {
    const tier = url.searchParams.get('tier');
    const category = url.searchParams.get('category');
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    let tools = REGISTRY.tools;
    if (tier) tools = tools.filter((t) => t.tier === tier);
    if (category) tools = tools.filter((t) => t.category === category);
    if (q) {
      tools = tools.filter(
        (t) =>
          t.slug.toLowerCase().includes(q) ||
          t.packageName.toLowerCase().includes(q) ||
          t.summary.toLowerCase().includes(q)
      );
    }
    return json({
      ok: true,
      apiVersion: REGISTRY.apiVersion,
      registrySha256: REGISTRY.registrySha256,
      count: tools.length,
      tools,
    });
  }

  if (path === '/v1/init' && request.method === 'GET') {
    const template = (url.searchParams.get('template') || 'full').trim();
    const projectName = (url.searchParams.get('name') || `leansvm-${template}`).trim();
    const result = buildStarterProject({ template, projectName });
    return json(result, result.ok ? 200 : 400);
  }

  const toolVerifyMatch = path.match(/^\/v1\/tools\/([a-z0-9-]+)\/verify$/);
  if (toolVerifyMatch && request.method === 'GET') {
    const slug = toolVerifyMatch[1];
    const tool = REGISTRY.tools.find((t) => t.slug === slug);
    if (!tool) return json({ ok: false, error: `Tool "${slug}" not found.` }, 404);
    return json({
      ok: true,
      slug: tool.slug,
      packageName: tool.packageName,
      version: tool.version,
      tier: tool.tier,
      verification: tool.verification,
    });
  }

  const toolDetailMatch = path.match(/^\/v1\/tools\/([a-z0-9-]+)$/);
  if (toolDetailMatch && request.method === 'GET') {
    const slug = toolDetailMatch[1];
    const tool = REGISTRY.tools.find((t) => t.slug === slug);
    if (!tool) return json({ ok: false, error: `Tool "${slug}" not found.` }, 404);
    return json({ ok: true, apiVersion: REGISTRY.apiVersion, tool });
  }

  const toolDiffMatch = path.match(/^\/v1\/diff\/([a-z0-9-]+)$/);
  if (toolDiffMatch && request.method === 'GET') {
    const slug = toolDiffMatch[1];
    const tool = REGISTRY.tools.find((t) => t.slug === slug);
    if (!tool) return json({ ok: false, error: `Tool "${slug}" not found.` }, 404);
    const fromVer = url.searchParams.get('from') || undefined;
    const toVer = url.searchParams.get('to') || undefined;
    const diff = buildToolDiff(tool, fromVer, toVer);
    return json(diff, diff.ok ? 200 : 400);
  }

  if (path === '/api/health' && request.method === 'GET') {
    const payload = buildPackagesPayload();
    return json({
      ok: true,
      packages: payload.packages.length,
      theorems: payload.totalTheorems,
      sorrys: 0,
      toolchain: payload.toolchain,
    });
  }

  if (path === '/api/packages' && request.method === 'GET') {
    return json(buildPackagesPayload());
  }

  // Workbench demo POST routes: every body goes through the streamed 64 KB cap before JSON parsing.
  const demoRoute = DEMO_POST_ROUTES[path];
  if (demoRoute && request.method === 'POST') {
    const body = await readJsonLimited(request);
    if (!body.ok) return json({ ok: false, error: body.error }, body.status);
    const value = body.value && typeof body.value === 'object' ? body.value : {};
    return demoRoute(value);
  }

  return json({ ok: false, error: 'Not found' }, 404);
}

export default {
  async fetch(request, env) {
    const started = Date.now();
    const url = new URL(request.url);
    const counted = env.USAGE && (isApiPath(url.pathname) || isPageView(request.method, url.pathname));
    const { route, detail } = routeOf(url.pathname);
    const mcp = counted && url.pathname === '/mcp' ? await mcpCall(request) : null;
    const res = await dispatch(request, env, url);
    if (counted) record(env, request, { route, detail: mcp ?? detail, status: res.status, ms: Date.now() - started });
    return res;
  },
};

async function dispatch(request, env, url) {
  // Anything that can reach the facilitator (a POST, or a proof request carrying a payment) counts against the limit.
  if (url.pathname.startsWith('/x402/') && (request.method === 'POST' || request.headers.has('payment-signature')) && env.RATE_LIMITER
      && !(await env.RATE_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' })).success) {
    return json({ ok: false, errorCode: 'RATE_LIMITED', error: 'Too many requests. Retry in a minute.', retryAfter: 60 }, 429);
  }
  if (url.pathname.startsWith('/x402/facilitator/')) {
    // Only /supported is public. verify and settle run in-process from /x402/proofs, which settles only the order built
    // from a signed verdict, so even the payout key cannot get the sponsor to pay fees for other transfers.
    if (request.method !== 'GET') return json({ ok: false, error: 'Not found' }, 404);
    return (await import('../../../packages/x402-payout/src/facilitator.mjs')).handleWorkerFacilitator(request, env);
  }
  if (url.pathname.startsWith('/x402/proofs/')) {
    // A facilitator URL on this Worker's own origin is called in-process, not over the network back to itself.
    const fetchImpl = async (u, init) => {
      const t = new URL(u);
      if (t.origin !== url.origin || !t.pathname.startsWith('/x402/facilitator/')) return fetch(u, init);
      return (await import('../../../packages/x402-payout/src/facilitator.mjs')).handleWorkerFacilitator(new Request(t, init), env);
    };
    return (await import('./x402-proofs.mjs')).handleX402Proof(request, env, { fetchImpl });
  }
  if (/^\/statements\/?$/.test(url.pathname) && request.method === 'GET') return renderStatementsPage();
  if (/^\/fund\/?$/.test(url.pathname) && request.method === 'GET') return renderFundPage();
  if (/^\/bounties\/?$/.test(url.pathname) && request.method === 'GET') return renderBountiesPage();
  if (/^\/proof\/?$/.test(url.pathname) && request.method === 'GET') return renderProofPage(env, { fetchImpl: upstreamBudget() });
  const bMd = url.pathname.match(/^\/bounties(?:\/([A-Za-z0-9-]{1,64}))?\.md$/);
  if (bMd && request.method === 'GET') return renderBountyMd(bMd[1]);
  // ids never contain a dot, so this cannot take a /bounties/<id>.md request
  const bPage = url.pathname.match(/^\/bounties\/([A-Za-z0-9-]{1,64})\/?$/);
  if (bPage && request.method === 'GET') return renderBountyPage(bPage[1]);
  if (url.pathname === '/fund-policy.md' && request.method === 'GET') return renderPolicyMd();
  if (/^\/programs\/?$/.test(url.pathname) && request.method === 'GET') {
    // The page reads OtterSec and RPC for every listed program, so it counts against the same per-IP limit as /v1/programs.
    return (await rateLimitRefusal(request, env)) ?? renderProgramsPage(env, { fetchImpl: upstreamBudget() });
  }
  const page = url.pathname.match(/^\/tools\/([a-z0-9-]+)\/?$/);
  if (page && request.method === 'GET') {
    const res = renderToolPage(page[1]);
    if (res) return res;
  }
  // A /v1/tools/:slug link opened in a browser (e.g. from a post) goes to the page; ?format=json keeps the JSON.
  const apiTool = url.pathname.match(/^\/v1\/tools\/([a-z0-9-]+)$/);
  const card = /Twitterbot|facebookexternalhit|Slackbot|Discordbot|TelegramBot|LinkedInBot/.test(request.headers.get('user-agent') ?? '');
  if (apiTool && request.method === 'GET' && (request.headers.get('sec-fetch-dest') === 'document' || card) &&
      !url.searchParams.has('format') && REGISTRY.tools.some((t) => t.slug === apiTool[1])) {
    return Response.redirect(`${url.origin}/tools/${apiTool[1]}`, 302);
  }
  if (isApiPath(url.pathname)) {
    if (isRateLimited(request.method, url.pathname) && !(await isCachedBadge(url, env))) {
      const refused = await rateLimitRefusal(request, env);
      if (refused) return refused;
    }
    return handleApiRequest(request, env);
  }
  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }
  return new Response('Not found', { status: 404 });
}
