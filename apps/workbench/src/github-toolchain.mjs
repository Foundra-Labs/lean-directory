import { readBodyLimited } from './body-limit.mjs';

export const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_COMMIT_RESPONSE_BYTES = 64 + 2; // SHA-256 ID plus an optional line ending.
const MAX_TOOLCHAIN_BYTES = 512;

const OWNER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;
const REPO = /^[a-z0-9_.-]{1,100}$/i;
export const GITHUB_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ELAN_TOOLCHAIN = /^(?:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*:)?[a-z0-9][a-z0-9._+-]*$/i;

export function parseGitHubRepository(input) {
  if (typeof input !== 'string' || input.length > 160 || input !== input.trim()) return null;

  const coordinate = input.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '');
  const parts = coordinate.split('/');
  if (parts.length !== 2) return null;

  const [owner, repo] = parts;
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null;
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

async function readSmallText(response, maxBytes) {
  const read = await readBodyLimited(response, maxBytes);
  if (!read.ok) return null;

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(read.bytes).trim();
  } catch {
    return null;
  }
}

export function fetchGitHub(url, { accept, fetchImpl, signal }) {
  const target = new URL(url);
  if (target.origin !== GITHUB_API || target.username || target.password) throw new Error('Invalid GitHub API URL');
  return fetchImpl(target.href, {
    headers: {
      accept,
      'user-agent': 'Lean-Directory',
      'x-github-api-version': API_VERSION,
    },
    redirect: 'error',
    signal,
  });
}

export async function readGitHubCommit(repository, ref, { fetchImpl, signal }) {
  try {
    const response = await fetchGitHub(`${GITHUB_API}/repos/${repository}/commits/${ref}`, {
      accept: 'application/vnd.github.sha', fetchImpl, signal,
    });
    if (response.status === 404 || response.status === 409) return { status: 'not_found', sha: null };
    if (response.status === 200) {
      const sha = await readSmallText(response, MAX_COMMIT_RESPONSE_BYTES);
      if (sha && GITHUB_SHA.test(sha)) return { status: 'found', sha: sha.toLowerCase() };
    }
  } catch { /* GitHub response or connection unavailable */ }
  return { status: 'unavailable', sha: null };
}

/** Read a public repository's root lean-toolchain at its default branch's current commit. */
export async function readGitHubToolchain({ repository, fetchImpl = globalThis.fetch, now = Date.now }) {
  const canonical = parseGitHubRepository(repository);
  let commit = null;
  let sourceUrl = null;
  const outcome = (status, toolchain = null) => ({
    status,
    repository: canonical,
    commit,
    toolchain,
    sourceUrl,
    checkedAt: new Date(now()).toISOString(),
  });
  if (!canonical) return outcome('not_found');

  const base = `${GITHUB_API}/repos/${canonical}`;
  const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);

  try {
    const head = await readGitHubCommit(canonical, 'HEAD', { fetchImpl, signal });
    if (head.status !== 'found') return outcome(head.status);
    commit = head.sha;

    const file = await fetchGitHub(`${base}/contents/lean-toolchain?ref=${commit}`, {
      accept: 'application/vnd.github.raw+json', fetchImpl, signal,
    });
    if (file.status === 404) return outcome('missing');
    if (file.status !== 200 && file.status !== 413) return outcome('unavailable');

    sourceUrl = `https://github.com/${canonical}/blob/${commit}/lean-toolchain`;
    if (file.status === 413) return outcome('invalid');
    const toolchain = await readSmallText(file, MAX_TOOLCHAIN_BYTES);
    return toolchain && ELAN_TOOLCHAIN.test(toolchain) ? outcome('declared', toolchain) : outcome('invalid');
  } catch {
    return outcome('unavailable');
  }
}
