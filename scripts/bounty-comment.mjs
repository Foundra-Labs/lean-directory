#!/usr/bin/env node
// The result comment on a proof-bounty pull request (docs/bounties/COMMENTS.md). Run by .github/workflows/bounty-comment.yml
// after a Verify bounty run completes: base-branch code, no pull request code, a token that can only comment.
//
//   node scripts/bounty-comment.mjs --repo <owner/name> --run-id <id> --sha <head sha> [--dry-run]
//
// Everything but the audit verdict comes from GitHub's API and the base branch's registry. The verdict (the run's
// bounty-verdict artifact, fetched here with size bounds only after the run and pull request checks pass) could have
// been written by submission code, so its details are labelled as reported by the run. It and every field the pull
// request controls are rendered as untrusted text: inline code spans, capped, with no backticks, so no markdown, link,
// HTML or @mention can render. render() is pure and tested in
// scripts/test/bounty-comment.test.mjs.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { AUDIT_CHECKS, ID, pickWinner, pushedAtFromSuites, repoOwner } from './check-bounty.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MARKER = '<!-- lean-directory-bounty-result -->';
export const BOT = 'github-actions[bot]';
const HEX40 = /^[0-9a-f]{40}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const VERDICT_MAX = 1024 * 1024;
// Text from untrusted JSON: a value like {"toString":1} throws on String(), so it becomes a placeholder instead.
const str = (v) => { try { return String(v ?? ''); } catch { return '(not text)'; } };

/** Untrusted text as one inline code span: control, invisible and bidi characters and backticks removed, whitespace
 *  collapsed, capped at `max` characters. Nothing inside a code span renders as markdown, a link, HTML or a mention. */
export function code(value, max = 80) {
  let s = str(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  const chars = [...s];
  if (chars.length > max) s = `${chars.slice(0, max - 1).join('')}…`;
  return s ? `\`${s}\`` : '`(empty)`';
}

const iso = (t) => (typeof t === 'string' && Number.isFinite(Date.parse(t)) ? new Date(Date.parse(t)).toISOString().replace('.000Z', 'Z') : null);
const job = (c) => (c === 'success' ? 'pass' : c ? `fail (${code(c, 20)})` : 'did not run');

/** Where this pull request stands among the open, passing submissions to the same bounty: [{ pr, userId, login,
 *  pushedAt, accountCreatedAt, ok }]. Account age (rule 10), the target repository's author (rule 11, `author`) and
 *  priority (rule 3) by pickWinner; the quota (rule 8) needs the paid ledger and is applied at review, so priorWins is
 *  empty here. */
export function standing(subs, pr, now = Date.now(), author = null) {
  if (!subs.find((s) => s.pr === pr)?.ok) return { kind: 'failing' };
  const { winner, ranked } = pickWinner({ submissions: subs, priorWins: [], now, author });
  const me = ranked.find((s) => s.pr === pr);
  if (!me?.eligible) return { kind: author && String(me?.login ?? '').toLowerCase() === author ? 'author' : 'ineligible' };
  if (!winner || winner.pr === pr) return { kind: 'first' };
  return { kind: 'behind', ahead: { pr: winner.pr, pushedAt: winner.pushedAt } };
}

/** The comment body. d: { repo, runId, pr, sha, bounty: { id, commit, statementSha256 } (base registry), login,
 *  pushedAt, gate, target, audit (job conclusions from the API), verdict (the audit job's verdict.json, or null),
 *  standing }. No reward amount is read or shown. */
export function render(d) {
  const v = d.verdict && typeof d.verdict === 'object' ? d.verdict : null;
  const checks = Array.isArray(v?.checks) ? v.checks.filter((c) => c && typeof c === 'object') : [];
  const check = (n) => checks.find((c) => c.name === n);
  const id = ID.test(d.bounty?.id ?? '') ? d.bounty.id : null;
  const header = check('header');
  const stmtOk = Boolean(d.bounty?.statementSha256) && v?.record?.statementSha256 === d.bounty.statementSha256 && header?.ok === true;
  // The whole registry entry (target repo, pinned commit, toolchain, statement) the run checked against, so a run that
  // built another pin (another base branch, or the registry changed while it ran) is not a pass at the current pin.
  const entryOk = Boolean(d.bounty?.bountySha256) && v?.record?.bountySha256 === d.bounty.bountySha256;
  const allChecks = AUDIT_CHECKS.every((n) => checks.filter((c) => c.name === n).length === 1 && check(n).ok === true);
  const pass = d.gate === 'success' && d.target === 'success' && d.audit === 'success' && v?.ok === true && v?.id === id && stmtOk && entryOk && allChecks;
  const by = ' (reported by the run)';
  const outcome = (c) => (!c ? 'not reached' : c.ok === true ? 'pass' : c.skipped ? 'skipped' : 'fail');
  const axioms = check('axioms');
  const axiomList = Array.isArray(axioms?.axioms) ? axioms.axioms.slice(0, 12).map((a) => code(a, 60)).join(', ') || 'none' : null;
  const failed = checks.find((c) => c.ok === false);
  const pinned = HEX40.test(d.bounty?.commit ?? '') ? d.bounty.commit.slice(0, 7) : null;
  const st = d.standing ?? { kind: 'failing' };
  const standingLine = {
    failing: 'Not ranked: only passing proofs are ranked.',
    ineligible: 'Passes, but not eligible for payment: the GitHub account was under 30 days old at push time (fund policy rule 10).',
    author: 'Passes, but not eligible for payment: the author of the bounty\'s target repository is not paid for that bounty (fund policy rule 11).',
    first: `This is currently the earliest passing eligible proof for ${code(id)}.`,
    behind: `Pull request ${Number(st.ahead?.pr)} is ahead: its passing proof was pushed at ${code(iso(st.ahead?.pushedAt) ?? 'unknown')}.`,
    unavailable: 'Standing unavailable this run (GitHub API error or limit); the result above stands.',
  }[st.kind] ?? 'Not ranked.';
  const short = HEX40.test(d.sha ?? '') ? code(d.sha.slice(0, 7)) : code('unknown');
  const moved = HEX40.test(d.movedTo ?? '') ? d.movedTo.slice(0, 7) : null;
  const lines = [
    MARKER,
    `### Bounty check: ${moved ? 'OUTDATED' : pass ? 'PASS' : 'FAIL'} at ${short}`,
    '',
    ...(moved ? [`This was ${pass ? 'PASS' : 'FAIL'} for commit ${short}; the pull request's head has since moved to ${code(moved)}, whose own run updates this comment.`, ''] : []),
    `- Bounty: ${code(id ?? d.bounty?.id ?? 'unknown')}`,
    `- Gate (files, payout address, statement text): ${job(d.gate)}`,
    `- Statement hash: ${!v ? 'not reached' : stmtOk ? `match (${code(d.bounty.statementSha256.slice(0, 16))})` : 'no match'}${v ? by : ''}`,
    `- Registry entry (target repo, pinned commit, toolchain): ${!v ? 'not reached' : entryOk ? 'match' : 'no match'}${v ? by : ''}`,
    `- Build at pinned commit${pinned ? ` ${code(pinned)}` : ''}: ${job(d.target)}`,
    `- Kernel replay: ${outcome(check('replay'))}${v ? by : ''}`,
    `- Axioms used: ${axiomList ?? 'not reached'}${axiomList ? by : ''}`,
    `- Pushed at: ${code(iso(d.pushedAt) ?? 'unknown')} (GitHub's first check suite for the head commit)`,
    `- Solver: ${code(d.login ?? 'unknown', 40)}`,
  ];
  if (!pass && failed) lines.push(`- First failure: ${code(`${str(failed.name)}: ${str(failed.reason)}`, 200)}${by}`);
  if (!pass && d.audit === 'success' && v?.ok !== true) lines.push('- The audit job passed but its verdict file does not; treated as a fail.');
  lines.push('', `**Standing:** ${standingLine} Ranked by push time among open pull requests for this bounty whose gate and audit passed; the 3-in-7-days quota is applied at review.`);
  lines.push('', `**Next:** ${pass && !moved
    ? 'Kay reviews this pull request. If it matches the published statement and is the policy winner at that point, payout follows `docs/bounties/PAYOUTS.md`.'
    : 'push a fix to this branch. The check runs again and this comment is updated.'}`);
  const links = [];
  if (REPO.test(d.repo ?? '') && /^\d+$/.test(String(d.runId))) links.push(`[Run](https://github.com/${d.repo}/actions/runs/${d.runId})`);
  if (REPO.test(d.repo ?? '') && HEX40.test(d.sha ?? '') && id) links.push(`[Proof.lean at ${d.sha.slice(0, 7)}](https://github.com/${d.repo}/blob/${d.sha}/bounties/${id}/Proof.lean)`);
  lines.push('', `${links.join(' · ')}${links.length ? ' · ' : ''}Written by a bot from the check results; it updates on each run.`);
  return `${lines.join('\n')}\n`;
}

/** Create, update or leave the one result comment: ours is the bot's comment that starts with the marker (anyone can
 *  paste the marker into their own comment, so the author is checked too). */
export function upsertPlan(comments, body) {
  const mine = (comments ?? []).find((c) => c?.user?.login === BOT && typeof c.body === 'string' && c.body.startsWith(MARKER));
  if (!mine) return { action: 'create' };
  return mine.body === body ? { action: 'none', id: mine.id } : { action: 'update', id: mine.id };
}

// ---------------------------------------------------------------- CLI (GitHub API through gh, GH_TOKEN from the job)

let calls = 0;
const gh = (args, input) => {
  calls++;
  const r = spawnSync('gh', ['api', ...args], { encoding: 'utf8', input, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
  if (r.status !== 0) throw new Error(`gh api ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return JSON.parse(r.stdout || 'null');
};
const pages = (path) => gh(['--paginate', '--slurp', path]).flat();

// The bounty id when the pull request changes exactly bounties/<id>/Proof.lean and PAYOUT.txt, else null. One page of
// three is enough: anything with more than two files is not a bounty submission.
function bountyOf(repo, pr) {
  const files = gh([`repos/${repo}/pulls/${pr}/files?per_page=3`]) ?? [];
  const id = files[0]?.filename?.split('/')[1];
  const want = JSON.stringify([`bounties/${id}/PAYOUT.txt`, `bounties/${id}/Proof.lean`]);
  const ok = ID.test(id ?? '') && JSON.stringify(files.map((f) => f.filename).sort()) === want && files.every((f) => ['added', 'modified'].includes(f.status));
  return ok ? id : null;
}

/** The one entry of a zip, by name, inflated in memory with an output cap. Throws unless the zip holds exactly that one
 *  entry (stored or deflated). No zip64: anything that large is refused before download anyway. */
export function unzipOne(zip, name, max) {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || zip.readUInt16LE(eocd + 10) !== 1) throw new Error('not a one-entry zip');
  const c = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt32LE(c) !== 0x02014b50) throw new Error('bad central directory');
  const method = zip.readUInt16LE(c + 10), size = zip.readUInt32LE(c + 20), nlen = zip.readUInt16LE(c + 28), local = zip.readUInt32LE(c + 42);
  if (zip.toString('utf8', c + 46, c + 46 + nlen) !== name) throw new Error('unexpected entry');
  if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('bad local header');
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const data = zip.subarray(start, start + size);
  if (method === 0 && data.length <= max) return data;
  if (method === 8) return inflateRawSync(data, { maxOutputLength: max });
  throw new Error('unsupported or oversized entry');
}

// The run's bounty-verdict artifact, read only after the run and pull request checks: listed size at most 1 MiB, the
// download capped, one verdict.json entry inflated to at most 1 MiB, then parsed. Any failure is "no verdict" (FAIL).
function readVerdict(repo, runId) {
  const list = gh([`repos/${repo}/actions/runs/${runId}/artifacts?name=bounty-verdict&per_page=10`])?.artifacts ?? [];
  const a = list.filter((x) => x?.name === 'bounty-verdict');
  if (a.length !== 1 || a[0].expired || !(Number(a[0].size_in_bytes) <= VERDICT_MAX) || !/^\d+$/.test(String(a[0].id))) return null;
  const r = spawnSync('gh', ['api', `repos/${repo}/actions/artifacts/${a[0].id}/zip`], { maxBuffer: VERDICT_MAX + 64 * 1024, timeout: 60_000 });
  if (r.status !== 0 || !r.stdout) return null;
  try { return JSON.parse(unzipOne(r.stdout, 'verdict.json', VERDICT_MAX).toString('utf8')); } catch { return null; }
}

async function main(argv) {
  const { values: f } = parseArgs({ args: argv, options: { repo: { type: 'string' }, 'run-id': { type: 'string' }, sha: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  const { repo, sha } = f;
  const runId = f['run-id'];
  if (!REPO.test(repo ?? '') || !/^\d+$/.test(runId ?? '') || !HEX40.test(sha ?? '')) throw new Error('need --repo owner/name, --run-id <number> and --sha <40 hex>');
  const skip = (why) => { console.log(`no comment: ${why}`); return 0; };

  const run = gh([`repos/${repo}/actions/runs/${runId}`]);
  if (run.path !== '.github/workflows/verify-bounty.yml' || run.event !== 'pull_request' || run.head_sha !== sha) return skip('the run is not a Verify bounty pull_request run for this commit');
  // The run's own pull request: its head repository and branch, at this commit, into the default branch. Another fork
  // pushing the same commit neither suppresses it nor receives its result.
  const headRepo = run.head_repository?.full_name, owner = run.head_repository?.owner?.login, branch = run.head_branch;
  if (!headRepo || !owner || !branch) return skip('the run names no head repository and branch');
  const def = gh([`repos/${repo}`]).default_branch;
  const isMine = (p) => p?.state === 'open' && p?.head?.sha === sha && p.head.ref === branch && p.head.repo?.full_name === headRepo && p.base?.repo?.full_name === repo && p.base?.ref === def;
  const mine = (gh([`repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`]) ?? []).filter(isMine);
  // A newer push has its own run, which writes the comment; a stale run never overwrites it.
  if (mine.length !== 1) return skip(`${mine.length} open pull requests from ${headRepo} into ${def} have head ${sha}`);
  const pr = mine[0].number;
  const id = bountyOf(repo, pr);
  // Only then did the run use the base branch's workflow and checker (the gate refuses anything else, too).
  if (!id) return skip(`#${pr} does not change exactly bounties/<id>/Proof.lean and PAYOUT.txt`);

  const registry = JSON.parse(readFileSync(join(ROOT, 'registry', 'bounties.json'), 'utf8')).bounties.find((b) => b.id === id);
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const bounty = { id, commit: registry?.commit ?? null, statementSha256: registry?.statement ? hash(registry.statement) : null, bountySha256: registry?.statement ? hash(JSON.stringify(registry)) : null };
  const jobs = pages(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`).flatMap((p) => p.jobs ?? []);
  const conclusion = (name) => jobs.find((j) => j.name === name)?.conclusion ?? null;
  const latest = (s, name) => (gh([`repos/${repo}/commits/${s}/check-runs?per_page=100`]).check_runs ?? [])
    .filter((r) => r.name === name && r.app?.slug === 'github-actions').sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0]?.conclusion ?? null;
  const pushed = (s) => { try { return pushedAtFromSuites(gh([`repos/${repo}/commits/${s}/check-suites?per_page=100`]), s); } catch { return null; } };
  const sub = (p, ok) => ({ pr: p.number, userId: p.user?.id, login: p.user?.login, payTo: null, pushedAt: pushed(p.head.sha), accountCreatedAt: gh([`user/${p.user?.id}`]).created_at, ok });

  const verdict = readVerdict(repo, runId);
  const d = { repo, runId, pr, sha, bounty, login: mine[0].user?.login, gate: latest(sha, 'gate'), target: conclusion('target'), audit: conclusion('audit'), verdict };
  d.pushedAt = pushed(sha);
  const passed = render(d).includes('### Bounty check: PASS');
  // Ranking is best effort within a budget: one page of open pull requests and at most RANK_CALLS API calls. On any
  // error or overrun the standing says unavailable and the result is still written.
  const RANK_CALLS = 200;
  try {
    const start = calls;
    const open = gh([`repos/${repo}/pulls?state=open&per_page=100`]) ?? [];
    if (open.length >= 100) throw new Error('100 or more open pull requests');
    const subs = [sub(mine[0], passed && Boolean(d.pushedAt))];
    for (const p of open.filter((x) => x.number !== pr && x.base?.ref === def)) {
      if (calls - start > RANK_CALLS) throw new Error('ranking call budget spent');
      if (bountyOf(repo, p.number) === id && latest(p.head.sha, 'gate') === 'success' && latest(p.head.sha, 'audit') === 'success') subs.push(sub(p, true));
    }
    d.standing = standing(subs.filter((s) => s.pushedAt), pr, Date.now(), repoOwner(registry));
  } catch (e) {
    console.log(`standing unavailable: ${e.message}`);
    d.standing = { kind: 'unavailable' };
  }
  const body = render(d);
  if (f['dry-run']) { process.stdout.write(body); return 0; }

  // The head again, just before writing: if it moved, the newer commit's run writes the comment.
  const now = () => gh([`repos/${repo}/pulls/${pr}`]);
  if (!isMine(now())) return skip(`#${pr} closed or its head moved since this run`);
  const plan = upsertPlan(pages(`repos/${repo}/issues/${pr}/comments?per_page=100`), body);
  let id2 = plan.id;
  if (plan.action === 'create') id2 = gh(['--method', 'POST', `repos/${repo}/issues/${pr}/comments`, '--input', '-'], JSON.stringify({ body }))?.id;
  if (plan.action === 'update') gh(['--method', 'PATCH', `repos/${repo}/issues/comments/${plan.id}`, '--input', '-'], JSON.stringify({ body }));
  console.log(`#${pr}: ${plan.action}`);
  // And just after: a push that landed during the write leaves this result marked OUTDATED for its commit.
  // shortcut: a REST write is not atomic with a push; a newer run that is cancelled leaves this marked result standing.
  const after = now();
  if (after?.head?.sha !== sha && HEX40.test(after?.head?.sha ?? '') && /^\d+$/.test(String(id2))) {
    gh(['--method', 'PATCH', `repos/${repo}/issues/comments/${id2}`, '--input', '-'], JSON.stringify({ body: render({ ...d, movedTo: after.head.sha }) }));
    console.log(`#${pr}: head moved to ${after.head.sha}, marked outdated`);
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
