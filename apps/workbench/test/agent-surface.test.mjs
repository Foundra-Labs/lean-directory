// The agent-facing bounty surface: /llms.txt, briefs with front matter, /fund-policy.md, /v1 endpoints,
// /v1/bounties/:id, hints and build facts, and the fund page's buy and split labels.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import worker from '../src/worker.mjs';
import { BOUNTIES, FUND, renderBountiesPage, renderBountyPage, renderBountyMd, renderFundPage, fundPayload } from '../src/fund-page.mjs';
import { FUND_POLICY } from '../../../registry/fund-policy.mjs';

const get = (path, init) => worker.fetch(new Request(`https://lean.directory${path}`, init), {});
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const HYGIENE = JSON.parse(read('../../../registry/hygiene.json'));
const OPEN = BOUNTIES.bounties.filter((b) => b.status === 'open');
const UPCOMING = BOUNTIES.bounties.find((b) => b.status === 'upcoming');
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
/** Front matter lines are `key: <JSON>`; returns the object and the body after it. */
function frontMatter(md) {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, 'brief starts with front matter');
  return [Object.fromEntries(m[1].split('\n').map((l) => { const i = l.indexOf(': '); return [l.slice(0, i), JSON.parse(l.slice(i + 2))]; })), md.slice(m[0].length)];
}
/** The `key: <JSON>` lines of the final "## Live status" section. */
const live = (body) => Object.fromEntries(body.slice(body.indexOf('\n## Live status\n')).split('\n').filter((l) => /^[a-z_]+: /.test(l)).map((l) => { const i = l.indexOf(': '); return [l.slice(0, i), JSON.parse(l.slice(i + 2))]; }));
// A claimed bounty, as it will look once a pull request is in review.
const CLAIMED = { ...OPEN[0], id: 'b-990', status: 'claimed', pr: 'https://github.com/kaylum54/lean-directory/pull/7' };
const WITH_CLAIMED = { ...BOUNTIES, bounties: [...BOUNTIES.bounties, CLAIMED] };

test('/llms.txt is a static asset under 60 lines that points agents at the bounty surface', () => {
  const txt = read('../public/llms.txt');
  assert.ok(txt.split('\n').length < 60);
  assert.match(txt, /^# Lean Directory\n\n> /);
  for (const s of ['/bounties.md', '/v1/bounties', '/fund-policy.md', '/mcp', 'list_bounties', 'get_bounty', 'beta applications have closed', 'never invent one']) assert.ok(txt.includes(s), s);
  assert.ok(!txt.includes('/v1/beta/apply'), 'applications closed (public audit P2-4): llms.txt does not send agents to apply');
  // theorem search does not exist yet, so llms.txt must not send agents to it
  assert.ok(!txt.includes('/v1/search'));
  assert.ok(!/—/.test(txt));
});

test('every lean.directory GET URL in /llms.txt is answered by the Worker or is a file in public/', async () => {
  const txt = read('../public/llms.txt');
  const paths = [...new Set([...txt.matchAll(/https:\/\/lean\.directory(\/[^\s)<>]*)/g)].map((m) => m[1]))]
    // /proof and /v1/proof read the chain on each request; test/proof-page.test.mjs replays them from recorded answers
    .filter((p) => p !== '/mcp' && p !== '/v1/beta/apply' && p !== '/proof' && p !== '/v1/proof' && !p.endsWith('/'));
  assert.ok(paths.length >= 6);
  for (const p of paths) {
    if (p === '/llms.txt') continue;
    const res = await get(p);
    assert.equal(res.status, 200, p);
  }
});

test('wrangler sends the Markdown routes to the Worker and leaves /llms.txt to the assets', () => {
  const cfg = read('../wrangler.jsonc');
  const first = JSON.parse(cfg.match(/"run_worker_first": (\[[^\]]*\])/)[1]);
  const covered = (p) => first.some((g) => (g.endsWith('/*') ? p.startsWith(g.slice(0, -1)) : g === p));
  for (const p of ['/bounties.md', '/bounties/b-001.md', '/fund-policy.md', '/v1/bounties/b-001']) assert.ok(covered(p), p);
  assert.ok(!covered('/llms.txt'));
});

test('/fund-policy.md serves the policy file raw as Markdown', async () => {
  const res = await get('/fund-policy.md');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/markdown/);
  assert.equal(await res.text(), FUND_POLICY);
});

test('/v1 lists the bounty, fund, policy, llms and beta endpoints', async () => {
  const { endpoints } = await (await get('/v1')).json();
  const values = Object.values(endpoints);
  for (const e of ['/v1/bounties', '/v1/bounties/:id', '/bounties.md', '/bounties/:id.md', '/v1/fund', '/fund-policy.md', '/llms.txt', 'POST /v1/beta/apply', '/v1/proof']) assert.ok(values.includes(e), e);
});

test('every open brief has front matter an agent can parse, a status line, hints, inline rules and the PR template', async () => {
  for (const b of OPEN) {
    const res = await get(`/bounties/${b.id}.md`);
    assert.equal(res.status, 200, b.id);
    const [fm, body] = frontMatter(await res.text());
    for (const k of ['id', 'repo', 'commit', 'package_dir', 'toolchain', 'statement_sha256', 'tier', 'theorem', 'ci_build_seconds', 'heavy_dependencies']) assert.ok(Object.hasOwn(fm, k), `${b.id} ${k}`);
    assert.equal(fm.id, b.id);
    assert.ok(!['status', 'reward', 'reward_ldr', 'reward_buy_tx', 'pr'].some((k) => Object.hasOwn(fm, k)), `${b.id} live keys stay out of the front matter`);
    assert.equal(fm.commit, b.commit);
    assert.equal(fm.repo, b.repo);
    assert.equal(fm.tier, b.tier);
    assert.equal(fm.statement_sha256, sha(b.statement));
    assert.equal(fm.theorem, b.statement.match(/^theorem (\S+)/m)[1]);
    assert.match(body, new RegExp(`^\\n# Lean Directory bounty ${b.id}: `));
    assert.ok(body.includes(`\n## Live status\n`) && body.includes(`Status: open since ${b.opened}.`), b.id);
    assert.equal(live(body).status, 'open');
    assert.ok(body.includes('Ask your user for the Solana payout address; never invent one.'), b.id);
    assert.ok(body.includes(`Pull request title: \`bounty ${b.id}: ${b.title}\``), b.id);
    assert.ok(body.includes(`Bounty: ${b.id}\nTheorem: ${fm.theorem}\n`), b.id);
    assert.ok(body.includes(`Statement sha256: ${fm.statement_sha256}`), b.id);
    assert.ok(body.includes('First passing proof wins'), b.id);
    assert.ok(body.includes('at most 3 bounties in any rolling 7 days') && body.includes('72 hours') && body.includes('30 days'), b.id);
    assert.ok(body.includes('https://lean.directory/fund-policy.md'), b.id);
    for (const h of b.hints) assert.ok(body.includes(`${b.repo}/blob/${b.commit}/${h.file}#L${h.line}`), `${b.id} ${h.name}`);
    assert.ok(body.includes(`took ${b.ci_build_seconds} seconds`), b.id);
    if (b.heavy_dependencies.includes('mathlib')) assert.ok(body.includes('Run `lake exe cache get` before `lake build`'), b.id);
    assert.ok(!body.includes('undefined') && !/\bnull\b/.test(body), b.id);
  }
});

test('a claimed bounty is listed with its status and pull request, and its brief says it is being claimed', async () => {
  const index = await (await renderBountyMd(undefined, WITH_CLAIMED)).text();
  const claimed = index.slice(index.indexOf('## Being claimed'), index.indexOf('## Opening next'));
  assert.ok(claimed.includes(`- b-990 (`) && claimed.includes(CLAIMED.pr));
  const [fm, body] = frontMatter(await (await renderBountyMd('b-990', WITH_CLAIMED)).text());
  assert.equal(live(body).status, 'claimed');
  assert.equal(live(body).pr, CLAIMED.pr);
  assert.ok(body.includes(`Status: being claimed in ${CLAIMED.pr}.`));
  // the HTML list marks it in review under Open, and its own page links the pull request
  assert.match(await renderBountiesPage(WITH_CLAIMED).text(), /href="\/bounties\/b-990">[\s\S]*?A proof is in review/);
  assert.match(await (await renderBountyPage('b-990', WITH_CLAIMED)).text(), /A proof is in review in <a href="https:\/\/github.com\/kaylum54\/lean-directory\/pull\/7"/);
});

test('/bounties.md carries the agent loop, the rules inline and every bounty with tier and build time', async () => {
  const res = await get('/bounties.md');
  const md = await res.text();
  assert.match(res.headers.get('content-type'), /^text\/markdown/);
  for (const s of ['## How an agent works a bounty', '## Rules', 'never invent one', 'https://lean.directory/fund-policy.md']) assert.ok(md.includes(s), s);
  for (const b of OPEN) assert.ok(md.includes(`- ${b.id} (`) && md.includes(`tier ${b.tier}`) && md.includes(`CI build ${b.ci_build_seconds} s`), b.id);
});

test('upcoming and unknown ids answer a Markdown 404 that links the open list', async () => {
  const up = await get(`/bounties/${UPCOMING.id}.md`);
  assert.equal(up.status, 404);
  assert.match(up.headers.get('content-type'), /^text\/markdown/);
  const upText = await up.text();
  assert.ok(upText.includes(`# ${UPCOMING.id} is opening next`) && upText.includes('https://lean.directory/bounties.md'));
  assert.ok(!upText.includes('theorem'));
  const unknown = await get('/bounties/b-999.md');
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /^# Unknown bounty id/);
});

test('/v1/bounties/:id returns facts, statement and hints; upcoming has no statement; unknown is 404', async () => {
  const b = OPEN.find((x) => x.id === 'b-003');
  const { bounty } = await (await get('/v1/bounties/b-003')).json();
  assert.equal(bounty.statement, b.statement);
  assert.equal(bounty.statement_sha256, sha(b.statement));
  assert.deepEqual(bounty.hints, b.hints);
  assert.equal(bounty.brief_url, 'https://lean.directory/bounties/b-003.md');
  const up = await (await get(`/v1/bounties/${UPCOMING.id}`)).json();
  assert.equal(up.bounty.status, 'upcoming');
  assert.equal(up.bounty.statement, null);
  assert.equal(up.bounty.brief_url, null);
  assert.equal((await get('/v1/bounties/b-999')).status, 404);
});

test('open bounties carry tier, hints, heavy dependencies and the measured CI build time from hygiene.json', () => {
  assert.equal(OPEN.length, 5);
  for (const b of OPEN) {
    assert.ok(['S', 'M', 'L'].includes(b.tier), b.id);
    assert.ok(Array.isArray(b.heavy_dependencies), b.id);
    assert.ok(b.hints.length > 0, b.id);
    for (const h of b.hints) assert.ok(h.file && Number.isInteger(h.line) && h.line > 0 && h.name && h.note, `${b.id} ${h.name}`);
    const t = HYGIENE[b.listing];
    // null where our CI has not measured this commit; never a number from elsewhere: the listing's kernel-check run,
    // or for a target that is not its listing's repository (a case study) the run scripts/hygiene.mjs bounty-build read
    if (b.ci_build_run) assert.match(b.ci_build_run, /^https:\/\/github\.com\/kaylum54\/lean-directory\/actions\/runs\/\d+$/, b.id);
    else assert.equal(b.ci_build_seconds, t?.commit === b.commit ? t.build?.ciBuildStepSeconds ?? null : null, b.id);
  }
});

test('each open bounty page shows its tier, CI build time, heavy dependencies and hints', async () => {
  for (const b of OPEN) {
    const html = await (await renderBountyPage(b.id)).text();
    assert.ok(html.includes(`<span class="tp-k">CI build</span><span class="tp-v">${b.ci_build_seconds} seconds`), b.id);
    assert.ok(html.includes(`Heavy dependencies</span><span class="tp-v">${b.heavy_dependencies.join(', ') || 'None'}<`), b.id);
    assert.ok(html.includes(`Tier</span><span class="tp-v">${{ S: 'Small', M: 'Medium', L: 'Large' }[b.tier]}<`), b.id);
    for (const h of b.hints) assert.ok(html.includes(`<code>${h.name}</code>`), `${b.id} ${h.name}`);
  }
});

test('/fund labels $LDR buys not tied to a bounty apart from bounty buys', async () => {
  const f = fundPayload();
  const selfTestBuys = f.rows.filter((r) => r.kind === 'buy' && r.selfTest).reduce((s, r) => s + r.lamports, 0);
  const buy = FUND.rows.find((r) => r.kind === 'buy' && !f.rows.find((x) => x.sig === r.sig).selfTest);
  const allBuys = FUND.rows.filter((r) => r.kind === 'buy').reduce((s, r) => s + r.lamports, 0) - selfTestBuys;
  assert.equal(f.buys.other.lamports, allBuys);
  assert.equal(f.buys.selfTest.lamports, selfTestBuys);
  assert.equal(f.buys.bountyReward.lamports, 0);
  assert.equal(f.buys.matched.lamports, 0);
  const html = await renderFundPage().text();
  assert.ok(html.includes('$LDR buy, not for a bounty (listed under Spends)'));
  assert.ok(html.includes('SOL used to buy $LDR for matched buy-and-burns</span><span class="tp-v">0.0000 SOL'));
  // the same buy named as a bounty's reward buy moves to that label
  const tagged = fundPayload([{ reward_buy_tx: buy.sig, buy_txs: [] }]);
  assert.equal(tagged.buys.bountyReward.lamports, buy.lamports);
  assert.equal(tagged.buys.other.lamports, allBuys - buy.lamports);
  assert.ok((await renderFundPage([{ reward_buy_tx: buy.sig }]).text()).includes('$LDR buy, for bounty rewards'));
});

test('/fund labels the split as shares of today\'s balance until a Squads vault exists', async () => {
  const html = await renderFundPage().text();
  assert.ok(html.includes('Shares of today&#39;s balance') || html.includes("Shares of today's balance"));
  assert.ok(html.includes('Until the fund has a Squads vault, every bucket sits in the one fund wallet above'));
  assert.ok(!html.includes('Split of the current balance'));
  assert.match(fundPayload().splitBasis, /Squads vault/);
});

// Astra review of the agent surface, 10 Dec 2026 (report private), findings 1 to 4.
import { spawnSync } from 'node:child_process';
import { BETA, CLI_PROBE } from '../../../registry/bounties.mjs';

const DOCS = { agents: read('../../../docs/bounties/AGENTS.md'), readme: read('../../../docs/bounties/README.md'), llms: read('../public/llms.txt') };
const briefs = async (data = BOUNTIES) => Promise.all(data.bounties.filter((b) => b.statement).map(async (b) => (await renderBountyMd(b.id, data)).text()));

test('F1: a claimed bounty or a passing proof reserves nothing; the fair-share queue can be overtaken', async () => {
  const index = await (await renderBountyMd(undefined, WITH_CLAIMED)).text();
  const claimedBrief = await (await renderBountyMd('b-990', WITH_CLAIMED)).text();
  for (const [name, text] of [['index', index], ['claimed brief', claimedBrief], ['AGENTS.md', DOCS.agents], ['llms.txt', DOCS.llms]]) {
    assert.match(text, /reserves nothing/, name);
    assert.doesNotMatch(text, /Skip bounties that already have|Only `open` bounties can be claimed|If one has passed the check, pick another/, name);
  }
  for (const [name, text] of [['index', index], ['claimed brief', claimedBrief], ['AGENTS.md', DOCS.agents]]) assert.match(text, /fair-share queue[^.]*(72 hours|overtaken)/i, name);
});

test('F2: the beta decision is in the policy and every surface quotes it word for word', async () => {
  // The 10 Dec decision stays as dated; the surfaces add that applications have closed (public audit P2-4).
  assert.ok(FUND_POLICY.includes(`- **10 Dec 2026.** ${BETA.split(";")[0]}`));
  assert.match(BETA, /beta applications have closed/);
  const html = await renderBountiesPage().text();
  const surfaces = { ...DOCS, index: await (await renderBountyMd(undefined)).text(), html: html.replaceAll('&#39;', "'"), ...Object.fromEntries((await briefs()).map((t, i) => [`brief ${i}`, t])) };
  for (const [name, text] of Object.entries(surfaces)) {
    assert.ok(text.includes(BETA), name);
    assert.doesNotMatch(text, /open first to a closed beta/, name);
  }
});

test('F3: no surface says a reward is fixed or held unless its buy transaction is recorded', async () => {
  for (const b of BOUNTIES.bounties) assert.equal(b.reward_ldr == null, b.reward_buy_tx == null, `${b.id}: reward_ldr and reward_buy_tx are recorded together`);
  const unbought = BOUNTIES.bounties.filter((b) => b.statement && !b.reward_buy_tx);
  const texts = [await (await renderBountyMd(undefined)).text(), await renderBountiesPage().text(), DOCS.llms, ...(await briefs())];
  if (unbought.length === BOUNTIES.bounties.filter((b) => b.statement).length) for (const t of texts) assert.doesNotMatch(t, /\bheld\b|fixed amount of \$LDR/i);
  for (const t of [DOCS.agents, DOCS.readme]) assert.doesNotMatch(t, /fixed amount of \$LDR (held|that)/i);
  const bought = { ...BOUNTIES, bounties: [{ ...OPEN[0], id: 'b-991', reward_ldr: '1000', reward_buy_tx: '5boughtTxSig' }] };
  const [brief] = await briefs(bought);
  assert.ok(brief.includes('Reward: 1,000 $LDR. Held by the fund for this bounty since buy transaction https://solscan.io/tx/5boughtTxSig.'));
  assert.ok(live(frontMatter(brief)[1]).reward_buy_tx === '5boughtTxSig');
  for (const t of await briefs()) assert.ok(!t.includes('Held by the fund'));
});

test('F4: the documented CLI probe tells a lean-solana without bounty commands apart', (t) => {
  for (const [name, text] of [['AGENTS.md', DOCS.agents], ['llms.txt', DOCS.llms], ['index', bountiesIndexText()]]) {
    assert.ok(text.includes('npx lean-solana bounty list') && text.includes('`Unknown`'), name);
  }
  assert.doesNotMatch(DOCS.agents + DOCS.llms + DOCS.readme, /if `npx lean-solana bounty --help` (works|fails)/);
  const cli = new URL('../../../packages/cli/bin/leansvm.mjs', import.meta.url);
  // Once the bounty commands ship, `bounty list` reads the network; this test only proves the probe on a CLI without them.
  if (/case ['"]bounty['"]|cmd === ['"]bounty['"]|^\s*bounty:/m.test(readFileSync(cli, 'utf8'))) return t.skip('this lean-solana has bounty commands');
  const r = spawnSync(process.execPath, [cli.pathname.replace(/^\/([A-Z]:)/, '$1'), 'bounty', 'list'], { encoding: 'utf8' });
  assert.ok(r.status !== 0 || /Unknown/.test(r.stdout + r.stderr), 'the probe must report the bounty commands absent');
  // the old probe could not tell: bounty --help succeeds without them
  assert.equal(spawnSync(process.execPath, [cli.pathname.replace(/^\/([A-Z]:)/, '$1'), 'bounty', '--help'], { encoding: 'utf8' }).status, 0);
});
let INDEX_TEXT;
before(async () => { INDEX_TEXT = await (await renderBountyMd(undefined)).text(); });
const bountiesIndexText = () => INDEX_TEXT;

test('prompt cache: a brief and /bounties.md keep a byte-identical prefix when status, reward, pr or buy tx change', async () => {
  const base = OPEN[0];
  const moved = { ...base, status: 'claimed', pr: 'https://github.com/kaylum54/lean-directory/pull/9', reward_ldr: '4242', reward_buy_tx: '5cacheTxSig', opened: '2099-01-01' };
  const [a, b] = [await (await renderBountyMd(base.id)).text(), await (await renderBountyMd(base.id, { ...BOUNTIES, bounties: BOUNTIES.bounties.map((x) => (x.id === base.id ? moved : x)) })).text()];
  const cut = a.indexOf('\n## Live status\n');
  assert.ok(cut > 0 && b.indexOf('\n## Live status\n') === cut, 'the live section starts at the same byte');
  assert.equal(a.slice(0, cut), b.slice(0, cut));
  assert.notEqual(a, b);
  assert.ok(!a.slice(0, cut).includes(base.opened) && !/\d+ (open|paid)\b/i.test(a.slice(0, cut)), 'no dates or counts in the stable part');
  const [ia, ib] = [await (await renderBountyMd(undefined)).text(), await (await renderBountyMd(undefined, { ...BOUNTIES, bounties: BOUNTIES.bounties.map((x) => (x.id === base.id ? moved : x)) })).text()];
  const icut = ia.indexOf('\n## Live status\n');
  assert.ok(icut > 0 && ia.indexOf('## Rules') < icut && ia.indexOf('## How an agent works') < icut);
  assert.equal(ia.slice(0, icut), ib.slice(0, icut));
  assert.notEqual(ia, ib);
});
