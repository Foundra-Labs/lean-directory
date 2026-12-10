import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.mjs';
import { FUND, SPENDS, BOUNTIES, SPLIT, renderBountiesPage, bountiesPayload } from '../src/fund-page.mjs';
import { renderToolPage } from '../src/tool-page.mjs';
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
  assert.ok(html.includes('$LDR worth 1.5000 SOL, amount fixed when the fund buys it'));
  assert.ok(html.includes('1,234,567.5 $LDR'));
  assert.ok(html.includes('https://solscan.io/tx/5fixtureBurnTxSig'));
  assert.ok(html.includes('buys and burns the same amount of $LDR'));
  assert.ok(html.includes('(h : a &lt; b) : a &lt;= b &amp;&amp; b &gt; a'));
  assert.ok(!html.includes('<script>alert'));
  assert.ok(!html.includes('<b>markup</b>'));
  assert.ok(html.includes('https://github.com/QEDGen/qedsvm/tree/0123456789abcdef0123456789abcdef01234567'));
  assert.ok(html.includes('https://solscan.io/tx/5fixturePaidTxSig'));
  const json = bountiesPayload(FIXTURE);
  assert.equal(json.bounties[0].burn_ldr, null);
  assert.equal(json.bounties[1].burn_ldr, '1234567.5');
});

test('a tool page lists every bounty on its listing with its status, and none for other listings', async () => {
  const html = await renderToolPage('qedsvm', FIXTURE.bounties).text();
  assert.match(html, /href="\/bounties#qedsvm-fixture-open">Fixture: an open bounty<\/a> \(open\)/);
  assert.match(html, /href="\/bounties#qedsvm-fixture-paid">Fixture: a paid bounty<\/a> \(paid\)/);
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
