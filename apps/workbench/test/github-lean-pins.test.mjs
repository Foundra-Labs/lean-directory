import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compareGitHubLeanPins, parseGitHubCommit } from '../src/github-lean-pins.mjs';

const repository = 'foundra-labs/receipt_anchor';
const tested = 'a'.repeat(40);
const candidate = 'b'.repeat(40);
const toolchain = 'leanprover/lean4:v4.36.0\n';
const manifest = '{\n  "packages": []\n}\n';

function github({ files = {}, commits = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const { pathname, searchParams } = new URL(url);
    const name = pathname.split('/').at(-1);
    if (pathname.includes('/commits/')) {
      const data = commits[name] ?? name;
      return typeof data === 'number' ? new Response(null, { status: data }) : new Response(data);
    }
    const sha = searchParams.get('ref');
    const entry = files[sha]?.[name];
    if (entry === undefined) return new Response(null, { status: 404 });
    if (typeof entry === 'number') return new Response(null, { status: entry });
    if (typeof entry === 'object') return Response.json(entry);
    const bytes = Buffer.from(entry);
    return Response.json({ type: 'file', path: name, encoding: 'base64', content: bytes.toString('base64') + '\n', size: bytes.length });
  };
  return { fetchImpl, calls };
}

function pinFiles(toolchainText = toolchain, manifestText = manifest) {
  return { 'lean-toolchain': toolchainText, 'lake-manifest.json': manifestText };
}

test('requires full GitHub commit SHAs and never fetches for malformed input', async () => {
  assert.equal(parseGitHubCommit(tested.toUpperCase()), tested);
  const { fetchImpl, calls } = github();

  for (const invalid of ['main', 'deadbeef', 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), 'x'.repeat(40), `${tested}/`, `${tested}\n`, null]) {
    assert.equal(parseGitHubCommit(invalid), null);
    const result = await compareGitHubLeanPins({ repository, tested: invalid, candidate, fetchImpl });
    assert.equal(result.status, 'indeterminate');
    assert.deepEqual(result.files, []);
  }
  assert.equal(calls.length, 0);
});

test('compares files at two full SHA-256 commits while preserving their source links', async () => {
  const testedSha = 'a'.repeat(64);
  const candidateSha = 'b'.repeat(64);
  const { fetchImpl } = github({ files: { [testedSha]: pinFiles(), [candidateSha]: pinFiles() } });
  const result = await compareGitHubLeanPins({ repository, tested: testedSha.toUpperCase(), candidate: candidateSha, fetchImpl });
  assert.equal(result.status, 'same');
  assert.equal(result.tested, testedSha);
  assert.equal(result.candidate, candidateSha);
  for (const file of result.files) {
    assert.equal(file.tested.sourceUrl, `https://github.com/${repository}/blob/${testedSha}/${file.path}`);
    assert.equal(file.candidate.sourceUrl, `https://github.com/${repository}/blob/${candidateSha}/${file.path}`);
  }
});

test('verified matching blobs return exact provenance without returning file contents', async () => {
  const { fetchImpl, calls } = github({ files: { [tested]: pinFiles(), [candidate]: pinFiles() } });
  const result = await compareGitHubLeanPins({ repository, tested, candidate, fetchImpl });

  const prefix = `https://api.github.com/repos/${repository}`;
  assert.deepEqual(calls.slice(0, 2).map(({ url }) => url), [`${prefix}/commits/${tested}`, `${prefix}/commits/${candidate}`]);
  assert.deepEqual(calls.slice(2).map(({ url }) => url).sort(), [
    `${prefix}/contents/lean-toolchain?ref=${tested}`, `${prefix}/contents/lean-toolchain?ref=${candidate}`,
    `${prefix}/contents/lake-manifest.json?ref=${tested}`, `${prefix}/contents/lake-manifest.json?ref=${candidate}`,
  ].sort());
  for (const { options } of calls) {
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).has('authorization'), false);
    assert.equal(options.signal, calls[0].options.signal);
  }
  assert.deepEqual(result, {
    status: 'same', repository, tested, candidate,
    files: Object.entries(pinFiles()).map(([path, contents]) => ({
      path,
      status: 'same',
      ...Object.fromEntries(Object.entries({ tested, candidate }).map(([side, sha]) => [side, {
        status: 'present',
        sha256: createHash('sha256').update(contents).digest('hex'),
        sourceUrl: `https://github.com/${repository}/blob/${sha}/${path}`,
      }])),
    })),
  });
});

test('reports known byte and presence differences even when other evidence is unavailable', async () => {
  const differentBytes = github({ files: {
    [tested]: pinFiles(toolchain, 502), [candidate]: pinFiles(toolchain.replace('\n', '\r\n'), 429),
  } });
  const first = await compareGitHubLeanPins({ repository, tested, candidate, fetchImpl: differentBytes.fetchImpl });
  assert.equal(first.status, 'different');
  assert.deepEqual(first.files.map(({ status }) => status), ['different', 'indeterminate']);
  assert.notEqual(first.files[0].tested.sha256, first.files[0].candidate.sha256);

  const missingLock = github({ files: { [tested]: pinFiles(), [candidate]: { 'lean-toolchain': toolchain } } });
  const second = await compareGitHubLeanPins({ repository, tested, candidate, fetchImpl: missingLock.fetchImpl });
  assert.equal(second.status, 'different');
  assert.deepEqual(second.files.map(({ status }) => status), ['same', 'different']);
  assert.deepEqual(second.files[1].candidate, { status: 'missing', sha256: null, sourceUrl: null });
});

test('both missing or an invalid object leave the comparison indeterminate', async () => {
  const onlyManifest = { 'lake-manifest.json': manifest };
  const missingToolchains = github({ files: { [tested]: onlyManifest, [candidate]: onlyManifest } });
  const missingResult = await compareGitHubLeanPins({ repository, tested, candidate, fetchImpl: missingToolchains.fetchImpl });
  assert.equal(missingResult.status, 'indeterminate');
  assert.deepEqual(missingResult.files.map(({ status }) => status), ['indeterminate', 'same']);

  for (const invalid of [
    undefined,
    413,
    { type: 'dir', path: 'lake-manifest.json' },
    { type: 'file', path: 'other.json', encoding: 'base64', content: 'YQ==', size: 1 },
    { type: 'file', path: 'lake-manifest.json', encoding: 'base64', content: '!', size: 1 },
    { type: 'file', path: 'lake-manifest.json', encoding: 'base64', content: 'YQ==', size: 2 },
    { type: 'file', path: 'lake-manifest.json', encoding: 'base64', content: 'YQ==', size: 128 * 1024 + 1 },
  ]) {
    const side = { 'lean-toolchain': toolchain, 'lake-manifest.json': invalid };
    const { calls, fetchImpl } = github({ files: { [tested]: side } });
    const result = await compareGitHubLeanPins({ repository, tested, candidate: tested, fetchImpl });
    assert.equal(result.status, 'indeterminate');
    assert.deepEqual(result.files.map(({ status }) => status), ['same', 'indeterminate']);
    assert.equal(calls.length, 3);
  }
});

test('does not read pin files until both exact commits are verified', async () => {
  for (const [response, expected] of [[404, 'not_found'], [409, 'not_found'], [503, 'indeterminate'], [tested, 'indeterminate']]) {
    const { fetchImpl, calls } = github({ commits: { [candidate]: response } });
    const result = await compareGitHubLeanPins({ repository, tested, candidate, fetchImpl });
    assert.equal(result.status, expected);
    assert.deepEqual(result.files, []);
    assert.equal(calls.length, 2);
  }
});
