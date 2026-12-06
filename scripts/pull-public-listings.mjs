// Brings listings merged on the public mirror (kaylum54/lean-directory) into this repo's registry/ecosystem.json,
// so the next mirror sync doesn't drop them. Adds slugs this repo lacks; reports slugs whose entries differ.
// Usage: node scripts/pull-public-listings.mjs [--write]   (reads the public main branch with `gh`)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkEcosystem } from '../registry/ecosystem-check.mjs';

const FILE = join(resolve(import.meta.dirname, '..'), 'registry', 'ecosystem.json');

/** { added, differing } given this repo's and the public mirror's entries. */
export function merge(mine, theirs) {
  const have = new Map(mine.map((e) => [e.slug, e]));
  const added = theirs.filter((e) => !have.has(e.slug));
  const differing = theirs.filter((e) => have.has(e.slug) && JSON.stringify(have.get(e.slug)) !== JSON.stringify(e)).map((e) => e.slug);
  return { added, differing, next: [...mine, ...added] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raw = execFileSync('gh', ['api', 'repos/kaylum54/lean-directory/contents/registry/ecosystem.json?ref=main', '--jq', '.content'], { encoding: 'utf8' });
  const theirs = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  const { added, differing, next } = merge(JSON.parse(readFileSync(FILE, 'utf8')), theirs);
  console.log(added.length ? `new on public: ${added.map((e) => e.slug).join(', ')}` : 'nothing new on public');
  if (differing.length) console.log(`differ from public (this repo kept; the mirror sync will overwrite public): ${differing.join(', ')}`);
  const errors = checkEcosystem(next);
  if (errors.length) { console.log(`fix before writing:\n${errors.join('\n')}`); process.exitCode = 1; }
  else if (added.length && process.argv.includes('--write')) { writeFileSync(FILE, JSON.stringify(next, null, 2) + '\n'); console.log('written: now run npm run build:registry'); }
}
