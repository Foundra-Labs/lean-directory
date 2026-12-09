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
import { VALID_TEMPLATES, buildStarterProject, buildToolDiff } from '../../../registry/templates.mjs';
import { readJsonLimited } from './body-limit.mjs';
import { compareGitHubLeanPins, parseGitHubCommit } from './github-lean-pins.mjs';
import { parseGitHubRepository, readGitHubToolchain } from './github-toolchain.mjs';
import { handleMintRequest, mintCacheKey } from './mint-route.mjs';
import { handleProgramsRequest, programCacheKey } from './programs.mjs';
import { getStatus } from './status.mjs';
import { createUpstreamBudget } from './upstream-budget.mjs';

// One upstream budget per isolate, shared by /v1/mint, /api/inspect, /v1/programs and /mcp.
let isolateBudget = null;
let githubBudget = null;

const GITHUB_TOOLCHAIN_PATH = '/v1/github/toolchain';
const GITHUB_PINS_PATH = '/v1/github/pins';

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

/** Rate-limit POSTs and live lookups. Badges stay open because GitHub fetches them from a few shared IPs. */
export const isRateLimited = (method, p) =>
  method === 'POST' || p.startsWith('/v1/mint/') || p === '/api/inspect' ||
  (method === 'GET' && (p === GITHUB_TOOLCHAIN_PATH || p === GITHUB_PINS_PATH)) ||
  (p.startsWith('/v1/programs/') && !p.endsWith('/badge.svg'));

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

export async function handleApiRequest(request, env = {}, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const upstream = {
    fetchImpl: opts.fetchImpl ?? (isolateBudget ??= createUpstreamBudget()),
    cache: opts.cache ?? globalThis.caches?.default ?? null,
    entries: PROGRAMS_INDEX.entries,
  };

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

  if (path === GITHUB_TOOLCHAIN_PATH || path === GITHUB_PINS_PATH) {
    const comparing = path === GITHUB_PINS_PATH;
    if (request.method !== 'GET') {
      const response = json({ error: 'Method not allowed' }, 405);
      response.headers.set('allow', 'GET, OPTIONS');
      return response;
    }
    const repository = parseGitHubRepository(url.searchParams.get('repo'));
    if (!repository) return json({ error: 'Enter a GitHub repository as owner/repo or its https://github.com URL.' }, 400);

    // Normalize aliases and discard query parameters that cannot affect the lookup.
    const cacheUrl = new URL(path, url.origin);
    cacheUrl.searchParams.set('repo', repository);
    let tested;
    let candidate;
    if (comparing) {
      tested = parseGitHubCommit(url.searchParams.get('tested'));
      candidate = parseGitHubCommit(url.searchParams.get('candidate'));
      if (!tested || !candidate) return json({ error: 'Enter full Git commit SHAs of 40 or 64 hexadecimal characters.' }, 400);
      cacheUrl.searchParams.set('tested', tested);
      cacheUrl.searchParams.set('candidate', candidate);
    }
    const cached = await upstream.cache?.match(cacheUrl.href);
    if (cached) return cached;

    // Keep GitHub lookups on their own budget so a GitHub outage cannot exhaust the RPC budget.
    const fetchImpl = opts.fetchImpl ?? (githubBudget ??= createUpstreamBudget({
      maxConcurrent: 4,
      maxCalls: 20,
      maxResponseBytes: 256 * 1024,
    }));
    const result = comparing
      ? await compareGitHubLeanPins({ repository, tested, candidate, fetchImpl })
      : await readGitHubToolchain({ repository, fetchImpl, now: opts.now });
    if (result.status === 'unavailable' || (result.status === 'indeterminate' && result.files.length === 0)) {
      return json({ ...result, error: 'GitHub lookup is temporarily unavailable.' }, 503);
    }
    if (result.status === 'not_found') {
      const error = comparing ? 'At least one commit could not be found in that public GitHub repository.'
        : 'No public GitHub repository with a default commit was found.';
      return json({ ...result, error }, 404);
    }
    if (result.status === 'indeterminate' || result.files?.some(
      (file) => file.tested.status === 'unavailable' || file.candidate.status === 'unavailable',
    )) return json(result);

    const response = json(result);
    response.headers.set('cache-control', 'public, max-age=300');
    await upstream.cache?.put(cacheUrl.href, response.clone());
    return response;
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
      endpoints: {
        ...REGISTRY.endpoints,
        githubToolchain: `${GITHUB_TOOLCHAIN_PATH}?repo=<owner>/<repo>`,
        githubPins: `${GITHUB_PINS_PATH}?repo=<owner>/<repo>&tested=<sha>&candidate=<sha>`,
      },
      templates: VALID_TEMPLATES,
    });
  }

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
    const url = new URL(request.url);
    if (isApiPath(url.pathname)) {
      if (env.RATE_LIMITER && isRateLimited(request.method, url.pathname)) {
        const key = request.headers.get('cf-connecting-ip') ?? 'unknown';
        const { success } = await env.RATE_LIMITER.limit({ key });
        if (!success) {
          const res = json({ ok: false, errorCode: 'RATE_LIMITED', error: 'Too many requests. Retry in a minute.', retryAfter: 60 }, 429);
          res.headers.set('retry-after', '60');
          return res;
        }
      }
      return handleApiRequest(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};
