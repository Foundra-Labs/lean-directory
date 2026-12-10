// /programs: for each deployed program with Lean work behind it, read mainnet and answer three questions:
// can it be upgraded, is the deployed code the code that was checked, and what is machine-checked.
// Data: registry/deployed-programs.json. Chain reads and the match come from registry/verify.mjs.
import DEPLOYED from '../../../registry/deployed-programs.json' with { type: 'json' };
import STATEMENTS from '../../../registry/statements.json' with { type: 'json' };
import { verifyProgram } from '../../../registry/verify.mjs';
import { DEFAULT_RPC_URL } from '../../../packages/mint-proof/src/index.mjs';
import { esc, HTML_HEADERS, ARROW, MARK, CA_BAR, NAV_EXT } from './tool-page.mjs';

export { DEPLOYED };

const CACHE_KEY = 'https://programs-page.cache/v2'; // v2: facts carry the published record they compared
const TTL = 600;

/**
 * Live facts for one program: authority, deploy slot, read slot, and whether the deployed bytes are
 * exactly the pinned ELF. The same verifyProgram report as lean-solana verify and /v1/verify, so the
 * page and the CLI cannot disagree.
 */
export async function readProgram(p, { fetchImpl = fetch, rpcUrl = DEFAULT_RPC_URL } = {}) {
  const r = await verifyProgram({ programId: p.id, fetchImpl, rpcUrl });
  if (r.state !== 'program' || !r.bytes.programDataAddress) throw new Error('not a readable upgradeable-loader program');
  return { live: true, slot: r.slot, upgradeAuthority: r.upgrade.authority, lastDeploySlot: r.upgrade.lastDeploySlot, match: r.builds.registry?.match === true,
    published: r.builds.published }; // the whole compared record, so a cached verdict never meets a newer registry hash
}

// One refresh at a time per isolate: concurrent misses share its chain reads.
let refreshing = null;

/** { facts, age }: age is how old cached facts are, from the cache's Age or the Date stored with them. */
async function readAll(env, fetchImpl, cache, nowMs) {
  const key = new Request(CACHE_KEY);
  const hit = cache && (await cache.match(key));
  if (hit) {
    const age = Math.max(Number(hit.headers.get('age')) || 0, Math.floor((nowMs - Date.parse(hit.headers.get('date'))) / 1000) || 0);
    return { facts: await hit.json(), age: Math.min(TTL, age) };
  }
  refreshing ??= (async () => {
    // This page reads mainnet: SOLANA_RPC_URL serves SOLANA_CLUSTER only, as in the API, CLI and MCP.
    const rpcUrl = ((env.SOLANA_CLUSTER || 'mainnet-beta') === 'mainnet-beta' && env.SOLANA_RPC_URL) || DEFAULT_RPC_URL;
    const facts = await Promise.all(DEPLOYED.programs.map((p) => readProgram(p, { fetchImpl, rpcUrl }).catch((e) => { console.error('programs page: chain read failed', p.id, e?.message); return { ...p.snapshot, live: false }; })));
    if (cache && facts.every((f) => f.live)) await cache.put(key, new Response(JSON.stringify(facts), { headers: { 'cache-control': `max-age=${TTL}`, date: new Date(nowMs).toUTCString() } }));
    return { facts, age: 0 };
  })().finally(() => { refreshing = null; });
  return refreshing;
}

const n = (x) => Number(x).toLocaleString('en-GB');
const link = (href, text) => `<a href="${esc(href)}"${href.startsWith('http') ? ' rel="noopener"' : ''}>${esc(text)}</a>`;
const row = (k, v) => `<li class="tp-row"><span class="tp-k">${k}</span><span class="tp-v">${v}</span></li>`;

function stmtCounts(id) {
  const list = STATEMENTS.statements.filter((s) => s.program === id);
  const by = (lvl) => list.filter((s) => s.level === STATEMENTS.levels[lvl]).length;
  return `${by('proved')} statements are proved about a model and checked by the Lean kernel. ${by('tested')} more are tested against the deployed program and ${by('open')} are open.`;
}

function card(p, f) {
  const when = f.live ? `Read from mainnet at slot ${n(f.slot)}.` : `Mainnet could not be read just now, so this shows the last read, at slot ${n(f.slot)} on ${esc(f.readAt)}.`;
  const frozen = f.upgradeAuthority === null
    ? (p.coreProgram
      ? `<strong>Not by a key.</strong> It has no upgrade authority, but as a core program its bytes can be replaced by a feature-gate activation that validators adopt. Last deployed at slot ${n(f.lastDeploySlot)}. This page reads mainnet again at most 10 minutes after its last read and shows the slot it read, so a replacement shows as a mismatch within about 10 minutes.`
      : `<strong>No.</strong> The upgrade authority is removed. Last deployed at slot ${n(f.lastDeploySlot)}.`)
    : `<strong>Yes.</strong> Upgrade authority <span class="mono">${esc(f.upgradeAuthority)}</span> can replace the code.`;
  const same = f.match
    ? `<strong>Yes.</strong> The ${n(p.elfBytes)} deployed bytes hash to <span class="mono">${esc(p.sha256)}</span>, the hash in ${link(p.hashSource.href, p.hashSource.label)}.${p.weRebuilt === false ? ' We did not rebuild it from source.' : ''}`
    : `<strong>No.</strong> The deployed bytes do not hash to <span class="mono">${esc(p.sha256)}</span> from ${link(p.hashSource.href, p.hashSource.label)}. The work below is about other code.`;
  // Only from a live read: a snapshot carries no published-build verdict.
  const b = f.published;
  const built = b && (b.match === true
    ? `<strong>Yes.</strong> The first ${n(b.bytes)} deployed bytes hash to <span class="mono">${esc(b.sha256)}</span>, the whole .so in ${link(b.source.href, b.source.label)}, and the rest is zero.`
    : b.match === false
      ? `<strong>No.</strong> The deployed bytes are not the ${n(b.bytes)}-byte .so with sha256 <span class="mono">${esc(b.sha256)}</span> from ${link(b.source.href, b.source.label)}.`
      : `Not compared: ${esc(b.reason)}.`);
  const checked = [
    ...(p.statements ? [`${esc(stmtCounts(p.id))} ${link('/statements', 'Open statements')}`] : []),
    ...p.checked.map((c) => (c.href === '/statements' ? '' : `${c.text ? `${esc(c.text)} ` : ''}${link(c.href, c.label ?? c.href.replace(/^https:\/\//, ''))}`)).filter(Boolean),
    ...(p.listing ? [link(`/tools/${p.listing}`, 'Listing')] : []),
  ].join('<br>');
  return `<section class="sec" aria-labelledby="${esc(p.id)}-h">
    <h2 class="sec-h" id="${esc(p.id)}-h">${esc(p.name)}</h2>
    <p class="tp-note">${esc(p.what)} ${esc(p.owner)}.</p>
    <ul class="tp-facts">
      ${row('Program', `<a class="mono" href="https://solscan.io/account/${esc(p.id)}" rel="noopener">${esc(p.id)}</a>`)}
      ${row('Can it be upgraded?', frozen)}
      ${row('Do the deployed bytes match the published hash?', same)}
      ${built ? row(`Does it match the published ${esc(b.build)}?`, built) : ''}
      ${row('What is machine-checked', checked)}
      ${row('What is not', esc(p.notChecked))}
    </ul>
    <p class="tp-note">${when}</p>
  </section>`;
}

export async function renderProgramsPage(env = {}, { fetchImpl = fetch, cache = globalThis.caches?.default, now = () => new Date() } = {}) {
  const { facts, age } = await readAll(env, fetchImpl, cache, now().getTime());
  const url = 'https://lean.directory/programs';
  const title = 'Programs · Lean Directory';
  const desc = 'Deployed Solana programs with Lean work behind them: can each still be upgraded, is the code on chain the code that was checked, and what is machine-checked. Read from mainnet.';
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="https://lean.directory/og.png">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<script src="/theme.js"></script>
<link rel="icon" type="image/svg+xml" href="/mark.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&family=Newsreader:opsz,wght@6..72,400&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/tokens.css">
<link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/tool.css">
</head>
<body>
${CA_BAR}
<header class="band">
  <nav class="nav" aria-label="Main">
    <a class="brand" href="/" aria-label="Lean Directory home">${MARK}</a>
    <span class="nav-gap"></span>
    <a class="nav-link" href="/#registry">Registry</a>
    <a class="nav-link" href="/statements">Statements</a>
    <a class="nav-link" href="/studies/">Studies</a>
    <a class="nav-link" href="/fund">Fund</a>
    <a class="nav-link" href="/bounties">Bounties</a>
    ${NAV_EXT}
  </nav>
  <div class="tp-hero">
    <h1 class="tp-h1">Programs</h1>
    <p class="tp-lede">Deployed Solana programs with Lean work behind them. For each one, read from mainnet: can it still be upgraded, do the deployed bytes match the published hash, and what is machine-checked. This list is separate from the <a href="/v1/programs">/v1/programs</a> attestation API, which lists programs submitted for CI-checked attestations. Each card comes from the same report as <code>lean-solana verify &lt;programId&gt;</code> and <a href="/v1/verify/Stake11111111111111111111111111111111111111">/v1/verify</a>, which give the full version for any program. The report does not check that a program is safe or that the RPC node answered honestly.</p>
  </div>
  <div class="band-rule" aria-hidden="true"></div>
</header>
<main class="main tp-main">
  ${DEPLOYED.programs.map((p, i) => card(p, facts[i])).join('\n  ')}
</main>
<footer class="foot">
  <p><a href="/">Lean Directory</a> is independent and not affiliated with the programs' authors, the Lean FRO or the Solana Foundation. A matching hash and a removed upgrade authority are facts about the bytes, not a safety claim.</p>
</footer>
</body>
</html>`;
  // A cached copy keeps its age, so downstream caches never get a fresh 600 s for old reads.
  const live = facts.every((f) => f.live);
  return new Response(html, { headers: { ...HTML_HEADERS, 'cache-control': live ? `public, max-age=${TTL}` : 'no-store', ...(live && { age: String(age) }) } });
}
