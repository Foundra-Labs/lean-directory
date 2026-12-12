// Listing receipts in the terms Lean-on-Solana builders use: a source scan of a Lean tree at a pinned rev (core lines
// beside proof lines, escape hatches and heartbeat overrides counted on code only, the repo's own "not proven"
// headings), plus the CI build step's time. Nothing here builds Lean.
// Usage: node scripts/hygiene.mjs <slug> <checkout at the kernel-check commit>   (writes registry/hygiene.json)
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const NOT_MEASURED = 'not measured';

export const CLASSIFY_RULE = 'Every .lean file at the scanned commit is read, build output excluded. A code line is a line that is not blank once comments are removed. It counts as proof when its file is under a Verify/, Proof/ or Proofs/ folder, when its file declares only theorems, lemmas and examples, or when it belongs to a theorem, lemma or example (from that keyword to the next declaration). Every other code line counts as core.';

const SKIP = new Set(['.lake', 'node_modules', 'mutations', '.git']);

/** Every .lean file under dir, sorted, skipping build output, node_modules and mutation fixtures. */
export function walkLean(dir, out = [], ext = '.lean') {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkLean(p, out, ext);
    else if (name.endsWith(ext)) out.push(p);
  }
  return out;
}

const IDENT = /[\p{L}\p{N}_'.!?]/u;

/** Lean source with comments (nested block and line) blanked and, unless strings is false, string contents too.
 *  Line breaks are kept, so line numbers still match. */
export function codeOnly(src, { strings = true } = {}) {
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  let out = '';
  let depth = 0;
  for (let i = 0; i < src.length;) {
    const two = src.slice(i, i + 2);
    if (depth > 0) {
      if (two === '/-') depth++;
      else if (two === '-/') depth--;
      else { out += blank(src[i]); i++; continue; }
      out += '  '; i += 2; continue;
    }
    if (two === '/-') { depth = 1; out += '  '; i += 2; continue; }
    if (two === '--') { const end = src.indexOf('\n', i); const j = end < 0 ? src.length : end; out += blank(src.slice(i, j)); i = j; continue; }
    // a raw string r"..." / r#"..."#: no escapes, it ends at a quote followed by as many # as it opened with
    const raw = src[i] === 'r' && !IDENT.test(src[i - 1] ?? '') && src.slice(i + 1).match(/^#*"/)?.[0];
    if (raw) {
      const close = `"${raw.slice(0, -1)}`;
      const s = i + 1 + raw.length;
      const end = src.indexOf(close, s);
      const j = end < 0 ? src.length : end;
      out += `r${raw}${strings ? blank(src.slice(s, j)) : src.slice(s, j)}${src.slice(j, j + close.length)}`; i = j + close.length; continue;
    }
    if (src[i] === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      out += `"${strings ? blank(src.slice(i + 1, j)) : src.slice(i + 1, j)}"`; i = j + 1; continue;
    }
    // a char literal ('"', '\''), never the prime in an identifier like h'
    if (src[i] === "'" && !IDENT.test(src[i - 1] ?? '')) {
      const m = src.slice(i, i + 12).match(/^'(?:\\[^']*|[^'\\\n])'/);
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    out += src[i]; i++;
  }
  return out;
}

const DECL = /^\s*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|public|noncomputable|partial|unsafe|nonrec|scoped|local)\s+)*(theorem|lemma|example|def|abbrev|structure|inductive|class|instance|opaque|axiom|macro_rules|macro|syntax|elab|notation|infixl|infixr|infix|prefix|postfix)\b\s*([^\s(:{[]+)?/;
const PROOF_KINDS = new Set(['theorem', 'lemma', 'example']);
const PROOF_DIR = /(^|\/)(Verify|Proofs?)\//;
const TOKENS = {
  sorry: /\bsorry\b/g,
  admit: /\badmit\b/g,
  native_decide: /\bnative_decide\b/g,
  bv_decide: /\bbv_decide\b/g,
  'decide +kernel': /\bdecide\s*(?:\+kernel\b|\(\s*config\s*:=\s*\{\s*kernel\s*:=\s*true)/g,
  ofReduceBool: /\bofReduceBool\b/g,
  trustCompiler: /\btrustCompiler\b/g,
};
const OPTIONS = { maxHeartbeats: /\bset_option\s+maxHeartbeats\s+(\d+)/g, maxRecDepth: /\bset_option\s+maxRecDepth\s+(\d+)/g };

const HITS = 25;

/** The namespace open on each line (sections and mutual blocks also close with end). */
function namespaces(lines) {
  const stack = [];
  return lines.map((l) => {
    const m = l.match(/^\s*namespace\s+(\S+)/);
    if (m) stack.push(m[1]);
    else if (/^\s*(?:@\[[^\]]*\]\s*)?(?:\w+\s+)*(?:section|mutual)\b/.test(l)) stack.push(null);
    else if (/^\s*end\b/.test(l)) stack.pop();
    return stack.filter(Boolean).join('.');
  });
}

/** Core and proof lines (CLASSIFY_RULE), and the escape hatches and options set, on code only, with the first HITS
 *  places they were found. Where the repo declares a word itself (a def named admit), its declaration and the
 *  references that resolve to it are names, not the tactic: not counted. Everywhere else the word still counts.
 *  shortcut: a tactic written on its own line inside the declaration's namespace reads as a reference; tactics after
 *  by, ; or <;> or · always count. files: [{ path, src }]. */
export function scanLean(files) {
  const scanned = files.map(({ path, src }) => {
    const code = codeOnly(src);
    const lines = code.split('\n');
    return { path: path.replace(/\\/g, '/'), src, code, lines, ns: namespaces(lines) };
  });
  const declared = new Map(); // last name segment -> full names
  for (const { lines, ns } of scanned) lines.forEach((l, i) => {
    const n = l.match(DECL)?.[2];
    if (!n) return;
    const full = [ns[i], n].filter(Boolean).join('.');
    const k = full.split('.').pop();
    declared.set(k, [...(declared.get(k) ?? []), full]);
  });
  const isName = (f, k, m) => {
    const fulls = declared.get(k);
    if (!fulls) return false;
    const before = f.code.slice(0, m.index);
    const line = before.split('\n').length - 1;
    const col = m.index - before.lastIndexOf('\n') - 1;
    const d = f.lines[line].match(DECL);
    if (d?.[2] && col + k.length === d[0].length) return true; // the declaration's own name
    const q = before.match(/[\p{L}\p{N}_'!?.«»]*$/u)[0];
    if (q.endsWith('.')) return fulls.some((full) => full === q + k || full.endsWith(`.${q}${k}`)); // X.admit
    if (/(?:\bby|;|<;>|·)\s*$/.test(before)) return false; // tactic position
    const opens = f.lines.filter((l) => /^\s*open\b/.test(l)).flatMap((l) => l.trim().split(/\s+/).slice(1));
    return fulls.some((full) => {
      const p = full.slice(0, -k.length - 1);
      return !p || f.ns[line] === p || f.ns[line].startsWith(`${p}.`) || opens.some((o) => p === o || p.endsWith(`.${o}`));
    });
  };
  const hits = [];
  const counts = Object.fromEntries([...Object.keys(TOKENS), ...Object.keys(OPTIONS).map((k) => `set_option ${k}`)].map((k) => [k, 0]));
  const values = { maxHeartbeats: new Set(), maxRecDepth: new Set() };
  let coreLines = 0;
  let proofLines = 0;
  for (const f of scanned) {
    const { path, src, code } = f;
    const hit = (token, m) => { if (hits.length < HITS) hits.push({ token, file: path, line: code.slice(0, m.index).split('\n').length }); };
    for (const [k, re] of Object.entries(TOKENS)) for (const m of code.matchAll(re)) if (!isName(f, k, m)) { counts[k]++; hit(k, m); }
    for (const [k, re] of Object.entries(OPTIONS)) for (const m of code.matchAll(re)) { counts[`set_option ${k}`]++; values[k].add(Number(m[1])); hit(`set_option ${k} ${m[1]}`, m); }
    const lines = codeOnly(src, { strings: false }).split(/\r?\n/).filter((l) => l.trim());
    const kinds = lines.map((l) => l.match(DECL)?.[1]).filter(Boolean);
    if (PROOF_DIR.test(path) || (kinds.length && kinds.every((k) => PROOF_KINDS.has(k)))) { proofLines += lines.length; continue; }
    let proof = false;
    for (const l of lines) {
      const k = l.match(DECL)?.[1];
      if (k) proof = PROOF_KINDS.has(k);
      if (proof) proofLines++; else coreLines++;
    }
  }
  const sorted = (s) => [...s].sort((a, b) => a - b);
  return { leanFiles: files.length, coreLines, proofLines, counts, maxHeartbeats: sorted(values.maxHeartbeats), maxRecDepth: sorted(values.maxRecDepth), hits };
}

const NOT_PROVEN = /^#{1,6}\s+(.*\b(?:not proven|not proved|unproven|not promised|limitations?|out of scope|non-goals?|not verified|honest gaps|what is not)\b.*)$/i;
const CORE_SIZE = /\bcore\b.{0,60}?\b\d[\d,]*\s*(?:lines|LoC)\b|\b\d[\d,]*\s*(?:lines|LoC)\b.{0,30}?\bcore\b/i;
const quote = (s) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

/** The repo's own "not proven" style headings and the first line stating a core size, from its Markdown files
 *  ([{ path, src }]). */
export function scanDocs(files, repoUrl, commit) {
  const notProven = [];
  let statedCore = null;
  const at = (file, line) => (repoUrl && commit ? `${repoUrl}/blob/${commit}/${file}#L${line}` : null);
  for (const { path: file, src } of files) {
    src.split(/\r?\n/).forEach((text, i) => {
      const h = text.match(NOT_PROVEN);
      if (h) notProven.push({ heading: quote(h[1].replace(/[*_`]/g, '').trim()), file, line: i + 1, url: at(file, i + 1) });
      else if (!statedCore && CORE_SIZE.test(text)) statedCore = { text: quote(text.replace(/[*_`]/g, '').replace(/^[#>\-\s]+/, '').trim()), file, line: i + 1, url: at(file, i + 1) };
    });
  }
  return { notProven, statedCore };
}

/** Seconds the "Build the listed repository" step of a verify-listing run took (gh api .../runs/<id>/jobs), or null. */
export function ciBuildSeconds(jobs) {
  const s = (jobs?.jobs ?? []).flatMap((j) => j.steps ?? []).find((x) => x.name === 'Build the listed repository');
  return s?.started_at && s?.completed_at ? (Date.parse(s.completed_at) - Date.parse(s.started_at)) / 1000 : null;
}

/** A bounty's ci_build_seconds and ci_build_run from a verify-listing run Kay dispatched on its target: repo
 *  kaylum54/lean-directory, ref the bounty's commit, subdir its package_dir, slug the package's case-study folder (so
 *  the run is titled "Re-check <folder> at <commit>"). `run` is gh api .../actions/runs/<id>, `jobs` its /jobs. Only a
 *  successful build step counts; the audit job may fail (it replays every dependency, Mathlib included). Throws why not. */
export function bountyBuild(run, jobs, bounty) {
  const folder = bounty.package_dir?.split('/').at(-2);
  const want = `Re-check ${folder} at ${bounty.commit}`;
  if (bounty.repo !== 'https://github.com/kaylum54/lean-directory') throw new Error(`${bounty.id}: only targets in kaylum54/lean-directory are measured this way`);
  if (run?.repository?.full_name !== 'kaylum54/lean-directory' || run?.path !== '.github/workflows/verify-listing.yml' || run?.event !== 'workflow_dispatch') throw new Error('not a dispatched verify-listing run of kaylum54/lean-directory');
  if (run.display_title !== want) throw new Error(`the run is titled "${run.display_title}", expected "${want}" (dispatch it with slug=${folder}, ref=${bounty.commit}, subdir=${bounty.package_dir})`);
  const step = (jobs?.jobs ?? []).flatMap((j) => j.steps ?? []).find((x) => x.name === 'Build the listed repository');
  if (step?.conclusion !== 'success') throw new Error(`the build step did not succeed (${step?.conclusion ?? 'missing'})`);
  return { ci_build_seconds: ciBuildSeconds(jobs), ci_build_run: run.html_url };
}

/** The hygiene section a tool shows: the scan, the axiom census when an audit printed one, and what was not measured. */
export function hygieneOf(scan, census) {
  return {
    rule: CLASSIFY_RULE,
    ...scan,
    axiomCensus: census ?? NOT_MEASURED,
    // No receipt records per-file or lake-only timings yet.
    build: { slowestFile: NOT_MEASURED, lakeBuild: NOT_MEASURED, ciBuildStepSeconds: NOT_MEASURED, ...scan.build },
  };
}

/** Every file under dir with that extension, as walkLean finds them: [{ path, src }]. */
export const readTree = (dir, ext) => walkLean(dir, [], ext).map((p) => ({ path: relative(dir, p).replace(/\\/g, '/'), src: readFileSync(p, 'utf8') }));

/** The scan of one tree on disk: Lean files and Markdown docs. */
export const scanTree = (dir, repoUrl, commit) => ({ ...scanLean(readTree(dir, '.lean')), ...scanDocs(readTree(dir, '.md'), repoUrl, commit) });

/** The scan of the blobs committed at commit under subdir of the git repo, so edited or untracked files in the
 *  checkout never enter a receipt stamped with that commit. Files come in walkLean's order. */
export function scanCommit(repo, commit, subdir, repoUrl) {
  const git = (...a) => {
    const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`git ${a.join(' ')} in ${repo}: ${r.stderr.trim()}`);
    return r.stdout;
  };
  const tree = `${commit}:${subdir ?? ''}`;
  const bySegments = (a, b) => { const x = a.split('/'); const y = b.split('/'); let i = 0; while (x[i] === y[i]) i++; return x[i] < y[i] ? -1 : 1; };
  const paths = git('ls-tree', '-r', '-z', '--name-only', tree).split('\0').filter((p) => p && !p.split('/').some((s) => SKIP.has(s))).sort(bySegments);
  const read = (ext) => paths.filter((p) => p.endsWith(ext)).map((path) => ({ path, src: git('cat-file', 'blob', `${tree}${subdir ? '/' : ''}${path}`) }));
  return { ...scanLean(read('.lean')), ...scanDocs(read('.md'), repoUrl, commit) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'bounty-build') {
  // node scripts/hygiene.mjs bounty-build <run id> <bounty id>... [--into <bounties json>]: writes ci_build_seconds and
  // ci_build_run into registry/bounties.json, or into the given file (a batch whose statements are not public yet).
  const args = process.argv.slice(3);
  const at = args.indexOf('--into');
  const into = at < 0 ? null : args.splice(at, 2)[1];
  const [run, ...ids] = args;
  if (!/^\d+$/.test(run ?? '') || !ids.length || into === undefined) throw new Error('usage: node scripts/hygiene.mjs bounty-build <run id> <bounty id>... [--into <bounties json>]');
  const gh = (p) => { const r = spawnSync('gh', ['api', `repos/kaylum54/lean-directory/actions/runs/${run}${p}`], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return JSON.parse(r.stdout); };
  const [info, jobs] = [gh(''), gh('/jobs')];
  const file = into ? resolve(into) : fileURLToPath(new URL('../registry/bounties.json', import.meta.url));
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const hit = data.bounties.filter((x) => ids.includes(x.id) && x.statement);
  for (const x of hit) { Object.assign(x, bountyBuild(info, jobs, x)); console.log(`${x.id}: ${x.ci_build_seconds} s (${x.ci_build_run}) in ${file}`); }
  if (hit.length) writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [slug, dirArg] = process.argv.slice(2);
  if (!slug || !dirArg) throw new Error('usage: node scripts/hygiene.mjs <slug> <git clone holding the kernel-check commit>');
  const dir = resolve(dirArg);
  const root = new URL('../registry/', import.meta.url);
  const kc = JSON.parse(readFileSync(new URL('kernel-checks.json', root), 'utf8'))[slug];
  if (!kc) throw new Error(`no kernel check for ${slug} in registry/kernel-checks.json`);
  const listing = JSON.parse(readFileSync(new URL('ecosystem.json', root), 'utf8')).find((e) => e.slug === slug);
  let build;
  const id = kc.run?.match(/\/actions\/runs\/(\d+)$/)?.[1];
  if (id) {
    const r = spawnSync('gh', ['api', `repos/kaylum54/lean-directory/actions/runs/${id}/jobs`], { encoding: 'utf8' });
    const secs = r.status === 0 ? ciBuildSeconds(JSON.parse(r.stdout)) : null;
    if (secs !== null) build = { ciBuildStepSeconds: secs, run: kc.run };
  }
  const blobBase = listing.repository.url.replace(/\/+$/, '');
  const docsUrl = kc.subdir ? null : blobBase; // shortcut: doc links assume the repo root; subdir listings get file:line only
  const file = new URL('hygiene.json', root);
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  all[slug] = { commit: kc.commit, ...scanCommit(dir, kc.commit, kc.subdir, docsUrl), ...(build ? { build } : {}) };
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.keys(all).sort().map((k) => [k, all[k]])), null, 2) + '\n');
  const h = all[slug];
  console.log(`${slug}: ${h.coreLines} core, ${h.proofLines} proof lines in ${h.leanFiles} files; ${JSON.stringify(h.counts)}; ${h.notProven.length} not-proven headings`);
}
