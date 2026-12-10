// The one tool table both transports serve. Each description ends with its trust limit in one
// sentence, because an agent reads the description and little else (ADVICE.fable.md 3.6).
import { REGISTRY } from '../../../registry/index.mjs';
import { VALID_TEMPLATES, buildStarterProject, buildToolDiff } from '../../../registry/templates.mjs';
import { getProgramStatus, revalidateStatus } from '../../../registry/programs-client.mjs';
import { verifyProgram, verifyInputError, CLUSTERS, UpstreamError } from '../../../registry/verify.mjs';
import { inspectLiveMint, DEFAULT_RPC_URL } from '../../mint-proof/src/index.mjs';
import { evaluateTxFirewall, FIREWALL_LIMITS, FIREWALL_DEFAULT_POLICY } from '../../agent-guard/src/index.mjs';
import { BOUNTIES, findBounty, published, bountyFacts, bountyDetail, bountyBrief, bountyNotFoundMd } from '../../../registry/bounties.mjs';

const ADDRESS = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$', maxLength: 44 };
const SLUG = { type: 'string', pattern: '^[a-z0-9-]{1,64}$', maxLength: 64 };
const VERSION = { type: 'string', pattern: '^[A-Za-z0-9._-]{1,32}$', maxLength: 32 };
// Lamports: a decimal string or a non-negative safe integer. The firewall also caps strings at 2^64-1.
const U64 = { type: ['string', 'integer'], pattern: '^[0-9]{1,20}$', maxLength: 20, minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const POLICY_BOOLS = Object.keys(FIREWALL_DEFAULT_POLICY).filter((k) => typeof FIREWALL_DEFAULT_POLICY[k] === 'boolean');
const POLICY = obj({
  maxTotalOutflowLamports: U64,
  minRentFloorLamports: U64,
  maxFeeLamports: U64,
  tokenOutflowCaps: {
    type: 'object',
    maxProperties: FIREWALL_LIMITS.maxTokenOutflowCaps,
    propertyNames: ADDRESS,
    additionalProperties: U64,
    description: 'Mint address -> cap in base units of that mint. A token outflow from a protected account in a mint not listed here blocks.',
  },
  allowedPrograms: { type: 'array', maxItems: FIREWALL_LIMITS.maxAllowedPrograms, items: ADDRESS },
  ...Object.fromEntries(POLICY_BOOLS.map((k) => [k, { type: 'boolean' }])),
  // Always on in the firewall; accepted only as true.
  blockNonceWithAdmin: { type: 'boolean', const: true },
  blockUnknownDiscriminants: { type: 'boolean', const: true },
});

// Fallback cache keys for library use. The Worker injects the builders exported by
// apps/workbench/src/mint-route.mjs and programs.mjs (ctx.mintCacheKey, ctx.programCacheKey),
// so /mcp and /v1 share one edge cache and cannot drift apart.
const mintCacheKey = ({ address, feeConfig, includeLean }) => {
  const key = new URL(`https://mint-cache.invalid/v1/mint/${address}`);
  if (feeConfig) key.searchParams.set('feeConfig', feeConfig);
  if (includeLean) key.searchParams.set('includeLean', '1');
  return key.toString();
};
const programCacheKey = (cluster, programId) => `https://programs-status.cache/${cluster}/${encodeURIComponent(programId)}`;

const ok = (structured, text) => ({ structured, text });
const fail = (structured, text) => ({ structured, text, isError: true });
const findTool = (slug) => REGISTRY.tools.find((t) => t.slug === slug);
const notFound = (slug) => fail({ ok: false, error: `Tool "${slug}" not found.` }, `No registry tool with slug "${slug}".`);

const TIER_NOTE = 'Core entries were built and kernel-checked by this registry\'s CI; ecosystem entries are indexed from GitHub and were not built here.';

export const TOOLS = [
  {
    name: 'search_tools',
    title: 'Search Lean Directory tools',
    description: `Search the Lean Directory registry of Lean 4 libraries for Solana by text, tier or category. ${TIER_NOTE}`,
    inputSchema: obj({
      query: { type: 'string', maxLength: 100, description: 'Matched against slug, package name and summary.' },
      tier: { type: 'string', enum: ['core', 'ecosystem', 'community'] },
      category: { type: 'string', maxLength: 40 },
    }),
    run({ query = '', tier, category }) {
      const q = query.trim().toLowerCase();
      const tools = REGISTRY.tools
        .filter((t) => (!tier || t.tier === tier) && (!category || t.category === category))
        .filter((t) => !q || [t.slug, t.packageName, t.summary].some((s) => s.toLowerCase().includes(q)))
        .map(({ slug, packageName, version, tier, category, summary }) => ({ slug, packageName, version, tier, category, summary }));
      return ok(
        { ok: true, registrySha256: REGISTRY.registrySha256, count: tools.length, tools },
        `${tools.length} tool(s): ${tools.map((t) => `${t.slug} (${t.tier})`).join(', ') || 'none'}.`
      );
    },
  },
  {
    name: 'get_tool',
    title: 'Get a registry tool',
    description: `Return the full registry manifest for one tool (install snippets, Lean toolchain, changelog, verification receipt). ${TIER_NOTE}`,
    inputSchema: obj({ slug: SLUG }, ['slug']),
    run({ slug }) {
      const tool = findTool(slug);
      if (!tool) return notFound(slug);
      return ok({ ok: true, tool }, `${tool.packageName}@${tool.version} (${tool.tier}): ${tool.summary}`);
    },
  },
  {
    name: 'verify_tool',
    title: 'Show a tool\'s verification receipt',
    description:
      'Return the verification receipt for a core tool: lake build exit code, theorem and sorry counts, and the axioms #print axioms reported. It reports the last registry build and rebuilds nothing now; ecosystem tools have no receipt.',
    inputSchema: obj({ slug: SLUG }, ['slug']),
    run({ slug }) {
      const tool = findTool(slug);
      if (!tool) return notFound(slug);
      const v = tool.verification ?? null;
      return ok(
        { ok: true, slug: tool.slug, packageName: tool.packageName, version: tool.version, tier: tool.tier, verification: v },
        v?.theoremCount !== undefined
          ? `${tool.slug}: ${v.status}, ${v.theoremCount} theorems, ${v.sorryCount} sorry, axioms ${v.axioms.join(', ')} (registry build at ${v.verifiedAt}).`
          : `${tool.slug} is an ${tool.tier} entry (${v?.status ?? 'unverified'}), not kernel-checked by Lean Directory: there is no receipt. Run lake build in ${tool.repository?.url ?? 'its repository'} to check it yourself.`
      );
    },
  },
  {
    name: 'init_project',
    title: 'Scaffold a Lean starter project',
    description:
      'Return the files of a Lean 4 starter project that depends on Lean Directory core libraries; nothing is written to disk. Lake dependencies are pinned to a release tag and the lockfile records each library\'s source hash, but lake build does not check those hashes, and only running lake build on your machine has the kernel check the code.',
    inputSchema: obj({
      template: { type: 'string', enum: VALID_TEMPLATES },
      projectName: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$', maxLength: 64 },
    }),
    run({ template = 'full', projectName }) {
      const result = buildStarterProject({ template, projectName: projectName ?? `leansvm-${template}` });
      if (!result.ok) return fail(result, result.error);
      return ok(result, `${result.files.length} files for template "${result.template}": ${result.files.map((f) => f.path).join(', ')}. Write them, then run lake build.`);
    },
  },
  {
    name: 'diff_tool',
    title: 'Diff two versions of a tool',
    description:
      'Summarise the releases between two versions of a registry tool, flagging breaking changes and migration notes. It reads the changelog recorded in the manifest and does not inspect unindexed commits.',
    inputSchema: obj({ slug: SLUG, from: VERSION, to: VERSION }, ['slug']),
    run({ slug, from, to }) {
      const tool = findTool(slug);
      if (!tool) return notFound(slug);
      const diff = buildToolDiff(tool, from, to);
      if (diff.ok === false) return fail(diff, diff.error);
      return ok(diff, `${slug} ${diff.from} -> ${diff.to}: ${diff.releases.length} release(s), breaking: ${diff.breaking}. ${diff.migration}`);
    },
  },
  {
    name: 'check_mint',
    title: 'Check a live SPL Token or Token-2022 mint',
    description:
      'Read a mint over Solana RPC and report its authorities, supply, Token-2022 extension scan, fee config and risk flags (no overall pass or fail). RPC data is trusted at the reported slot and a JS mirror computed the facts; the Lean kernel checked the MintProof predicates on the modeled layouts, not this mint, unless you compile the includeLean certificate.',
    inputSchema: obj({ address: ADDRESS, feeConfig: ADDRESS, includeLean: { type: 'boolean' } }, ['address']),
    async run({ address, feeConfig = null, includeLean = false }, ctx) {
      const key = (ctx.mintCacheKey ?? mintCacheKey)({ address, feeConfig, includeLean, fallback: 'none' });
      let report = ctx.cache ? await (await ctx.cache.match(key))?.json() : undefined;
      if (!report) {
        report = await inspectLiveMint(address, {
          rpcUrl: ctx.rpcUrl,
          fetchImpl: ctx.fetchImpl,
          feeConfigAddress: feeConfig,
          fallback: 'none', // no snapshot: its fallback reason is upstream text
          includeLean,
        });
        if (report.ok && ctx.cache) {
          await ctx.cache.put(key, new Response(JSON.stringify(report), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } }));
        }
      }
      if (!report.ok) {
        // Fixed text only: upstream error messages never leave the tool.
        return fail({ ok: false, address, errorCode: report.errorCode ?? 'UPSTREAM_ERROR' }, `check_mint failed: ${report.errorCode ?? 'UPSTREAM_ERROR'}.`);
      }
      return ok(
        report,
        `Mint ${address} at slot ${report.slot}: ${report.summary} feeConfigStatus ${report.feeConfigStatus}; flags [${report.flags.map((f) => f.id).join(', ')}]. ${report.proven.join(' ')}`
      );
    },
  },
  {
    name: 'check_program',
    title: 'Check a program\'s proof and build status',
    description:
      'Report a deployed program\'s status: CI-reproduced Lean proof attestation, our hash of the live bytecode, upgrade authority, and OtterSec verified-build status as supporting information. It trusts the RPC node\'s ProgramData and OtterSec\'s build service, and only a CI-reproduced attestation that matches the live deployment raises the status.',
    inputSchema: obj({ programId: ADDRESS }, ['programId']),
    async run({ programId }, ctx) {
      const cfg = {
        programId,
        cluster: ctx.env.SOLANA_CLUSTER || 'mainnet-beta',
        entries: ctx.entries,
        fetchImpl: ctx.fetchImpl,
        rpcUrl: ctx.rpcUrl,
        providerUrl: ctx.env.OTTERSEC_VERIFY_API_URL,
        publicOrigin: ctx.env.PUBLIC_ORIGIN,
      };
      const key = (ctx.programCacheKey ?? programCacheKey)(cfg.cluster, programId);
      let result = null;
      const hit = ctx.cache && (await ctx.cache.match(key));
      if (hit) {
        try {
          const fresh = await revalidateStatus(await hit.json(), cfg);
          if (fresh) result = { httpStatus: 200, body: fresh };
        } catch {
          result = { httpStatus: 503, body: { ok: false, programId, status: 'provider-unavailable', reason: 'revalidation failed' } };
        }
      }
      if (!result) {
        result = await getProgramStatus(cfg);
        if (ctx.cache && result.httpStatus === 200) {
          await ctx.cache.put(key, new Response(JSON.stringify(result.body), { headers: { 'cache-control': 'max-age=300' } }));
        }
      }
      const { httpStatus, body } = result;
      const text = `Program ${programId}: ${body.status ?? 'error'}. ${body.statusSummary ?? body.error ?? body.reason ?? ''}`.trim();
      return httpStatus === 200 ? ok(body, text) : fail(body, text);
    },
  },
  {
    name: 'verify_program',
    title: 'Verify any deployed program',
    description:
      'Report what is deployed at any Solana program ID: the exact ELF bytes and two hashes, who can change them, whether an OtterSec verified build, a hash in the Lean Directory registry or a reproducible build its authors publish (a whole-.so sha256, compared for the deploy it was recorded for) matches, each fact Lean Directory records about the program at its level (proved about deployed bytes, proved about a model, tested against the deployed program, open), and what is not checked. It trusts the RPC node for chain data, and nothing in it is a safety claim.',
    inputSchema: obj({ programId: ADDRESS, cluster: { type: 'string', enum: CLUSTERS } }, ['programId']),
    async run({ programId, cluster = 'mainnet-beta' }, ctx) {
      const bad = verifyInputError({ programId, cluster });
      if (bad) return fail({ ok: false, error: bad }, bad);
      // The configured RPC and provider serve the configured cluster; any other cluster uses the public endpoints.
      const home = cluster === (ctx.env.SOLANA_CLUSTER || 'mainnet-beta');
      let report;
      try {
        report = await verifyProgram({
          programId, cluster, fetchImpl: ctx.fetchImpl,
          rpcUrl: home ? ctx.rpcUrl : undefined,
          providerUrl: home ? ctx.env.OTTERSEC_VERIFY_API_URL : undefined,
        });
      } catch (err) {
        const reason = err instanceof UpstreamError ? err.message : 'upstream request failed';
        return fail({ ok: false, programId, errorCode: 'UPSTREAM_UNAVAILABLE', reason }, `verify_program could not read the chain: ${reason}.`);
      }
      const u = report.upgrade;
      // Open obligations are not checks; each level and any stale or unread byte binding stays visible.
      const done = report.checked.filter((c) => c.level !== 'open');
      const levels = [...new Set(done.map((c) => c.level))].map((l) => `${done.filter((c) => c.level === l).length} ${l}`).join(', ');
      const unbound = done.filter((c) => c.stale !== false).length;
      const facts = `${done.length} machine-checked fact(s)${levels ? ` (${levels})` : ''}, ${report.checked.length - done.length} open${unbound ? `; ${unbound} of the checked facts are stale or not bound to these bytes` : ''}`;
      return ok(report, `Program ${programId} on ${cluster}: ${u.route} elfSha256 ${report.bytes.elfSha256 ?? 'none'}. ${facts}; not checked: ${report.notChecked[0]}`);
    },
  },
  {
    name: 'check_transaction',
    title: 'Firewall-check an unsigned transaction',
    description:
      'Decode a serialized Solana transaction (legacy or v0) and check its top-level instructions against a policy: lamport outflow cap, rent floor, program allowlist, authority changes, upgrades, approvals and durable nonces (rules proved in Lean), plus JS-only checks that are tested but not proved: token outflows capped per mint in base units (policy.tokenOutflowCaps; by default any token outflow from a protected account blocks, and plain Transfer/Approve always block because they name no mint), a fee cap (policy.maxFeeLamports, default 0.01 SOL), and Allocate/Assign on a protected account. With no signer given every signer is protected. CPI inner instructions are not simulated, so an allowed program can still move tokens or lamports through a CPI, and address lookup tables are never fetched over RPC (pass them in addressLookupTables), so prefer the local stdio server for transactions you have not signed.',
    inputSchema: obj(
      {
        transaction: { type: 'string', minLength: 1, maxLength: FIREWALL_LIMITS.maxHexChars },
        encoding: { type: 'string', enum: ['base64', 'base58', 'hex'] },
        signer: ADDRESS,
        signerBalanceLamports: U64,
        trackedAccounts: { type: 'array', maxItems: FIREWALL_LIMITS.maxTrackedAccounts, items: ADDRESS },
        addressLookupTables: {
          type: 'object',
          maxProperties: FIREWALL_LIMITS.maxLookupTables,
          propertyNames: ADDRESS,
          additionalProperties: { type: 'array', maxItems: FIREWALL_LIMITS.maxLookupTableAddresses, items: ADDRESS },
        },
        debitBounds: {
          type: 'object',
          maxProperties: FIREWALL_LIMITS.maxDebitBounds,
          propertyNames: { type: 'string', pattern: '^[0-9]{1,3}$', maxLength: 3 },
          additionalProperties: U64,
          description: 'Upper bound in lamports per top-level instruction index, for debits that depend on account state (close, sweep, merge, payer rent).',
        },
        policy: { ...POLICY, description: 'Overrides of the default firewall policy; omitted fields keep their defaults.' },
      },
      ['transaction']
    ),
    run(args) {
      // resolveAltsViaRpc is absent from the schema, so no transport can turn RPC table resolution on.
      const r = evaluateTxFirewall(args);
      // Input or decoding failure is a tool error; a policy "block" verdict is a successful check.
      if (r.inputError) return fail(r, `check_transaction could not evaluate the input: ${r.errors.join('; ')}`);
      return ok(r, `${r.verdict}: ${r.summary}${r.violations.length ? ` Rules: ${r.violations.map((v) => v.rule).join(', ')}.` : ''}`);
    },
  },
  {
    name: 'list_bounties',
    title: 'List proof bounties',
    description:
      'List Lean Directory proof bounties: id, title, status, listing, tier, reward, CI build time, heavy dependencies, pull request and brief URL. Call get_bounty next for one bounty\'s statement, hints and pull request template. It reads registry/bounties.json as bundled with this server (the live list is https://lean.directory/v1/bounties) and does not see pull requests opened since.',
    inputSchema: obj({
      status: { type: 'string', enum: ['open', 'claimed', 'upcoming', 'paid', 'withdrawn', 'all'], description: 'Default open.' },
      listing: SLUG,
    }),
    async run({ status = 'open', listing }) {
      const rows = BOUNTIES.bounties.filter((b) => (status === 'all' || b.status === status) && (!listing || b.listing === listing));
      const bounties = await Promise.all(rows.map(bountyFacts));
      return ok(
        { ok: true, count: bounties.length, bounties },
        `${bounties.length} ${status === 'all' ? '' : `${status} `}bount${bounties.length === 1 ? 'y' : 'ies'}: ${bounties.map((b) => `${b.id} (${b.listing}${b.tier ? `, tier ${b.tier}` : ''})`).join(', ') || 'none'}.`
      );
    },
  },
  {
    name: 'get_bounty',
    title: 'Get one proof bounty',
    description:
      'Return one bounty: its facts, the exact Lean statement, why it matters, hints (existing lemmas with file and line at the pinned commit) and the brief as Markdown with setup, check, rules and the pull request template. Upcoming bounties return their title and status with no statement. It runs no Lean and does not check a proof; never submit without the user\'s Solana payout address and their go-ahead to open a pull request.',
    inputSchema: obj({ id: { type: 'string', pattern: '^b-\\d{3}$', maxLength: 5 } }, ['id']),
    async run({ id }) {
      const b = findBounty(id);
      if (!b) return fail({ ok: false, error: `No bounty "${id}".` }, bountyNotFoundMd(id));
      const bounty = await bountyDetail(b);
      if (!published(b)) return ok({ ok: true, bounty, brief: null }, bountyNotFoundMd(id));
      return ok({ ok: true, bounty, brief: await bountyBrief(b) }, `${b.id} (${b.status}): ${b.title}. Theorem ${bounty.theorem} in ${b.repo} at ${b.commit}. Brief: ${bounty.brief_url}`);
    },
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
export { DEFAULT_RPC_URL };

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

/** The JSON Schema keywords validateArgs enforces; a static test keeps every schema inside this set. */
export const SCHEMA_KEYWORDS = new Set([
  'type', 'enum', 'const', 'description', 'maxLength', 'minLength', 'pattern', 'minimum', 'maximum',
  'maxItems', 'items', 'properties', 'required', 'additionalProperties', 'maxProperties', 'propertyNames',
]);

/** Check a value against the JSON Schema subset in SCHEMA_KEYWORDS. Returns a list of errors. */
export function validateArgs(schema, value, path = 'arguments') {
  const errs = [];
  const types = [].concat(schema.type ?? []);
  const t = typeOf(value);
  if (types.length && !types.includes(t) && !(t === 'integer' && types.includes('number'))) return [`${path} must be ${types.join(' or ')}`];
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path} must be one of ${schema.enum.join(', ')}`);
  if (Object.hasOwn(schema, 'const') && value !== schema.const) errs.push(`${path} must be ${JSON.stringify(schema.const)}`);
  if (t === 'string') {
    if (schema.maxLength != null && value.length > schema.maxLength) errs.push(`${path} is longer than ${schema.maxLength}`);
    if (schema.minLength != null && value.length < schema.minLength) errs.push(`${path} is shorter than ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${path} has an invalid format`);
  }
  if (t === 'integer' || t === 'number') {
    if (schema.minimum != null && value < schema.minimum) errs.push(`${path} is below ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errs.push(`${path} is above ${schema.maximum}`);
  }
  if (t === 'array') {
    if (schema.maxItems != null && value.length > schema.maxItems) errs.push(`${path} has more than ${schema.maxItems} items`);
    else if (schema.items) value.forEach((v, i) => errs.push(...validateArgs(schema.items, v, `${path}[${i}]`)));
  }
  if (t === 'object') {
    const keys = Object.keys(value);
    if (schema.maxProperties != null && keys.length > schema.maxProperties) return [`${path} has more than ${schema.maxProperties} keys`];
    // Own properties only: "constructor", "toString" or "__proto__" must never match an inherited name.
    for (const k of schema.required ?? []) if (!Object.hasOwn(value, k)) errs.push(`${path}.${k} is required`);
    for (const k of keys) {
      const at = `${path}.${k.slice(0, 60)}`;
      if (schema.propertyNames) errs.push(...validateArgs(schema.propertyNames, k, `${at} (key)`));
      const sub = schema.properties && Object.hasOwn(schema.properties, k)
        ? schema.properties[k]
        : typeof schema.additionalProperties === 'object' ? schema.additionalProperties : null;
      if (sub) errs.push(...validateArgs(sub, value[k], at));
      else if (schema.additionalProperties === false) errs.push(`${at} is not allowed`);
    }
  }
  return errs;
}
