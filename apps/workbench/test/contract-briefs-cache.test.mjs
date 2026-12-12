// Contract: the cache-friendly bounty briefs through the Worker's real routes (/bounties/<id>.md, /bounties.md), and
// the JSON / MCP surfaces that must NOT have changed with them (checked against a golden fixture generated from
// registry/bounties.mjs at ba84cb0, the commit before 2287099). Synthetic bounties are pushed into the shared registry
// object for the run, so no live registry change can break the fixture.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.mjs';
import { BOUNTIES, bountyDetail, bountyFacts } from '../../../registry/bounties.mjs';
import { handleMcpRequest } from '../../../packages/mcp/src/index.mjs';
import { readJsonLimited } from '../src/body-limit.mjs';

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const SYNTH = fx('contract-briefs-synthetic.json');
const GOLDEN = fx('contract-briefs-golden.json');
const LIVE_KEYS = ['status', 'reward', 'reward_ldr', 'reward_buy_tx', 'pr'];
const LIVE = '\n## Live status\n';
const get = (p) => worker.fetch(new Request(`https://lean.directory${p}`), {});
const text = async (p) => (await get(p)).text();
const mcp = async (name, args) => {
  const req = new Request('http://127.0.0.1:4321/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return (await (await handleMcpRequest(req, {}, { readJsonLimited })).json()).result;
};
const kvLines = (s) => Object.fromEntries(s.split('\n').filter((l) => /^[a-z0-9_]+: /.test(l)).map((l) => [l.slice(0, l.indexOf(': ')), JSON.parse(l.slice(l.indexOf(': ') + 2))]));

let ADDED;
before(() => { ADDED = SYNTH.map((s) => structuredClone(s)); BOUNTIES.bounties.push(...ADDED); });
after(() => { for (const b of ADDED) BOUNTIES.bounties.splice(BOUNTIES.bounties.indexOf(b), 1); });
const live = (id) => ADDED.find((b) => b.id === id);

test('JSON and MCP are unchanged by the brief re-layout: /v1/bounties/:id, get_bounty and list_bounties match the golden fixture', async () => {
  // Catches: a facts/detail field moved or dropped when status/reward left the front matter (agents read these).
  for (const id of Object.keys(GOLDEN.detail)) {
    assert.deepEqual(await bountyFacts(live(id)), GOLDEN.facts[id], `facts ${id}`);
    assert.deepEqual(JSON.parse(JSON.stringify(await bountyDetail(live(id)))), GOLDEN.detail[id], `detail ${id}`);
    const res = await get(`/v1/bounties/${id}`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).bounty, GOLDEN.detail[id], `route ${id}`);
    const r = await mcp('get_bounty', { id });
    assert.equal(r.isError, false, id);
    assert.deepEqual(r.structuredContent.bounty, GOLDEN.detail[id], `mcp ${id}`);
    assert.equal(r.structuredContent.brief === null, id === 'b-904', id);
  }
  const all = await mcp('list_bounties', { status: 'all' });
  for (const [id, facts] of Object.entries(GOLDEN.facts)) assert.deepEqual(all.structuredContent.bounties.find((b) => b.id === id), facts, `list ${id}`);
  const raw = (await (await get('/v1/bounties')).json()).bounties.find((b) => b.id === 'b-901');
  assert.deepEqual(raw, { ...live('b-901'), burn_ldr: '1500.5' });
});

test('the served brief puts a parseable, status-free front matter first and the Live status section last', async () => {
  // Catches: a live key left in the front matter (breaks the cache prefix) or a section after Live status.
  for (const id of ['b-901', 'b-902', 'b-903']) {
    const res = await get(`/bounties/${id}.md`);
    assert.equal(res.status, 200, id);
    assert.match(res.headers.get('content-type'), /^text\/markdown/);
    const md = await res.text();
    assert.equal(md, await text(`/bounties/${id}.md`), 'two fetches are byte-identical');
    const m = md.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(m, 'front matter first');
    const fm = kvLines(m[1]);
    assert.deepEqual(Object.keys(fm), Object.keys(GOLDEN.facts[id]).filter((k) => !LIVE_KEYS.includes(k)), `${id} front matter keys, in the JSON facts' order`);
    for (const [k, v] of Object.entries(fm)) assert.deepEqual(v, GOLDEN.facts[id][k], `${id} ${k} agrees with the JSON`);
    const cut = md.indexOf(LIVE);
    assert.ok(cut > 0 && md.lastIndexOf(LIVE) === cut, 'exactly one Live status section');
    const prefix = md.slice(0, cut);
    const tail = md.slice(cut + LIVE.length);
    assert.equal([...md.matchAll(/^## .*$/gm)].at(-1)[0], '## Live status', 'last heading');
    assert.doesNotMatch(prefix, /^(Status|Reward): /m, 'no status or reward prose before the cut');
    assert.ok(!prefix.includes(live(id).opened ?? '\0'), 'no opened date before the cut');
    const liveKv = kvLines(tail);
    assert.deepEqual(liveKv, Object.fromEntries(LIVE_KEYS.filter((k) => GOLDEN.facts[id][k] != null).map((k) => [k, GOLDEN.facts[id][k]])));
    assert.match(tail, /\nStatus: .+\nReward: .+\n$/);
  }
});

test('changing status, pr, reward, buy tx, opened date or claimant moves only the Live status section of a brief and of /bounties.md', async () => {
  // Catches: any live value leaking into the stable prefix, which would break prompt-cache hits on every re-read.
  const b = live('b-901');
  const [briefBefore, indexBefore] = [await text('/bounties/b-901.md'), await text('/bounties.md')];
  Object.assign(b, { status: 'claimed', pr: 'https://github.com/kaylum54/lean-directory/pull/4242', reward_ldr: '777', reward_buy_tx: '5movedTx', opened: '2031-03-04', claimed_by: 'x' });
  const extra = { ...structuredClone(live('b-902')), id: 'b-905', title: 'Added later' };
  BOUNTIES.bounties.push(extra);
  try {
    const [briefAfter, indexAfter] = [await text('/bounties/b-901.md'), await text('/bounties.md')];
    for (const [a, z] of [[briefBefore, briefAfter], [indexBefore, indexAfter]]) {
      const cut = a.indexOf(LIVE);
      assert.ok(cut > 0 && z.indexOf(LIVE) === cut, 'the cut is at the same byte');
      assert.equal(z.slice(0, cut), a.slice(0, cut));
      assert.notEqual(z.slice(cut), a.slice(cut));
    }
    assert.match(indexAfter.slice(indexAfter.indexOf(LIVE)), /b-905/);
    assert.doesNotMatch(indexAfter.slice(0, indexAfter.indexOf(LIVE)), /b-90[1-5]|\$LDR worth|\b\d+ open\b/);
  } finally { BOUNTIES.bounties.pop(); Object.assign(b, SYNTH[0]); }
});

test('unpublished and unknown ids answer a Markdown 404 through the route, never a brief', async () => {
  // Catches: the new layout leaking a statement-less upcoming bounty as a brief, or a 200 for an unknown id.
  const up = await get('/bounties/b-904.md');
  assert.equal(up.status, 404);
  assert.match(await up.text(), /^# b-904 is opening next/);
  const unk = await get('/bounties/b-999.md');
  assert.equal(unk.status, 404);
  assert.match(await unk.text(), /^# Unknown bounty id/);
});
