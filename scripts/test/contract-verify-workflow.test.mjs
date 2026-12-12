// Contract: verify.yml's registry-index step skips check:registry only on a listing-only pull request
// (registry/CONTRIBUTING-TOOL.md tells listing PRs not to commit registry/index.*) and runs it on push to main.
// The step's own run script is executed under bash -eo pipefail (as Actions runs it) with git and npm stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WF = readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'verify.yml'), 'utf8').replace(/\r\n/g, '\n');
const NAME = 'Check the committed registry index matches a fresh kernel-audited build';

/** The step's block (from its `- name:` to the next step) and its `run: |` script, de-indented. */
function step(name) {
  const lines = WF.split('\n');
  const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(i >= 0, `step "${name}" exists`);
  const indent = lines[i].indexOf('-');
  let j = i + 1;
  while (j < lines.length && !(lines[j].indexOf('- name:') === indent)) j++;
  const block = lines.slice(i, j);
  const r = block.findIndex((l) => /^\s+run: \|$/.test(l));
  const runIndent = block[r].search(/\S/) + 2;
  const run = block.slice(r + 1).filter((l) => l.trim() === '' || l.search(/\S/) >= runIndent).map((l) => l.slice(runIndent)).join('\n');
  return { block: block.join('\n'), run };
}

const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

/** Runs the step with stubbed git (prints FILES, or fails when GIT_FAIL) and npm (records the call). */
function exec(event, files, { gitFail = false } = {}) {
  const stubs = `git() { [ -n "$GIT_FAIL" ] && return 128; printf '%s' "$FILES"; }\nnpm() { echo "NPM $*"; return 0; }\n`;
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stubs + step(NAME).run], {
    encoding: 'utf8', env: { ...process.env, EVENT: event, BASE: 'base', FILES: files, GIT_FAIL: gitFail ? '1' : '' },
  });
}

test('verify.yml runs on push to main and pull requests; the index step has no if: and gets EVENT and BASE', () => {
  assert.match(WF, /^on:\n  push:\n    branches: \[main\]\n  pull_request:/m);
  const { block, run } = step(NAME);
  assert.doesNotMatch(block, /^\s+if:/m, 'a step-level if: could skip the check on push');
  assert.match(block, /EVENT: \$\{\{ github\.event_name \}\}/);
  assert.match(block, /BASE: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.before \}\}/);
  assert.match(run, /npm run check:registry/);
});

test('check:registry is skipped only for a pull request touching nothing but ecosystem.json and deployed-programs.json', { skip: !hasBash && 'bash not found' }, () => {
  const ran = (r) => { assert.equal(r.status, 0, r.stderr); return /NPM run check:registry/.test(r.stdout); };
  assert.equal(ran(exec('pull_request', 'registry/ecosystem.json\n')), false);
  assert.equal(ran(exec('pull_request', 'registry/deployed-programs.json\n')), false);
  assert.equal(ran(exec('pull_request', 'registry/ecosystem.json\nregistry/deployed-programs.json\n')), false);
  assert.equal(ran(exec('pull_request', 'registry/ecosystem.json\nregistry/index.json\n')), true);
  assert.equal(ran(exec('pull_request', 'registry/ecosystem.json\nscripts/build-registry.mjs\n')), true);
  assert.equal(ran(exec('pull_request', 'xregistry/ecosystem.json\n')), true);
  assert.equal(ran(exec('pull_request', '')), true, 'an empty diff still runs the check');
  assert.equal(ran(exec('push', 'registry/ecosystem.json\n')), true, 'push to main always runs it');
  assert.notEqual(exec('pull_request', 'registry/ecosystem.json\n', { gitFail: true }).status, 0, 'a failed diff fails the step');
});
