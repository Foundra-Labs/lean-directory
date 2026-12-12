// Human page for one registry tool: /tools/:slug. Same data as /v1/tools/:slug, rendered on the Worker so
// links shared on X open a page (with a card) instead of raw JSON.
import { REGISTRY } from '../../../registry/index.mjs';
import BOUNTIES from '../../../registry/bounties.json' with { type: 'json' };

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (n) => (typeof n === 'number' ? n.toLocaleString('en-GB') : '');
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
const short = (v) => (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(v ?? '') ? v.slice(0, 7) : v);

// Same headers _headers gives static pages; Worker responses do not get _headers.
export const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'public, max-age=300',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy':
    "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com",
};

// The token CA bar on every page; the static pages in public/ carry the same markup.
export const CA_BAR = '<div class="ca-bar" role="note"><b>$LDR</b> CA <code>63SErNtBMa4oM2P2QFFu62YTzuNQCtxwBufH5rLHpump</code> <span>Launched by the community, not by Lean Directory.</span></div>';
export const ARROW = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10v10"/><path d="M7 17 17 7"/></svg>';
// External links at the end of every nav; the static pages in public/ carry the same markup.
export const NAV_EXT = '<a class="nav-link" href="https://x.com/leandirectory" rel="noopener" aria-label="Lean Directory on X">X' + ARROW + '</a>\n    <a class="nav-link" href="https://github.com/kaylum54/lean-directory" rel="noopener" aria-label="Lean Directory on GitHub">GitHub' + ARROW + '</a>';
export const MARK = '<svg class="mark" viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="qed-g" x1="32" y1="41" x2="43" y2="30" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#9945FF"/><stop offset="0.2" stop-color="#8752F3"/><stop offset="0.4" stop-color="#5497D5"/><stop offset="0.6" stop-color="#43B4CA"/><stop offset="0.8" stop-color="#28E0B9"/><stop offset="1" stop-color="#19FB9B"/></linearGradient></defs><path class="b1" pathLength="1" fill="none" stroke="currentColor" stroke-width="4.5" d="M9.25 41V5"/><path class="b2" pathLength="1" fill="none" stroke="currentColor" stroke-width="4.5" d="M7 38.75H25"/><rect class="b3" x="32" y="30" width="11" height="11" fill="url(#qed-g)"/></svg>';

/** The proof facts, from whichever check the registry holds: Core verification or an ecosystem kernel check. */
export function checkOf(tool) {
  const v = tool.verification ?? {};
  if (v.status === 'verified') {
    return {
      ok: v.lakeBuildExitCode === 0 && v.sorryCount === 0,
      rows: [
        ['Theorems', `${num(v.checkedTheoremCount ?? v.theoremCount)} checked by the Lean kernel`],
        ['sorry', num(v.sorryCount)],
        ['Axioms', (v.axioms ?? []).join(', ')],
        ['Lean files', num(v.leanFileCount)],
        ['Toolchain', v.toolchain],
        ['Checked', day(v.verifiedAt)],
        ['Source SHA-256', v.sourceSha256],
      ],
    };
  }
  const k = tool.kernelCheck;
  if (k) {
    return {
      ok: k.ok === true,
      rows: [
        ['Theorems', `${num(k.theorems)} checked by the Lean kernel, ${num(k.named)} named`],
        ['Modules', num(k.modules)],
        ['Axioms', (k.axioms ?? []).join(', ')],
        ['Commit', k.commit],
        ['Toolchain', k.toolchain],
        ['Checked', day(k.checkedAt)],
        ...(k.exempt ? [['Trusted', ['Lean toolchain', ...k.exempt.map((e) => `${e.name} ${e.rev.slice(0, 12)}`)].join(', ')]] : []),
        ...(k.reaudit ? [['Re-audit', `Pending: ${k.reaudit.join('; ')}`]] : []),
        ...(k.scope ? [['Scope', k.scope]] : []),
      ],
      // records from audit policy 2 on audit and replay the packages a listing imports, except the trusted ones
      depsChecked: Boolean(k.exempt),
      // a record under an older audit policy or for an older version: no badge until it is re-audited
      stale: Boolean(k.reaudit),
      run: k.run,
      local: !k.run,
      empty: k.theorems === 0,
    };
  }
  return null;
}

/** The hygiene receipt (scripts/hygiene.mjs) as page HTML, or '' when the tool has none. */
export function hygieneSection(h) {
  if (!h) return '';
  const census = Array.isArray(h.axiomCensus)
    ? h.axiomCensus.map((c) => `${c.axioms.length ? c.axioms.join(', ') : 'no axioms'}: ${num(c.theorems)}`).join('; ')
    : h.axiomCensus;
  const option = (k) => `${num(h.counts[`set_option ${k}`])}${h[k].length ? ` (values ${h[k].map(num).join(', ')})` : ''}`;
  const rows = [
    ['Size', `${num(h.coreLines)} core lines, ${num(h.proofLines)} proof lines, ${num(h.leanFiles)} Lean files${h.commit ? ` at ${short(h.commit)}` : ''}`],
    ['Axiom census', census],
    ...['sorry', 'admit', 'native_decide', 'bv_decide', 'decide +kernel', 'ofReduceBool', 'trustCompiler'].map((k) => [k, num(h.counts[k])]),
    ['set_option maxHeartbeats', option('maxHeartbeats')],
    ['set_option maxRecDepth', option('maxRecDepth')],
    ['Slowest file build', h.build.slowestFile],
    ['lake build time', h.build.lakeBuild],
    ['CI build step', typeof h.build.ciBuildStepSeconds === 'number' ? `${num(h.build.ciBuildStepSeconds)} s (clone, toolchain install and lake build)` : h.build.ciBuildStepSeconds],
  ];
  const where = (x) => (x.url ? `<a class="ep" href="${esc(x.url)}" rel="noopener">${esc(x.file)}:${x.line}</a>` : `${esc(x.file)}:${x.line}`);
  return `<section class="sec" aria-labelledby="hygiene-h">
    <h2 class="sec-h" id="hygiene-h">Core size and hygiene</h2>
    <ul class="tp-facts">${rows.map(([k, v]) => `<li class="tp-row"><span class="tp-k">${esc(k)}</span><span class="tp-v">${esc(v)}</span></li>`).join('')}</ul>
    <p class="tp-note">${h.statedCore ? `The repo's docs state a size: "${esc(h.statedCore.text)}" (${where(h.statedCore)}).` : 'The repo\'s docs state no core size.'}</p>
    <p class="tp-note">${h.notProven.length ? `What the repo lists as not proven: ${h.notProven.map((n) => `"${esc(n.heading)}" (${where(n)})`).join(', ')}.` : 'No "not proven" or limitations heading found in the repo\'s Markdown.'}</p>
    ${h.hits.length ? `<details class="tp-note"><summary>Where the counts were found${h.hits.length >= 25 ? ' (first 25)' : ''}</summary><ul>${h.hits.map((x) => `<li>${esc(x.token)}: ${esc(x.file)}:${x.line}</li>`).join('')}</ul></details>` : ''}
    <p class="tp-note">${esc(h.rule)} The axiom census groups every named theorem the declaration audit walked (generated equation lemmas included) by the axioms it rests on. Counts come from a source scan with comments and strings removed, not from the kernel: a hit can sit in a file the package never builds.</p>
  </section>`;
}

const BOUNTY_STATUS = { open: 'open', claimed: 'being claimed', upcoming: 'opening next', paid: 'paid', withdrawn: 'withdrawn' };

export function renderToolPage(slug, bounties = BOUNTIES.bounties) {
  const tool = REGISTRY.tools.find((t) => t.slug === slug);
  if (!tool) return null;
  const cut = tool.packageName.lastIndexOf('/') + 1;
  const leaf = tool.packageName.slice(cut);
  const check = checkOf(tool);
  // Non-Lean tools (Charon, Aeneas...) carry a "#" note instead of a [[require]] block.
  const notLean = tool.install?.lakeRequire?.startsWith('#');
  const repo = tool.repository?.url;
  const url = `https://lean.directory/tools/${tool.slug}`;
  const title = `${leaf} · Lean Directory`;
  const core = tool.tier === 'core';
  const tierName = core ? 'Core library' : 'Ecosystem listing: third-party, not reviewed';

  const status = check
    ? `<p class="tp-verdict" data-ok="${check.stale ? 'none' : check.ok}"><span class="tp-dot" aria-hidden="true"></span>${check.stale ? 'Kernel check pending re-audit' : !check.ok ? 'Kernel check failed' : check.empty ? 'Builds. No theorems in this package' : core ? 'Kernel check passed' : 'Builds; kernel check by us'}</p>`
    : `<p class="tp-verdict" data-ok="none"><span class="tp-dot" aria-hidden="true"></span>Not kernel-checked by Lean Directory</p>`;

  const facts = [
    ['Package', tool.packageName],
    ['Version', short(tool.version)],
    ['Listing', tierName],
    ['Category', tool.category],
    ['Licence', tool.license],
    ...(tool.solana?.programs?.length ? [['Solana', tool.solana.programs.join(', ')]] : []),
  ];
  const rows = (list) => list.filter(([, v]) => v !== '' && v != null).map(([k, v]) => `<li class="tp-row"><span class="tp-k">${esc(k)}</span><span class="tp-v">${esc(v)}</span></li>`).join('');

  const checkSec = check
    ? `<ul class="tp-facts">${rows(check.rows)}</ul>${check.run ? `<p class="tp-note"><a class="ep" href="${esc(check.run)}" rel="noopener">The CI run that checked it${ARROW}</a></p>` : check.local ? '<p class="tp-note">Checked locally; no public CI run.</p>' : ''}
      <p class="tp-note">A kernel check means every theorem in the package builds and depends only on the axioms listed. ${check.depsChecked ? 'Packages it imports are checked the same way, except the ones listed as trusted, which are used as built.' : 'Packages it imports are trusted as built and not checked again.'} It says nothing about whether the theorems state what the authors intend, and it is not an audit.${core ? '' : ' It covers the files our CI built: Lean code runs while a package builds and can read the machine it runs on, so a build elsewhere can differ; rebuild it and run the check yourself if that matters.'}</p>`
    : notLean
      ? `<p class="tp-note">Lean Directory lists this tool from its GitHub repository and has not built it. Follow its README to build it.</p>`
      : `<p class="tp-note">Lean Directory lists this package from its GitHub repository and has not built it. Clone it and run <code>lake build</code> to check it yourself.</p>`;
  const lakeRequire = notLean ? '' : tool.install?.lakeRequire;
  const mine = bounties.filter((b) => b.listing === tool.slug);

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(tool.summary)}">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(tool.summary)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="https://lean.directory/og.png">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(tool.summary)}">
<meta name="twitter:image" content="https://lean.directory/og.png">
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
    <a class="nav-link" href="/studies/">Studies</a>
    <a class="nav-link" href="/programs">Programs</a>
    <a class="nav-link" href="/statements">Statements</a>
    <a class="nav-link" href="/fund">Fund</a>
    <a class="nav-link" href="/bounties">Bounties</a>
    <a class="nav-link" href="/v1/tools/${esc(tool.slug)}?format=json">JSON${ARROW}</a>
    ${NAV_EXT}
  </nav>
  <div class="tp-hero">
    <p class="tp-pkg mono">${esc(tool.packageName.slice(0, cut))}</p>
    <h1 class="tp-h1">${esc(leaf)}</h1>
    <p class="tp-lede">${esc(tool.summary)}</p>
    ${status}
    ${mine.length ? `<p class="tp-note">Proof bounties on this listing: ${mine.map((b) => `<a href="/bounties${b.status === 'upcoming' ? '#' : '/'}${esc(b.id)}">${esc(b.title)}</a> (${esc(BOUNTY_STATUS[b.status] ?? b.status)})`).join(' · ')}</p>` : ''}
  </div>
  <div class="band-rule" aria-hidden="true"></div>
</header>
<main class="main tp-main">
  <section class="sec" aria-labelledby="check-h">
    <h2 class="sec-h" id="check-h">Proof check</h2>
    ${checkSec}
  </section>
  <section class="sec" aria-labelledby="about-h">
    <h2 class="sec-h" id="about-h">About</h2>
    ${tool.solana?.useCase ? `<p class="sec-p">${esc(tool.solana.useCase)}</p>` : ''}
    <ul class="tp-facts">${rows(facts)}</ul>
    ${repo ? `<p class="tp-note"><a class="ep" href="${esc(repo)}" rel="noopener">${esc(repo.replace(/^https:\/\//, ''))}${ARROW}</a></p>` : ''}
  </section>
  ${hygieneSection(tool.hygiene)}
  ${lakeRequire || tool.install?.cli ? `<section class="sec" aria-labelledby="use-h">
    <h2 class="sec-h" id="use-h">Use it</h2>
    ${lakeRequire ? `<p class="sec-p">Add to <code>lakefile.toml</code>:</p><pre class="code code-body tp-code">${esc(lakeRequire)}</pre>` : ''}
    ${tool.install.cli ? `<p class="sec-p">${lakeRequire ? 'Or from a shell' : 'From a shell'}:</p><pre class="code code-body tp-code">${esc(tool.install.cli)}</pre>` : ''}
  </section>` : ''}
</main>
<footer class="foot">
  <p><a href="/">Lean Directory</a> is independent and not affiliated with the Lean FRO or the Solana Foundation.</p>
</footer>
</body>
</html>`;
  return new Response(html, { status: 200, headers: HTML_HEADERS });
}
