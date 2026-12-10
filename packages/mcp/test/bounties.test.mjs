// MCP list_bounties and get_bounty, and the INSTRUCTIONS line that steers agents to them.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleMcpRequest } from '../src/index.mjs';
import { readJsonLimited } from '../../../apps/workbench/src/body-limit.mjs';

const BOUNTIES = JSON.parse(readFileSync(new URL('../../../registry/bounties.json', import.meta.url), 'utf8')).bounties;
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) });
async function post(body) {
  const req = new Request('http://127.0.0.1:4321/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body });
  return (await handleMcpRequest(req, {}, { readJsonLimited })).json();
}
const call = (name, args) => post(rpc(1, 'tools/call', { name, arguments: args }));

it('initialize tells agents to use list_bounties then get_bounty and never to invent a payout address', async () => {
  const { result } = await post(rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
  assert.match(result.instructions, /call list_bounties, then get_bounty/);
  assert.match(result.instructions, /never invent one/);
});

it('list_bounties defaults to open bounties with the fields an agent filters on', async () => {
  const { result } = await call('list_bounties', {});
  assert.equal(result.isError, false);
  const open = BOUNTIES.filter((b) => b.status === 'open');
  assert.equal(result.structuredContent.count, open.length);
  assert.deepEqual(result.structuredContent.bounties.map((b) => b.id), open.map((b) => b.id));
  for (const b of result.structuredContent.bounties) {
    for (const k of ['id', 'title', 'status', 'listing', 'tier', 'reward', 'ci_build_seconds', 'heavy_dependencies', 'brief_url', 'statement_sha256']) assert.ok(Object.hasOwn(b, k), `${b.id} ${k}`);
    assert.equal(b.brief_url, `https://lean.directory/bounties/${b.id}.md`);
  }
});

it('list_bounties filters by status and listing', async () => {
  const all = (await call('list_bounties', { status: 'all' })).result.structuredContent;
  assert.equal(all.count, BOUNTIES.length);
  const up = (await call('list_bounties', { status: 'upcoming' })).result.structuredContent;
  assert.equal(up.count, BOUNTIES.filter((b) => b.status === 'upcoming').length);
  assert.ok(up.bounties.every((b) => b.statement_sha256 === null && b.brief_url === null));
  const one = (await call('list_bounties', { status: 'all', listing: 'stake-bunker' })).result.structuredContent;
  assert.deepEqual(one.bounties.map((b) => b.id), BOUNTIES.filter((b) => b.listing === 'stake-bunker').map((b) => b.id));
});

it('get_bounty returns the statement, hints and the brief with the payout rule', async () => {
  const b = BOUNTIES.find((x) => x.id === 'b-003');
  const { result } = await call('get_bounty', { id: 'b-003' });
  assert.equal(result.isError, false);
  const s = result.structuredContent;
  assert.equal(s.bounty.statement, b.statement);
  assert.deepEqual(s.bounty.hints, b.hints);
  assert.equal(s.bounty.commit, b.commit);
  assert.match(s.brief, /^---\nid: "b-003"\n/);
  assert.ok(s.brief.includes('Ask your user for the Solana payout address; never invent one.'));
  assert.match(result.content[0].text, /LeanBunker\.Model\.execute_backed_by_current_signatures/);
});

it('get_bounty on an upcoming id says it is not published; an unknown id is a tool error; a bad id is rejected', async () => {
  const up = BOUNTIES.find((x) => x.status === 'upcoming');
  const u = (await call('get_bounty', { id: up.id })).result;
  assert.equal(u.isError, false);
  assert.equal(u.structuredContent.bounty.statement, null);
  assert.equal(u.structuredContent.brief, null);
  assert.match(u.content[0].text, /is opening next/);
  const missing = (await call('get_bounty', { id: 'b-999' })).result;
  assert.equal(missing.isError, true);
  assert.equal((await call('get_bounty', { id: '../etc' })).error.code, -32602);
});
