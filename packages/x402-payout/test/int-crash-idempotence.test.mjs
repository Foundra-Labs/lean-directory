// pay() killed at every point where it writes its state (before and after each write), and with the payment's response
// lost; then a restarted agent on the same state file runs reconcile (before and after the blockhash expires) and pay
// again. Whatever the crash point, the solver is paid exactly once and the agent never records a payout that did not
// land; where only a human can tell (broadcast, signature never saved), it stays pending and refuses to pay.
// LiteSVM: skips on Windows; run in WSL or Linux.
//   node --test --test-concurrency=1 test/int-crash-idempotence.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, litesvmMissing, REWARD } from './world.mjs';
import { createPayoutAgent } from '../src/agent.mjs';
import { readTokenAccount, ataFor } from '../src/fund.mjs';

const opts = { skip: litesvmMissing };
const PROOF = 'theorem t : 2 + 2 = 4 := rfl\n';
class Crash extends Error {}

/** A state "file" that survives restarts; save number `at` kills the process before or after the write lands. */
function crashingDisk({ at, when }) {
  let disk = { paid: {}, pending: {} };
  let saves = 0;
  let armed = true;
  const state = {
    load: () => structuredClone(disk),
    save: (n) => {
      saves++;
      if (armed && saves === at && when === 'before') { armed = false; throw new Crash(`killed before save ${at}`); }
      disk = structuredClone(n);
      if (armed && saves === at && when === 'after') { armed = false; throw new Crash(`killed after save ${at}`); }
    },
    withLock: (fn) => fn(),
  };
  return { state, disk: () => disk };
}

async function crashRun({ at, when, loseResponse = false }) {
  const w = await makeWorld();
  const { state, disk } = crashingDisk({ at, when });
  let expired = false;
  const chain = { ...w.chain, blockHeight: async () => (expired ? (1n << 62n) + 1n : 0n) };
  const fetchImpl = loseResponse
    ? async (u, init) => { const r = await w.worker(u, init); if (init?.headers?.['PAYMENT-SIGNATURE']) throw new Error('connection reset'); return r; }
    : w.worker;
  const agent = () => createPayoutAgent({ ...w.agentCfg, chain, state, fetchImpl }); // a fresh process each time
  const a = await w.pass('b-001', PROOF);
  const order = { url: a.url, verdict: a.verdict, payoutTxt: w.solver.address };
  const first = await agent().pay(order).then(() => 'paid', (e) => (e instanceof Crash ? 'crashed' : e.pending ? 'pending' : `refused: ${e.message}`));
  const outcomes = [first];
  // Restart: reconcile while the blockhash is live, then after it expires, then pay once more.
  outcomes.push(await agent().reconcile('b-001'));
  expired = true;
  outcomes.push(await agent().reconcile('b-001'));
  outcomes.push(await agent().pay(order).then(() => 'paid', (e) => (e.refused ? `refused: ${e.refused}` : `error: ${e.message}`)));
  const received = (await readTokenAccount(w.chain, await ataFor(w.solver.address, w.mint)))?.amount ?? 0n;
  return { w, outcomes, received, disk: disk() };
}

// save 1 = pending written before broadcast; save 2 = the broadcast signature; save 3 = paid (inside confirm).
const CASES = [
  // [at, when, loseResponse, expected outcomes, ends recorded paid?]
  [1, 'before', false, ['crashed', 'none', 'none', 'paid'], true],
  [1, 'after', false, ['crashed', 'pending', 'cleared', 'paid'], true],
  // Signature never saved: reconcile finds the landed payout in the reward account's history by its memo (astra-runbook F8).
  [2, 'before', false, ['crashed', 'paid', 'paid', 'refused: bounty already paid'], true],
  [2, 'after', false, ['crashed', 'paid', 'paid', 'refused: bounty already paid'], true],
  [3, 'before', false, ['crashed', 'paid', 'paid', 'refused: bounty already paid'], true],
  [3, 'after', false, ['crashed', 'paid', 'paid', 'refused: bounty already paid'], true],
  [0, 'never', true, ['pending', 'paid', 'paid', 'refused: bounty already paid'], true],
];

// Bug caught: a restart after a crash at some write pays the bounty twice, records a payout that never landed, or
// clears a broadcast payout (no saved signature) so the next pay builds a second one.
for (const [at, when, loseResponse, expected, recorded] of CASES) {
  const name = loseResponse ? 'the payment response is lost after broadcast' : `killed ${when} save ${at}`;
  test(`crash: ${name}; restart, reconcile, pay again: paid exactly once`, opts, async () => {
    const { outcomes, received, disk } = await crashRun({ at, when, loseResponse });
    assert.deepEqual(outcomes, expected);
    assert.equal(received, REWARD, 'the solver holds exactly one reward');
    assert.equal(!!disk.paid['b-001'], recorded);
    if (!recorded) assert.ok(disk.pending['b-001'], 'unresolved stays pending for a human, never dropped');
    else assert.deepEqual(disk.pending, {});
  });
}
