// Regression for REVIEW-gpt-6-astra finding 1: a cached published-build Yes must not certify a hash it never compared.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import {
  readProgram, renderProgramsPage, DEPLOYED,
} from '../src/programs-page.mjs';
import { publishedBuild } from '../../../registry/verify.mjs';
import {
  fakeChain, upgradeable, TOURNAMENT, TOURNAMENT_PD,
} from './fake-chain.mjs';

it('does not attach a cached Yes to a replacement published hash', async () => {
  const p = DEPLOYED.programs.find(p => p.id === TOURNAMENT);
  const facts = await readProgram(p, {
    fetchImpl: fakeChain({
      accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD),
    }).fetchImpl,
  });
  assert.equal(facts.published.match, true);
  const cached = Response.json(DEPLOYED.programs.map(p =>
    p.id === TOURNAMENT ? facts : { ...p.snapshot, live: true }
  ));
  const record = publishedBuild(TOURNAMENT, 'mainnet-beta');
  const original = record.sha256;
  record.sha256 = '0'.repeat(64); // A new registry revision; no disk change.
  try {
    const html = await (await renderProgramsPage({}, {
      cache: { match: async () => cached.clone() },
      fetchImpl: async () => { throw new Error('unexpected fetch'); },
    })).text();
    const section = html.split(
      '<section class="sec" aria-labelledby="' + TOURNAMENT + '-h">'
    )[1].split('</section>')[0];
    const row = section.split('<li class="tp-row">')
      .find(row => row.includes('Does it match the published'));
    assert.ok(
      !row || !row.includes('<strong>Yes.</strong>') ||
        !row.includes(record.sha256),
      'cached verdict must not certify a hash that was never compared'
    );
  } finally {
    record.sha256 = original;
  }
});
