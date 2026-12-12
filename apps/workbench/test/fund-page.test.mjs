import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.mjs';
import { FUND, SPENDS, BOUNTIES, SPLIT, renderBountiesPage, renderFundPage, renderBountyPage, bountiesPayload } from '../src/fund-page.mjs';
import { reward, TIER } from '../../../registry/bounties.mjs';
import { esc, renderToolPage } from '../src/tool-page.mjs';
import { FUND_POLICY } from '../../../registry/fund-policy.mjs';
import { REGISTRY } from '../../../registry/index.mjs';

const get = (path) => worker.fetch(new Request(`https://lean.directory${path}`), {});
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/bounties.json', import.meta.url), 'utf8'));
const EMPTY = { ...FIXTURE, bounties: [] };
// Independent of the page's own formatter: exact decimal from integer lamports.
const sol = (l) => `${Math.floor(Math.round(l / 1e5) / 1e4)}.${String(Math.round(l / 1e5) % 1e4).padStart(4, '0')}`;
const clean = (html) => assert.ok(!/>(undefined|NaN|null)<|"(undefined|NaN)"|—/.test(html));

test('the bundled policy is registry/fund-policy.md byte for byte', () => {
  assert.equal(FUND_POLICY, readFileSync(new URL('../../../registry/fund-policy.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
});

test('the split comes from the policy table and sums to 100%', () => {
  assert.ok(SPLIT.length >= 2);
  assert.equal(SPLIT.reduce((a, s) => a + s.percent, 0), 100);
  for (const s of SPLIT) assert.ok(FUND_POLICY.includes(`| ${s.bucket} | ${s.percent}% |`), s.bucket);
});

test('/fund shows the wallet, mint, balance, totals, split, ledger and spends from the files', async () => {
  const res = await get('/fund');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  const html = await res.text();
  clean(html);
  assert.ok(html.includes(`https://solscan.io/account/${FUND.wallet}`));
  assert.ok(html.includes(`https://solscan.io/token/${FUND.mint}`));
  assert.ok(html.includes(`${sol(FUND.walletBalance)} SOL`));
  assert.ok(html.includes(FUND.readAt.slice(0, 16).replace('T', ' ')));
  for (const [k, v] of Object.entries(FUND.totals)) if (k !== 'dustTxs') assert.ok(html.includes(`${sol(v)} SOL`), k);
  for (const s of SPLIT) assert.ok(html.includes(`${sol(Math.floor((FUND.walletBalance * s.percent) / 100))} SOL`), s.bucket);
  // newest first
  const order = [...FUND.rows].sort((a, b) => b.time.localeCompare(a.time)).map((r) => html.indexOf(`https://solscan.io/tx/${r.sig}`));
  assert.ok(order.every((i) => i > 0));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  for (const e of SPENDS.entries) assert.ok(html.includes(`https://solscan.io/tx/${e.sig}`), e.sig);
  assert.match(html, /<th scope="col">/);
  assert.ok(html.includes('Proof bounties</h3>'));
  assert.ok(html.includes('<code>Classical.choice</code>'));
});

test('/fund labels b-rehearsal rows as a self-test, never as a bounty, and says its proof hash is a stand-in', async () => {
  // Catches: public audit P1-2, P1-3 and P2-1 (12 Dec 2026): rehearsal rows read "Bounty paid" and "Bounty reward
  // bought", a fund-burn read as a buy, and nothing said the memo's hash is the LICENSE file's.
  const { fundPayload, ledgerKind, SELF_TEST_NOTE } = await import('../src/fund-page.mjs');
  const rows = fundPayload().rows.filter((r) => r.bounty === 'b-rehearsal' || SPENDS.entries.some((e) => e.sig === r.sig && e.bounty === 'b-rehearsal'));
  assert.ok(rows.length >= 6);
  for (const r of rows) assert.match(ledgerKind(r), /^Self-test b-rehearsal, not a bounty: /, r.sig);
  assert.ok(!rows.some((r) => /Bounty (paid|reward)|for bounty rewards|matched buy-and-burns/.test(ledgerKind(r))));
  assert.equal(rows.find((r) => r.sig.startsWith('uA7HEm2q')).kind, 'burn_account');
  const html = await renderFundPage().text();
  assert.ok(html.includes(esc(SELF_TEST_NOTE)));
  assert.match(SELF_TEST_NOTE, /not a bounty/);
  assert.match(SELF_TEST_NOTE, /LICENSE file at commit c9c1ec5, not a Lean proof/);
  assert.match(SELF_TEST_NOTE, /one swap, 2 minutes 42 seconds after the payout/);
});

test('a proof-hash receipt is shown as text, never as a relative link', async () => {
  // Catches: public audit P1-6: href="077d2116..." resolved to lean.directory/077d2116... and answered 404.
  const { receiptCell } = await import('../src/fund-page.mjs');
  const h = '077d2116cc8bf4f717e2bcf0ab2c075bd4abfa27bfbbb34d2c66312e65f1b98e';
  assert.equal(receiptCell(h), `<span class="mono">${h}</span>`);
  assert.match(receiptCell('https://example.com/r'), /^<a href="https:\/\/example\.com\/r"/);
  assert.equal(receiptCell(null), 'None');
  const html = await renderFundPage().text();
  for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.match(href, /^(https:\/\/|\/|#)/, href);
});

test('the SOL-used-to-buy breakdown sums to the total SOL used to buy $LDR', async () => {
  // Catches: Neon F4 (12 Dec 2026): the three breakdown rows summed to less than the total above them.
  const { fundPayload } = await import('../src/fund-page.mjs');
  const f = fundPayload();
  assert.equal(Object.values(f.buys).reduce((a, b) => a + b.lamports, 0), FUND.totals.boughtLdr);
  assert.equal(f.rows.find((r) => r.sig.startsWith('2SdnQopZ')).kind, 'bounty_account', 'tx open bought nothing');
});

test('/v1/fund returns the same numbers', async () => {
  const res = await get('/v1/fund');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.wallet, FUND.wallet);
  assert.equal(body.walletBalance.lamports, FUND.walletBalance);
  assert.equal(body.walletBalance.sol, sol(FUND.walletBalance));
  for (const [k, v] of Object.entries(FUND.totals)) if (k !== 'dustTxs') assert.equal(body.totals[k].sol, sol(v), k);
  assert.equal(body.split.reduce((a, s) => a + s.percent, 0), 100);
  for (const s of body.split) assert.equal(s.lamports, Math.floor((FUND.walletBalance * s.percent) / 100));
  assert.equal(body.rows.length, FUND.rows.length);
  assert.equal(body.spends.length, SPENDS.entries.length);
});

test('registry/bounties.json entries are well formed', () => {
  const slugs = new Set(REGISTRY.tools.map((t) => t.slug));
  for (const b of [...BOUNTIES.bounties, ...FIXTURE.bounties]) {
    assert.ok(slugs.has(b.listing), b.id);
    assert.ok(['open', 'claimed', 'paid', 'withdrawn', 'upcoming'].includes(b.status), b.id);
    if (b.status === 'upcoming') { assert.equal(b.statement, null, b.id); assert.ok(['S', 'M', 'L'].includes(b.tier), b.id); continue; }
    assert.ok(typeof b.reward_sol === 'number' && b.reward_sol > 0, b.id);
    for (const u of [b.repo, b.pr, b.receipt]) if (u) assert.match(u, /^https:\/\//, b.id);
  }
});

test('/bounties and /v1/bounties answer 200', async () => {
  const res = await get('/bounties');
  assert.equal(res.status, 200);
  clean(await res.text());
  const body = await (await get('/v1/bounties')).json();
  assert.equal(body.bounties.length, BOUNTIES.bounties.length);
});

test('an empty bounty list says so', async () => {
  const html = await renderBountiesPage(EMPTY).text();
  assert.ok(html.includes('No open bounties yet'));
  clean(html);
});

test('bounties render open first with $LDR reward, burn and escaped Lean code', async () => {
  const html = await renderBountiesPage(FIXTURE).text();
  clean(html);
  assert.ok(html.indexOf('Fixture: an open bounty') < html.indexOf('Fixture: a paid bounty'));
  assert.ok(html.includes('href="/tools/qedsvm"'));
  assert.ok(html.includes('$LDR worth 1.5 SOL, amount fixed when the fund buys it'));
  assert.ok(html.includes('1,234,567.5 $LDR'));
  assert.ok(html.includes('https://solscan.io/tx/5fixtureBurnTxSig'));
  assert.ok(html.includes('https://solscan.io/tx/5fixturePaidTxSig'));
  // the statement lives on the bounty's own page, escaped
  const page = await (await renderBountyPage('qedsvm-fixture-open', FIXTURE)).text();
  clean(page);
  assert.ok(page.includes('buys and burns the same amount of $LDR'));
  assert.ok(page.includes('(h : a &lt; b) : a &lt;= b &amp;&amp; b &gt; a'));
  assert.ok(!page.includes('<script>alert'));
  assert.ok(!page.includes('<b>markup</b>'));
  assert.ok(page.includes('https://github.com/QEDGen/qedsvm/tree/0123456789abcdef0123456789abcdef01234567'));
  const json = bountiesPayload(FIXTURE);
  assert.equal(json.bounties[0].burn_ldr, null);
  assert.equal(json.bounties[1].burn_ldr, '1234567.5');
});

test('/bounties shows the beta has finished first, then figures computed from the file', async () => {
  const html = await (await get('/bounties')).text();
  clean(html);
  const open = BOUNTIES.bounties.filter((b) => b.status === 'open' || b.status === 'claimed').length;
  const paid = BOUNTIES.bounties.filter((b) => b.status === 'paid').length;
  // Catches: the closed beta still showing a form that can only fail.
  assert.ok(!html.includes('id="beta-form"') && html.includes('Beta applications have now finished.'));
  assert.ok(html.indexOf('id="beta-h"') < html.indexOf('class="bt-figs"'));
  assert.ok(html.includes(`<dt>Open</dt><dd>${open}</dd>`));
  assert.ok(html.includes(`<dt>Paid</dt><dd>${paid}</dd>`));
  assert.ok(html.includes('<link rel="alternate" type="text/markdown" href="/bounties.md">'));
  // no `prs` field anywhere: the in-progress figure is left out, never shown as 0
  assert.ok(!BOUNTIES.bounties.some((b) => 'prs' in b));
  assert.ok(!html.includes('Pull requests in progress'));
  const withPrs = { ...FIXTURE, bounties: [{ ...FIXTURE.bounties[0], prs: ['https://github.com/kaylum54/lean-directory/pull/8', 'https://github.com/kaylum54/lean-directory/pull/9'] }, FIXTURE.bounties[1]] };
  const p = await renderBountiesPage(withPrs).text();
  assert.ok(p.includes('<dt>Pull requests in progress</dt><dd>2</dd>'));
  assert.ok(p.includes('2 pull requests in progress'));
  assert.ok((await (await renderBountyPage('qedsvm-fixture-open', withPrs)).text()).includes('href="https://github.com/kaylum54/lean-directory/pull/9" rel="noopener">Pull request 2</a>'));
});

test('/bounties tabs are links to panels that work without JS, with rows linking each bounty page', async () => {
  const html = await (await get('/bounties')).text();
  for (const [id, label] of [['open', 'Open'], ['next', 'Opening next'], ['paid', 'Paid']]) {
    assert.match(html, new RegExp(`<a class="bt-tab" href="#${id}" id="tab-${id}">${label} <span class="st-dim">\\d+</span></a>`));
    assert.ok(html.includes(`<section class="bt-panel" id="${id}" aria-labelledby="tab-${id}">`), id);
  }
  assert.ok(html.includes('<script src="/bounties.js" defer></script>'));
  for (const b of BOUNTIES.bounties.filter((x) => x.status === 'open')) {
    const row = html.slice(html.indexOf(`href="/bounties/${b.id}"`), html.indexOf('</a></li>', html.indexOf(`href="/bounties/${b.id}"`)));
    assert.ok(row.length > 0, b.id);
    // the row is HTML: a title with an apostrophe (b-033, "pool's favour") is there as &#39;
    for (const s of [esc(b.title), b.listing, `Tier ${TIER[b.tier]}`, reward(b), 'Beta batch']) assert.ok(row.includes(s), `${b.id} ${s}`);
  }
  // opening next: title, listing and tier only, no page link and no reward
  const next = html.slice(html.indexOf('id="next"'), html.indexOf('id="paid"'));
  for (const b of BOUNTIES.bounties.filter((x) => x.status === 'upcoming')) {
    assert.ok(next.includes(`<li class="bt-item" id="${b.id}"><span class="bt-t">`), b.id);
    assert.ok(!next.includes(`href="/bounties/${b.id}"`), b.id);
  }
  assert.ok(!next.includes('$LDR worth'));
  assert.ok(html.includes('None yet. A paid bounty moves here with its pull request, check run, payout and burn transactions.'));
  const core = html.slice(html.indexOf('id="core-h"'), html.indexOf('id="claim-h"'));
  assert.ok(core.includes('SPL Token') && !core.includes('$LDR') && !core.includes('theorem'));
  for (const s of ['/bounties.md', '/llms.txt', 'list_bounties', 'get_bounty', 'npx lean-solana bounty check &lt;id&gt;']) assert.ok(html.includes(s), s);
  // copy rules: no claim that CI pays or that payouts are automatic
  assert.doesNotMatch(html, /automatic|CI (pays|kernel-checks)/i);
});

test('/bounties/<id> puts the facts first, then the statement with copy buttons and how to claim', async () => {
  const b = BOUNTIES.bounties.find((x) => x.id === 'b-004');
  const res = await get('/bounties/b-004');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  const html = await res.text();
  clean(html);
  assert.ok(html.includes('<link rel="alternate" type="text/markdown" href="/bounties/b-004.md">'));
  const facts = html.indexOf('id="facts-h"');
  assert.ok(facts > 0 && facts < html.indexOf('id="stmt-h"') && html.indexOf('id="stmt-h"') < html.indexOf('id="claim-h"'));
  assert.ok(html.includes(`href="${b.repo}/tree/${b.commit}"`));
  for (const s of [b.commit, `<code>${b.package_dir}</code>`, `<code>${b.toolchain}</code>`, `${b.ci_build_seconds} seconds`, b.heavy_dependencies.join(', '), 'Small', reward(b)]) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('held by the fund'), 'no reward buy yet, so nothing is held');
  assert.ok(html.includes('data-copy="statement" hidden') && html.includes('data-copy-url="/bounties/b-004.md" hidden'));
  assert.ok(html.includes('<pre class="code-body" id="statement"'));
  assert.ok(html.includes(`<code>bounty b-004: ${b.title}</code>`));
  assert.ok(html.includes('<code>bounties/b-004/Proof.lean</code>') && html.includes('<code>bounties/b-004/PAYOUT.txt</code>'));
  assert.ok(html.includes('<code>npx lean-solana bounty check b-004</code>'));
  assert.ok(html.includes('First passing proof wins, ordered by when its passing commit was pushed.'));
  assert.ok(html.includes('at most 3 bounties in any rolling 7 days'));
  assert.doesNotMatch(html, /automatic|CI (pays|kernel-checks)/i);
  // the brief route is untouched
  const md = await get('/bounties/b-004.md');
  assert.match(md.headers.get('content-type'), /^text\/markdown/);
  // a reward bought for the bounty is shown as held, with its transaction
  const held = await (await renderBountyPage('qedsvm-fixture-open', { ...FIXTURE, bounties: [{ ...FIXTURE.bounties[0], reward_ldr: '10', reward_buy_tx: '5heldBuyTx' }] })).text();
  assert.ok(held.includes('10 $LDR, held by the fund since <a class="mono" href="https://solscan.io/tx/5heldBuyTx"'));
});

test('a paid bounty page shows its payout transactions and no claim steps', async () => {
  const html = await (await renderBountyPage('qedsvm-fixture-paid', FIXTURE)).text();
  clean(html);
  for (const s of ['fixture-solver', '5fixturePaidTxSig', '5fixtureBuyTxSig', '5fixtureBurnTxSig']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('id="claim-h"'));
});

test('/bounties/<id> answers a 404 page with a link back for upcoming and unknown ids', async () => {
  const up = BOUNTIES.bounties.find((x) => x.status === 'upcoming');
  const res = await get(`/bounties/${up.id}`);
  assert.equal(res.status, 404);
  const html = await res.text();
  assert.ok(html.includes(`${up.id} is opening next`) && html.includes(`href="/bounties#${up.id}"`));
  assert.ok(!html.includes('theorem'));
  const unknown = await get('/bounties/b-999');
  assert.equal(unknown.status, 404);
  assert.ok((await unknown.text()).includes('href="/bounties"'));
  assert.equal((await get('/bounties/b-999.md')).status, 404);
  assert.match((await get('/bounties/b-999.md')).headers.get('content-type'), /^text\/markdown/);
});

test('every data field is escaped on /bounties and /bounties/<id>', async () => {
  const X = '<x"\'&>';
  const evil = { ...FIXTURE.bounties[0], id: 'b-666', title: `T${X}`, repo: `https://github.com/a/b${X}`, commit: `c${X}`, package_dir: `p${X}`, toolchain: `tc${X}`, heavy_dependencies: [`d${X}`], why: `w${X}`, statement: `theorem t${X} := by\n  sorry`, opened: `o${X}`, prs: [`https://github.com/p${X}`], reward_ldr: null, reward_buy_tx: `r${X}`, hints: [{ file: `f${X}`, line: 1, name: `n${X}`, note: `m${X}` }] };
  const paid = { ...FIXTURE.bounties[1], id: 'b-667', title: `P${X}`, claimed_by: `s${X}`, pr: `https://github.com/q${X}`, receipt: `https://r${X}`, paid_tx: `t${X}`, buy_txs: [`u${X}`], burn_tx: `v${X}` };
  const up = { ...FIXTURE.bounties[0], id: 'b-668', status: 'upcoming', statement: null, title: `U${X}`, tier: 'M' };
  const data = { ...FIXTURE, bounties: [evil, paid, up] };
  for (const html of [
    await renderBountiesPage(data).text(),
    await (await renderBountyPage('b-666', data)).text(),
    await (await renderBountyPage('b-667', data)).text(),
    await (await renderBountyPage('b-668', data)).text(),
  ]) {
    assert.ok(!html.includes('<x'), html.slice(html.indexOf('<x') - 80, html.indexOf('<x') + 20));
    assert.ok(html.includes('&lt;x&quot;&#39;&amp;&gt;'));
  }
});

test('a tool page lists every bounty on its listing with its status, and none for other listings', async () => {
  const html = await renderToolPage('qedsvm', FIXTURE.bounties).text();
  assert.match(html, /href="\/bounties\/qedsvm-fixture-open">Fixture: an open bounty<\/a> \(open\)/);
  assert.match(html, /href="\/bounties\/qedsvm-fixture-paid">Fixture: a paid bounty<\/a> \(paid\)/);
  assert.doesNotMatch(await renderToolPage('qedsvm', []).text(), /href="\/bounties#/);
  assert.doesNotMatch(await renderToolPage('aeneas', FIXTURE.bounties).text(), /href="\/bounties#/);
});

test('upcoming bounties show title, listing and difficulty but never a statement or reward', async () => {
  const data = { version: 1, bounties: [{ id: 'b-900', listing: BOUNTIES.bounties[0].listing, repo: 'https://github.com/x/y', commit: 'abcdef1', title: 'Upcoming <one>', statement: null, why: null, tier: 'M', reward_sol: null, status: 'upcoming', buy_txs: [] }] };
  const html = await renderBountiesPage(data).text();
  assert.match(html, /Opening next <span class="st-dim">1</);
  assert.match(html, /Upcoming &lt;one&gt;/);
  assert.match(html, /Medium/);
  assert.match(html, /Open <span class="st-dim">0</);
  assert.doesNotMatch(html, /tp-code/);
  clean(html);
});

test('every open bounty has an agent brief with the exact statement, commit and submit path', async () => {
  const { renderBountyMd } = await import('../src/fund-page.mjs');
  for (const b of BOUNTIES.bounties.filter((x) => x.status === 'open')) {
    const md = await (await renderBountyMd(b.id)).text();
    assert.ok(md.includes(b.commit), b.id);
    assert.ok(md.includes(b.statement.split('\n')[0]), b.id);
    assert.ok(md.includes(`bounties/${b.id}/Proof.lean`), b.id);
    // null is a valid front matter value; the prose after it must have none
    assert.ok(!md.includes('undefined') && !/null/.test(md.slice(md.indexOf('\n---\n') + 5)), b.id);
  }
  const index = await (await renderBountyMd(undefined)).text();
  for (const b of BOUNTIES.bounties) assert.ok(index.includes(b.id), b.id);
  assert.equal((await renderBountyMd('b-999')).status, 404);
  const up = BOUNTIES.bounties.find((x) => x.status === 'upcoming');
  if (up) assert.equal((await renderBountyMd(up.id)).status, 404);
});
