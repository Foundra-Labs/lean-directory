// W3 v3. Every figure and the example response on this page are read from the API; nothing is typed by hand.
// ?api=<origin> reads another server.
import { statusLine, elapsedSince } from './status-line.js';

// The product name lives here and nowhere else: index.html has empty [data-name] slots that this fills.
const NAME = 'Lean Directory';

const params = new URLSearchParams(location.search);
const API = apiBase(params.get('api'));
const EXAMPLE = '/v1/tools/svm-model/verify';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => new Intl.NumberFormat('en-GB').format(n);
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const ICON_COPY = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

// The dev server and the Worker both serve /v1 on the page's own origin.
function apiBase(raw) {
  try {
    const u = new URL(raw || location.origin);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href.replace(/\/+$/, '');
  } catch { /* fall through */ }
  return null; // not http(s): shown as the down state, never used as a link
}
const httpUrl = (s) => { try { const u = new URL(s); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };

async function get(path) {
  let res;
  try { res = await fetch(API + path, { signal: AbortSignal.timeout(8000) }); }
  catch (e) { throw new Error(e.name === 'TimeoutError' ? 'no answer within 8 seconds' : 'nothing answered at that address'); }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || !body || body.ok === false) {
    const error = new Error(body?.error || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return body;
}

const S = { idx: null, core: [], eco: [], regSub: '', firstMatch: null };
for (const el of document.querySelectorAll('[data-name]')) el.textContent = NAME;
document.title = NAME;

/* ---------------- theme: the head script picked it before first paint; this is the toggle ---------------- */
const root = document.documentElement;
const setTheme = (t) => { root.dataset.theme = t; $('theme').setAttribute('aria-pressed', String(t === 'dark')); };
setTheme(root.dataset.theme);
$('theme').addEventListener('click', () => {
  setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
  try { localStorage.setItem('theme', root.dataset.theme); } catch { /* private mode: the choice lasts for this page */ }
});

/* ---------------- toast: one system, for things the user did ---------------- */
let toastTimer;
function toast(html) {
  const t = $('toast');
  t.hidden = true;
  void t.offsetWidth; // restart the entrance
  t.innerHTML = html;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast(`Copied <span class="mono">${esc(text)}</span>`); }
  catch { toast('Could not copy. Select the text and copy it by hand.'); }
}

/* ---------------- boot, down ---------------- */
async function boot() {
  document.body.dataset.phase = 'loading';
  if (!API) return down('the ?api= value is not an http or https address');
  for (const a of document.querySelectorAll('[data-href]')) a.href = API + a.dataset.href;
  $('base-url').textContent = API;
  try {
    const [idx, list] = await Promise.all([get('/v1'), get('/v1/tools')]);
    S.idx = idx;
    S.core = list.tools.filter((t) => t.tier === 'core');
    S.eco = list.tools.filter((t) => t.tier !== 'core');
  } catch (e) {
    return down(e.message);
  }
  fill();
  document.body.dataset.phase = 'ready';
  example();
  templates();
  programs();
}

function down(reason) {
  document.body.dataset.phase = 'down';
  document.title = `${NAME} (API not answering)`;
  $('headline').textContent = `The ${NAME} API is not answering.`;
  $('down-help').hidden = false;
  const r = $('retry');
  r.disabled = false;
  r.textContent = 'Try again';
}
$('retry').addEventListener('click', () => {
  const r = $('retry');
  r.disabled = true;
  r.textContent = 'Trying again…';
  boot();
});

/* ---------------- page content ---------------- */
function fill() {
  const { idx } = S;
  const st = idx.stats;
  const tools = S.core.length + S.eco.length;
  $('down-help').hidden = true;
  $('headline').textContent = idx.altTagline;
  document.title = `${NAME} · ${idx.altTagline}`;

  $('use-find').textContent = `Search ${plural(tools, 'tool', 'tools')} by name, category or summary.`;
  const theorems = sum(S.core.map((t) => t.verification.theoremCount));
  $('use-check').innerHTML += ` Today: ${plural(theorems, 'theorem', 'theorems')} across ${plural(S.core.length, 'library', 'libraries')}, ${fmt(st.totalSorrys)} <code>sorry</code>.`;
  $('init-btn').disabled = false;

  const q = $('q');
  q.disabled = false;
  q.placeholder = `Search ${plural(tools, 'tool', 'tools')} and ${plural(idx.templates.length, 'template', 'templates')}`;

  S.regSub = `${plural(tools, 'tool', 'tools')} and ${plural(idx.templates.length, 'starter template', 'starter templates')} on ${idx.toolchain}.`;
  $('core-sub').textContent = `${plural(S.core.length, 'library', 'libraries')}, built and checked here`;
  $('eco-sub').textContent = `${plural(S.eco.length, 'repository', 'repositories')}, indexed from GitHub`;
  $('tpl-sub').textContent = `${plural(idx.templates.length, 'command', 'commands')}, each writes a project that builds`;

  $('core-rows').innerHTML = S.core.map((t) => toolRow(t, `${API}/v1/tools/${encodeURIComponent(t.slug)}/verify`, t.verification.theoremCount)).join('');
  $('eco-rows').innerHTML = S.eco.map((t) => toolRow(t, httpUrl(t.repository?.url), t.github?.stars)).join('');
  $('tpl-rows').innerHTML = idx.templates.map((n) => `<li data-q="${esc(n + ' template init')}"><button type="button" class="row" data-cmd="npx lean-solana init ${esc(n)}" data-label="${esc(n)}">
      <span class="c-name mono"><span class="pre">npx lean-solana init </span><span class="leaf">${esc(n)}</span></span>
      <span class="c-desc" data-tpl="${esc(n)}"></span>
      <span class="c-num c-copy">${ICON_COPY}Copy</span>
    </button></li>`).join('');
  filter();
}

// One row pattern for Core and Ecosystem: name, summary, category, one right-aligned figure.
function toolRow(t, href, figure) {
  const cut = t.packageName.lastIndexOf('/') + 1;
  const tag = href ? `a href="${esc(href)}" target="_blank" rel="noopener"` : 'div';
  return `<li data-q="${esc([t.slug, t.packageName, t.category, t.summary].join(' ').toLowerCase())}"><${tag} class="row" data-label="${esc(t.slug)}" title="${esc(t.summary)}">
      <span class="c-name"><span class="pre">${esc(t.packageName.slice(0, cut))}</span><span class="leaf">${esc(t.packageName.slice(cut))}</span></span>
      <span class="c-desc">${esc(t.summary)}</span>
      <span class="c-cat">${esc(t.category)}</span>
      <span class="c-num">${figure == null ? '' : fmt(figure)}</span>
    </${tag.split(' ')[0]}></li>`;
}

const GITHUB_PIN_SOURCE = /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/blob\/(?:[a-f0-9]{40}|[a-f0-9]{64})\/(?:lean-toolchain|lake-manifest\.json)$/i;

function pinnedGitHubSource(url, repository, commit, path) {
  const expected = `https://github.com/${repository}/blob/${commit}/${path}`;
  return url === expected && GITHUB_PIN_SOURCE.test(expected) ? expected : null;
}

$('github-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('github-repo');
  const button = $('github-submit');
  const status = $('github-status');
  const result = $('github-result');
  const source = $('github-source');
  const repo = input.value.trim();

  button.disabled = true;
  result.hidden = true;
  source.hidden = true;
  source.removeAttribute('href');
  status.textContent = 'Checking GitHub…';

  try {
    const data = await get(`/v1/github/toolchain?${new URLSearchParams({ repo })}`);
    switch (data.status) {
      case 'declared':
        status.textContent = 'Found a toolchain declaration.';
        break;
      case 'missing':
        status.textContent = 'No root lean-toolchain file at this commit.';
        break;
      case 'invalid':
        status.textContent = 'The root lean-toolchain file has no valid toolchain declaration.';
        break;
      default:
        status.textContent = 'GitHub could not be checked. Try again shortly.';
        return;
    }

    $('github-repository').textContent = data.repository;
    $('github-commit').textContent = data.commit;
    $('github-toolchain').textContent = data.toolchain;
    $('github-toolchain-row').hidden = data.status !== 'declared';
    result.hidden = false;

    const sourceUrl = pinnedGitHubSource(data.sourceUrl, data.repository, data.commit, 'lean-toolchain');
    if (sourceUrl) {
      source.href = sourceUrl;
      source.hidden = false;
    }
  } catch (error) {
    switch (error.status) {
      case 400:
        status.textContent = 'Enter a GitHub repository as owner/repo or a GitHub repository URL.';
        break;
      case 404:
        status.textContent = 'GitHub could not find a public repository at that address.';
        break;
      case 429:
        status.textContent = 'Too many checks. Try again in a minute.';
        break;
      default:
        status.textContent = 'GitHub could not be checked. Try again shortly.';
    }
  } finally {
    button.disabled = false;
  }
});

const PIN_COMPARISON_SUMMARY = {
  same: 'Both pin files match byte for byte.',
  different: 'The commits have different pin inputs.',
  indeterminate: 'The available files do not establish whether the pins match.',
};
const PIN_FILE_COMPARISON = { same: 'Identical', different: 'Different', indeterminate: 'Undetermined' };

function pinEvidence(side, label, repository, commit, path) {
  if (side.status !== 'present') {
    const detail = side.status === 'missing' ? 'Missing at this commit' : 'Could not read at this commit';
    return `<div><dt>${label}</dt><dd>${detail}</dd></div>`;
  }

  const sourceUrl = pinnedGitHubSource(side.sourceUrl, repository, commit, path);
  const source = sourceUrl
    ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noopener" aria-label="View ${esc(path)} at the ${label.toLowerCase()} commit on GitHub">View on GitHub</a>`
    : 'Present';
  return `<div><dt>${label}</dt><dd>${source}<span class="pin-hash">SHA-256 <code>${esc(side.sha256)}</code></span></dd></div>`;
}

$('pins-example').addEventListener('click', () => {
  const example = new URL($('pins-example-api').dataset.href, location.origin).searchParams;
  $('pins-repo').value = example.get('repo');
  $('pins-tested').value = example.get('tested');
  $('pins-candidate').value = example.get('candidate');
  $('pins-repo').focus();
});

$('pins-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('pins-submit');
  const status = $('pins-status');
  const result = $('pins-result');
  const params = new URLSearchParams({
    repo: $('pins-repo').value.trim(),
    tested: $('pins-tested').value.trim(),
    candidate: $('pins-candidate').value.trim(),
  });

  button.disabled = true;
  result.hidden = true;
  status.textContent = 'Reading pin files from GitHub…';

  try {
    const data = await get(`/v1/github/pins?${params}`);
    if (!Object.hasOwn(PIN_COMPARISON_SUMMARY, data.status)) throw new Error('Unexpected pin comparison');

    $('pins-compared-repo').textContent = data.repository;
    $('pins-compared-tested').textContent = data.tested;
    $('pins-compared-candidate').textContent = data.candidate;
    $('pins-files').innerHTML = data.files.map(({ path, status: comparison, tested, candidate }) => `<li class="pin-file">
      <div class="pin-file-title"><h4><code>${esc(path)}</code></h4><span>${esc(PIN_FILE_COMPARISON[comparison])}</span></div>
      <dl>${pinEvidence(tested, 'Tested', data.repository, data.tested, path)}${pinEvidence(candidate, 'Candidate', data.repository, data.candidate, path)}</dl>
    </li>`).join('');
    result.hidden = false;
    status.textContent = PIN_COMPARISON_SUMMARY[data.status];
  } catch (error) {
    switch (error.status) {
      case 400:
        status.textContent = 'Enter a public GitHub repository and two full commit SHAs of 40 or 64 hexadecimal characters.';
        break;
      case 404:
        status.textContent = 'GitHub could not find the public repository or one of the commits.';
        break;
      case 429:
        status.textContent = 'Too many checks. Try again in a minute.';
        break;
      default:
        status.textContent = 'The pins could not be compared. Try again shortly.';
    }
  } finally {
    button.disabled = false;
  }
});

/* ---------------- the example: one real request, its real response ---------------- */
// shortcut: a regex painter, fine for this response; it would mis-colour a string holding an escaped quote.
const paint = (json) => esc(json).replace(/(&quot;.*?&quot;)(:)?|\b(true|false|null|-?\d+(?:\.\d+)?)\b/g,
  (m, str, colon, lit) => (str ? (colon ? `${str}:` : `<span class="tk-s">${str}</span>`) : `<span class="tk-n">${lit}</span>`));

async function example() {
  const t0 = performance.now();
  try {
    const r = await get(EXAMPLE);
    const ms = Math.round(performance.now() - t0);
    const v = r.verification;
    const shown = {
      ok: r.ok, slug: r.slug, packageName: r.packageName, version: r.version, tier: r.tier,
      verification: {
        status: v.status, verifiedAt: v.verifiedAt, toolchain: v.toolchain, lakeBuildExitCode: v.lakeBuildExitCode,
        theoremCount: v.theoremCount, checkedTheoremCount: v.checkedTheoremCount, sorryCount: v.sorryCount, customAxiomCount: v.customAxiomCount,
        axioms: v.axioms, sourceSha256: v.sourceSha256,
      },
    };
    // the axiom list reads best on one line
    const json = JSON.stringify(shown, null, 2).replace(/\[[^\]]*\]/g, (a) => a.replace(/\s*\n\s*/g, ' ').replace('[ ', '[').replace(' ]', ']'));
    $('ex-body').innerHTML = paint(json);
    $('ex-note').textContent = `Live response, fetched in ${fmt(ms)} ms. Trimmed: the full one also lists ${plural(v.files.length, 'file', 'files')} and every theorem name.`;
    $('ex-copy').disabled = false;
  } catch (e) {
    $('ex-body').textContent = `Could not load this example (${e.message}).\nThe link below opens the same request.`;
    $('ex-note').textContent = '';
  }
}
$('ex-copy').addEventListener('click', () => copy(`curl ${API}${EXAMPLE}`));

/* ---------------- templates: what each command writes ---------------- */
async function templates() {
  await Promise.all(S.idx.templates.map(async (n) => {
    let line = '';
    try {
      const r = await get(`/v1/init?template=${encodeURIComponent(n)}`);
      line = `Writes ${plural(r.files.length, 'file', 'files')}, pinned to ${r.tools.length === 1 ? r.tools[0].packageName : plural(r.tools.length, 'Core library', 'Core libraries')}`;
    } catch { /* the command still works; the line stays empty */ }
    const cell = document.querySelector(`[data-tpl="${CSS.escape(n)}"]`);
    if (cell) cell.textContent = line;
    if (n === 'full') $('init-pin').textContent = line && `${line}.`;
  }));
}
$('init-btn').addEventListener('click', () => copy($('init-cmd').textContent));

/* ---------------- attested programs: GET /v1/programs, the empty state shown as it is ---------------- */
async function programs() {
  let list = null;
  try { list = (await get('/v1/programs')).programs; } catch { /* the row below says so */ }
  const attested = list ? list.filter((p) => p.ciReproduced).length : 0;
  const count = plural(attested, 'attested program', 'attested programs');
  $('ep-programs').textContent = list
    ? `${plural(list.length, 'submitted program', 'submitted programs')}, ${attested} reproduced by CI. Each entry carries ciReproduced true or false.`
    : 'Submitted program attestations. Each entry carries ciReproduced true or false.';
  const rows = (list ?? []).map((p) => `<li data-q="${esc([p.name, p.programId, p.method, 'program'].join(' ').toLowerCase())}"><a class="row" href="${esc(`${API}/v1/programs/${encodeURIComponent(p.programId)}`)}" target="_blank" rel="noopener" data-label="${esc(p.name)}">
      <span class="c-name"><span class="leaf">${esc(p.name)}</span></span>
      <span class="c-desc mono">${esc(p.programId)}</span>
      <span class="c-cat">${esc(p.method)}</span>
      <span class="c-num">${p.ciReproduced ? 'CI' : 'self-attested'}</span>
    </a></li>`);
  $('prog-rows').innerHTML = rows.join('') || `<li data-q="attested programs"><div class="row">
      <span class="c-name">${list ? count : 'Could not load programs'}</span>
      <span class="c-desc">${list ? 'Submit one with registry/CONTRIBUTING-PROGRAM.md' : ''}</span>
    </div></li>`;
  filter();
}

/* ---------------- search ---------------- */
function filter() {
  const raw = $('q').value.trim();
  const term = raw.toLowerCase();
  let total = 0;
  S.firstMatch = null;
  for (const group of document.querySelectorAll('.group')) {
    let shown = 0;
    for (const li of group.querySelectorAll('li[data-q]')) {
      const hit = li.dataset.q.includes(term);
      li.hidden = !hit;
      if (hit) { shown++; S.firstMatch ??= li.querySelector('.row'); }
    }
    group.hidden = shown === 0;
    total += shown;
  }
  // while searching, the registry moves up under the search bar
  document.body.toggleAttribute('data-searching', !!term);
  $('registry').hidden = total === 0;
  $('search-empty').hidden = !term || total > 0;
  $('search-term').textContent = `“${raw}”`;
  const count = plural(total, 'match', 'matches');
  $('search-count').textContent = term ? count : '';
  $('reg-sub').textContent = term ? `${count} for “${raw}”.` : S.regSub;
  const hint = $('search-hint');
  const first = term && S.firstMatch;
  hint.hidden = !!term && !first;
  hint.innerHTML = first
    ? `Enter ${first.dataset.cmd ? 'copies' : 'opens'} <span class="mono">${esc(first.dataset.label)}</span>`
    : '<kbd>/</kbd>';
}
const clearSearch = () => { $('q').value = ''; filter(); };
$('q').addEventListener('input', filter);
$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && S.firstMatch && $('q').value.trim()) { e.preventDefault(); S.firstMatch.click(); }
  if (e.key === 'Escape' && $('q').value) { e.preventDefault(); clearSearch(); }
});
$('search-clear').addEventListener('click', () => { clearSearch(); $('q').focus(); });
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && !$('q').disabled) { e.preventDefault(); $('q').focus(); }
});
// a nav jump while searching would land on a hidden section
for (const a of document.querySelectorAll('.nav-jump')) a.addEventListener('click', clearSearch);

$('registry').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmd]');
  if (b) copy(b.dataset.cmd);
});

/* ---------------- footer status line: GET /v1/status every minute and on return to the tab ---------------- */
const stamp = () => ({ wall: Date.now(), mono: performance.now() });
const ST = { body: null, received: stamp(), fetched: null };
function showStatus() {
  const { state, text } = statusLine(ST.body, 0, elapsedSince(ST.received));
  $('status-line').parentElement.dataset.state = state;
  $('status-text').textContent = text;
}
async function refreshStatus() {
  ST.fetched = stamp();
  try {
    const body = await get('/v1/status');
    Object.assign(ST, { body, received: stamp() });
  } catch { /* the last body stays shown and expires by itself */ }
  showStatus();
}
// One 15 s tick re-renders (so a shown check expires on time) and refetches once a minute has passed.
const statusTick = () => (!ST.fetched || elapsedSince(ST.fetched) >= 60_000 ? refreshStatus() : showStatus());
if (API) {
  refreshStatus();
  setInterval(statusTick, 15_000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshStatus(); });
}

await boot();
