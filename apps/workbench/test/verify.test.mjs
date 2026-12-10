// verifyProgram (registry/verify.mjs) over a fake RPC, and GET /v1/verify/:programId.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyProgram, formatReport, hasMismatch, isComplete, LEVELS, UpstreamError, publishedBuild, publishedBuildMatch, CLUSTERS } from '../../../registry/verify.mjs';
import { hashProgramElf, ELF_HASH_MAX_BYTES, isValidProgramId } from '../../../registry/programs-client.mjs';
import BUILDS from '../../../registry/published-builds.json' with { type: 'json' };
import { handleApiRequest, isRateLimited } from '../src/worker.mjs';
import { createUpstreamBudget } from '../src/upstream-budget.mjs';
import { decodeBase58 } from '../../../packages/mint-proof/src/index.mjs';
import DEPLOYED from '../../../registry/deployed-programs.json' with { type: 'json' };
import STATEMENTS from '../../../registry/statements.json' with { type: 'json' };
import {
  fakeChain, upgradeable, programData, RPC, TOURNAMENT, TOURNAMENT_PD, TOURNAMENT_ELF, KEY,
  UPGRADEABLE, LOADER_V2, LOADER_V4, NATIVE,
} from './fake-chain.mjs';

const STAKE = 'Stake11111111111111111111111111111111111111';
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const OTHER = '7Lj8BRsQUJdHmGnGYWRLyi52Auu2QSJhr4xnHFt1JCDT'; // pinned to a different ELF than TOURNAMENT_ELF
const PD2 = 'HAjkhoKsDcJFzQeX3MuM1xN3WcgNPwqA5iZMTTU2CuVx';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const PIN = DEPLOYED.programs.find((p) => p.id === TOURNAMENT).sha256;

const run = (programId, chain, extra = {}) => verifyProgram({ programId, fetchImpl: chain.fetchImpl, rpcUrl: RPC, now: () => new Date('2026-12-09T00:00:00Z'), ...extra });

/** Rules every report keeps, whatever the program. */
function invariants(r) {
  assert.equal(r.schema, 1);
  assert.ok(r.notChecked.length > 0, 'notChecked is never empty');
  assert.ok(r.sources.length > 0);
  assert.ok(!JSON.stringify(r).includes(RPC), 'the RPC URL is never echoed');
  const text = formatReport(r);
  for (const line of text.split('\n')) assert.ok(line.length <= 100, `over 100 columns: ${line}`);
  assert.doesNotMatch(JSON.stringify(r) + text, /—|\baudited\b|\bofficial\b|\bendorsed\b/i);
  return text;
}

describe('verifyProgram over a fake RPC', () => {
  it('upgradeable with an authority: yes, authority named, both hashes', async () => {
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { authority: KEY }) }));
    assert.equal(r.state, 'program');
    assert.deepEqual([r.upgrade.canUpgrade, r.upgrade.authority, r.upgrade.lastDeploySlot], ['yes', KEY, 478662703]);
    assert.equal(r.bytes.programDataAddress, TOURNAMENT_PD);
    assert.equal(r.bytes.extent, 7224);
    assert.equal(r.bytes.elfSha256, PIN);
    assert.equal(r.bytes.solanaVerifyHash, await hashProgramElf(programData({ authority: KEY })));
    assert.equal(r.bytes.trailingNonZero, false);
    assert.match(invariants(r), /Who can change it\n {2}Yes\. Upgrade authority 9VWi/);
  });

  it('upgradeable frozen: no', async () => {
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) }));
    assert.deepEqual([r.upgrade.canUpgrade, r.upgrade.authority], ['no', null]);
    assert.match(r.upgrade.route, /authority is removed/);
    invariants(r);
  });

  it('core program: feature-gate, not by a key, with the agave source; stale statements say so', async () => {
    const r = await run(STAKE, fakeChain({ accounts: upgradeable(STAKE, PD2) }));
    assert.equal(r.upgrade.canUpgrade, 'feature-gate');
    assert.match(r.upgrade.route, /^Not by a key\. Can be replaced by a feature-gate activation/);
    assert.ok(r.sources.some((s) => s.includes('anza-xyz/agave')));
    // These bytes are not the pinned stake ELF: every statement is stale.
    assert.equal(r.checked.filter((c) => c.text).length, r.checked.length);
    assert.equal(r.checked.length, STATEMENTS.statements.length + 1);
    assert.ok(r.checked.every((c) => c.stale === true));
    assert.equal(r.builds.registry.match, false);
    assert.match(invariants(r), /\[stale: pinned to other bytes\]/);
  });

  it('pinned bytes are not stale, and statements carry level, theorem and evidence', async () => {
    const { checkedFacts } = await import('../../../registry/verify.mjs');
    const facts = await checkedFacts(TOURNAMENT, TOURNAMENT_ELF);
    assert.ok(facts.length >= 2 && facts.every((c) => c.stale === false));
    assert.ok(facts.some((c) => c.receipt?.slug === 'solana-theorem' && c.receipt.run.startsWith('https://')));
    const stake = await checkedFacts(STAKE, null);
    assert.ok(stake.every((c) => c.stale === null), 'unknown when the bytes were not read');
    assert.ok(stake.some((c) => c.level === LEVELS.bytes));
    assert.ok(stake.some((c) => c.level === LEVELS.model && c.theorem === 'withdraw_conserves'));
    assert.ok(stake.some((c) => c.level === LEVELS.tested));
    assert.ok(stake.some((c) => c.level === LEVELS.open));
    assert.ok(stake.every((c) => c.evidence.every((e) => e.startsWith('https://'))));
  });

  it('BPFLoader2: no upgrade path, hashes the program account', async () => {
    const data = new Uint8Array([...TOURNAMENT_ELF, 0, 0, 0]);
    const r = await run(MEMO, fakeChain({ accounts: { [MEMO]: { owner: LOADER_V2, executable: true, data } } }));
    assert.equal(r.upgrade.canUpgrade, 'no');
    assert.match(r.upgrade.route, /loader that has no upgrade path/);
    assert.equal(r.bytes.elfSha256, PIN);
    assert.equal(r.bytes.solanaVerifyHash, sha(TOURNAMENT_ELF.subarray(0, TOURNAMENT_ELF.findLastIndex((b) => b !== 0) + 1)));
    invariants(r);
  });

  it('loader v4: deployed has an authority, finalized does not, ELF at byte 48', async () => {
    const v4 = (status) => {
      const b = new Uint8Array(48 + TOURNAMENT_ELF.length);
      const v = new DataView(b.buffer);
      v.setBigUint64(0, 777n, true); b.set(decodeBase58(KEY), 8); v.setBigUint64(40, BigInt(status), true); b.set(TOURNAMENT_ELF, 48);
      return fakeChain({ accounts: { [OTHER]: { owner: LOADER_V4, executable: true, data: b } } });
    };
    const deployed = await run(OTHER, v4(1));
    assert.deepEqual([deployed.upgrade.canUpgrade, deployed.upgrade.authority, deployed.upgrade.lastDeploySlot], ['yes', KEY, 777]);
    assert.equal(deployed.bytes.elfSha256, PIN);
    const finalized = await run(OTHER, v4(2));
    assert.deepEqual([finalized.upgrade.canUpgrade, finalized.upgrade.authority], ['no', null]);
    const unknown = await run(OTHER, v4(9));
    assert.equal(unknown.upgrade.canUpgrade, 'unknown');
    assert.ok(deployed.sources.some((s) => s.includes('loader-v4-interface')));
    invariants(unknown);
  });

  it('native builtin: no bytes, changes with validator software', async () => {
    const SYSTEM = '11111111111111111111111111111111';
    const r = await run(SYSTEM, fakeChain({ accounts: { [SYSTEM]: { owner: NATIVE, executable: true, data: new Uint8Array(14) } } }));
    assert.equal(r.state, 'native');
    assert.equal(r.upgrade.canUpgrade, 'feature-gate');
    assert.match(r.upgrade.route, /^Native builtin, part of the validator; not sBPF bytes\./);
    assert.equal(r.bytes.elfSha256, null);
    invariants(r);
  });

  it('not executable, not found and closed are plain reports', async () => {
    const plain = await run(OTHER, fakeChain({ accounts: { [OTHER]: { owner: '11111111111111111111111111111111', executable: false, data: new Uint8Array(0) } } }));
    assert.equal(plain.state, 'not-executable');
    const missing = await run(OTHER, fakeChain());
    assert.equal(missing.state, 'not-found');
    assert.equal(missing.loader, null);
    assert.equal(missing.builds.ottersec, null);
    const closed = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { closed: true }) }));
    assert.equal(closed.state, 'closed');
    assert.equal(closed.upgrade.canUpgrade, 'no');
    assert.equal(closed.builds.registry.match, null);
    for (const r of [plain, missing, closed]) {
      assert.ok(!hasMismatch(r));
      invariants(r);
    }
  });

  it('OtterSec match and mismatch compare on solanaVerifyHash', async () => {
    const live = await hashProgramElf(programData());
    const body = (h) => ({ is_verified: true, on_chain_hash: live, executable_hash: h, repo_url: 'https://github.com/a/b', commit: 'a'.repeat(40), last_verified_at: null, is_frozen: true, is_closed: false });
    const match = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD), osec: { [TOURNAMENT]: body(live) } }));
    assert.deepEqual([match.builds.ottersec.hashMatch, match.builds.ottersec.onChainHashAgrees, match.builds.ottersec.matchedOn], [true, true, 'solanaVerifyHash']);
    assert.ok(!hasMismatch(match));
    const mismatch = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD), osec: { [TOURNAMENT]: body('b'.repeat(64)) } }));
    assert.equal(mismatch.builds.ottersec.hashMatch, false);
    assert.ok(hasMismatch(mismatch));
    assert.match(invariants(mismatch), /OtterSec verified build: NO/);
  });

  it('registry hash match and mismatch (the mismatch is machine-detectable)', async () => {
    const good = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) }));
    assert.equal(good.builds.registry.match, true);
    assert.equal(good.builds.registry.sha256, PIN);
    assert.ok(!hasMismatch(good));
    const elf = Uint8Array.from(TOURNAMENT_ELF);
    elf[100] ^= 1;
    const bad = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { elf }) }));
    assert.equal(bad.builds.registry.match, false);
    assert.ok(hasMismatch(bad));
    assert.ok(bad.checked.every((c) => c.stale === true));
    assert.match(invariants(bad), /Our registry: NO\./);
  });

  it('a non-zero tail is reported and breaks the pinned match', async () => {
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { tail: Uint8Array.of(0, 1, 0) }) }));
    assert.equal(r.bytes.trailingNonZero, true);
    assert.equal(r.bytes.elfSha256, PIN, 'elfSha256 covers exactly the ELF');
    assert.equal(r.builds.registry.match, false);
    assert.ok(r.notChecked.some((t) => /not all zero/.test(t)));
    invariants(r);
  });

  it('an oversized program is not downloaded: hashSkipped with the reason', async () => {
    const chain = fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { space: ELF_HASH_MAX_BYTES + 1 }) });
    const r = await run(TOURNAMENT, chain);
    assert.match(r.bytes.hashSkipped, /above the .*read limit/);
    assert.equal(r.bytes.elfSha256, null);
    assert.equal(r.builds.registry.match, null);
    assert.equal(chain.calls.filter((u) => u === RPC).length, 2, 'program and header only: no ELF download');
    invariants(r);
  });

  it('malformed ProgramData (tag 2, option tag 2, 44 bytes) reports unknown, never guesses', async () => {
    for (const data of [programData({ tag: 2 }), programData({ option: 2 }), programData().subarray(0, 44)]) {
      const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { data }) }));
      assert.equal(r.state, 'malformed');
      assert.deepEqual([r.upgrade.canUpgrade, r.upgrade.authority, r.bytes.elfSha256], ['unknown', null, null]);
      invariants(r);
    }
  });

  it('RPC timeout and RPC 429 are upstream errors, never a report', async () => {
    await assert.rejects(run(TOURNAMENT, fakeChain({ fail: 'timeout' })), (e) => e instanceof UpstreamError && e.message === 'rpc timeout');
    await assert.rejects(run(TOURNAMENT, fakeChain({ fail: 429 })), (e) => e instanceof UpstreamError && e.message === 'rpc http 429');
  });

  it('OtterSec down: the report is still produced, marked unavailable and incomplete', async () => {
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD), osec: 'down' }));
    assert.deepEqual([r.builds.ottersec.available, r.builds.ottersec.reason], [false, 'ottersec http 503']);
    assert.equal(r.builds.registry.match, true);
    assert.ok(!isComplete(r));
    assert.ok(r.notChecked.some((t) => /OtterSec.*did not answer/.test(t)));
    invariants(r);
  });

  it('rejects a bad program id or cluster before any read', async () => {
    const chain = fakeChain();
    await assert.rejects(run('not-a-program', chain), TypeError);
    await assert.rejects(run(TOURNAMENT, chain, { cluster: 'testnet' }), TypeError);
    assert.equal(chain.calls.length, 0);
  });
});

describe('published builds (registry/published-builds.json)', () => {
  const DEVNET_ID = 'AHrSGiiiKs976UwhbM4NQynUmAQUcBp67D9zRGUxFTSY'; // receipt_anchor, devnet only
  const record = (over = {}) => ({ ...publishedBuild(TOURNAMENT, 'mainnet-beta'), ...over });

  it('every record names its program, cluster, hash form, length, deploy slot and a pinned source', () => {
    assert.ok(BUILDS.builds.length >= 1);
    const keys = new Set();
    for (const b of BUILDS.builds) {
      assert.ok(isValidProgramId(b.id) && CLUSTERS.includes(b.cluster), b.id);
      assert.ok(!keys.has(`${b.cluster}/${b.id}`), `one record per program and cluster: ${b.id}`);
      keys.add(`${b.cluster}/${b.id}`);
      assert.match(b.sha256, /^[0-9a-f]{64}$/);
      assert.equal(b.hashForm, 'so-file');
      assert.ok(Number.isSafeInteger(b.bytes) && b.bytes > 0);
      assert.ok(Number.isSafeInteger(b.deploySlot), `a record holds for one deploy: ${b.id}`);
      assert.match(b.repo, /^https:\/\/github\.com\/[^/]+\/[^/]+$/);
      assert.match(b.commit, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
      assert.ok(b.source.href.startsWith(`${b.repo}/blob/${b.commit}/`), `source pinned to the commit: ${b.id}`);
      assert.ok(b.build && b.name && b.source.label && b.deploySlotFrom);
      assert.doesNotMatch(JSON.stringify(b), /—|\baudited\b|\bofficial\b|\bendorsed\b/i);
    }
  });

  it('matching bytes at the recorded deploy: Yes, compared on the whole .so', async () => {
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) }));
    const p = r.builds.published;
    assert.equal(p.match, true);
    assert.equal(p.sha256, PIN);
    assert.match(p.hashKind, /whole 7,224-byte \.so/);
    assert.ok(r.sources.includes(p.source.href));
    assert.ok(!hasMismatch(r));
    assert.match(invariants(r), /Published build: Yes\. lean-svm build --certify/);
  });

  it('other bytes at the recorded deploy: NO and exit-code mismatch', async () => {
    const elf = Uint8Array.from(TOURNAMENT_ELF);
    elf[100] ^= 1;
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { elf }) }));
    assert.equal(r.builds.published.match, false);
    assert.ok(hasMismatch({ builds: { published: r.builds.published } }), 'a published mismatch alone exits 2');
    assert.match(invariants(r), /Published build: NO\./);
  });

  it('a record for an earlier deploy is not compared and never a mismatch', async () => {
    const elf = Uint8Array.from(TOURNAMENT_ELF);
    elf[100] ^= 1;
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { elf, slot: 478662704n }) }));
    assert.equal(r.builds.published.match, null);
    assert.match(r.builds.published.reason, /earlier deploy.*478,662,703.*478,662,704/);
    assert.ok(!hasMismatch({ builds: { published: r.builds.published } }));
    assert.match(invariants(r), /Published build: Not compared \(the record is for an earlier deploy/);
  });

  it('like with like: another hash form, a non-zero tail, and no bytes', async () => {
    const region = new Uint8Array([...TOURNAMENT_ELF, 0, 0]);
    assert.equal((await publishedBuildMatch(record(), region, 478662703)).match, true);
    const form = await publishedBuildMatch(record({ hashForm: 'solana-verify' }), region, 478662703);
    assert.equal(form.match, null);
    assert.match(form.reason, /hash form/);
    assert.equal((await publishedBuildMatch(record(), new Uint8Array([...TOURNAMENT_ELF, 0, 1]), 478662703)).match, false);
    assert.equal((await publishedBuildMatch(record({ bytes: 7223 }), region, 478662703)).match, false);
    const none = await publishedBuildMatch(record(), null, 478662703);
    assert.equal(none.match, null);
    assert.match(none.reason, /no deployed bytes/);
  });

  it('records are per cluster: a mainnet record says nothing on devnet', async () => {
    assert.equal(publishedBuild(TOURNAMENT, 'devnet'), null);
    assert.equal(publishedBuild(DEVNET_ID, 'mainnet-beta'), null);
    assert.equal(publishedBuild(DEVNET_ID, 'devnet').cluster, 'devnet');
    const r = await run(TOURNAMENT, fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) }), { cluster: 'devnet' });
    assert.equal(r.builds.published, null);
    assert.match(invariants(r), /Published build: no record for this program on devnet\./);
  });
});

describe('GET /v1/verify/:programId', () => {
  function fakeCache() {
    const store = new Map();
    const k = (key) => (typeof key === 'string' ? key : key.url);
    return { store, match: async (key) => store.get(k(key))?.clone(), put: async (key, res) => { store.set(k(key), res.clone()); } };
  }
  const get = (path, opts, env = { SOLANA_RPC_URL: RPC }) => handleApiRequest(new Request(`https://lean.directory${path}`), env, opts);

  it('200 with the shared report, cached 600 s only when every read answered', async () => {
    const chain = fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) });
    const cache = fakeCache();
    const res = await get(`/v1/verify/${TOURNAMENT}`, { fetchImpl: chain.fetchImpl, cache });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=600');
    const body = await res.json();
    const direct = await run(TOURNAMENT, chain);
    assert.deepEqual({ ...body, readAt: 0, slot: 0 }, { ...direct, readAt: 0, slot: 0 });
    assert.equal(cache.store.size, 1);
    const before = chain.calls.length;
    assert.equal((await get(`/v1/verify/${TOURNAMENT}`, { fetchImpl: chain.fetchImpl, cache })).status, 200);
    assert.equal(chain.calls.length, before, 'cache hit made no upstream call');

    const down = fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD), osec: 'down' });
    const cache2 = fakeCache();
    const partial = await get(`/v1/verify/${TOURNAMENT}`, { fetchImpl: down.fetchImpl, cache: cache2 });
    assert.equal(partial.status, 200);
    assert.equal(partial.headers.get('cache-control'), 'no-store');
    assert.equal(cache2.store.size, 0, 'a partial report is never cached');
  });

  it('400 on a bad id or cluster, 503 on an RPC failure, 405 on POST', async () => {
    const chain = fakeChain();
    assert.equal((await get('/v1/verify/not-a-program', { fetchImpl: chain.fetchImpl, cache: null })).status, 400);
    assert.equal((await get(`/v1/verify/${TOURNAMENT}?cluster=testnet`, { fetchImpl: chain.fetchImpl, cache: null })).status, 400);
    assert.equal(chain.calls.length, 0);
    const res = await get(`/v1/verify/${TOURNAMENT}`, { fetchImpl: fakeChain({ fail: 429 }).fetchImpl, cache: null });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).reason, 'rpc http 429');
    const post = await handleApiRequest(new Request(`https://lean.directory/v1/verify/${TOURNAMENT}`, { method: 'POST' }), {}, { fetchImpl: chain.fetchImpl, cache: null });
    assert.equal(post.status, 405);
  });

  it('devnet uses the public devnet RPC, not the configured mainnet one', async () => {
    const urls = [];
    const fetchImpl = async (url, init) => { urls.push(String(url)); return fakeChain().fetchImpl(url, init); };
    assert.equal((await get(`/v1/verify/${TOURNAMENT}?cluster=devnet`, { fetchImpl, cache: null })).status, 200);
    assert.ok(urls.includes('https://api.devnet.solana.com') && !urls.includes(RPC));
  });

  it('shares the upstream budget with the other routes and is rate limited', async () => {
    const chain = fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) });
    const budget = createUpstreamBudget({ fetchImpl: chain.fetchImpl, maxCalls: 6 });
    assert.equal((await get(`/v1/verify/${TOURNAMENT}`, { fetchImpl: budget, cache: null })).status, 200);
    // The verify call used the budget up; a mint lookup on the same budget is refused without an upstream call.
    const calls = chain.calls.length;
    const mint = await get('/v1/mint/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', { fetchImpl: budget, cache: null });
    assert.equal(mint.status, 503);
    assert.equal(chain.calls.length, calls);
    assert.ok(isRateLimited('GET', `/v1/verify/${TOURNAMENT}`));
  });
});
