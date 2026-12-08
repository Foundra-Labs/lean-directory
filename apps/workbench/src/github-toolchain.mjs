import { readBodyLimited } from './body-limit.mjs';

const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_TOOLCHAIN_BYTES = 512;

const OWNER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;
const REPO = /^[a-z0-9_.-]{1,100}$/i;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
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
  const read = (url, accept) => fetchImpl(url, {
    headers: {
      accept,
      'user-agent': 'Lean-Directory',
      'x-github-api-version': API_VERSION,
    },
    redirect: 'error',
    signal,
  });

  try {
    const head = await read(`${base}/commits/HEAD`, 'application/vnd.github.sha');
    if (head.status === 404 || head.status === 409) return outcome('not_found');
    if (head.status !== 200) return outcome('unavailable');

    const sha = await readSmallText(head, 64);
    if (!sha || !COMMIT_SHA.test(sha)) return outcome('unavailable');
    commit = sha.toLowerCase();

    const file = await read(`${base}/contents/lean-toolchain?ref=${commit}`, 'application/vnd.github.raw+json');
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
