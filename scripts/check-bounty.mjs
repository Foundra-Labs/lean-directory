#!/usr/bin/env node
// The machine check for a proof-bounty pull request. It decides who gets paid, so every check is strict and reported.
// See docs/bounties/CHECKER.md for what is checked, what is trusted and the known limits.
//
//   node scripts/check-bounty.mjs <id> <proof-dir> [--json] [--work <dir>] [--bounties <file>]   the whole check, locally
//   node scripts/check-bounty.mjs gate  --merge <rev> --head-sha <sha> [ordering flags] [--out f]   CI: data-only checks
//   node scripts/check-bounty.mjs stage target|proof|audit --merge <rev> --work <dir> [--out f]    CI: one job each
//   node scripts/check-bounty.mjs record <gate.json> <audit.json>                                    the record to sign
//   node scripts/check-bounty.mjs pushed-at <check-suites.json> <head-sha>                          CI: GitHub's push time
//   node scripts/check-bounty.mjs winner <submissions.json>                                         who is paid, by policy
//
// Pure checks (statement, header, forbidden constructs, payout address, files, winner) need no Lean and are unit
// tested in scripts/test/check-bounty.test.mjs. Lean runs only in stageTarget, stageProof and stageAudit.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ALLOWED, packageDirs, toolchainError } from './audit-listing.mjs';
import { kernelReplay } from '../packages/prove/src/check-stage.mjs';
import { decodeBase58, isOnCurve } from '../packages/mint-proof/src/index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const AUDIT_LEAN = join(ROOT, 'scripts', 'bounty-audit.lean');
export const PROOF_MODULE = 'LeanDirectoryBountyProof';
export const EXPECTED_MODULE = 'LeanDirectoryBountyExpected';
export const ID = /^b-\d{3}$/;
export const MAX_PROOF_BYTES = 256 * 1024;
const NOT_CHECKED = 'whether the statement means what its title says (fixed when the bounty opens); payout eligibility (account age, fair share) is decided from the gate record by `winner`';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const lineOf = (text, i) => text.slice(0, i).split('\n').length;

// ---------------------------------------------------------------- statement and header

/** Lean source with comments and string/char literals blanked to spaces (newlines kept), so a header held in a
 *  comment or string is not found. Nested block comments, escapes and `'` in identifiers (`h'`) are handled. */
export function stripLean(text) {
  const out = text.split('');
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('--', i)) { const e = text.indexOf('\n', i); const end = e < 0 ? text.length : e; blank(i, end); i = end; continue; }
    if (text.startsWith('/-', i)) {
      let depth = 0; const s = i;
      do { if (text.startsWith('/-', i)) { depth++; i += 2; } else if (text.startsWith('-/', i)) { depth--; i += 2; } else i++; } while (depth && i < text.length);
      blank(s, i); continue;
    }
    if (text[i] === '"') {
      const s = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      blank(s, ++i); continue;
    }
    if (text[i] === "'" && !/[\p{L}\p{N}_'!?.]/u.test(text[i - 1] ?? ' ')) {
      const m = /^'(?:\\.[^']*|[^'\\\n])'/u.exec(text.slice(i, i + 12));
      if (m) { blank(i, i + m[0].length); i += m[0].length; continue; }
    }
    i++;
  }
  return out.join('');
}

// Only Lean's own whitespace: a no-break space or other Unicode space is a different character.
export const normalizeWs = (s) => s.replace(/[ \t\r\n]+/g, ' ').trim();

const MODULE = /^[A-Za-z_][\w']*(\.[A-Za-z_][\w']*)*$/;
const NAME = /^[\p{L}_][\p{L}\p{N}_'!?]*(\.[\p{L}_][\p{L}\p{N}_'!?]*)*$/u;

/** The import block at the top of a (comment-stripped) Lean file: { modules, rest } where rest starts at the first
 *  token after the imports. */
export function leanImports(stripped) {
  const modules = [];
  let rest = stripped;
  for (;;) {
    const m = /^\s*import\b\s*/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
    for (;;) {
      const w = /^([^\s]+)\s*/.exec(rest);
      if (!w || w[1] === 'import' || !MODULE.test(w[1]) || /^(theorem|def|open|namespace|section|lemma|example|variable|set_option|universe|noncomputable)$/.test(w[1])) break;
      modules.push(w[1]);
      rest = rest.slice(w[0].length);
    }
  }
  return { modules, rest };
}

/** A published statement: imports, the header the proof must repeat (normalised, ending with the final `:=`), the
 *  theorem name and its sha256. Throws when the statement is not of the form `imports, [open .. in] theorem .. := by sorry`. */
export function parseStatement(statement) {
  if (typeof statement !== 'string' || !statement.trim()) throw new Error('the bounty has no published statement');
  const { modules, rest } = leanImports(stripLean(statement));
  if (!modules.length) throw new Error('the published statement has no import line');
  const body = normalizeWs(rest);
  const m = /^(.*:=) by sorry$/s.exec(body);
  if (!m) throw new Error('the published statement does not end with `:= by sorry`');
  const header = m[1];
  const t = /^(?:open [^]*? in )?theorem (\S+) /.exec(header);
  if (!t || !NAME.test(t[1])) throw new Error('the published statement does not declare one `theorem <name>`');
  return { imports: modules, header, theorem: t[1], sha256: sha256(header) };
}

const MODIFIERS = new Set(['private', 'protected', 'noncomputable', 'partial', 'unsafe', 'nonrec', 'local', 'scoped']);

/** (a) the header check: the file imports at least the published modules, declares `theorem <name>` exactly once, and
 *  that declaration's header equals the published one after collapsing whitespace (compared by sha256). */
export function checkHeader(proofText, statement) {
  const pub = parseStatement(statement);
  const stripped = stripLean(proofText);
  const { modules } = leanImports(stripped);
  const res = { name: 'header', ok: false, theorem: pub.theorem, expectedSha256: pub.sha256 };
  const missing = pub.imports.filter((x) => !modules.includes(x));
  if (missing.length) return { ...res, reason: `the file must start with the published imports; missing: import ${missing.join(' ')}` };
  const reserved = modules.find((x) => x.startsWith('LeanDirectoryBounty'));
  if (reserved) return { ...res, reason: `import ${reserved} is reserved for the checker` };
  const text = normalizeWs(stripped);
  const esc = pub.theorem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const decls = [...text.matchAll(new RegExp(`(?:^| )(theorem|lemma|example|def|abbrev|instance|axiom|opaque) ${esc}(?=[ :({[⦃]|$)`, 'gu'))];
  const thms = decls.filter((d) => d[1] === 'theorem');
  if (!thms.length) return { ...res, reason: decls.length ? `${pub.theorem} is declared with \`${decls[0][1]}\`; it must be \`theorem ${pub.theorem}\`` : `the file does not declare \`theorem ${pub.theorem}\`` };
  if (decls.length > 1) return { ...res, reason: `${pub.theorem} is declared ${decls.length} times; declare it once` };
  const tStart = thms[0].index + (thms[0][0].startsWith(' ') ? 1 : 0);
  const prefix = pub.header.slice(0, pub.header.indexOf(`theorem ${pub.theorem}`)); // `open X in ` or ''
  const start = tStart - prefix.length;
  const found = text.slice(Math.max(0, start), start + pub.header.length);
  const prev = text.slice(0, Math.max(0, start)).trimEnd().split(' ').pop();
  if (start < 0 || found !== pub.header) {
    const e = pub.header.split(' ');
    const f = text.slice(Math.max(0, start)).split(' ');
    const k = e.findIndex((tok, j) => tok !== f[j]);
    return { ...res, foundSha256: sha256(found), reason: `header differs from the published statement at token ${k + 1}: expected "${e.slice(k, k + 6).join(' ')}", found "${f.slice(k, k + 6).join(' ')}"` };
  }
  if (MODIFIERS.has(prev) || /@\[[^\]]*\]$/.test(text.slice(0, start).trimEnd())) {
    return { ...res, foundSha256: sha256(found), reason: `the theorem must be declared without modifiers or attributes (found "${prev}" before it)` };
  }
  return { ...res, ok: true, foundSha256: sha256(found) };
}

// ---------------------------------------------------------------- forbidden constructs (fast fail; the kernel checks decide)

const SET_OPTION_OK = /^(maxHeartbeats|maxRecDepth|synthInstance\.maxHeartbeats|synthInstance\.maxSize|exponentiation\.threshold|(linter|pp|trace)\.[\w.]+)$/;
const ATTR_OK = /^(?:local\s+)?(simp|reducible|irreducible|instance|ext)(\s|$)/;
const ATTRIBUTE_CMD_OK = /^local\s+(simp|instance|reducible|irreducible)$/;
const HASH_CMD = /^(eval\w*|exit|print|check\w*|reduce|guard\w*|synth|help|lint|find|simp|norm_num|time|where|widget|html|conv|exact\?|leansearch|loogle|moogle|test|sample|explode|reset_grind_attrs)$/;
// Raw text, comments included, on purpose: stripping first would let `/- -/` tricks or string interpolation hide code.
// So the words below are refused even inside a comment.
const WORDS = [
  [/\bsorry\w*/, 'sorry'],
  [/\badmit\b/, 'admit'],
  [/\bnative\w*|\bofReduce\w*|\b[rR]educe(?:Bool|Nat)\b|\btrustCompiler\b/, 'compiled evaluation (native_decide and the like)'],
  [/\baxiom\b/, 'a new axiom'],
  [/\b(implemented_by|extern|unsafe|opaque|partial)\b/, 'an implemented_by, extern, unsafe, opaque or partial declaration'],
  [/\bdebug\.\w+/, 'a debug option'],
  [/\b(macro|macro_rules|syntax|notation\d?|elab|elab_rules|\w+_elab|declare_syntax_cat|binder_predicate|initialize|builtin_initialize|run_cmd|run_elab|run_meta|run_tac|simproc\w*|dsimproc\w*|register_\w+|meta|prelude)\b/, 'syntax, elaborator or meta-level code'],
  [/^\s*(?:@\[[^\]]*\]\s*)?(?:(?:local|scoped)\s+)?(infix[lr]?|prefix|postfix)\b/, 'a notation command'],
  [/\b(IO|EIO|BaseIO)\b|\bLean\.(Elab|Meta|Parser|Compiler|Environment|Kernel|Core|Server|Widget)\b/, 'IO or Lean internals'],
  [/^\s*module\b/, 'the module system header'],
  [/«/, 'a quoted identifier («...»)'],
  [/[​-‏‪-‮⁠-⁤⁦-⁩﻿]/, 'an invisible or bidirectional control character'],
];

/** (b) problems in a submitted Proof.lean, [] when none: [{ line, construct, text }]. */
export function scanForbidden(text) {
  const problems = [];
  const add = (line, construct, hit) => problems.push({ line, construct, text: String(hit).slice(0, 60) });
  if (Buffer.byteLength(text) > MAX_PROOF_BYTES) add(1, `a file larger than ${MAX_PROOF_BYTES} bytes`, '');
  for (const [i, line] of text.split('\n').entries()) {
    for (const [re, what] of WORDS) { const h = line.match(re); if (h) add(i + 1, what, h[0]); }
    if (/\bimport\b/.test(line) && !/^\s*import\s/.test(line)) add(i + 1, '`import` outside the import block (including in comments)', 'import');
    for (const m of line.matchAll(/\bset_option\s+([^\s]+)/g)) if (!SET_OPTION_OK.test(m[1])) add(i + 1, `set_option ${m[1]}`, m[0]);
    for (const m of line.matchAll(/(^|.)#(?!\[)([A-Za-z_][\w?!]*)/g)) {
      if (!/[\w)\]]/.test(m[1]) || HASH_CMD.test(m[2])) add(i + 1, `the #${m[2]} command`, `#${m[2]}`);
    }
  }
  for (const m of text.matchAll(/@\[([^\]]*)\]/g)) {
    for (const a of m[1].split(',').map((s) => s.trim())) if (!ATTR_OK.test(a)) add(lineOf(text, m.index), `attribute @[${a}] (allowed: simp, reducible, irreducible, instance, ext)`, a);
  }
  for (const m of text.matchAll(/\battribute\b\s*(\[([^\]]*)\])?/g)) {
    const entries = m[2]?.split(',').map((s) => s.trim()) ?? [null];
    for (const a of entries) if (!a || !ATTRIBUTE_CMD_OK.test(a)) add(lineOf(text, m.index), `attribute command [${a ?? '?'}] (allowed: local simp, local instance, local reducible, local irreducible)`, m[0]);
  }
  return problems;
}

// ---------------------------------------------------------------- payout address

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const md = (a) => ((a % P) + P) % P;
const pw = (b, e) => { let r = 1n; b = md(b); for (; e > 0n; e >>= 1n, b = b * b % P) if (e & 1n) r = r * b % P; return r; };
const D = md(-121665n * pw(121666n, P - 2n));
const SQRT_M1 = pw(2n, (P - 1n) / 4n);

/** The point the 32 bytes encode, or null: canonical y (< p), on the curve, and not x = 0 with the sign bit set. */
function decompress(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  const sign = bytes[31] >> 7;
  if (y >= P) return null;
  const u = md(y * y - 1n), v = md(D * y * y + 1n);
  let x = u * pw(v, 3n) % P * pw(u * pw(v, 7n), (P - 5n) / 8n) % P;
  if (md(v * x * x) !== u) { if (md(v * x * x) !== md(-u)) return null; x = x * SQRT_M1 % P; }
  if (x === 0n && sign) return null;
  if (Number(x & 1n) !== sign) x = P - x;
  return [x, y, 1n, x * y % P];
}
const add = ([X1, Y1, Z1, T1], [X2, Y2, Z2, T2]) => {
  const A = md((Y1 - X1) * (Y2 - X2)), B = md((Y1 + X1) * (Y2 + X2)), C = md(T1 * 2n * D % P * T2), Dd = md(Z1 * 2n * Z2);
  const E = md(B - A), F = md(Dd - C), G = md(Dd + C), H = md(B + A);
  return [E * F % P, G * H % P, F * G % P, E * H % P];
};

/** True when the 32 bytes are a point of the prime-order subgroup, as every key made from a seed is. Off-curve bytes
 *  (every program-derived address) and small- or mixed-order points (no one holds their key) are false. */
export function isWalletKey(bytes) {
  if (!isOnCurve(bytes)) return false;
  const p = decompress(bytes);
  if (!p || p[0] === 0n) return false; // x = 0: the identity or the order-2 point

  let r = [0n, 1n, 1n, 0n];
  for (let i = 252n; i >= 0n; i--) { r = add(r, r); if ((L >> i) & 1n) r = add(r, p); }
  return r[0] === 0n && r[1] === r[2];
}

/** (g) PAYOUT.txt: exactly one base58 address (surrounding ASCII whitespace allowed, nothing else), 32 bytes, and a
 *  wallet key (see isWalletKey). This decoder is an exact inverse of base58 encoding, so no other spelling exists. */
export function checkPayout(text) {
  const res = { name: 'payout', ok: false };
  if (typeof text !== 'string') return { ...res, reason: 'PAYOUT.txt is missing: ask your user for the Solana address to pay' };
  if (text.startsWith('﻿')) return { ...res, reason: 'PAYOUT.txt starts with a byte order mark; save it as plain UTF-8 or ASCII' };
  const tokens = text.split(/[ \t\r\n]+/).filter(Boolean);
  if (tokens.length !== 1) return { ...res, reason: `PAYOUT.txt must hold exactly one address, found ${tokens.length} words` };
  const [addr] = tokens;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return { ...res, reason: 'PAYOUT.txt is not a base58 Solana address (32 to 44 characters of the base58 alphabet)' };
  const bytes = decodeBase58(addr);
  if (bytes.length !== 32) return { ...res, reason: `the address decodes to ${bytes.length} bytes, not 32` };
  if (!isOnCurve(bytes)) return { ...res, address: addr, reason: 'the address is off the ed25519 curve: a program-derived address (PDA), which no wallet can sign for' };
  if (!isWalletKey(bytes)) return { ...res, address: addr, reason: 'the address is a small- or mixed-order curve point, which no wallet key can be' };
  return { ...res, ok: true, address: addr };
}

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';

/** The on-chain half of the payout check, from getAccountInfo's `value`: a wallet is an account that does not exist
 *  yet, or a System-owned, non-executable account with no data. Programs, mints, token accounts, nonce accounts and
 *  program-owned accounts fail. */
export function payoutAccountError(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return 'the RPC answer is not an account';
  if (value.executable) return 'the address is a program';
  if (value.owner !== SYSTEM_PROGRAM) return `the address is an account owned by ${value.owner} (a mint, token account or program account), not a wallet`;
  const len = Array.isArray(value.data) ? Buffer.from(value.data[0] ?? '', value.data[1] ?? 'base64').length : 0;
  if (len) return `the address holds ${len} bytes of data (a nonce or other system account), not a wallet`;
  return null;
}

export async function checkPayoutAccount(address, { rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', fetchImpl = fetch } = {}) {
  const res = { name: 'payout_account', ok: false, address };
  try {
    const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [address, { encoding: 'base64', commitment: 'confirmed' }] }) });
    const j = await r.json();
    if (!r.ok || j.error || !j.result || !('value' in j.result)) return { ...res, reason: 'could not read the address from Solana mainnet; run the check again' };
    const err = payoutAccountError(j.result.value);
    return err ? { ...res, reason: err } : { ...res, ok: true, exists: j.result.value !== null };
  } catch {
    return { ...res, reason: 'could not read the address from Solana mainnet; run the check again' };
  }
}

// ---------------------------------------------------------------- files and bounty entry

/** The bounty entry, or a reason it cannot be claimed. */
export function openBounty(bounties, id) {
  if (!ID.test(id ?? '')) return { error: `"${id}" is not a bounty id (b-NNN)` };
  const b = (bounties?.bounties ?? []).find((x) => x.id === id);
  if (!b) return { error: `unknown bounty ${id}` };
  if (!['open', 'in-progress'].includes(b.status)) return { error: `${id} is ${b.status}, not open` };
  const bad = targetError(b);
  return bad ? { error: `${id}: ${bad}` } : { bounty: b };
}

/** Fields the checker passes to git and Lean, held to strict patterns. */
export function targetError(b, { allowFile = false } = {}) {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(b.repo ?? '') && !(allowFile && /^file:\/\//.test(b.repo ?? ''))) return 'repo must be https://github.com/<owner>/<repo>';
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(b.commit ?? '')) return 'commit must be a full hex commit id';
  const dir = b.package_dir ?? '.';
  if (isAbsolute(dir) || /\\|(^|\/)\.\.(\/|$)|^[A-Za-z]:/.test(dir)) return 'package_dir must be a relative folder inside the repository';
  if (toolchainError(b.toolchain)) return toolchainError(b.toolchain);
  try { parseStatement(b.statement); } catch (e) { return e.message; }
  return null;
}

/** `files`: the pull request changes exactly bounties/<id>/Proof.lean and bounties/<id>/PAYOUT.txt, both added or
 *  modified as regular non-executable files. `raw` is `git diff --raw --no-renames A B` output. */
export function checkFiles(raw, bounties) {
  const res = { name: 'files', ok: false };
  const rows = raw.split('\n').filter(Boolean).map((l) => {
    const m = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])\d*\t(.+)$/.exec(l);
    return m ? { mode: m[2], status: m[3], path: m[4] } : { bad: l };
  });
  if (rows.some((r) => r.bad)) return { ...res, reason: 'could not read the changed files' };
  const ids = [...new Set(rows.map((r) => /^bounties\/(b-\d{3})\//.exec(r.path)?.[1]).filter(Boolean))];
  if (ids.length !== 1) return { ...res, reason: `a pull request claims exactly one bounty; it touches ${ids.length ? ids.join(', ') : 'no bounties/<id>/ folder'}` };
  const [id] = ids;
  const want = [`bounties/${id}/PAYOUT.txt`, `bounties/${id}/Proof.lean`];
  const other = rows.filter((r) => !want.includes(r.path)).map((r) => r.path);
  if (other.length) return { ...res, id, reason: `the pull request may change only ${want.join(' and ')}; it also changes ${other.slice(0, 5).join(', ')}` };
  const missing = want.filter((p) => !rows.some((r) => r.path === p));
  if (missing.length) return { ...res, id, reason: `the pull request must add ${missing.join(' and ')}` };
  const odd = rows.find((r) => !'AM'.includes(r.status) || r.mode !== '100644');
  if (odd) return { ...res, id, reason: `${odd.path} must be added as a regular file (status ${odd.status}, mode ${odd.mode})` };
  const open = openBounty(bounties, id);
  if (open.error) return { ...res, id, reason: open.error };
  return { ...res, ok: true, id };
}

// ---------------------------------------------------------------- who is paid

const DAY = 86_400_000;

/** The GitHub owner of a bounty's target repository (its `repo` URL), lowercased: rule 11's author. */
export const repoOwner = (bounty) => /^https:\/\/github\.com\/([^/]+)\//.exec(bounty?.repo ?? '')?.[1]?.toLowerCase() ?? null;

/** The policy's winner among submissions to one bounty, decided at `now`. submissions: payout records ([{ pr, userId,
 *  login, payTo, pushedAt, accountCreatedAt, ok }], see payoutRecord); priorWins: the paid ledger across all bounties as
 *  it stands at `now` ([{ userId, payTo, at }], at = payment time), plus every award already decided but not yet paid
 *  (at = its decision time). Decisions run one at a time, each adding its award to that list before the next.
 *  Rules (registry/fund-policy.md 3, 8, 10, 11): priority is the push time of the passing commit (ties: lower PR number);
 *  an account under 30 days old at push time is not eligible; nor is `author`, the GitHub owner of the bounty's target
 *  repository (repoOwner; compared to login without case, so pass it whenever the bounty is known); quota is separate from priority: a solver (same GitHub
 *  user id, or same payout address) paid 3 times in the 7 days up to `now` is queued, and wins only if no eligible,
 *  unqueued solver passed within 72 hours after the queued proof's push time. login is display only: it can change.
 *  Returns { winner, pending, ranked } where pending means a queued proof's 72 hours have not run out at `now`. */
export function pickWinner({ submissions, priorWins = [], now = Date.now(), author = null }) {
  const t = (s) => Date.parse(s);
  const same = (w, s) => (Number.isSafeInteger(s.userId) && w.userId === s.userId) || w.payTo === s.payTo;
  const ranked = submissions.filter((s) => s.ok).map((s) => {
    const age = (t(s.pushedAt) - t(s.accountCreatedAt)) / DAY;
    const wins = priorWins.filter((w) => same(w, s) && t(w.at) <= now && t(w.at) > now - 7 * DAY).length;
    const own = !!author && String(s.login ?? '').toLowerCase() === author.toLowerCase();
    const eligible = age >= 30 && !own;
    const reason = own ? 'author of the target repository (rule 11)' : !(age >= 30) ? 'account under 30 days old' : wins >= 3 ? 'queued: paid 3 times in the 7 days to the decision' : null;
    return { ...s, eligible, queued: eligible && wins >= 3, reason };
  }).sort((a, b) => t(a.pushedAt) - t(b.pushedAt) || a.pr - b.pr);
  const firstFree = ranked.find((s) => s.eligible && !s.queued);
  for (const q of ranked.filter((s) => s.queued)) {
    if (firstFree && t(firstFree.pushedAt) < t(q.pushedAt)) break;
    if (firstFree && t(firstFree.pushedAt) <= t(q.pushedAt) + 3 * DAY) break;
    if (!firstFree && now < t(q.pushedAt) + 3 * DAY) return { winner: null, pending: q, ranked };
    return { winner: q, pending: null, ranked };
  }
  return { winner: firstFree ?? null, pending: null, ranked };
}

// ---------------------------------------------------------------- Lean stages

const exe = (tool) => {
  const local = join(homedir(), '.elan', 'bin', process.platform === 'win32' ? `${tool}.exe` : tool);
  return existsSync(local) ? local : tool;
};

function run(cmd, args, { cwd, leanPath, timeoutMin = 30, input } = {}) {
  const env = { ...process.env };
  delete env.LEAN_PATH;
  if (leanPath) env.LEAN_PATH = leanPath.join(delimiter);
  const r = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMin * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}${r.signal ? `\nkilled by ${r.signal}` : ''}`;
  return { status: r.error || r.signal ? (r.status ?? 127) || 127 : r.status, out };
}

/** The first error lines of a Lean or lake run, for a reason string. */
export const firstError = (out) => (out.split('\n').find((l) => /error/i.test(l)) ?? out.trim().split('\n').at(-1) ?? '').trim().slice(0, 400);

/** A module folder holding one source file and the toolchain pin, so elan picks the bounty's Lean. */
function moduleDir(dir, module, source, toolchain) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'lean-toolchain'), `${toolchain}\n`);
  writeFileSync(join(dir, `${module}.lean`), source);
}

/** Lean's own version line must name the bounty's toolchain. */
function leanVersionError(cwd, toolchain, runFn = run) {
  const r = runFn(exe('lean'), ['--version'], { cwd, timeoutMin: 5 });
  const want = toolchain.replace(/^leanprover\/lean4:v/, '');
  if (r.status !== 0) return { code: 2, reason: `no Lean toolchain: install elan (https://github.com/leanprover/elan), then run this again (${firstError(r.out)})` };
  return r.out.includes(`version ${want}`) ? null : { code: 1, reason: `lean reports "${r.out.trim().split('\n')[0]}", the bounty needs ${toolchain}` };
}

/** True when the package's lake-manifest.json pins mathlib (directly or through a dependency such as Aeneas). */
export function usesMathlib(pkg) {
  const f = join(pkg, 'lake-manifest.json');
  if (!existsSync(f)) return false;
  try { return (JSON.parse(readFileSync(f, 'utf8')).packages ?? []).some((p) => p?.name === 'mathlib'); } catch { return false; }
}

/** (c) Clean clone at the pinned commit, `lake build` of the package and of every module the submission imports,
 *  then the published statement elaborated with `sorry` as its own module. Runs the target repository's code, never
 *  the submission's. Returns { ok, pkg, extra (the submission imports it built), seconds, reason }. */
export function stageTarget(b, work, { imports = [], allowFile = false, src = join(work, 'src'), keep = false, runFn = run } = {}) {
  const t0 = Date.now();
  const fail = (reason, code = 1) => ({ name: 'build', ok: false, stage: 'target', reason, code });
  const bad = targetError(b, { allowFile });
  if (bad) return fail(bad);
  const head = () => runFn('git', ['-C', src, 'rev-parse', 'HEAD'], { timeoutMin: 1 }).out.trim();
  const dirty = () => runFn('git', ['-C', src, 'status', '--porcelain', '--untracked-files=all'], { timeoutMin: 2 }).out.trim();
  // keep: a folder the user owns (`bounty get`) is never deleted; it must already be the clone at the commit.
  if (keep && existsSync(src) && head() !== b.commit) return fail(`${src} exists and is not a clone of ${b.repo} at ${b.commit}; pass another --dir`);
  if (!existsSync(src) || (!keep && (head() !== b.commit || dirty()))) {
    rmSync(src, { recursive: true, force: true });
    const hooks = mkdtempSync(join(tmpdir(), 'ldb-nohooks-'));
    const c = runFn('git', ['-c', `core.hooksPath=${hooks}`, 'clone', '--quiet', b.repo, src], { timeoutMin: 15 });
    if (c.status !== 0) return fail(`git clone ${b.repo} failed: ${firstError(c.out)}`);
    const k = runFn('git', ['-C', src, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', b.commit, '--'], { timeoutMin: 5 });
    if (k.status !== 0 || head() !== b.commit) return fail(`could not check out ${b.commit}: ${firstError(k.out)}`);
  }
  const pkg = resolve(src, b.package_dir ?? '.');
  if (relative(src, pkg).startsWith('..')) return fail('package_dir leaves the repository');
  const tc = existsSync(join(pkg, 'lean-toolchain')) ? readFileSync(join(pkg, 'lean-toolchain'), 'utf8').trim() : '';
  if (tc !== b.toolchain) return fail(`the package's lean-toolchain is "${tc}", the bounty pins ${b.toolchain}`);
  const v = leanVersionError(pkg, b.toolchain, runFn);
  if (v) return fail(v.reason, v.code);
  // Mathlib from source takes hours; its oleans come from Mathlib's own cache, as every Mathlib project gets them.
  if (usesMathlib(pkg)) {
    const c = runFn(exe('lake'), ['exe', 'cache', 'get'], { cwd: pkg, timeoutMin: 30 });
    if (c.status !== 0) return fail(`lake exe cache get (the Mathlib cache) failed at ${b.commit}: ${firstError(c.out)}`);
  }
  const lake = runFn(exe('lake'), ['build'], { cwd: pkg, timeoutMin: 60 });
  if (lake.status !== 0) return fail(`lake build of the target failed at ${b.commit}: ${firstError(lake.out)}`);
  const core = /^(Init|Lean|Std|Lake)(\.|$)/;
  const extra = [...new Set(imports)].filter((m) => MODULE.test(m) && !core.test(m) && !m.startsWith('LeanDirectoryBounty'));
  for (const m of extra) {
    const r = runFn(exe('lake'), ['build', `+${m}`], { cwd: pkg, timeoutMin: 60 });
    if (r.status !== 0) return fail(`import ${m}: lake could not build it in the target package (${firstError(r.out)})`);
  }
  const roots = packageDirs(pkg).map((d) => d.dir);
  const exp = join(work, 'expected');
  moduleDir(exp, EXPECTED_MODULE, `${b.statement}\n`, b.toolchain);
  const e = runFn(exe('lean'), ['-o', `${EXPECTED_MODULE}.olean`, `${EXPECTED_MODULE}.lean`], { cwd: exp, leanPath: roots, timeoutMin: 30 });
  if (e.status !== 0 || !existsSync(join(exp, `${EXPECTED_MODULE}.olean`))) return fail(`the published statement does not elaborate at the pinned commit (a broken bounty, tell the fund): ${firstError(e.out)}`);
  return { name: 'build', ok: true, stage: 'target', pkg, extra, seconds: Math.round((Date.now() - t0) / 1000) };
}

export const CLOSURE_LEAN = join(ROOT, 'scripts', 'bounty-closure.lean');
// What Lean reads to import a module: the module system splits an .olean in three and keeps compiled IR in .ir with
// its .ir.sig. Without the .ir.sig an imported initializer (Aeneas.Std.Global's) is an unknown declaration.
const LEAN_READS = ['.olean', '.olean.server', '.olean.private', '.ir', '.ir.sig'];

/** Copy of a built target for the CI artifact, in the layout packageDirs reads: the manifest, the toolchain pin and,
 *  for each module in the import closure of `modules` (the statement's and the submission's imports, found by
 *  scripts/bounty-closure.lean), the files Lean reads. A whole Mathlib build is about 6.5 GB; the closure of an
 *  Aeneas target is about 1.3 GB, so the artifact fits the runner's disk and the proof and audit jobs download less. */
export function exportTarget(pkg, out, modules, { runFn = run } = {}) {
  rmSync(out, { recursive: true, force: true });
  const dirs = packageDirs(pkg).map((d) => d.dir);
  const r = runFn(exe('lean'), ['--run', CLOSURE_LEAN, [...new Set(modules)].join(','), ...dirs], { cwd: pkg, timeoutMin: 30 });
  const lines = r.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (r.status !== 0 || lines.at(-1) !== 'DONE') throw new Error(`could not list the target's import closure: ${firstError(r.out)}`);
  for (const f of lines.slice(0, -1)) {
    const olean = resolve(f);
    const d = dirs.find((x) => !relative(x, olean).startsWith('..') && !isAbsolute(relative(x, olean)));
    if (!d || !olean.endsWith('.olean')) throw new Error(`the import closure lists ${f}, outside the target's packages`);
    for (const ext of LEAN_READS) {
      const src = olean.slice(0, -'.olean'.length) + ext;
      if (existsSync(src)) { mkdirSync(dirname(join(out, relative(pkg, src))), { recursive: true }); cpSync(src, join(out, relative(pkg, src))); }
    }
  }
  for (const f of ['lean-toolchain', 'lake-manifest.json']) if (existsSync(join(pkg, f))) cpSync(join(pkg, f), join(out, f));
}

/** sha256 over every file under <dir>/target and <dir>/expected (the target artifact): sorted relative paths and their
 *  sha256. The target job prints it as a job output; the audit recomputes it over what it downloaded. */
export function targetDigest(dir) {
  const rows = [];
  for (const top of ['target', 'expected']) {
    if (!existsSync(join(dir, top))) throw new Error(`the target artifact is missing ${top}/`);
    // shortcut: a symlinked folder is not descended, so it mismatches (fails closed); exportTarget makes none today.
    for (const e of readdirSync(join(dir, top), { recursive: true, withFileTypes: true })) {
      const p = join(e.parentPath, e.name);
      if (statSync(p).isFile()) rows.push(`${relative(dir, p).split(sep).join('/')}\0${sha256(readFileSync(p))}\n`);
    }
  }
  return sha256(rows.sort().join(''));
}

/** The audit's first check: the target and reference modules it is about to trust are byte for byte what the target
 *  job built, by the digest that job published as a job output. A missing or changed artifact fails closed. */
export function checkTargetArtifact(dir, digest) {
  const res = { name: 'target_artifact', ok: false };
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return { ...res, reason: `no valid target digest was passed (${digest})` };
  let got;
  try { got = targetDigest(dir); } catch (e) { return { ...res, reason: e.message }; }
  return got === digest ? { ...res, ok: true, digest } : { ...res, reason: `the target artifact's digest is ${got}, the target job published ${digest}` };
}

/** (c) The submission elaborated as its own module against the built target. Runs the submission's code: in CI this
 *  stage has its own job, which hands the audit nothing but the module's .olean. */
export function stageProof(b, proofText, targetDir, work) {
  const t0 = Date.now();
  const dir = join(work, 'proof');
  moduleDir(dir, PROOF_MODULE, proofText, b.toolchain);
  const r = run(exe('lean'), ['-o', `${PROOF_MODULE}.olean`, `${PROOF_MODULE}.lean`], { cwd: dir, leanPath: packageDirs(targetDir).map((d) => d.dir), timeoutMin: 30 });
  const seconds = Math.round((Date.now() - t0) / 1000);
  if (r.status !== 0 || !existsSync(join(dir, `${PROOF_MODULE}.olean`))) return { name: 'build', ok: false, stage: 'proof', seconds, reason: `Proof.lean does not compile: ${firstError(r.out).replaceAll(PROOF_MODULE, 'Proof')}` };
  return { name: 'build', ok: true, stage: 'proof', seconds, warnings: (r.out.match(/warning:/g) ?? []).length };
}

/** Marker lines of scripts/bounty-audit.lean that carry `nonce`; anything else is ignored. */
export function parseBountyAudit(out, nonce) {
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error('parseBountyAudit needs a 32-hex nonce');
  const get = (tag) => [...out.matchAll(new RegExp(`^LDB ${nonce} ${tag} ?(.*)$`, 'gm'))].map((m) => m[1].trim());
  if (!get('DONE').length) return null;
  const [kind, module] = (get('FOUND')[0] ?? 'none -').split(' ');
  const [same, diff] = (get('SAME')[0] ?? 'false not-run').split(' ');
  const ax = get('AXIOMS')[0];
  return {
    kind, module, same: same === 'true', difference: diff === '-' ? null : diff ?? null,
    axioms: ax ? ax.split(',').filter(Boolean).sort() : null,
    importsExpected: get('IMPORTS_EXPECTED')[0] !== 'false',
    bad: get('BAD').map((x) => { const [decl, axiom] = x.split(' '); return { decl, axiom }; }),
    init: get('INIT'), moduleMissing: get('MODULE').length > 0,
  };
}

/** The audit verdict as checks: (d) axioms, (e) type. Pure, so each gate is tested. */
export function auditChecks(a, theorem) {
  if (!a) return [{ name: 'axioms', ok: false, reason: 'the audit program did not finish' }, { name: 'type', ok: false, reason: 'the audit program did not finish' }];
  const ax = { name: 'axioms', ok: false, axioms: a.axioms };
  const bad = (a.axioms ?? []).filter((x) => !ALLOWED.includes(x));
  if (a.moduleMissing) ax.reason = 'the submission module did not load';
  else if (a.kind === 'none') ax.reason = `Proof.lean does not declare ${theorem} (an \`example\`, a private theorem or a different name declares nothing under that name)`;
  else if (a.kind !== 'theorem') ax.reason = `${theorem} is a ${a.kind}, not a theorem`;
  else if (a.module !== PROOF_MODULE) ax.reason = `${theorem} is declared in ${a.module}, not in Proof.lean`;
  else if (bad.length) ax.reason = `${theorem} depends on ${bad.join(', ')}; only ${ALLOWED.join(', ')} are allowed`;
  else if (a.bad.length) ax.reason = `${a.bad[0].decl} in Proof.lean depends on ${a.bad[0].axiom}; every declaration in the file must rest on ${ALLOWED.join(', ')} only`;
  else if (a.init.length) ax.reason = `Proof.lean registers code to run on import (${a.init[0]})`;
  else ax.ok = true;
  const ty = { name: 'type', ok: false };
  if (a.importsExpected) ty.reason = 'Proof.lean imports the checker\'s reference module';
  else if (!a.same) ty.reason = a.difference === 'type' ? 'the theorem\'s elaborated type differs from the published statement\'s (an extra import or earlier command may change how it elaborates)'
    : a.difference === 'expected-missing' || a.difference === 'not-run' ? 'there is no theorem to compare with the published statement'
    : `the theorem's type uses ${a.difference}, which is not the same declaration as in the published statement`;
  else ty.ok = true;
  return [ax, ty];
}

/** (d)(e)(f) The audit program over the two modules, then leanchecker over the submission module. Runs no code of
 *  the submission or the target: modules load with extensions and initializers off. */
export function stageAudit(b, targetDir, work, { runFn = run } = {}) {
  const { theorem } = parseStatement(b.statement);
  // The proof folder comes from the run that executed the submission, so only its own .olean is taken from it: an extra
  // .olean there could stand in for the reference module or for an import whose declarations leanchecker would trust.
  const only = join(work, 'proof-olean');
  rmSync(only, { recursive: true, force: true });
  mkdirSync(only, { recursive: true });
  writeFileSync(join(only, 'lean-toolchain'), `${b.toolchain}\n`);
  if (existsSync(join(work, 'proof', `${PROOF_MODULE}.olean`))) cpSync(join(work, 'proof', `${PROOF_MODULE}.olean`), join(only, `${PROOF_MODULE}.olean`));
  // The reference module before the submission, so a name in both resolves to the trusted one.
  const roots = [...packageDirs(targetDir).map((d) => d.dir), join(work, 'expected'), only];
  const nonce = randomBytes(16).toString('hex');
  const cwd = only;
  const r = runFn(exe('lean'), ['--run', AUDIT_LEAN, nonce, theorem, PROOF_MODULE, EXPECTED_MODULE, ...roots], { cwd, timeoutMin: 30 });
  const parsed = r.status === 0 ? parseBountyAudit(r.out, nonce) : null;
  const checks = auditChecks(parsed, theorem);
  if (!parsed) checks[0].reason += `: ${firstError(r.out)}`;
  const replayRoots = roots.filter((r) => r !== join(work, 'expected')); // the reference module is not needed to replay the submission
  const replay = kernelReplay((_cmd, args) => {
    let x = runFn(exe('leanchecker'), [args.at(-1)], { cwd, leanPath: replayRoots, timeoutMin: 60 });
    // leanchecker can segfault while importing a large closure (lean4#17082); --fresh replays it all, strictly more.
    if (x.status === 139 || x.status === 3221225477 || /SIGSEGV/.test(x.out)) x = runFn(exe('leanchecker'), ['--fresh', args.at(-1)], { cwd, leanPath: replayRoots, timeoutMin: 90 });
    return x;
  }, cwd, [PROOF_MODULE], { lakeStatus: 0, auditRan: true });
  checks.push(replay.ok ? { name: 'replay', ok: true, tool: 'leanchecker' } : { name: 'replay', ok: false, tool: 'leanchecker', reason: `the kernel replay of Proof.lean failed (exit ${replay.exitCode}): ${firstError(replay.log ?? '')}` });
  return checks;
}

// ---------------------------------------------------------------- verdicts

export function verdict(b, checks, extra = {}) {
  let theorem = null;
  try { theorem = parseStatement(b?.statement).theorem; } catch {}
  const ran = checks.filter((c) => !c.skipped);
  return { ok: ran.length > 0 && ran.every((c) => c.ok === true), id: b?.id ?? null, theorem, commit: b?.commit ?? null, toolchain: b?.toolchain ?? null, ...extra, checks, notChecked: NOT_CHECKED };
}

// The Solana network PAYOUT.txt was checked against (payout_account reads mainnet unless SOLANA_RPC_URL says otherwise).
export const NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

/** The fields the payout rail reads (docs/bounties/PAYOUTS.md on bo-x402: bounty, proofSha256, commit, payTo, network,
 *  checkedAt), plus statementSha256, bountySha256, base, pushedAt, pr, userId, login and the verdict. proofSha256 is
 *  over Proof.lean's exact bytes, statementSha256 over the published statement's exact text, bountySha256 over the
 *  bounty's registry entry as JSON (target repo, commit, package, toolchain, statement). `commit` is the pull
 *  request's head commit, unlike the verdict's top-level `commit`, which is the target repository's pinned commit;
 *  `base` is the merge commit's first parent, the base branch whose checker ran. GitHub fields are null outside CI. */
export function withRecord(v, b, proofBytes, gh = {}) {
  const payTo = v.checks.find((c) => c.name === 'payout' && c.ok)?.address ?? null;
  v.record = {
    bounty: b?.id ?? null, proofSha256: proofBytes ? sha256(proofBytes) : null, statementSha256: b?.statement ? sha256(b.statement) : null,
    bountySha256: b?.statement ? sha256(JSON.stringify(b)) : null, base: gh.base ?? null,
    commit: gh.commit ?? null, pushedAt: gh.pushedAt ?? null, pr: gh.pr ?? null, userId: gh.userId ?? null, login: gh.login ?? null, payTo, network: NETWORK,
    ok: v.ok, checkedAt: new Date().toISOString(), ...(gh.accountCreatedAt !== undefined && { accountCreatedAt: gh.accountCreatedAt, run: gh.run ?? null }),
    // The exact bytes the checker passed, at the pull request's head commit (served for any commit of the fork network).
    ...(gh.repo && gh.commit && b?.id && { proofUrl: `https://raw.githubusercontent.com/${gh.repo}/${gh.commit}/bounties/${b.id}/Proof.lean` }),
  };
  return v;
}

// Every check each stage must have run and passed before its verdict can be signed.
export const GATE_CHECKS = ['files', 'head', 'payout', 'payout_account', 'header', 'forbidden'];
export const AUDIT_CHECKS = ['target_artifact', 'payout', 'header', 'forbidden', 'axioms', 'type', 'replay'];

function requireChecks(stage, v, names) {
  if (!Array.isArray(v.checks)) throw new Error(`the ${stage} verdict has no checks`);
  for (const n of names) {
    const c = v.checks.filter((x) => x?.name === n);
    if (c.length !== 1 || c[0].ok !== true || c[0].skipped) throw new Error(`${stage} check ${n} is missing, skipped, repeated or did not pass`);
  }
  const bad = v.checks.find((c) => c?.ok !== true || c.skipped);
  if (bad) throw new Error(`${stage} check ${bad?.name} failed or was skipped`);
}

/** The record a trusted signing step may sign: the gate verdict (pull_request_target, base-branch code; source of
 *  pushedAt, pr, userId, login, account age) and the audit verdict (pull_request run) for the same head commit, each
 *  with every mandatory check passed, agreeing on bounty, bounty entry, base, proof bytes, statement and payout
 *  address. Throws with the reason otherwise. This checks the two JSON files, not who produced them: the signer must
 *  take them from the expected workflow runs (see docs/bounties/CHECKER.md, Signing). */
export function payoutRecord(gate, audit) {
  const g = gate?.record, a = audit?.record;
  if (gate?.stage !== 'gate' || audit?.stage !== 'audit' || !g || !a) throw new Error('need a gate verdict and an audit verdict');
  if (!(gate.ok === true && g.ok === true)) throw new Error('the gate did not pass');
  if (!(audit.ok === true && a.ok === true)) throw new Error('the audit did not pass');
  requireChecks('gate', gate, GATE_CHECKS);
  requireChecks('audit', audit, AUDIT_CHECKS);
  const hex = (n) => (x) => typeof x === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(x);
  const valid = { commit: hex(40), base: hex(40), proofSha256: hex(64), statementSha256: hex(64), bountySha256: hex(64), bounty: (x) => typeof x === 'string' && x !== '', payTo: (x) => typeof x === 'string' && x !== '', network: (x) => x === NETWORK };
  for (const [k, ok] of Object.entries(valid)) {
    if (!ok(g[k]) || g[k] !== a[k]) throw new Error(`gate and audit disagree on ${k}, or it is malformed: ${g[k]} vs ${a[k]}`);
  }
  const iso = (x) => typeof x === 'string' && Number.isFinite(Date.parse(x));
  const id = (x) => Number.isSafeInteger(x) && x > 0;
  for (const [k, ok] of [['pushedAt', iso], ['accountCreatedAt', iso], ['pr', id], ['userId', id], ['login', (x) => typeof x === 'string' && x !== '']]) {
    if (!ok(g[k])) throw new Error(`the gate record's ${k} is missing or malformed: ${g[k]}`);
  }
  return { ...g, checkedAt: a.checkedAt };
}

// ---------------------------------------------------------------- the signed verdict (docs/bounties/PAYOUTS.md)

export const LDR_MINT = '63SErNtBMa4oM2P2QFFu62YTzuNQCtxwBufH5rLHpump';
export const LDR_DECIMALS = 6;

/** pushedAt: when the passing head commit first reached this repository's pull request, set by GitHub, never by the
 *  author. GitHub creates a check suite for a pull request's head commit in the base repository when the push or the
 *  opening arrives, so the earliest check suite created for that commit here is that moment. `suites` is the body of
 *  GET /repos/<repo>/commits/<sha>/check-suites. Throws when there is none yet (re-run the gate). */
export function pushedAtFromSuites(suites, headSha) {
  const times = (suites?.check_suites ?? []).filter((s) => s?.head_sha === headSha).map((s) => Date.parse(s.created_at)).filter(Number.isFinite);
  if (!/^[0-9a-f]{40}$/.test(headSha ?? '') || !times.length) throw new Error(`no check suite for ${headSha} in this repository yet; re-run the gate`);
  return new Date(Math.min(...times)).toISOString().replace('.000Z', 'Z');
}

/** A bounty's reward_ldr (a decimal string of $LDR, up to 6 places, fixed at opening) as raw units. */
export function ldrRaw(reward) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(typeof reward === 'string' ? reward : '');
  if (!m) throw new Error(`reward_ldr ${JSON.stringify(reward)} is not a decimal string of $LDR with at most 6 places`);
  const raw = BigInt(m[1]) * 10n ** 6n + BigInt((m[2] ?? '').padEnd(6, '0'));
  if (raw <= 0n) throw new Error('reward_ldr must be more than 0');
  return raw.toString();
}

/** The fields the payout rail signs (packages/x402-payout/src/order.mjs FIELDS: the eleven payment fields plus the
 *  solver's user id, login, account creation time and pull request, so the payer can apply rules 8 and 10 and the beta
 *  cohort from signed data), from a payoutRecord and the bounty entry. The amount is the bounty's reward_ldr, so a bounty whose reward has not been bought yet cannot be signed. */
export function verdictFields(record, bounty) {
  if (!record?.proofUrl) throw new Error('the record has no proofUrl (the gate ran without --repo)');
  if (bounty?.id !== record.bounty) throw new Error(`the bounty entry is ${bounty?.id}, the record is for ${record.bounty}`);
  return {
    accountCreatedAt: record.accountCreatedAt, amount: ldrRaw(bounty.reward_ldr), bounty: record.bounty, checkedAt: record.checkedAt, commit: record.commit,
    decimals: LDR_DECIMALS, login: record.login, mint: LDR_MINT, network: record.network, payTo: record.payTo, pr: record.pr, proofSha256: record.proofSha256,
    proofUrl: record.proofUrl, pushedAt: record.pushedAt, userId: record.userId,
  };
}

/** (a)(b)(g) The checks that need no Lean. */
export function staticChecks(b, proofText, payoutText) {
  let header;
  try { header = checkHeader(proofText, b.statement); } catch (e) { header = { name: 'header', ok: false, reason: e.message }; }
  const problems = scanForbidden(proofText);
  return [
    payoutText === undefined ? { name: 'payout', ok: null, skipped: true, reason: 'no PAYOUT.txt next to Proof.lean; the pull request needs one' } : checkPayout(payoutText),
    header,
    problems.length ? { name: 'forbidden', ok: false, problems, reason: `line ${problems[0].line}: ${problems[0].construct} ("${problems[0].text}")` } : { name: 'forbidden', ok: true },
  ];
}

/** Every check in one process: what `lean-solana bounty check` runs. Lean steps run only when the fast ones pass. */
const verdictOf = (...a) => verdict(...a);
export async function checkBounty(b, proofDir, { work, allowFile = false, rpc = true, log = () => {} } = {}) {
  const read = (f) => (existsSync(join(proofDir, f)) ? readFileSync(join(proofDir, f)) : undefined);
  const proofBytes = read('Proof.lean');
  const verdict = (checks, extra) => withRecord(verdictOf(b, checks, extra), b, proofBytes);
  if (proofBytes === undefined) return verdict([{ name: 'header', ok: false, reason: `no Proof.lean in ${proofDir}` }]);
  const proofText = proofBytes.toString('utf8');
  const checks = staticChecks(b, proofText, read('PAYOUT.txt')?.toString('utf8'));
  if (rpc && checks[0].ok) checks.splice(1, 0, await checkPayoutAccount(checks[0].address));
  if (checks.some((c) => c.ok === false)) return verdict(checks);
  work ??= join(tmpdir(), 'lean-directory-bounty', `${b.id}-${b.commit.slice(0, 12)}`);
  mkdirSync(work, { recursive: true });
  log(`building ${b.repo} at ${b.commit.slice(0, 12)} in ${work}`);
  const target = stageTarget(b, work, { imports: leanImports(stripLean(proofText)).modules, allowFile });
  if (!target.ok) return verdict([...checks, target], { exitCode: target.code });
  log('compiling Proof.lean');
  const proof = stageProof(b, proofText, target.pkg, work);
  if (!proof.ok) return verdict([...checks, proof]);
  log('auditing and replaying');
  return verdict([...checks, { ...proof, seconds: target.seconds + proof.seconds }, ...stageAudit(b, target.pkg, work)]);
}

// ---------------------------------------------------------------- CI plumbing

/** The submission in a merge commit, read from git objects (never the working tree): { files, id, bounty, proofText, payoutText }. */
export function readSubmission(rev, bounties, cwd = ROOT) {
  const diff = run('git', ['diff', '--raw', '--no-renames', '--no-abbrev', `${rev}^1`, rev], { cwd, timeoutMin: 2 });
  if (diff.status !== 0) return { files: { name: 'files', ok: false, reason: `could not diff ${rev}: ${firstError(diff.out)}` } };
  const files = checkFiles(diff.out, bounties);
  if (!files.ok) return { files };
  // Exact bytes from stdout alone: proofSha256 is over them, and a git warning on stderr must not become part of the file.
  const show = (f) => {
    const r = spawnSync('git', ['show', `${rev}:bounties/${files.id}/${f}`], { cwd, maxBuffer: 4 * MAX_PROOF_BYTES });
    if (r.status !== 0) throw new Error(`git show ${f} failed`);
    return r.stdout;
  };
  const proofBytes = show('Proof.lean');
  return { files, id: files.id, bounty: openBounty(bounties, files.id).bounty, proofBytes, proofText: proofBytes.toString('utf8'), payoutText: show('PAYOUT.txt').toString('utf8'),
    head: run('git', ['rev-parse', `${rev}^2`], { cwd, timeoutMin: 1 }).out.trim(), base: run('git', ['rev-parse', `${rev}^1`], { cwd, timeoutMin: 1 }).out.trim() };
}

const loadBounties = (file) => JSON.parse(readFileSync(file ?? join(ROOT, 'registry', 'bounties.json'), 'utf8'));

function emit(v, { json, out }) {
  if (out) writeFileSync(out, `${JSON.stringify(v, null, 2)}\n`);
  if (json) console.log(JSON.stringify(v, null, 2));
  else {
    console.log(`${v.ok ? 'PASS' : 'FAIL'} ${v.id ?? ''} ${v.theorem ?? ''}`.trim());
    for (const c of v.checks) console.log(`  ${c.skipped ? 'skip' : c.ok ? 'ok  ' : 'FAIL'}  ${c.name}${c.reason ? `: ${c.reason}` : ''}${c.axioms ? ` [${c.axioms.join(', ')}]` : ''}`);
    console.log(`  not checked: ${v.notChecked}`);
  }
  return v.ok ? 0 : v.exitCode ?? 1;
}

export async function main(argv) {
  const { values: f, positionals: pos } = parseArgs({ args: argv, allowPositionals: true, options: {
    json: { type: 'boolean' }, work: { type: 'string' }, bounties: { type: 'string' }, out: { type: 'string' }, merge: { type: 'string' },
    'head-sha': { type: 'string' }, pr: { type: 'string' }, author: { type: 'string' }, 'author-created': { type: 'string' },
    'pushed-at': { type: 'string' }, run: { type: 'string' }, 'author-id': { type: 'string' }, repo: { type: 'string' }, 'target-digest': { type: 'string' }, 'no-rpc': { type: 'boolean' } } });
  const bounties = loadBounties(f.bounties);
  if (pos[0] === 'record') {
    // For the trusted signing step: the combined record, or exit 1 with the reason. Signing is not done here.
    console.log(JSON.stringify(payoutRecord(JSON.parse(readFileSync(pos[1], 'utf8')), JSON.parse(readFileSync(pos[2], 'utf8'))), null, 2));
    return 0;
  }
  if (pos[0] === 'winner') {
    // now is the decision time (ISO string or ms), default the moment this runs; the quota is counted up to it.
    const w = JSON.parse(readFileSync(pos[1], 'utf8'));
    if (typeof w.now === 'string') w.now = Date.parse(w.now);
    if (w.now !== undefined && !Number.isFinite(w.now)) throw new Error('now must be an ISO time or milliseconds');
    console.log(JSON.stringify(pickWinner(w), null, 2));
    return 0;
  }
  if (pos[0] === 'pushed-at') {
    // CI: pushedAt for the gate, from the check suites GitHub created for the head commit in this repository.
    console.log(pushedAtFromSuites(JSON.parse(readFileSync(pos[1], 'utf8')), pos[2]));
    return 0;
  }
  if (pos[0] === 'digest') {
    // The target job's output: the digest of the target artifact it is about to upload.
    console.log(targetDigest(resolve(pos[1])));
    return 0;
  }
  if (pos[0] === 'gate') {
    // Trusted CI job: base-branch code, the pull request read as data, no Lean.
    const sub = readSubmission(f.merge, bounties);
    const checks = [sub.files];
    checks.push(sub.head && sub.head === f['head-sha'] ? { name: 'head', ok: true } : { name: 'head', ok: false, reason: `the merge ref is for ${sub.head}, the event for ${f['head-sha']}: the pull request moved, a newer run checks it` });
    if (sub.files.ok) {
      checks.push(...staticChecks(sub.bounty, sub.proofText, sub.payoutText));
      if (checks.find((c) => c.name === 'payout')?.ok) checks.push(await checkPayoutAccount(sub.payoutText.trim()));
    }
    // pushedAt, pr and login come from the event payload (the workflow passes them), never the runner clock.
    // userId is the account's numeric id (logins can be renamed and reused); login is kept for display.
    const gh = { commit: f['head-sha'] ?? null, base: sub.base ?? null, pushedAt: f['pushed-at'] ?? null, pr: Number(f.pr) || null, userId: Number(f['author-id']) || null, login: f.author ?? null, accountCreatedAt: f['author-created'] ?? null, run: f.run ?? null,
      ...(f.repo && { repo: /^[\w.-]+\/[\w.-]+$/.test(f.repo) ? f.repo : (() => { throw new Error('--repo must be <owner>/<repo>'); })() }) };
    return emit(withRecord(verdict(sub.bounty ?? { id: sub.files.id }, checks, { stage: 'gate' }), sub.bounty, sub.proofBytes, gh), f);
  }
  if (pos[0] === 'stage') {
    const sub = readSubmission(f.merge, bounties);
    if (!sub.files.ok) return emit(verdict({ id: sub.files.id }, [sub.files], { stage: pos[1] }), f);
    const b = sub.bounty;
    const work = resolve(f.work);
    if (pos[1] === 'target') {
      const t = stageTarget(b, work, { imports: leanImports(stripLean(sub.proofText)).modules });
      if (t.ok) exportTarget(t.pkg, join(work, 'out', 'target'), [...parseStatement(b.statement).imports, ...t.extra]);
      delete t.extra;
      if (t.ok) cpSync(join(work, 'expected'), join(work, 'out', 'expected'), { recursive: true });
      return emit(verdict(b, [t], { stage: 'target' }), f);
    }
    if (pos[1] === 'proof') return emit(verdict(b, [stageProof(b, sub.proofText, join(work, 'target'), work)], { stage: 'proof' }), f);
    if (pos[1] === 'audit') {
      // Nothing from the target artifact is trusted until it matches the digest the target job published.
      const art = checkTargetArtifact(work, f['target-digest']);
      const checks = [art, ...staticChecks(b, sub.proofText, sub.payoutText), ...(art.ok ? stageAudit(b, join(work, 'target'), work) : [])];
      return emit(withRecord(verdict(b, checks, { stage: 'audit' }), b, sub.proofBytes, { commit: sub.head, base: sub.base }), f);
    }
    throw new Error('stage must be target, proof or audit');
  }
  const [id, proofDir] = pos;
  const open = openBounty(bounties, id);
  if (open.error || !proofDir) {
    console.error(open.error ?? 'usage: node scripts/check-bounty.mjs <id> <proof-dir> [--json] [--work <dir>]');
    return 1;
  }
  const v = await checkBounty(open.bounty, resolve(proofDir), { work: f.work && resolve(f.work), rpc: !f['no-rpc'], log: f.json ? () => {} : (s) => console.error(s) });
  return emit(v, f);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
