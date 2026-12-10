// Regression for REVIEW-gpt-6.1-sol finding 1: /programs reads mainnet even when the Worker's RPC serves devnet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderProgramsPage } from '../src/programs-page.mjs';
import {
  fakeChain, upgradeable, TOURNAMENT, TOURNAMENT_PD, TOURNAMENT_ELF,
} from './fake-chain.mjs';

test('published mainnet verdict must not be based on configured devnet bytes', async () => {
  const devnetRpc = 'https://devnet.fixture.invalid/';
  const devnet = fakeChain({
    accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD),
  });
  const changed = Uint8Array.from(TOURNAMENT_ELF);
  changed[100] ^= 1;
  const mainnet = fakeChain({
    accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { elf: changed }),
  });
  const fetchImpl = (url, init) => String(url) === devnetRpc
    ? devnet.fetchImpl(url, init)
    : mainnet.fetchImpl(url, init);
  const html = await (await renderProgramsPage(
    { SOLANA_CLUSTER: 'devnet', SOLANA_RPC_URL: devnetRpc },
    { fetchImpl, cache: null },
  )).text();
  const saysPublishedYes = /Does it match the published lean-svm build --certify \(lean-svm dd12ad9\)\?<\/span><span class="tp-v"><strong>Yes\.<\/strong>/.test(html);
  assert.equal(saysPublishedYes, false,
    'devnet bytes must not produce a mainnet published-build Yes');
  assert.equal(devnet.calls.filter(url => url === devnetRpc).length, 0);
  assert.ok(mainnet.calls.includes('https://api.mainnet-beta.solana.com'));
});
