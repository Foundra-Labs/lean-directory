// /statements: open statements about deployed programs, pinned to a program id and ELF hash. Data: registry/statements.json.
import STATEMENTS from '../../../registry/statements.json' with { type: 'json' };
import { esc, HTML_HEADERS, ARROW, MARK, CA_BAR, NAV_EXT } from './tool-page.mjs';

export { STATEMENTS };

const REPO = 'https://github.com/kaylum54/lean-stake-model';
// Evidence paths are 'lean-stake/<path>' inside the public repo.
// Full URLs (e.g. upstream source at a pinned commit) link as-is, shown as owner/repo@commit/path.
const evidence = (e) => /^https:\/\//.test(e)
  ? `<a href="${esc(e)}" rel="noopener">${esc(e.replace(/^https:\/\/github\.com\//, '').replace(/\/blob\/([0-9a-f]{7})[0-9a-f]+/, '@$1'))}</a>`
  : esc(e).replace(/lean-stake\/([\w./-]+)/g, (_, p) => `<a href="${REPO}/blob/main/${p}">${p}</a>`);

const SECTIONS = [
  ['open', 'Open: prove on the deployed bytes', 'Nobody has proved these about the deployed program. Each names the model theorem or the coverage gap it comes from.'],
  ['proved', 'Proved about the model', 'Lean theorems checked by the kernel, about a Lean model of the program. The model is not the deployed program.'],
  ['tested', 'Tested against the deployed program', 'The model and the deployed ELF return the same result on generated cases. This is testing, and it does not prove agreement on every input.'],
];

const card = (s) => `<li class="st" id="${esc(s.id)}">
      <p class="st-text">${esc(s.statement)}</p>
      <ul class="tp-facts st-facts">
        <li class="tp-row"><span class="tp-k">Instructions</span><span class="tp-v">${esc(s.instructions.join(', '))}</span></li>
        ${s.lean ? `<li class="tp-row"><span class="tp-k">Lean</span><span class="tp-v mono">${esc(s.lean.name)} <span class="st-dim">in ${esc(s.lean.file)}</span></span></li>` : ''}
        <li class="tp-row"><span class="tp-k">Status</span><span class="tp-v">${esc(s.status)}</span></li>
        <li class="tp-row"><span class="tp-k">Evidence</span><span class="tp-v mono">${s.evidence.map(evidence).join('<br>')}</span></li>
      </ul>
      ${s.notes ? `<p class="tp-note">${esc(s.notes)}</p>` : ''}
    </li>`;

export function renderStatementsPage() {
  const url = 'https://lean.directory/statements';
  const title = 'Open statements · Lean Directory';
  const desc = 'Statements about deployed Solana programs, each pinned to a program id and ELF hash, with model proofs and differential tests. Anyone may prove or break one.';
  const programs = STATEMENTS.programs.map((p) => `<ul class="tp-facts">
      <li class="tp-row"><span class="tp-k">Program</span><span class="tp-v mono">${esc(p.id)}</span></li>
      <li class="tp-row"><span class="tp-k">ELF sha256</span><span class="tp-v mono">${esc(p.elfSha256)}</span></li>
      <li class="tp-row"><span class="tp-k">Upgrade authority</span><span class="tp-v">${esc(p.upgradeAuthority)}</span></li>
      <li class="tp-row"><span class="tp-k">Last deployed slot</span><span class="tp-v">${esc(p.lastDeployedSlot.toLocaleString('en-GB'))}</span></li>
    </ul>`).join('');
  const sections = SECTIONS.map(([key, h, p]) => {
    const list = STATEMENTS.statements.filter((s) => s.level === STATEMENTS.levels[key]);
    return `<section class="sec" aria-labelledby="${key}-h">
    <h2 class="sec-h" id="${key}-h">${esc(h)} <span class="st-dim">${list.length}</span></h2>
    <p class="tp-note">${esc(p)}</p>
    <ol class="st-list">${list.map(card).join('')}</ol>
  </section>`;
  }).join('\n  ');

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
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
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
    <a class="nav-link" href="/programs">Programs</a>
    <a class="nav-link" href="/studies/">Studies</a>
    <a class="nav-link" href="/fund">Fund</a>
    <a class="nav-link" href="/bounties">Bounties</a>
    <a class="nav-link" href="/v1/statements">JSON${ARROW}</a>
    ${NAV_EXT}
  </nav>
  <div class="tp-hero">
    <h1 class="tp-h1">Open statements</h1>
    <p class="tp-lede">A statement is one sentence about a deployed Solana program that can be proved or broken. Each one is pinned to a program id and the sha256 of the deployed ELF, and anyone may prove or break one. The model, harness and results are public at <a href="https://github.com/kaylum54/lean-stake-model">github.com/kaylum54/lean-stake-model</a>.</p>
  </div>
  <div class="band-rule" aria-hidden="true"></div>
</header>
<main class="main tp-main">
  <section class="sec" aria-labelledby="prog-h">
    <h2 class="sec-h" id="prog-h">Pinned program</h2>
    ${programs}
  </section>
  ${sections}
</main>
<footer class="foot">
  <p><a href="/">Lean Directory</a> is independent and not affiliated with the Lean FRO or the Solana Foundation.</p>
</footer>
</body>
</html>`;
  return new Response(html, { status: 200, headers: HTML_HEADERS });
}
