// Each core library's install pin (install.lakeRequire: git, subDir, rev) must serve exactly the files its
// verification receipt hashes. Fetches every receipted file at the pinned rev from GitHub and compares sha256.
// Usage: node scripts/check-pins.mjs   (exit 1 on any mismatch or fetch failure)
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');

/** { git, subDir, rev } from a lakeRequire block. */
export function parsePin(lakeRequire) {
  const get = (k) => (lakeRequire.match(new RegExp(`^${k} = "([^"]+)"$`, 'm')) || [])[1];
  return { git: get('git'), subDir: get('subDir'), rev: get('rev') };
}

/** Mismatches for one tool: [{ slug, path, reason }]. fetchFile(url) resolves to a Buffer or throws. */
export async function checkTool(tool, fetchFile) {
  const { git, subDir, rev } = parsePin(tool.install.lakeRequire);
  const repo = git?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
  if (!repo || !subDir || !rev) return [{ slug: tool.slug, path: '-', reason: `unparseable pin: ${JSON.stringify({ git, subDir, rev })}` }];
  const out = [];
  for (const f of tool.verification.files) {
    const url = `https://raw.githubusercontent.com/${repo}/${rev}/${subDir}/${f.path}`;
    try {
      const got = createHash('sha256').update(await fetchFile(url)).digest('hex');
      if (got !== f.sha256) out.push({ slug: tool.slug, path: f.path, reason: `at ${rev} sha256 ${got.slice(0, 16)}..., receipt ${f.sha256.slice(0, 16)}...` });
    } catch (e) {
      out.push({ slug: tool.slug, path: f.path, reason: `fetch at ${rev} failed: ${e.message}` });
    }
  }
  return out;
}

async function httpFetch(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { tools } = JSON.parse(readFileSync(resolve(ROOT, 'registry/index.json'), 'utf8'));
  let bad = 0;
  for (const t of tools.filter((x) => x.tier === 'core')) {
    const problems = await checkTool(t, httpFetch);
    const { rev } = parsePin(t.install.lakeRequire);
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${t.slug} @ ${rev}: ${t.verification.files.length - problems.length}/${t.verification.files.length} files match the receipt`);
    for (const p of problems) console.log(`     ${p.path}: ${p.reason}`);
    bad += problems.length;
  }
  if (bad) { console.error(`${bad} pinned file(s) differ from their receipts`); process.exit(1); }
}
