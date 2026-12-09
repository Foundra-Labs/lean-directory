import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGitHubRepository, readGitHubToolchain } from '../src/github-toolchain.mjs';

const repository = 'leanprover-community/mathlib4';
const commit = '0123456789abcdef0123456789abcdef01234567';
const checkedAt = '2026-12-08T00:00:00.000Z';
const now = () => Date.parse(checkedAt);

test('normalizes GitHub coordinates and canonical repository URLs only', () => {
  assert.equal(parseGitHubRepository('LeanProver-Community/Mathlib4'), repository);
  assert.equal(parseGitHubRepository('https://github.com/LeanProver-Community/Mathlib4/'), repository);
  assert.equal(parseGitHubRepository('owner/.github'), 'owner/.github');

  for (const input of [
    '', null, 'owner//repo', 'owner/..', 'owner/repo\n', 'owner\n/repo', '-owner/repo', 'owner/repo/subdir',
    'owner/%2e%2e', 'owner/foo%2fbar', 'https://github.com.evil.example/owner/repo',
    'https://user@github.com/owner/repo', 'https://github.com:443/owner/repo', 'http://github.com/owner/repo',
    'https://github.com/owner/repo?ref=main', 'https://github.com/owner/repo#main',
  ]) {
    assert.equal(parseGitHubRepository(input), null, String(input));
  }
});

test('reads the public repository HEAD then the toolchain at that exact commit', async () => {
  const calls = [];
  const result = await readGitHubToolchain({
    repository,
    now,
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return new Response(calls.length === 1 ? commit.toUpperCase() : 'leanprover/lean4:v4.36.0-rc1\r\n');
    },
  });

  assert.deepEqual(calls.map(({ url, opts }) => [url, opts.headers.accept]), [
    [`https://api.github.com/repos/${repository}/commits/HEAD`, 'application/vnd.github.sha'],
    [`https://api.github.com/repos/${repository}/contents/lean-toolchain?ref=${commit}`, 'application/vnd.github.raw+json'],
  ]);
  for (const { opts } of calls) {
    assert.equal(opts.redirect, 'error');
    assert.equal(new Headers(opts.headers).has('authorization'), false);
    assert.equal(opts.signal, calls[0].opts.signal);
    assert.ok(opts.signal instanceof AbortSignal);
  }
  assert.deepEqual(result, {
    status: 'declared', repository, commit, toolchain: 'leanprover/lean4:v4.36.0-rc1',
    sourceUrl: `https://github.com/${repository}/blob/${commit}/lean-toolchain`, checkedAt,
  });
});

test('resolves and links the full SHA-256 commit returned for a GitHub repository', async () => {
  const sha256 = 'd'.repeat(64);
  const result = await readGitHubToolchain({
    repository,
    now,
    fetchImpl: async (url) => {
      if (url.endsWith('/commits/HEAD')) return new Response(`${sha256.toUpperCase()}\r\n`);
      assert.equal(new URL(url).searchParams.get('ref'), sha256);
      return new Response('leanprover/lean4:v4.36.0\n');
    },
  });
  assert.equal(result.status, 'declared');
  assert.equal(result.commit, sha256);
  assert.equal(result.sourceUrl, `https://github.com/${repository}/blob/${sha256}/lean-toolchain`);
});

test('distinguishes a missing public repo, missing file, invalid declaration, and GitHub failures', async () => {
  async function lookup(head, body) {
    const responses = [head, body];
    return readGitHubToolchain({ repository, now, fetchImpl: async () => responses.shift() });
  }

  for (const status of [404, 409]) {
    const missingRepo = await lookup(new Response(null, { status }));
    assert.equal(missingRepo.status, 'not_found');
    assert.equal(missingRepo.commit, null);
  }

  const missingFile = await lookup(new Response(commit), new Response(null, { status: 404 }));
  assert.equal(missingFile.status, 'missing');
  assert.equal(missingFile.commit, commit);
  assert.equal(missingFile.sourceUrl, null);

  for (const declaration of ['a/b:v4.36.0\na/b:nightly', '<script>', '', 'x'.repeat(513), Uint8Array.of(255)]) {
    const invalid = await lookup(new Response(commit), new Response(declaration));
    assert.equal(invalid.status, 'invalid');
    assert.equal(invalid.toolchain, null);
  }
  assert.equal((await lookup(new Response(commit), new Response(null, { status: 413 }))).status, 'invalid');

  for (const status of [301, 403, 429, 503]) {
    const unavailable = await lookup(new Response(null, { status }));
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(unavailable.commit, null);
    assert.equal(unavailable.sourceUrl, null);
  }
  assert.equal((await lookup(new Response('wrong'), new Response('stable'))).status, 'unavailable');
  assert.equal((await lookup(new Response(commit), new Response(null, { status: 429 }))).status, 'unavailable');
});
