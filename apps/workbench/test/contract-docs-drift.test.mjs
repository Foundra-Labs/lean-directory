// Contract: README and SECURITY.md claims against the code that makes them true. Offline: upstream fetch is stubbed.
// The test-count rows spawn `node --test`, so they run only with LEANSVM_DOC_COUNTS=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import worker from '../src/worker.mjs';
import { REGISTRY } from '../../../registry/index.mjs';
import { TOOLS } from '../../../packages/mcp/src/tools.mjs';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const README = read('README.md');
const SECURITY = read('SECURITY.md');
const WORKER = read('apps/workbench/src/worker.mjs');
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ROWS = [...README.matchAll(/^\| `(GET|POST) (\/[^`\s?]*)[^`]*` \|/gm)].map((m) => ({ method: m[1], path: m[2] }));

test('every endpoint in the README table is routed by the Worker (not a 404), using a sample for each :param', async () => {
  // Catches: a route removed or renamed while the README still lists it.
  assert.ok(ROWS.length >= 20, `parsed ${ROWS.length} rows`);
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('x', { status: 503 });
  const log = console.log; console.log = () => {}; console.error = () => {};
  try {
    for (const { method, path } of ROWS) {
      const p = path.replace(':slug', 'vault-specs').replace(':programId', TOKEN).replace(':address', TOKEN).replace(':id', 'b-001').replace(/\/badge\.svg$/, '/badge.svg');
      const res = await worker.fetch(new Request(`https://lean.directory${p}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined }), {});
      assert.notEqual(res.status, 404, `${method} ${path} -> 404`);
    }
  } finally { globalThis.fetch = real; console.log = log; }
});

test('every literal /v1 and /api route in worker.mjs is documented in the README', () => {
  // Catches: a new public route added without a README row (the drift 0fdb95b fixed for fund, bounties, beta/apply and proof).
  const literals = [...WORKER.matchAll(/path === '(\/(?:v1|api)\/[a-z/-]+)'/g)].map((m) => m[1]);
  assert.ok(literals.length >= 10);
  const aliases = new Set(['/v1/index']);
  for (const l of new Set(literals)) if (!aliases.has(l)) assert.ok(README.includes(l), `${l} is not in the README`);
});

test('README counts match the registry and the MCP tool list', () => {
  // Catches: the stats prose going stale after a registry rebuild or an MCP tool added or removed.
  const words = { Eleven: 11, Twelve: 12, Ten: 10, Thirteen: 13 };
  assert.equal(words[README.match(/\| (\w+) tools: the registry/)[1]], TOOLS.length, 'MCP tool count');
  const s = REGISTRY.stats;
  assert.match(README, new RegExp(`for the eight libraries: ${s.totalLeanFiles} files, ${s.totalTheorems} theorems`));
  assert.equal(s.coreTools, 8);
  assert.match(README, new RegExp(`There are ${s.attestedPrograms} CI-attested programs today`));
  const programs = JSON.parse(read('registry/deployed-programs.json')).programs.length;
  assert.match(README, new RegExp(`it shows the ${programs} programs in \`registry/deployed-programs.json\``));
  assert.match(README, /Eight core libraries live in this repository/);
});

test('SECURITY.md names the fund wallet the registry records, and the files it points at exist', () => {
  // Catches: a wallet rotated in registry/fund.json while SECURITY.md still tells reporters the old address.
  const wallet = JSON.parse(read('registry/fund.json')).wallet;
  assert.ok(SECURITY.includes(`\`${wallet}\``), 'wallet address in SECURITY.md');
  for (const rel of ['docs/bounties/PAYOUTS.md', 'registry/fund-policy.md', 'packages/x402-payout']) assert.ok(existsSync(join(ROOT, rel)), rel);
  assert.match(SECURITY, /one mainnet payment: the 12 Dec 2026 self-test `b-rehearsal`/);
});

test('every case study under studies/ is listed in studies.json, linked from /studies/ and has its page', () => {
  // Catches: a study added under studies/ but missing from the public list (the SPL Stake Pool gap fixed in 04a0f92).
  const listed = JSON.parse(read('apps/workbench/public/studies/studies.json'));
  const index = read('apps/workbench/public/studies/index.html');
  const slugs = readdirSync(join(ROOT, 'studies'), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(ROOT, 'studies', d.name, 'study.json'))).map((d) => d.name);
  assert.ok(slugs.length >= 4);
  assert.deepEqual(listed.map((x) => x.slug).sort(), [...slugs].sort());
  for (const slug of slugs) {
    const page = new URL(listed.find((x) => x.slug === slug).page ?? `https://lean.directory/studies/${slug}/`).pathname;
    assert.ok(index.includes(`href="${page}"`), `${slug} linked from the index`);
    assert.ok(existsSync(join(ROOT, 'apps/workbench/public', page, 'index.html')), `${slug} page file`);
  }
  assert.match(index, new RegExp(`${slugs.length} studies`));
});

const counted = (process.env.LEANSVM_DOC_COUNTS ? test : test.skip);
const run = (d) => {
  const files = readdirSync(join(ROOT, d)).filter((f) => f.endsWith('.test.mjs')).map((f) => join(ROOT, d, f));
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  return Number(r.stdout.match(/^# pass (\d+)/m)[1]);
};
const rowCount = (name) => {
  const row = README.split('\n').find((l) => l.startsWith(`| [\`${name}\`]`));
  return Number(row.split('|')[4]);
};
// Catches: "from an actual run" counts in the README going stale after tests are added.
counted('README test count for @leansvm/mcp equals a run (passing tests)', () => assert.equal(run('packages/mcp/test'), rowCount('@leansvm/mcp')));
counted('README test count for lean-solana equals a run (passing tests)', () => assert.equal(run('packages/cli/test'), rowCount('lean-solana')));
