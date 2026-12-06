// Offline checks on registry/ecosystem.json entries. build-registry refuses to build while any fail,
// so a submission with a broken entry goes red in CI with a message the submitter can act on.
import { TOOL_SCHEMA } from './schema.mjs';

export const CATEGORIES = ['svm-model', 'serialization', 'token', 'vault', 'defi', 'agent', 'cryptography', 'rust-bridge'];
const BANNED = /\b(official|endorsed)\b|(?<!\bnot )\baudited\b/i; // "not audited" and "unaudited" are disclaimers, allowed
const TOKEN = /\$[A-Za-z][A-Za-z0-9]{1,9}\b|\b[1-9A-HJ-NP-Za-km-z]{32,44}\b|pump\.fun/; // ticker, base58 address, launchpad
const BACKSLASH_N = String.fromCharCode(92) + 'n';

/** Returns a list of human-readable problems; empty means every entry passes. */
export function checkEcosystem(entries, takenSlugs = []) {
  const errors = [];
  const seen = new Set(takenSlugs);
  for (const [i, e] of entries.entries()) {
    const at = `ecosystem.json entry ${i} (${e?.slug ?? 'no slug'})`;
    const bad = (msg) => errors.push(`${at}: ${msg}`);
    for (const k of TOOL_SCHEMA.required) if (e?.[k] === undefined) bad(`missing "${k}"`);
    if (!e?.slug || !e.repository || !e.install) continue;
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.slug)) bad('slug must be lowercase letters, numbers and hyphens');
    if (seen.has(e.slug)) bad('slug is already taken');
    seen.add(e.slug);
    if (e.tier !== 'ecosystem') bad('tier must be "ecosystem"');
    if (!CATEGORIES.includes(e.category)) bad(`category must be one of ${CATEGORIES.join(', ')}`);
    if (!TOOL_SCHEMA.acceptanceRules.licenses.includes(e.license)) bad(`license must be one of ${TOOL_SCHEMA.acceptanceRules.licenses.join(', ')}`);
    if (typeof e.summary !== 'string' || e.summary.length > 240) bad('summary must be text of at most 240 characters');
    for (const f of ['summary', 'solana.useCase']) {
      const v = f === 'summary' ? e.summary : e.solana?.useCase;
      if (BANNED.test(v ?? '')) bad(`${f} must not say "official", "endorsed" or "audited"`);
      if (TOKEN.test(v ?? '')) bad(`${f} must not mention a token ticker or address: the listing describes code`);
    }
    const { url, owner, repo } = e.repository;
    if (url !== `https://github.com/${owner}/${repo}`) bad('repository.url must be https://github.com/<owner>/<repo>, matching owner and repo');
    if (e.packageName !== `${owner}/${repo}`) bad('packageName must be "<owner>/<repo>"');
    const lr = e.install.lakeRequire ?? '';
    if (lr.includes(BACKSLASH_N)) bad('install.lakeRequire has a literal \\n: write a newline as \\n in the JSON once, not \\\\n');
    const rev = lr.match(/^rev = "([^"]+)"/m)?.[1];
    if (rev && rev !== e.version) bad(`install.lakeRequire rev "${rev}" must equal version "${e.version}"`);
    if (typeof e.lean?.toolchain !== 'string' || !e.lean.toolchain) bad('lean.toolchain must be the contents of the lean-toolchain file');
  }
  return errors;
}

// `npm run check:ecosystem`: the submitter's local check, the same one CI runs inside build:registry.
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFileSync, readdirSync } = await import('node:fs');
  const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
  const core = readdirSync(new URL('./manifests/', import.meta.url)).filter((f) => f.endsWith('.json')).map((f) => read(`./manifests/${f}`).slug);
  const errors = checkEcosystem(read('./ecosystem.json'), core);
  console.log(errors.length ? errors.join('\n') : 'registry/ecosystem.json: every listing passes');
  process.exitCode = errors.length ? 1 : 0;
}
