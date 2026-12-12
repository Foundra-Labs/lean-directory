// Following the published bounty guidance must give a Proof.lean the checker accepts (issue #47: the brief said to add
// `#print axioms` to Proof.lean, and the forbidden stage rejects every #print).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOUNTIES, LOOP, bountyBrief, published } from '../../registry/bounties.mjs';
import { renderBountyPage } from '../../apps/workbench/src/fund-page.mjs';
import { scanForbidden } from '../check-bounty.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const PUB = BOUNTIES.bounties.filter(published);

/** Every guidance text a solver or agent reads: [name, text]. */
async function guidance() {
  return [
    ...await Promise.all(PUB.map(async (b) => [`brief ${b.id}`, await bountyBrief(b)])),
    ...await Promise.all(PUB.map(async (b) => [`page ${b.id}`, await (await renderBountyPage(b.id)).text()])),
    ['LOOP', LOOP.join('\n')],
    ['llms.txt', read('apps/workbench/public/llms.txt')],
    ['docs/bounties/README.md', read('docs/bounties/README.md')],
    ['docs/bounties/AGENTS.md', read('docs/bounties/AGENTS.md')],
  ];
}

// Lines that name a command the checker forbids: scanForbidden on the backticked snippet alone.
const forbiddenMentions = (t) => t.split('\n').filter((line) =>
  [...line.matchAll(/`([^`\n]*#[A-Za-z_][^`\n]*)`|<code>([^<]*#[A-Za-z_][^<]*)<\/code>/g)]
    .some((m) => scanForbidden(m[1] ?? m[2]).some((p) => p.construct.startsWith('the #'))));

test('the Proof.lean each brief hands out passes the forbidden scan once sorry is replaced', async () => {
  assert.ok(PUB.length >= 5);
  for (const b of PUB) {
    const brief = await bountyBrief(b);
    const lean = brief.match(/Save as `Proof\.lean`[^\n]*\n```lean\n([\s\S]*?)```/)?.[1];
    assert.ok(lean, `${b.id}: the brief has a Proof.lean template`);
    assert.deepEqual(scanForbidden(lean).filter((p) => p.construct !== 'sorry'), [], `${b.id}: template trips the checker`);
  }
});

test('no guidance writes a forbidden command into Proof.lean; every mention points to a scratch copy', async () => {
  for (const [name, t] of await guidance()) {
    assert.doesNotMatch(t, /(?:^|\s)>>?\s*Proof\.lean/m, `${name}: a shell step writes into Proof.lean`);
    for (const line of forbiddenMentions(t)) {
      assert.match(line, /Axioms\.lean|scratch copy/, `${name}: names a forbidden command without the scratch copy: ${line}`);
      assert.match(line, /rejects/, `${name}: names a forbidden command without saying the check rejects it: ${line}`);
    }
  }
});

test('the scratch-copy steps are what the checker expects: #print stays rejected, Proof.lean stays clean', async () => {
  assert.notDeepEqual(scanForbidden('theorem t : True := trivial\n#print axioms t\n'), []);
  const brief = await bountyBrief(PUB[0]);
  const sh = brief.match(/By hand:\n```sh\n([\s\S]*?)```/)?.[1] ?? '';
  assert.match(sh, /^cp Proof\.lean Axioms\.lean && echo '#print axioms \S+' >> Axioms\.lean$/m);
  assert.match(sh, /^lake env lean Axioms\.lean$/m);
});
