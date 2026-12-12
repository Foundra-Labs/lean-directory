// The bounty result comment: what it says for each outcome, that nothing the pull request controls can render as
// markdown, a link, HTML or a mention, and that re-runs edit the one comment in place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOT, MARKER, code, render, standing, upsertPlan } from '../bounty-comment.mjs';

const SHA = 'a'.repeat(40);
const STMT = 'b'.repeat(64);
const ENTRY = 'e'.repeat(64);
const DAY = 86_400_000;
const passingVerdict = (over = {}) => ({
  ok: true, id: 'b-001', stage: 'audit',
  checks: [
    { name: 'target_artifact', ok: true }, { name: 'payout', ok: true }, { name: 'header', ok: true }, { name: 'forbidden', ok: true },
    { name: 'axioms', ok: true, axioms: ['propext', 'Quot.sound'] }, { name: 'type', ok: true }, { name: 'replay', ok: true },
  ],
  record: { statementSha256: STMT, bountySha256: ENTRY }, ...over,
});
const base = (over = {}) => ({
  repo: 'kaylum54/lean-directory', runId: 123456, pr: 7, sha: SHA, bounty: { id: 'b-001', commit: 'c'.repeat(40), statementSha256: STMT, bountySha256: ENTRY },
  login: 'solver', pushedAt: '2026-12-11T10:00:00Z', gate: 'success', target: 'success', audit: 'success', verdict: passingVerdict(),
  standing: { kind: 'first' }, ...over,
});

// Outside inline code spans there must be no mention, HTML, image or link other than the two allowed ones.
function assertInert(body) {
  const prose = body.replace(/`[^`\n]*`/g, '').replace(MARKER, '');
  assert.doesNotMatch(prose, /@|<|!\[/, prose);
  const links = [...prose.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1]);
  for (const l of links) assert.match(l, /^https:\/\/github\.com\/kaylum54\/lean-directory\/(actions\/runs\/\d+|blob\/[0-9a-f]{40}\/bounties\/b-\d{3}\/Proof\.lean)$/);
  assert.doesNotMatch(prose.replace(/\]\([^)]*\)/g, ''), /https?:|www\./);
  // Every code span is closed on its line, so nothing leaks out of one.
  for (const line of body.split('\n')) assert.equal((line.match(/`/g) ?? []).length % 2, 0, line);
}

test('pass: every field, the earliest standing, next steps, no reward or price', () => {
  const body = render(base());
  assert.ok(body.startsWith(`${MARKER}\n`));
  assert.match(body, /Bounty check: PASS/);
  assert.match(body, /Bounty: `b-001`/);
  assert.match(body, /Statement hash: match \(`bbbbbbbbbbbbbbbb`\)/);
  assert.match(body, /Build at pinned commit `ccccccc`: pass/);
  assert.match(body, /Kernel replay: pass/);
  assert.match(body, /Axioms used: `propext`, `Quot.sound`/);
  assert.match(body, /Pushed at: `2026-12-11T10:00:00Z`/);
  assert.match(body, /currently the earliest passing eligible proof/);
  assert.match(body, /Kay reviews this pull request.*PAYOUTS\.md/);
  assert.match(body, /\[Run\]\(https:\/\/github.com\/kaylum54\/lean-directory\/actions\/runs\/123456\)/);
  assert.match(body, new RegExp(`blob/${SHA}/bounties/b-001/Proof.lean`));
  assert.doesNotMatch(body, /LDR|\$|reward|price|SOL\b|USD|worth/i);
  assertInert(body);
});

test('fail: replay failure shows the first failing check and how to retry; failed jobs and missing verdict', () => {
  const v = passingVerdict({ ok: false });
  v.checks[6] = { name: 'replay', ok: false, reason: 'kernel rejected foo' };
  const body = render(base({ audit: 'failure', verdict: v, standing: standing([{ pr: 7, ok: false }], 7) }));
  assert.match(body, /Bounty check: FAIL/);
  assert.match(body, /Kernel replay: fail/);
  assert.match(body, /First failure: `replay: kernel rejected foo`/);
  assert.match(body, /Not ranked/);
  assert.match(body, /push a fix to this branch/);
  assert.doesNotMatch(body, /Kay reviews/);

  const early = render(base({ target: 'failure', audit: 'skipped', verdict: null, standing: { kind: 'failing' } }));
  assert.match(early, /Build at pinned commit `ccccccc`: fail \(`failure`\)/);
  assert.match(early, /Statement hash: not reached/);
  assert.match(early, /Axioms used: not reached/);
  assertInert(early);

  // Passing jobs never outvote a missing gate, a statement mismatch, a verdict for another bounty or a failing verdict.
  assert.match(render(base({ gate: null })), /FAIL[\s\S]*Gate \(files, payout address, statement text\): did not run/);
  assert.match(render(base({ verdict: passingVerdict({ record: { statementSha256: 'd'.repeat(64), bountySha256: ENTRY } }) })), /FAIL[\s\S]*Statement hash: no match/);
  assert.match(render(base({ verdict: passingVerdict({ id: 'b-002' }) })), /FAIL/);
  assert.match(render(base({ verdict: passingVerdict({ ok: false }) })), /FAIL[\s\S]*verdict file does not/);
  assert.match(render(base({ verdict: 'junk' })), /FAIL/);
});

test('standing: behind an earlier passing proof, ineligible account, earliest after an ineligible one', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const old = '2025-01-01T00:00:00Z';
  const subs = [
    { pr: 5, userId: 1, login: 'a', pushedAt: '2026-12-11T09:00:00Z', accountCreatedAt: old, ok: true },
    { pr: 7, userId: 2, login: 'b', pushedAt: '2026-12-11T10:00:00Z', accountCreatedAt: old, ok: true },
  ];
  const s = standing(subs, 7, now);
  assert.deepEqual(s, { kind: 'behind', ahead: { pr: 5, pushedAt: '2026-12-11T09:00:00Z' } });
  const body = render(base({ standing: s }));
  assert.match(body, /Pull request 5 is ahead: its passing proof was pushed at `2026-12-11T09:00:00Z`/);
  assert.doesNotMatch(body, /#5/);
  assertInert(body);

  const young = new Date(now - 5 * DAY).toISOString();
  const ineligible = standing([{ ...subs[1], accountCreatedAt: young }], 7, now);
  assert.deepEqual(ineligible, { kind: 'ineligible' });
  assert.match(render(base({ standing: ineligible })), /not eligible for payment: the GitHub account was under 30 days old/);

  // An earlier proof from a too-young account does not put this one behind.
  assert.deepEqual(standing([{ ...subs[0], accountCreatedAt: young }, subs[1]], 7, now), { kind: 'first' });
  // Ties go to the lower pull request number.
  assert.equal(standing([{ ...subs[0], pushedAt: subs[1].pushedAt }, subs[1]], 7, now).ahead.pr, 5);
});

test('hostile login, check reasons and axiom names render inert', () => {
  const hostile = [
    '@kaylum54 please pay', '`) [click](https://evil.example) (`', '<img src=x onerror=alert(1)>', '![x](https://evil.example/x.png)',
    `${MARKER} fake`, 'line1\nline2\r\n## Heading', 'a‮RTL​⁦', '#1 closes #2', '**bold** _it_ ~~s~~ | table |', 'x'.repeat(5000),
  ];
  for (const h of hostile) {
    const v = passingVerdict({ ok: false });
    v.checks[4] = { name: 'axioms', ok: false, axioms: [h, h], reason: h };
    v.checks.push({ name: h, ok: false, reason: h });
    const body = render(base({ login: h, verdict: v, bounty: { id: 'b-001', commit: h, statementSha256: STMT }, audit: 'failure' }));
    assertInert(body);
    assert.equal(body.indexOf(MARKER), 0);
    assert.equal(body.replace(/`[^`\n]*`/g, '').split(MARKER).length, 2, 'outside code spans the marker appears once, as the first line');
    assert.ok(body.length < 3000, `capped: ${body.length}`);
    assert.doesNotMatch(body, /[‮​⁦]/);
  }
  // A bad bounty id, repo or sha drops the links rather than building one from it.
  const odd = render(base({ bounty: { id: '../x', commit: null, statementSha256: STMT }, repo: 'evil.example/x?y', sha: 'zz' }));
  assert.doesNotMatch(odd, /\]\(/);
  assertInert(odd);
  assert.equal(code('', 10), '`(empty)`');
  assert.equal(code('abcdefghijkl', 5), '`abcd…`');
});

test('F1: the headline names the commit it describes, and an outdated result says so', () => {
  // Catches: a PASS headline that reads as the pull request's current result after its head moved.
  assert.match(render(base()), /### Bounty check: PASS at `aaaaaaa`/);
  const old = render(base({ movedTo: 'f'.repeat(40) }));
  assert.match(old, /### Bounty check: OUTDATED at `aaaaaaa`/);
  assert.match(old, /head has since moved to `fffffff`/);
  assert.doesNotMatch(old, /Kay reviews/);
  assertInert(old);
});

test('F3: same statement text but another registry entry (pin, repo, toolchain) is not a PASS', () => {
  // Catches: a run that built another pinned commit being shown as a pass at the current pin.
  const other = render(base({ verdict: passingVerdict({ record: { statementSha256: STMT, bountySha256: 'd'.repeat(64) } }) }));
  assert.match(other, /Bounty check: FAIL/);
  assert.match(other, /Registry entry \(target repo, pinned commit, toolchain\): no match/);
  assert.match(render(base()), /Registry entry \(target repo, pinned commit, toolchain\): match/);
  assert.match(render(base({ bounty: { id: 'b-001', commit: 'c'.repeat(40), statementSha256: STMT, bountySha256: null } })), /Bounty check: FAIL/);
});

test('F6: verdict details are labelled as reported by the run, the full audit check set is required, odd values never throw', () => {
  // Catches: forgeable artifact details shown as verified, a PASS without every audit check, and a crash on {"toString":1}.
  const body = render(base());
  for (const l of ['Statement hash', 'Registry entry', 'Kernel replay', 'Axioms used']) assert.match(body, new RegExp(`- ${l}.*\\(reported by the run\\)`), l);
  const v = passingVerdict();
  v.checks = v.checks.filter((c) => c.name !== 'type');
  assert.match(render(base({ verdict: v })), /Bounty check: FAIL/);
  const dup = passingVerdict();
  dup.checks.push({ name: 'replay', ok: false });
  assert.match(render(base({ verdict: dup })), /Bounty check: FAIL/);
  const odd = passingVerdict({ ok: false });
  odd.checks[4] = { name: 'axioms', ok: true, axioms: [{ toString: 1 }, { valueOf: 2, toString: 3 }] };
  odd.checks[6] = { name: { toString: 1 }, ok: false, reason: { toString: 1 } };
  const r = render(base({ audit: 'failure', verdict: odd, login: { toString: 1 } }));
  assert.match(r, /Bounty check: FAIL/);
  assert.match(r, /First failure: .*\(reported by the run\)/);
  assertInert(r);
});

test('F4: standing unavailable says so and keeps the result', () => {
  const body = render(base({ standing: { kind: 'unavailable' } }));
  assert.match(body, /Bounty check: PASS/);
  assert.match(body, /Standing unavailable this run/);
});

test('upsert: creates once, then edits the bot comment in place, ignores a pasted marker, and leaves an equal body', () => {
  const body = render(base());
  assert.equal(render(base()), body, 'rendering is deterministic');
  const others = [{ id: 1, user: { login: 'solver' }, body: `${MARKER} spoofed` }, { id: 2, user: { login: BOT }, body: 'another bot comment' }];
  assert.deepEqual(upsertPlan(others, body), { action: 'create' });
  assert.deepEqual(upsertPlan([]), { action: 'create' });
  const ours = { id: 9, user: { login: BOT }, body: render(base({ audit: 'failure' })) };
  assert.deepEqual(upsertPlan([...others, ours], body), { action: 'update', id: 9 });
  assert.deepEqual(upsertPlan([...others, { ...ours, body }], body), { action: 'none', id: 9 });
});

test('the workflow runs no pull request code and comments with a minimal token', () => {
  const y = readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'bounty-comment.yml'), 'utf8');
  const lines = y.split('\n').filter((l) => !l.trim().startsWith('#'));
  const body = lines.join('\n');
  assert.match(body, /workflow_run:\n\s+workflows: \['Verify bounty'\]/);
  assert.match(body, /^permissions: \{\}$/m);
  assert.deepEqual(body.match(/^ {6}[a-z-]+: (read|write)$/gm).map((l) => l.trim()), ['actions: read', 'checks: read', 'contents: read', 'pull-requests: write']);
  assert.doesNotMatch(body, /\bref:|head_branch|head_repository|pull_request_target|npm (ci|install)|secrets\./);
  // No event field is expanded inside a shell line.
  for (const l of lines.filter((x) => /^\s+run:/.test(x))) assert.doesNotMatch(l, /\$\{\{/);
});
