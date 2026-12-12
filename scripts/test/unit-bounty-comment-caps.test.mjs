// Unit: the size caps render() applies to a hostile verdict (axiom list, check list) so the comment stays small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render } from '../bounty-comment.mjs';

const STMT = 'b'.repeat(64);
const d = (verdict) => ({ repo: 'o/r', runId: 1, pr: 7, sha: 'a'.repeat(40), bounty: { id: 'b-001', commit: 'c'.repeat(40), statementSha256: STMT }, login: 's', pushedAt: '2026-12-11T10:00:00Z', gate: 'success', target: 'success', audit: 'success', verdict, standing: { kind: 'first' } });

test('at most 12 axioms are listed, each capped, and a huge check list renders in bounded size', () => {
  // Catches: the axiom slice cap being raised or removed (a verdict with thousands of axioms bloating the comment).
  const axioms = Array.from({ length: 5000 }, (_, i) => `ax${i}${'y'.repeat(500)}`);
  const checks = [{ name: 'header', ok: true }, { name: 'axioms', ok: true, axioms }, ...Array.from({ length: 20000 }, (_, i) => ({ name: `c${i}`, ok: true }))];
  const body = render(d({ ok: true, id: 'b-001', checks, record: { statementSha256: STMT } }));
  const line = body.split('\n').find((l) => l.startsWith('- Axioms used:'));
  assert.equal([...line.matchAll(/`[^`]*`/g)].length, 12);
  assert.ok(line.length < 12 * 70, `${line.length}`);
  assert.ok(body.length < 3000, `${body.length}`);
});
