// Fund policy rule 11 (approved 11 Dec 2026): the author of a bounty's target repository (the GitHub owner of its `repo`)
// is not paid for that bounty. Enforced in pickWinner (and so the PR comment's standing), sign-verdict and preflight
// (packages/x402-payout/test/rule-author.test.mjs). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickWinner, repoOwner, LDR_MINT } from '../check-bounty.mjs';
import { standing, render } from '../bounty-comment.mjs';
import { keygen, loadCheckerKey, signRecord } from '../sign-verdict.mjs';
import { sha256Hex, MAINNET } from '../../packages/x402-payout/src/order.mjs';

const REPO_BOUNTIES = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'bounties.json'), 'utf8'));
const B1 = REPO_BOUNTIES.bounties.find((b) => b.id === 'b-001'); // https://github.com/augustesirois/token-swap-lean
const sub = (pr, login, pushedAt, userId) => ({ pr, login, userId, payTo: `addr-${login}`, pushedAt, accountCreatedAt: '2025-01-01T00:00:00Z', ok: true });
const author = sub(5, 'AugusteSirois', '2026-12-12T10:00:00Z', 11); // logins compare without case
const other = sub(7, 'solver', '2026-12-12T11:00:00Z', 4242);

test('rule 11: repoOwner reads the owner of the bounty target repository', () => {
  assert.equal(repoOwner(B1), 'augustesirois');
});

test('rule 11: pickWinner skips the target repository author, and the next eligible proof wins', () => {
  const { winner, ranked } = pickWinner({ submissions: [author, other], author: repoOwner(B1) });
  assert.equal(winner.pr, 7);
  assert.equal(ranked.find((s) => s.pr === 5).eligible, false);
});

test('rule 11: the PR comment says the author is not eligible, and ranks the next proof first', () => {
  const now = Date.parse('2026-12-13T00:00:00Z');
  const mine = standing([author, other], 5, now, repoOwner(B1));
  assert.equal(mine.kind, 'author');
  assert.match(render({ repo: 'kaylum54/lean-directory', runId: 1, pr: 5, sha: 'c'.repeat(40), bounty: { id: 'b-001' }, standing: mine }), /author of the bounty's target repository/);
  assert.deepEqual(standing([author, other], 7, now, repoOwner(B1)), { kind: 'first' });
});

test('rule 11: sign-verdict refuses to sign the target repository author', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rule-author-'));
  try {
    const path = join(dir, 'checker.key');
    await keygen(path);
    const key = await loadCheckerKey(path);
    const commit = 'a'.repeat(40);
    const PROOF = B1.statement.replace(/sorry\s*$/, 'exact trivial_proof_placeholder\n');
    const record = { bounty: 'b-001', proofSha256: await sha256Hex(new TextEncoder().encode(PROOF)), proofUrl: `https://raw.githubusercontent.com/kaylum54/lean-directory/${commit}/bounties/b-001/Proof.lean`, commit, pushedAt: '2026-12-12T10:00:00Z', pr: 5, userId: 11, login: 'augustesirois', accountCreatedAt: '2025-01-01T00:00:00Z', payTo: '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu', network: MAINNET, checkedAt: '2026-12-12T10:00:00Z' };
    const bounties = { bounties: [{ ...B1, status: 'open', reward_ldr: '1000' }] };
    await assert.rejects(signRecord({ record, bounties, key, reviewed: '5', payToCheck: async () => ({ ok: true }) }), /author of the target repository/);
    assert.equal((await signRecord({ record: { ...record, login: 'solver', userId: 4242 }, bounties, key, reviewed: '5', payToCheck: async () => ({ ok: true }) })).mint, LDR_MINT);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
