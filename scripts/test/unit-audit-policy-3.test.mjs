// Audit policy 3, fast tier: gaps the hand mutation sample found in the existing tests (each test names the mutant it kills).
// Report: docs/testing/features/audit-policy-3.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit, AUDIT_POLICY, auditSource, checkLakefile, MIN_TOOLCHAIN, parseAudit, toolchainError } from '../audit-listing.mjs';
import { readFileSync } from 'node:fs';
import { kernelCheckFlags } from '../build-registry.mjs';

const N = 'cd'.repeat(16);
const hx = (s) => Buffer.from(s, 'utf8').toString('hex');

// Catches: the marker regex losing its `$` anchor, so a line with trailing text after a valid marker still counts.
test('a nonce line with anything after a whole marker is malformed', () => {
  const tail = [`LDBAD ${N} ${hx('T')} ${hx('sorryAx')} extra`, `LDAUDIT ${N} theorems=0 named=0 bad=1 init=0 mods=0 dup=0`].join('\n');
  assert.ok(parseAudit(tail, N).malformed.some((l) => l.endsWith(' extra')), 'trailing text after LDBAD');
  const audited = parseAudit(`LDAUDIT ${N} theorems=0 named=0 bad=0 init=0 mods=0 dup=0 ok=1`, N);
  assert.ok(audited === null || audited.malformed.length > 0, 'trailing text after LDAUDIT');
});

// Catches: a counter not incremented next to its marker in the Lean program (e.g. `nInit := nInit`), so LDAUDIT's count
// and the printed lines disagree on every real run. Each counted marker's println follows its own increment.
test('every counted marker in the audit program is printed right after its counter goes up', () => {
  const lines = auditSource(N, ['Poc']).split('\n');
  for (const [tag, counter] of [['LDBAD', 'nBad'], ['LDINIT', 'nInit'], ['LDDUP', 'nDup'], ['LDAX', 'pub']]) {
    const at = lines.findIndex((l) => l.includes(`IO.println s!"${tag} ${N}`));
    assert.ok(at > 0, tag);
    assert.match(lines[at - 1], new RegExp(`\\b${counter} := ${counter} \\+ 1\\b`), `${tag}: ${lines[at - 1]}`);
  }
});

// Catches: dropping the JS-side check that one module name sits in two untrusted package folders. Neither copy is in
// the closure, so the Lean program reports no LDDUP; a user's build could load the copy that was not the one replayed.
test('a module in two untrusted package folders, outside the closure, fails the audit', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ld-ap3-unit-'));
  try {
    const own = join(repo, '.lake', 'build', 'lib', 'lean');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'Poc.olean'), 'poc');
    for (const p of ['a', 'b']) {
      const d = join(repo, '.lake', 'packages', p, '.lake', 'build', 'lib', 'lean');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'Shared.olean'), p);
    }
    writeFileSync(join(repo, 'lake-manifest.json'), JSON.stringify({ packages: [] }));
    const spawn = (bin, _args, opts) => {
      if (/leanchecker/.test(bin)) return { status: 0, stdout: '', stderr: '' };
      const n = opts.input.match(/LDAUDIT ([0-9a-f]{32})/)[1];
      return { status: 0, stderr: '', stdout: `LDMOD ${n} 1 ${hx('Poc')} ${hx(own)} ${hx(join(own, 'Poc.olean'))}\nLDAUDIT ${n} theorems=0 named=0 bad=0 init=0 mods=1 dup=0\n` };
    };
    const res = audit(repo, spawn, {});
    assert.deepEqual(res.dup, ['Shared']);
    assert.equal(res.ok, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// Catches: kernelCheckFlags comparing against an off-by-one policy, which would leave policy-2 records (made before the
// 11 Dec findings) with the "kernel check by us" badge. The registry only holds policy-1 records today.
test('a record one policy old is flagged for re-audit', () => {
  const listing = { slug: 'x', repository: { owner: 'o', repo: 'r' }, version: 'main', install: { lakeRequire: 'name = "x"' } };
  const rec = { commit: 'a'.repeat(40), ref: 'main', ok: true, run: null, policy: AUDIT_POLICY - 1 };
  assert.deepEqual(kernelCheckFlags(rec, listing).reaudit, [`audit policy ${AUDIT_POLICY - 1}, current ${AUDIT_POLICY}`]);
  assert.equal(kernelCheckFlags({ ...rec, policy: AUDIT_POLICY }, listing).reaudit, undefined);
});

// Catches: a toolchain check that accepts any leanprover/lean4:v... (an old release with a known kernel bug picks the
// lean and leanchecker that audit it). Every toolchain a listing or bounty pins today must still pass.
test('toolchains older than MIN_TOOLCHAIN are refused; every pinned toolchain in the registry passes', () => {
  const read = (p) => JSON.parse(readFileSync(new URL(`../../registry/${p}`, import.meta.url), 'utf8'));
  const pinned = new Set([...read('ecosystem.json').map((e) => e.lean?.toolchain), ...Object.values(read('kernel-checks.json')).map((k) => k.toolchain), ...read('bounties.json').bounties.map((b) => b.toolchain)].filter((t) => /^leanprover\/lean4:/.test(t ?? '')));
  assert.ok(pinned.size >= 1);
  for (const t of pinned) assert.equal(toolchainError(t), null, t);
  const min = `leanprover/lean4:v${MIN_TOOLCHAIN.join('.')}`;
  assert.equal(toolchainError(min), null);
  assert.equal(toolchainError('leanprover/lean4:v5.0.0-rc1'), null);
  for (const old of ['leanprover/lean4:v4.29.0', 'leanprover/lean4:v4.9.1', 'leanprover/lean4:v3.99.99', `${min}-rc2`]) assert.match(toolchainError(old), /older than/, old);
  for (const odd of [undefined, '', 'v4.36.0', 'leanprover/lean4:v4.36', 'leanprover/lean4:v4.36.0-nightly', 'leanprover/lean4-nightly:v4.36.0', 'leanprover/lean4:v4.36.0\n']) assert.match(toolchainError(odd), /must be a leanprover\/lean4:vX\.Y\.Z release/, String(odd));
});

// Catches: the audit program matching allowed axioms by name with no check of who declared them. The declaration
// check must run for every constant of a checked module and report through the counted LDBAD marker.
test('a checked module declaring an allowed axiom name itself is reported as LDBAD', () => {
  const src = auditSource(N, ['Pre']);
  const lines = src.split('\n');
  const at = lines.findIndex((l) => l.includes('if ldAllowed.contains name then'));
  assert.ok(at > lines.findIndex((l) => l.includes('for name in env.header.moduleData[i]!.constNames do')), 'inside the declaration loop');
  assert.ok(at > lines.findIndex((l) => l.includes('unless checked do continue')), 'checked modules only, never the toolchain');
  assert.match(lines[at + 1], /nBad := nBad \+ 1/);
  assert.ok(lines[at + 2].includes(`IO.println s!"LDBAD ${N} {ldN name} {ldN name}"`), lines[at + 2]);
});

// Catches: a listing source with `prelude` (no Init) reaching the build. Comments do not count.
test('a prelude source file fails the pre-build listing check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ld-ap4-prelude-'));
  try {
    writeFileSync(join(dir, 'lakefile.toml'), 'name = "pre"\n');
    writeFileSync(join(dir, 'Ok.lean'), '-- no prelude here\n/- prelude in a comment -/\ntheorem Ok.t : True := trivial\n');
    assert.deepEqual(checkLakefile(dir, 'pre'), []);
    mkdirSync(join(dir, 'Sub'));
    writeFileSync(join(dir, 'Sub', 'Pre.lean'), '/- header -/ prelude\ninductive False : Prop\naxiom propext : False\n');
    assert.match(checkLakefile(dir, 'pre').join('\n'), /prelude files \(Sub\/Pre\.lean\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
