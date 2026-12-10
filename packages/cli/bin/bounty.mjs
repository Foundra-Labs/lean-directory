// `lean-solana bounty list|get|check|submit`: thin wrappers over /v1/bounties and scripts/check-bounty.mjs, the same
// check CI runs on the pull request. `submit` commits on a local branch and prints the commands to open the pull
// request; it never pushes and never opens it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  checkBounty, checkPayout, checkPayoutAccount, openBounty, parseStatement, stageTarget,
} from '../../../scripts/check-bounty.mjs';

const BUNDLED = new URL('../../../registry/bounties.json', import.meta.url);
const UPSTREAM = 'kaylum54/lean-directory';

/** Bounties from <api>/v1/bounties, or the copy bundled with the CLI when the API cannot be reached. */
export async function loadBounties(api = process.env.LEAN_DIRECTORY_API || 'https://lean.directory', fetchImpl = fetch) {
  try {
    const r = await fetchImpl(`${api.replace(/\/+$/, '')}/v1/bounties`, { signal: AbortSignal.timeout(10_000) });
    const j = r.ok ? await r.json() : null;
    if (Array.isArray(j?.bounties)) return { data: j, source: api };
  } catch {}
  console.error(`Could not read ${api}/v1/bounties; using the bounty list bundled with lean-solana, which may be out of date.`);
  return { data: JSON.parse(readFileSync(BUNDLED, 'utf8')), source: 'bundled' };
}

const reward = (b) => (b.reward_ldr ? `${b.reward_ldr} $LDR` : b.reward_sol ? `${b.reward_sol} SOL` : '-');
const repoShort = (b) => b.repo.replace(/^https:\/\/github\.com\//, '');

/** The pull request body (AGENT-SURFACE 2.5). */
export function prBody(b, address, version) {
  const dir = b.package_dir && b.package_dir !== '.' ? ` (${b.package_dir}/)` : '';
  return [
    `Bounty: ${b.id}`,
    `Theorem: ${parseStatement(b.statement).theorem}`,
    `Target: ${repoShort(b)}@${b.commit.slice(0, 7)}${dir}`,
    `Payout address: ${address}`,
    `Local check: lean-solana bounty check ${b.id} passed (lean-solana ${version}, Lean ${b.toolchain.replace(/^leanprover\/lean4:/, '')})`,
    'Prepared with: <optional: the agent and model, or "by hand">',
  ].join('\n');
}

const git = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });

/** Writes the two files on a new branch bounty/<id> of `repo` and commits them. Throws with the reason. */
export function writeSubmission(repo, b, proofText, address) {
  if (git(repo, ['rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') throw new Error(`${repo} is not a git clone (clone your fork of ${UPSTREAM} first)`);
  if (git(repo, ['status', '--porcelain']).stdout.trim()) throw new Error(`${repo} has uncommitted changes; commit or stash them first`);
  const branch = `bounty/${b.id}`;
  if (git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0) throw new Error(`branch ${branch} already exists in ${repo}`);
  const co = git(repo, ['checkout', '-q', '-b', branch]);
  if (co.status !== 0) throw new Error(co.stderr.trim());
  const dir = join(repo, 'bounties', b.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'Proof.lean'), proofText);
  writeFileSync(join(dir, 'PAYOUT.txt'), `${address}\n`);
  const files = [`bounties/${b.id}/Proof.lean`, `bounties/${b.id}/PAYOUT.txt`];
  const add = git(repo, ['add', '--', ...files]);
  const commit = add.status === 0 ? git(repo, ['commit', '-q', '-m', `bounty ${b.id}: ${b.title}`, '--', ...files]) : add;
  if (commit.status !== 0) throw new Error(`git commit failed: ${commit.stderr.trim()}`);
  return branch;
}

/** The Proof.lean to check: the argument, ./Proof.lean, or the one `bounty get` wrote. */
function proofPath(b, file) {
  const candidates = file ? [file] : ['Proof.lean', join(b.listing, b.package_dir ?? '.', 'Proof.lean')];
  return candidates.map((f) => resolve(f)).find((f) => existsSync(f)) ?? resolve(candidates[0]);
}

function printVerdict(v, json) {
  if (json) return console.log(JSON.stringify(v, null, 2));
  console.log(`${v.ok ? 'PASS' : 'FAIL'} ${v.id} ${v.theorem ?? ''}`);
  for (const c of v.checks) console.log(`  ${c.skipped ? 'skip' : c.ok ? 'ok  ' : 'FAIL'}  ${c.name}${c.reason ? `: ${c.reason}` : ''}${c.axioms ? ` [${c.axioms.join(', ')}]` : ''}`);
  console.log(`  not checked: ${v.notChecked}`);
}

export async function main(argv, { version = '0.0.0' } = {}) {
  let p;
  try {
    p = parseArgs({ args: argv, allowPositionals: true, options: {
      json: { type: 'boolean' }, status: { type: 'string' }, dir: { type: 'string' }, payout: { type: 'string' }, repo: { type: 'string' },
      api: { type: 'string' }, work: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    console.error(`${e.message}\nRun "lean-solana bounty --help".`);
    return 1;
  }
  const { values: f, positionals: [cmd, id, file] } = p;
  if (!cmd || f.help) {
    console.log(`Usage:
  lean-solana bounty list [--status open|upcoming|paid|all] [--json]
  lean-solana bounty get <id> [--dir d]          clone at the pinned commit, lake build, write Proof.lean with sorry
  lean-solana bounty check <id> [file] [--json]  the same check CI runs (exit 0 pass, 1 fail, 2 no Lean toolchain)
  lean-solana bounty submit <id> --payout <address> --repo <fork clone>
      checks, then commits bounties/<id>/Proof.lean and PAYOUT.txt on branch bounty/<id> and prints the commands to
      push and open the pull request. It never pushes. The payout address comes from your user, never a placeholder.
  --api <url> reads the bounty list from another origin (default https://lean.directory).`);
    return cmd || f.help ? 0 : 1;
  }
  const { data } = await loadBounties(f.api);
  if (cmd === 'list') {
    const status = f.status ?? 'open';
    const rows = data.bounties.filter((b) => status === 'all' || b.status === status);
    if (f.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
    if (!rows.length) console.log(`No ${status} bounties.`);
    for (const b of rows) {
      const prs = Array.isArray(b.open_prs) ? `${b.open_prs.length} PRs` : 'PRs -';
      console.log(`${b.id}  ${reward(b).padEnd(10)} ${b.listing.padEnd(28)} tier ${b.tier ?? '-'}  build ${b.ci_build_seconds ? `${b.ci_build_seconds}s` : '-'}  ${prs}  ${b.title}`);
    }
    return 0;
  }
  const open = openBounty(data, id);
  if (open.error) { console.error(open.error); return 1; }
  const b = open.bounty;

  if (cmd === 'get') {
    const dir = resolve(f.dir ?? b.listing);
    console.error(`Cloning ${b.repo} at ${b.commit.slice(0, 12)} into ${dir} and building it (this can take minutes)...`);
    const t = stageTarget(b, join(dir, '.lake', 'lean-directory-bounty'), { src: dir, keep: true });
    if (!t.ok) { console.error(`FAIL ${t.reason}`); return t.code ?? 1; }
    const proof = join(t.pkg, 'Proof.lean');
    if (!existsSync(proof)) writeFileSync(proof, `${b.statement.replace(/\n\s*sorry\s*$/, '\n  sorry')}\n`);
    console.log(`Ready: ${proof}\nThe statement elaborates at the pinned commit. Replace sorry with a proof, edit only Proof.lean, then run:\n  lean-solana bounty check ${b.id} ${proof}`);
    return 0;
  }

  if (cmd === 'check') {
    const path = proofPath(b, file);
    const dir = mkdtempSync(join(tmpdir(), 'ldb-check-'));
    try {
      if (!existsSync(path)) { console.error(`No Proof.lean at ${path}; run lean-solana bounty get ${b.id} first or pass the file`); return 1; }
      writeFileSync(join(dir, 'Proof.lean'), readFileSync(path));
      const payout = join(resolve(path, '..'), 'PAYOUT.txt');
      if (existsSync(payout)) writeFileSync(join(dir, 'PAYOUT.txt'), readFileSync(payout));
      const v = await checkBounty(b, dir, { work: f.work && resolve(f.work), log: f.json ? () => {} : (s) => console.error(s) });
      printVerdict(v, f.json);
      return v.ok ? 0 : v.exitCode ?? 1;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (cmd === 'submit') {
    if (!f.payout || !f.repo) { console.error('submit needs --payout <address from your user> and --repo <clone of your fork of kaylum54/lean-directory>'); return 1; }
    const pay = checkPayout(f.payout);
    const acct = pay.ok ? await checkPayoutAccount(pay.address) : null;
    if (!pay.ok || !acct.ok) { console.error(`FAIL payout: ${(pay.ok ? acct : pay).reason}`); return 1; }
    const path = proofPath(b, file);
    if (!existsSync(path)) { console.error(`No Proof.lean at ${path}`); return 1; }
    const proofText = readFileSync(path, 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'ldb-submit-'));
    let v;
    try {
      writeFileSync(join(dir, 'Proof.lean'), proofText);
      writeFileSync(join(dir, 'PAYOUT.txt'), `${pay.address}\n`);
      v = await checkBounty(b, dir, { work: f.work && resolve(f.work), log: (s) => console.error(s) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    if (!v.ok) { printVerdict(v, false); return v.exitCode ?? 1; }
    let branch;
    try { branch = writeSubmission(resolve(f.repo), b, proofText, pay.address); } catch (e) { console.error(`FAIL ${e.message}`); return 1; }
    console.log(`Check passed. Committed bounties/${b.id}/Proof.lean and PAYOUT.txt on branch ${branch} in ${resolve(f.repo)}.
With your user's go-ahead, run:

  git -C ${JSON.stringify(resolve(f.repo))} push -u origin ${branch}
  gh pr create --repo ${UPSTREAM} --head <your GitHub login>:${branch} --title ${JSON.stringify(`bounty ${b.id}: ${b.title}`)} --body-file - <<'EOF'
${prBody(b, pay.address, version)}
EOF

Then watch the Verify bounty check on the pull request.`);
    return 0;
  }
  console.error(`Unknown bounty command "${cmd}". Run "lean-solana bounty --help".`);
  return 1;
}
