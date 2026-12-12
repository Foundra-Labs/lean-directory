#!/usr/bin/env node
// Signs a passing bounty pull request with the checker key, on Kay's machine, after he has reviewed it. CI never
// holds this key (docs/bounties/PAYOUTS.md, mainnet runbook). Nothing is taken from CI artifacts: every signed field
// is read here from GitHub's API and the chain, and the data-only checks are run again here. The key file is read
// into memory only; it is never printed, logged or written anywhere else.
//
//   node scripts/sign-verdict.mjs keygen <key-file>     new checker key (PKCS8, base64, mode 600); prints the public key
//   node scripts/sign-verdict.mjs pubkey <key-file>     the public key (base64) for X402_CHECKER_PUBKEY
//   node scripts/sign-verdict.mjs pr <number> --key <key-file> --reviewed <number> [--open] [--over <pr>...] [--repo owner/name]
//        --open after the beta: no cohort check. --over <pr>: an earlier open pull request for the same bounty that Kay
//        has ruled out (otherwise it must be decided first, rule 3). Needs `gh` signed in (read-only API calls).
//   node scripts/sign-verdict.mjs rehearsal <record.json> --key <key-file> --reviewed rehearsal
//        the record `node scripts/x402-mainnet.mjs rehearsal` writes
// Writes the signed entry to registry/bounty-verdicts.json.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { signVerdict, verifyVerdict, checkVerdictShape, sameJson, sha256Hex, MAINNET } from '../packages/x402-payout/src/order.mjs';
import { verdictFields, checkPayout, checkPayoutAccount, staticChecks, openBounty, pushedAtFromSuites, repoOwner, ID, LDR_MINT, LDR_DECIMALS, NETWORK } from './check-bounty.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VERDICTS = join(ROOT, 'registry', 'bounty-verdicts.json');
export const REPO = 'kaylum54/lean-directory';
export const COHORT_REPO = 'kaylum54/lean-beta-cohort';
// The rehearsal pays a small amount Kay names; it may not exceed 1,000 $LDR.
export const REHEARSAL_MAX = 1_000_000_000n;
const DAY = 86_400_000;

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

export async function loadCheckerKey(path) {
  const pkcs8 = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
  const jwk = await crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']));
  pkcs8.fill(0);
  // Re-imported as non-extractable: from here on only signing is possible. jwk.x is the public half.
  return { privateKey: await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']), publicKey: b64(Buffer.from(jwk.x, 'base64url')) };
}

export async function keygen(path) {
  if (existsSync(path)) throw new Error(`${path} exists; refusing to overwrite a key`);
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  writeFileSync(path, b64(await crypto.subtle.exportKey('pkcs8', k.privateKey)), { mode: 0o600 });
  chmodSync(path, 0o600);
  return b64(await crypto.subtle.exportKey('raw', k.publicKey));
}

/** Read-only GitHub API through Kay's `gh` login. */
export const ghApi = (path) => {
  const r = spawnSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh api ${path} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return JSON.parse(r.stdout);
};

/**
 * The record for pull request `pr`, built from GitHub's API alone: head commit, solver id, login and account age,
 * pushedAt (check suites, never before the bounty opened), the exact Proof.lean and PAYOUT.txt bytes at the head commit
 * (from the same URL the Worker will fetch), the data-only checks run again here, and both CI jobs' own conclusions on
 * that commit: the audit (verify-bounty.yml) and the trusted gate (verify-bounty-gate.yml, base-branch code).
 * The files are that commit's own diff against the pull request's base commit, so a head that moves while this runs cannot
 * pair one commit's files with another. pushedAt is never before the pull request itself was opened: a suite the same
 * commit got in another context does not rank this submission.
 */
export async function recordFromGitHub({ pr, repo = REPO, bounties, api = ghApi, fetchImpl = fetch, payToCheck = checkPayoutAccount, now = () => new Date().toISOString() }) {
  const p = api(`repos/${repo}/pulls/${pr}`);
  if (p.state !== 'open' || p.base?.ref !== 'main') throw new Error(`#${pr} is ${p.state} against ${p.base?.ref}; only open pull requests to main are signed`);
  const sha = p.head?.sha;
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`#${pr} has no head commit`);
  if (!/^[0-9a-f]{40}$/.test(p.base?.sha ?? '') || Number.isNaN(Date.parse(p.created_at ?? ''))) throw new Error(`#${pr} has no base commit or creation time`);
  const files = api(`repos/${repo}/compare/${p.base.sha}...${sha}`).files ?? [];
  const id = files[0]?.filename?.split('/')[1];
  const want = [`bounties/${id}/PAYOUT.txt`, `bounties/${id}/Proof.lean`];
  const got = files.map((f) => f.filename).sort();
  if (!ID.test(id ?? '') || JSON.stringify(got) !== JSON.stringify(want) || files.some((f) => !['added', 'modified'].includes(f.status))) {
    throw new Error(`#${pr} must change exactly ${want.join(' and ')}; it changes ${got.join(', ')}`);
  }
  const open = openBounty(bounties, id);
  if (open.error) throw new Error(open.error);
  const raw = async (file) => {
    const url = `https://raw.githubusercontent.com/${repo}/${sha}/bounties/${id}/${file}`;
    const r = await fetchImpl(url);
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    return { url, bytes: new Uint8Array(await r.arrayBuffer()) };
  };
  const proof = await raw('Proof.lean');
  const payout = await raw('PAYOUT.txt');
  const text = (b) => new TextDecoder('utf-8', { fatal: true }).decode(b);
  const checks = staticChecks(open.bounty, text(proof.bytes), text(payout.bytes));
  const bad = checks.find((c) => c.ok !== true);
  if (bad) throw new Error(`check ${bad.name} fails here: ${bad.reason}`);
  const payTo = checks.find((c) => c.name === 'payout').address;
  const onChain = await payToCheck(payTo);
  if (!onChain.ok) throw new Error(`payTo: ${onChain.reason}`);
  const { audit, gate } = bountyJobs(api, repo, sha);
  if (audit?.conclusion !== 'success') throw new Error(`the audit job on ${sha} is ${audit ? audit.conclusion ?? audit.status : 'missing'}; only a passed audit is signed`);
  if (gate?.conclusion !== 'success') throw new Error(`the gate job on ${sha} is ${gate ? gate.conclusion ?? gate.status : 'missing'}; the trusted gate must pass on the same commit`);
  const user = api(`user/${p.user.id}`);
  // Ranked from the latest of: the commit's first check suite, the bounty's opening (none could pass before) and this pull
  // request's creation (rule 3 orders submissions, and this one did not exist before).
  const suite = pushedAtFromSuites(api(`repos/${repo}/commits/${sha}/check-suites?per_page=100`), sha);
  const at = Math.max(Date.parse(suite), Date.parse(p.created_at), Date.parse(open.bounty.opened ?? '') || 0);
  const pushedAt = new Date(at).toISOString().replace('.000Z', 'Z');
  return {
    bounty: id, proofSha256: await sha256Hex(proof.bytes), proofUrl: proof.url, commit: sha, pushedAt,
    pr: Number(pr), userId: p.user.id, login: p.user.login, accountCreatedAt: user.created_at, payTo, network: NETWORK, checkedAt: audit.completed_at ?? now(),
  };
}

const latestRun = (runs, name) => runs.filter((r) => r.name === name && r.app?.slug === 'github-actions').sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0];

/** The bounty workflows by job: a job counts only from its own workflow file and event (verify-listing.yml also has an
 *  `audit` job, and runs on workflow_dispatch). */
const JOBS = { audit: ['.github/workflows/verify-bounty.yml', 'pull_request'], gate: ['.github/workflows/verify-bounty-gate.yml', 'pull_request_target'] };

/** The latest audit and gate runs on `sha`, each from a check suite whose workflow run is that job's own file and event. */
export function bountyJobs(api, repo, sha) {
  const wf = api(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`).workflow_runs ?? [];
  const runs = api(`repos/${repo}/commits/${sha}/check-runs?per_page=100`).check_runs ?? [];
  const pick = (name) => {
    const [path, event] = JOBS[name];
    const suites = new Set(wf.filter((w) => w.head_sha === sha && w.path?.split('@')[0] === path && w.event === event).map((w) => w.check_suite_id));
    return latestRun(runs.filter((r) => suites.has(r.check_suite?.id)), name);
  };
  return { audit: pick('audit'), gate: pick('gate') };
}

/**
 * Rule 3 over every open pull request, not only the signed ones: open pull requests for the same bounty, pushed before
 * `record`, whose audit passed or has not finished, and that have no verdict yet. Each must be decided first (signed,
 * or ruled out with --over). Reads every page of open pull requests. preflight runs it again at payment time.
 */
export function earlierOpen({ record, repo = REPO, api = ghApi, existing = [], over = [] }) {
  const out = [];
  const open = [];
  for (let page = 1, list; !list || list.length === 100; page++) open.push(...(list = api(`repos/${repo}/pulls?state=open&per_page=100&page=${page}`)));
  for (const q of open) {
    if (q.number === record.pr || over.includes(String(q.number)) || existing.some((v) => v.bounty === record.bounty && v.pr === q.number)) continue;
    const files = api(`repos/${repo}/pulls/${q.number}/files?per_page=100`);
    if (!files.some((f) => f.filename?.startsWith(`bounties/${record.bounty}/`))) continue;
    let at;
    try { at = pushedAtFromSuites(api(`repos/${repo}/commits/${q.head.sha}/check-suites?per_page=100`), q.head.sha); } catch { continue; } // no suite yet: pushed after
    if (Date.parse(at) >= Date.parse(record.pushedAt)) continue;
    const { audit } = bountyJobs(api, repo, q.head.sha);
    if (!audit || audit.status !== 'completed' || audit.conclusion === 'success') out.push(q.number);
  }
  return out;
}

/** Beta cohort: the GitHub user ids of the cohort repository's collaborators (ops/beta/beta.mjs adds them). */
export const cohortIds = (api = ghApi) => new Set(api(`repos/${COHORT_REPO}/collaborators?per_page=100`).map((u) => u.id));

/**
 * The checks between a record and a signature. The reviewer names the pull request they read; the solver must be
 * eligible (account 30 days old at push time, rule 10; in the beta cohort while the beta runs); the verdict must be for
 * $LDR on mainnet at the bounty's current reward_ldr; payTo must be a wallet. Returns the signed verdict.
 */
export async function signRecord({ record, bounties, key, reviewed, existing = [], cohort = null, payToCheck = checkPayoutAccount }) {
  // Only the verdict that is signed decides the branch: a top-level field is not covered by the signature.
  const rehearsal = record?.verdict?.bounty === 'b-rehearsal';
  if (!rehearsal && record?.rehearsal) throw new Error('a record marked rehearsal must carry a b-rehearsal verdict');
  const v = rehearsal ? record.verdict : verdictFields(record, bounties.bounties.find((x) => x.id === record?.bounty));
  checkVerdictShape(v);
  if (v.network !== MAINNET || v.mint !== LDR_MINT || v.decimals !== LDR_DECIMALS) throw new Error('the verdict is not for $LDR on Solana mainnet');
  if (rehearsal) {
    if (record.rehearsal !== true || reviewed !== 'rehearsal') throw new Error('a b-rehearsal verdict needs a rehearsal record and --reviewed rehearsal');
    if (BigInt(v.amount) > REHEARSAL_MAX) throw new Error(`the rehearsal amount is over ${REHEARSAL_MAX} raw units (1,000 $LDR)`);
  } else {
    if (reviewed !== String(v.pr)) throw new Error(`--reviewed must name the pull request this record is for (#${v.pr}): a human reviews it before anything is signed`);
    const b = bounties.bounties.find((x) => x.id === v.bounty);
    if (!b || !['open', 'in-progress'].includes(b.status)) throw new Error(`${v.bounty} is not an open bounty`);
    if (v.login.toLowerCase() === repoOwner(b)) throw new Error(`${v.login} (${v.userId}) is the author of the target repository ${b.repo}, and is not paid for ${v.bounty} (rule 11)`);
    if ((Date.parse(v.pushedAt) - Date.parse(v.accountCreatedAt)) / DAY < 30) throw new Error(`${v.login} (${v.userId}) is not eligible: the account was under 30 days old at push time (rule 10)`);
    if (cohort && !cohort.has(v.userId)) throw new Error(`${v.login} (${v.userId}) is not in the beta cohort`);
  }
  const shape = checkPayout(v.payTo);
  if (!shape.ok) throw new Error(`payTo: ${shape.reason}`);
  const onChain = await payToCheck(v.payTo);
  if (!onChain.ok) throw new Error(`payTo: ${onChain.reason}`);
  // Per pull request, not per proof hash: a byte-identical copy signed first must not lock out the earlier solver (rule 3).
  if (existing.some((x) => x.bounty === v.bounty && x.pr === v.pr)) throw new Error(`${v.bounty} #${v.pr} is already signed`);
  const signed = await signVerdict(v, key.privateKey);
  if (!(await verifyVerdict(signed, key.publicKey)) || !sameJson({ ...signed, sig: undefined }, { ...v, sig: undefined })) throw new Error('the signature does not verify under the key just used');
  return signed;
}

export function writeVerdicts(file, verdicts) {
  const sorted = [...verdicts].sort((a, b) => a.bounty.localeCompare(b.bounty) || Date.parse(a.pushedAt) - Date.parse(b.pushedAt));
  const doc = { version: 2, about: 'Checker verdicts signed by Kay after review (scripts/sign-verdict.mjs). The payout agent pays only the policy winner per bounty (rules 3, 8, 10). docs/bounties/PAYOUTS.md', verdicts: sorted };
  writeFileSync(`${file}.tmp`, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

export async function main(argv, { api = ghApi, fetchImpl = fetch } = {}) {
  const { values: f, positionals: pos } = parseArgs({ args: argv, allowPositionals: true, options: {
    key: { type: 'string' }, reviewed: { type: 'string' }, over: { type: 'string', multiple: true }, verdicts: { type: 'string' }, bounties: { type: 'string' }, repo: { type: 'string' }, open: { type: 'boolean' }, 'no-rpc': { type: 'boolean' } } });
  if (pos[0] === 'keygen') { console.log(`checker public key (X402_CHECKER_PUBKEY): ${await keygen(resolve(pos[1]))}`); return 0; }
  if (pos[0] === 'pubkey') { console.log((await loadCheckerKey(resolve(pos[1]))).publicKey); return 0; }
  if (!['pr', 'rehearsal'].includes(pos[0]) || !pos[1] || !f.key || !f.reviewed) {
    console.error('usage: node scripts/sign-verdict.mjs pr <number> --key <key-file> --reviewed <number> | rehearsal <record.json> --key <key-file> --reviewed rehearsal');
    return 1;
  }
  const bounties = JSON.parse(readFileSync(f.bounties ?? join(ROOT, 'registry', 'bounties.json'), 'utf8'));
  const payToCheck = f['no-rpc'] ? async () => ({ ok: true }) : checkPayoutAccount;
  const record = pos[0] === 'pr'
    ? await recordFromGitHub({ pr: pos[1], repo: f.repo ?? REPO, bounties, api, fetchImpl, payToCheck })
    : JSON.parse(readFileSync(pos[1], 'utf8'));
  const file = f.verdicts ?? VERDICTS;
  const existing = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).verdicts : [];
  if (pos[0] === 'pr') {
    const earlier = earlierOpen({ record, repo: f.repo ?? REPO, api, existing, over: f.over ?? [] });
    if (earlier.length) throw new Error(`#${earlier.join(', #')} pushed earlier for ${record.bounty}, its audit passed or is still running, and it has no verdict: rule 3 decides it first. Sign it, or rule it out and pass --over <pr>`);
  }
  const key = await loadCheckerKey(resolve(f.key));
  const cohort = pos[0] === 'pr' && !f.open ? cohortIds(api) : null;
  const signed = await signRecord({ record, bounties, key, reviewed: f.reviewed, existing, cohort, payToCheck });
  writeVerdicts(file, [...existing, signed]);
  const { sig, ...fields } = signed;
  console.log(JSON.stringify(fields, null, 2));
  console.log(`signed by ${key.publicKey}; written to ${file}. Commit it and release it to the public repo so X402_VERDICTS_URL serves it.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
