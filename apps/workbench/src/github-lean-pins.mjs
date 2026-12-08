import { readBodyLimited } from './body-limit.mjs';
import { fetchGitHub, GITHUB_API, GITHUB_SHA, parseGitHubRepository, readGitHubCommit } from './github-toolchain.mjs';

const LOOKUP_TIMEOUT_MS = 6_000;
const PIN_FILES = [
  { path: 'lean-toolchain', maxBytes: 512 },
  { path: 'lake-manifest.json', maxBytes: 128 * 1024 },
];

export function parseGitHubCommit(input) {
  return typeof input === 'string' && GITHUB_SHA.test(input) ? input.toLowerCase() : null;
}

async function readGitHubPin(repository, commit, { path, maxBytes }, { fetchImpl, signal }) {
  const unknown = (status) => ({ status, bytes: null, sha256: null, sourceUrl: null });
  const url = `${GITHUB_API}/repos/${repository}/contents/${path}?ref=${commit}`;

  try {
    const response = await fetchGitHub(url, { accept: 'application/vnd.github.object+json', fetchImpl, signal });
    if (response.status === 404) return unknown('missing');
    if (response.status !== 200) return unknown('unavailable');

    // Base64 plus JSON framing and GitHub's wrapped base64 lines.
    const body = await readBodyLimited(response, Math.ceil(maxBytes / 3) * 4 + 16 * 1024);
    if (!body.ok) return unknown('unavailable');

    const file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.bytes));
    if (file?.type !== 'file' || file.path !== path || file.encoding !== 'base64' ||
        typeof file.content !== 'string' || !Number.isInteger(file.size) || file.size < 0 || file.size > maxBytes) {
      return unknown('unavailable');
    }

    const binary = atob(file.content);
    if (binary.length !== file.size) return unknown('unavailable');
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const sourceUrl = `https://github.com/${repository}/blob/${commit}/${path}`;
    return { status: 'present', bytes, sha256, sourceUrl };
  } catch {
    return unknown('unavailable');
  }
}

function compareFile(tested, candidate) {
  if (tested.status === 'unavailable' || candidate.status === 'unavailable') return 'indeterminate';
  if (tested.status !== candidate.status) return 'different';
  if (tested.status === 'missing') return 'indeterminate';

  const equal = tested.bytes.length === candidate.bytes.length &&
    tested.bytes.every((byte, index) => byte === candidate.bytes[index]);
  return equal ? 'same' : 'different';
}

/** Compare only the specified root files that GitHub returns for two public commit SHAs. */
export async function compareGitHubLeanPins({ repository, tested, candidate, fetchImpl = globalThis.fetch }) {
  const canonical = parseGitHubRepository(repository);
  const testedSha = parseGitHubCommit(tested);
  const candidateSha = parseGitHubCommit(candidate);
  const result = (status, files = []) => ({ status, repository: canonical, tested: testedSha, candidate: candidateSha, files });
  if (!canonical || !testedSha || !candidateSha) return result('indeterminate');

  const sameCommit = testedSha === candidateSha;
  const options = { fetchImpl, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) };
  const testedCommit = readGitHubCommit(canonical, testedSha, options);
  const candidateCommit = sameCommit ? testedCommit : readGitHubCommit(canonical, candidateSha, options);
  const verified = await Promise.all([testedCommit, candidateCommit]);
  const refs = [testedSha, candidateSha];
  if (verified.some(({ status, sha }, index) => status === 'unavailable' || (status === 'found' && sha !== refs[index]))) {
    return result('indeterminate');
  }
  if (verified.some(({ status }) => status !== 'found')) return result('not_found');

  const files = await Promise.all(PIN_FILES.map(async (file) => {
    const testedFile = readGitHubPin(canonical, testedSha, file, options);
    const candidateFile = sameCommit ? testedFile : readGitHubPin(canonical, candidateSha, file, options);
    const [testedPin, candidatePin] = await Promise.all([testedFile, candidateFile]);
    const status = compareFile(testedPin, candidatePin);
    const { bytes: _testedBytes, ...testedEvidence } = testedPin;
    const { bytes: _candidateBytes, ...candidateEvidence } = candidatePin;
    return { path: file.path, status, tested: testedEvidence, candidate: candidateEvidence };
  }));

  // A known mismatch is decisive even when GitHub cannot confirm the other file.
  if (files.some(({ status }) => status === 'different')) return result('different', files);
  if (files.every(({ status }) => status === 'same')) return result('same', files);
  return result('indeterminate', files);
}
