// Contract: the result-comment workflow, parsed (not grepped), against the workflows and script it joins. Each side
// can pass alone while the join breaks (a renamed artifact, job or workflow name silently stops the comment).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.env.BITE_ROOT ?? join(import.meta.dirname, '..', '..'); // BITE_ROOT: a scratch copy, for break checks
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

/** Tiny YAML reader for the subset these workflows use: maps, lists, flow [a, b] and {}, quoted scalars, | blocks. */
function yaml(src) {
  const lines = src.split('\n').map((raw) => ({ raw, indent: raw.length - raw.trimStart().length, text: raw.trim() })).filter((l) => l.text && !l.text.startsWith('#'));
  const scalar = (v) => {
    v = v.replace(/\s+#.*$/, '').trim();
    if (v === '{}') return {};
    if (v.startsWith('[')) return v.slice(1, -1).split(',').map((x) => scalar(x)).filter((x) => x !== '');
    if (/^(['"]).*\1$/.test(v)) return v.slice(1, -1);
    if (v === 'true') return true;
    if (v === 'false') return false;
    return v;
  };
  function block(i, indent) {
    if (lines[i].text.startsWith('- ')) {
      const out = [];
      while (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith('- ')) {
        lines[i] = { ...lines[i], indent: indent + 2, text: lines[i].text.slice(2) };
        let item;
        if (/^[\w-]+:( |$)/.test(lines[i].text)) [item, i] = block(i, indent + 2);
        else { item = scalar(lines[i].text); i++; }
        out.push(item);
      }
      return [out, i];
    }
    const map = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith('- ')) {
      const m = lines[i].text.match(/^([\w-]+):(?: (.*))?$/);
      assert.ok(m, `unparsed line: ${lines[i].raw}`);
      const [, key, rest = ''] = m;
      i++;
      if (rest === '|' || rest === '>') {
        const buf = [];
        while (i < lines.length && lines[i].indent > indent) buf.push(lines[i++].text);
        map[key] = buf.join('\n');
      } else if (rest === '') {
        if (i < lines.length && lines[i].indent > indent) [map[key], i] = block(i, lines[i].indent);
        else map[key] = null;
      } else map[key] = scalar(rest);
    }
    return [map, i];
  }
  return block(0, lines[0].indent)[0];
}

const W = yaml(read('.github/workflows/bounty-comment.yml'));
const VERIFY = yaml(read('.github/workflows/verify-bounty.yml'));
const GATE = yaml(read('.github/workflows/verify-bounty-gate.yml'));
const SCRIPT = read('scripts/bounty-comment.mjs');
const job = W.jobs.comment;

test('triggers: only workflow_run of the Verify bounty workflow, on completion, for pull_request runs', () => {
  // Catches a stray push/pull_request/pull_request_target trigger that would run the comment job on untrusted refs.
  assert.deepEqual(Object.keys(W.on), ['workflow_run']);
  assert.deepEqual(W.on.workflow_run.types, ['completed']);
  assert.deepEqual(W.on.workflow_run.workflows, [VERIFY.name], 'must name the workflow exactly as verify-bounty.yml does');
  assert.match(job.if, /github\.event\.workflow_run\.event == 'pull_request'/);
  assert.deepEqual(Object.keys(W.jobs), ['comment']);
});

test('permissions: nothing by default, and the one job can only read runs and write pull request comments', () => {
  // Catches a widened token (contents: write, issues: write, a workflow-level grant).
  assert.deepEqual(W.permissions, {});
  assert.deepEqual(job.permissions, { actions: 'read', checks: 'read', contents: 'read', 'pull-requests': 'write' });
});

test('steps: default-branch checkout only, no pull request code, no secrets, no shell expansion of event fields', () => {
  // Catches a checkout of the PR head (ref / repository), persisted credentials, a custom secret, or ${{ }} inside run:.
  const text = read('.github/workflows/bounty-comment.yml').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(text, /pull_request_target|head_sha\b.*checkout|head_branch|head_repository|secrets\./);
  for (const s of job.steps) {
    assert.match(s.uses ?? 'run-step', /^(run-step|actions\/(checkout|setup-node|download-artifact)@v\d+)$/, 'only first-party actions, pinned to a major');
    if (s.run) assert.doesNotMatch(s.run, /\$\{\{/);
  }
  const checkout = job.steps.filter((s) => s.uses?.startsWith('actions/checkout'));
  assert.equal(checkout.length, 1);
  assert.deepEqual(checkout[0].with, { 'persist-credentials': false }, 'no ref, no repository, no token');
  assert.equal(job.steps.some((s) => /npm (ci|install)|lake |curl /.test(s.run ?? '')), false, 'installs and runs nothing but the script');
});

test('the run step passes only flags the script parses, and its env values reach it through env', () => {
  // Catches a renamed CLI flag or env var: the comment step would then fail on every run.
  const step = job.steps.find((s) => s.run?.includes('bounty-comment.mjs'));
  assert.ok(existsSync(join(ROOT, 'scripts', 'bounty-comment.mjs')));
  const declared = [...SCRIPT.match(/parseArgs\([\s\S]*?options: \{([\s\S]*?)\} \}\)/)[1].matchAll(/'?([\w-]+)'?: \{ type/g)].map((m) => m[1]);
  const used = [...step.run.matchAll(/--([\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual(used.sort(), ['repo', 'run-id', 'sha']);
  for (const f of used) assert.ok(declared.includes(f), `--${f} is parsed by the script`);
  for (const v of step.run.match(/"\$([A-Z_]+)"/g).map((x) => x.slice(2, -1))) assert.ok(['GITHUB_REPOSITORY', 'RUN_ID', 'HEAD_SHA', 'RUNNER_TEMP'].includes(v) || v in step.env, v);
  assert.deepEqual(Object.keys(step.env).sort(), ['GH_TOKEN', 'HEAD_SHA', 'RUN_ID']);
});

test('joins: the verdict artifact, workflow path, job and check-run names the script reads exist in the workflows that make them', () => {
  // Catches a rename on either side: artifact name or file, the Verify bounty path, or the gate / audit / target job ids.
  // F5: the workflow downloads nothing; the script fetches the artifact itself, bounded, after the run and PR checks.
  assert.equal(job.steps.some((s) => s.uses?.startsWith('actions/download-artifact')), false, 'no unbounded download before authorization');
  assert.match(SCRIPT, /name=bounty-verdict/);
  assert.match(SCRIPT, /'verdict\.json'/);
  const main = SCRIPT.slice(SCRIPT.indexOf('async function main'));
  const firstArtifact = main.search(/readVerdict\(/);
  assert.ok(firstArtifact > main.search(/bountyOf\(repo, pr\)/) && firstArtifact > main.search(/run\.path !== /), 'the artifact is read only after the run and PR checks');
  const up = VERIFY.jobs.audit.steps.find((s) => s.uses?.startsWith('actions/upload-artifact') && s.with.name === 'bounty-verdict');
  assert.ok(up, 'verify-bounty.yml audit job uploads bounty-verdict');
  assert.match(up.with.path, /\/verdict\.json$/, 'the file the script reads is the one uploaded');
  assert.equal(up.if, 'always()', 'a failed audit still uploads its verdict');

  const path = SCRIPT.match(/run\.path !== '([^']+)'/)[1];
  assert.equal(path, '.github/workflows/verify-bounty.yml');
  assert.ok(existsSync(join(ROOT, path)));
  assert.ok(Object.hasOwn(GATE.jobs, SCRIPT.match(/latest\(sha, '(\w+)'\)/)[1]), "the script's gate check-run is a job of verify-bounty-gate.yml");
  for (const name of SCRIPT.matchAll(/conclusion\('(\w+)'\)/g)) assert.ok(Object.hasOwn(VERIFY.jobs, name[1]), `job ${name[1]} exists in verify-bounty.yml`);
  assert.ok(Object.hasOwn(VERIFY.jobs, 'audit'));
  // The comment job fires on the run the script then insists is that same workflow.
  assert.equal(VERIFY.on.pull_request.paths[0], 'bounties/**');
});
