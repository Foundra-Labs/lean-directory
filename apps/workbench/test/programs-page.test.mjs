import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBase58 } from '../../../packages/mint-proof/src/index.mjs';
import { readProgram, renderProgramsPage, DEPLOYED } from '../src/programs-page.mjs';
import { verifyProgram } from '../../../registry/verify.mjs';
import { fakeChain, upgradeable, TOURNAMENT, TOURNAMENT_PD, TOURNAMENT_ELF } from './fake-chain.mjs';

// A real pinned program (deployed-programs.json) and its real ELF from the mainnet fixtures.
const P = DEPLOYED.programs.find((p) => p.id === TOURNAMENT);
const elf = Buffer.from(TOURNAMENT_ELF);

// A fake RPC: the program account points at the ProgramData account, which holds header + elf + tail.
function rpc({ authority = null, tail = Buffer.alloc(8), body = elf } = {}) {
  const auth = authority && encodeBase58(authority);
  return fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { authority: auth, slot: 100n, elf: body, tail }), slot: 555 }).fetchImpl;
}

describe('programs page chain read', () => {
  it('frozen and matching', async () => {
    const f = await readProgram(P, { fetchImpl: rpc() });
    const { published: { match, reason }, ...rest } = f;
    assert.deepEqual(rest, { live: true, slot: 555, upgradeAuthority: null, lastDeploySlot: 100, match: true });
    assert.deepEqual({ match, reason }, { match: null, reason: 'the record is for an earlier deploy, at slot 478,662,703; the program was last deployed at slot 100' });
  });
  it('reports the upgrade authority', async () => {
    const f = await readProgram(P, { fetchImpl: rpc({ authority: new Uint8Array(32).fill(9) }) });
    assert.equal(f.upgradeAuthority, encodeBase58(new Uint8Array(32).fill(9)));
  });
  it('different bytes do not match', async () => {
    const other = Buffer.from(elf); other[0] ^= 1;
    assert.equal((await readProgram(P, { fetchImpl: rpc({ body: other }) })).match, false);
  });
  it('extra non-zero bytes after the elf do not match', async () => {
    assert.equal((await readProgram(P, { fetchImpl: rpc({ tail: Buffer.from([0, 1]) }) })).match, false);
  });
  it('reads through the shared verifyProgram, so the page and lean-solana verify agree', async () => {
    const other = Buffer.from(elf); other[0] ^= 1;
    for (const fetchImpl of [rpc(), rpc({ body: other }), rpc({ authority: new Uint8Array(32).fill(9) })]) {
      const r = await verifyProgram({ programId: P.id, fetchImpl, rpcUrl: 'https://rpc.fake.test/' });
      assert.deepEqual(await readProgram(P, { fetchImpl }), { live: true, slot: r.slot, upgradeAuthority: r.upgrade.authority, lastDeploySlot: r.upgrade.lastDeploySlot, match: r.builds.registry.match, published: r.builds.published });
    }
  });
  it('a card with a published build shows its verdict from the same report', async () => {
    const live = fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { slot: 478662703n }) }).fetchImpl;
    const html = await (await renderProgramsPage({}, { fetchImpl: live, cache: null })).text();
    assert.match(html, /Does it match the published lean-svm build --certify \(lean-svm dd12ad9\)\?<\/span><span class="tp-v"><strong>Yes\.<\/strong>/);
    const down = await (await renderProgramsPage({}, { fetchImpl: async () => { throw new Error('down'); }, cache: null })).text();
    assert.doesNotMatch(down, /Does it match the published/, 'no verdict from a snapshot');
  });
  it('page falls back to the snapshot, uncached, when mainnet fails', async () => {
    const res = await renderProgramsPage({}, { fetchImpl: async () => { throw new Error('down'); }, cache: null });
    const html = await res.text();
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal((html.match(/Mainnet could not be read just now/g) || []).length, DEPLOYED.programs.length);
    for (const p of DEPLOYED.programs) assert.ok(html.includes(p.sha256));
    assert.ok(!/official|endorsed|audited/i.test(html));
  });
});

// Round 2 (ops/strategy/2026-12-09-verify-r2): Sol 3 / Astra 6 and Astra 2.
describe('programs page cache and budget', () => {
  it('Sol r2 3 / Astra r2 6: a cache hit keeps the remaining freshness of its facts', async () => {
    const cached = Response.json(DEPLOYED.programs.map((p) => ({ ...p.snapshot, live: true })), { headers: { 'cache-control': 'max-age=600', age: '590' } });
    const response = await renderProgramsPage({}, {
      cache: { match: async () => cached.clone() },
      fetchImpl: async () => { throw new Error('A cache hit must not fetch'); },
    });
    const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control'))?.[1]);
    const age = Number(response.headers.get('age') || 0);
    assert.ok(maxAge - age <= 10, 'Cached facts received a fresh downstream lifetime');
  });
  it('Sol r2 3: a stored date counts as age when the cache gives none', async () => {
    const stored = new Date('2026-12-09T00:00:00Z');
    const cached = Response.json(DEPLOYED.programs.map((p) => ({ ...p.snapshot, live: true })), { headers: { date: stored.toUTCString() } });
    const response = await renderProgramsPage({}, {
      cache: { match: async () => cached.clone() },
      fetchImpl: async () => { throw new Error('A cache hit must not fetch'); },
      now: () => new Date(stored.getTime() + 595_000),
    });
    assert.equal(response.headers.get('age'), '595');
  });
  it('Astra r2 2: concurrent renders on a cache miss share one set of chain reads', async () => {
    let calls = 0;
    const chain = rpc();
    const fetchImpl = async (url, init) => { calls++; return chain(url, init); };
    const cache = { match: async () => undefined, put: async () => {} };
    await renderProgramsPage({}, { fetchImpl, cache });
    const one = calls;
    calls = 0;
    await Promise.all([1, 2, 3].map(() => renderProgramsPage({}, { fetchImpl, cache })));
    assert.equal(calls, one);
  });
  it('Astra r2 2: the worker renders /programs through the shared upstream budget', async () => {
    const { default: worker, upstreamBudget } = await import('../src/worker.mjs');
    const before = upstreamBudget().stats.upstreamCalls;
    const saved = globalThis.fetch;
    globalThis.fetch = rpc();
    try { await worker.fetch(new Request('https://lean.directory/programs'), {}); } finally { globalThis.fetch = saved; }
    assert.ok(upstreamBudget().stats.upstreamCalls > before);
  });
});
