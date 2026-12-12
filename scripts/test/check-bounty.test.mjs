// The bounty check's pure gates, each against the attack it exists for. Lean runs in check-bounty-lean.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  auditChecks, checkFiles, NETWORK, payoutRecord, withRecord, checkHeader, checkPayout, checkPayoutAccount, isWalletKey, leanImports, normalizeWs, openBounty,
  parseBountyAudit, parseStatement, payoutAccountError, pickWinner, scanForbidden, stageTarget, staticChecks, stripLean, targetError, verdict,
} from '../check-bounty.mjs';
import * as CB from '../check-bounty.mjs';
import { encodeBase58, findProgramAddress } from '../../packages/mint-proof/src/index.mjs';
import { packageDirs } from '../audit-listing.mjs';

const { checkTargetArtifact, targetDigest } = CB;
const packageDirsOf = (d) => packageDirs(d).map((x) => x.dir);

const BOUNTIES = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'registry', 'bounties.json'), 'utf8'));
const OPEN = BOUNTIES.bounties.filter((b) => b.status === 'open');
const B1 = OPEN.find((b) => b.id === 'b-001');
const proved = (stmt, proof = 'by\n  exact trivial') => stmt.replace(/:= by\s*sorry\s*$/, `:= ${proof}\n`);
const P1 = proved(B1.statement);
const why = (r) => `${r.ok} ${r.reason ?? ''}`;

// ---- statements

test('every open bounty statement parses, and its header passes against itself', () => {
  assert.ok(OPEN.length >= 5);
  for (const b of OPEN) {
    const s = parseStatement(b.statement);
    assert.match(s.sha256, /^[0-9a-f]{64}$/);
    assert.ok(s.header.endsWith(':='), b.id);
    assert.equal(checkHeader(proved(b.statement), b.statement).ok, true, `${b.id}: ${checkHeader(proved(b.statement), b.statement).reason}`);
    assert.equal(openBounty(BOUNTIES, b.id).bounty, b);
    assert.equal(targetError(b), null);
  }
  // b-005's `let r := ...` has an inner := and b-006 starts with `open LeanSVM in`: both stay in the header.
  assert.match(parseStatement(OPEN.find((b) => b.id === 'b-005').statement).header, /let r := tr\.foldl/);
  assert.match(parseStatement(OPEN.find((b) => b.id === 'b-006').statement).header, /^open LeanSVM in theorem ProtectedTransfer\./);
  assert.throws(() => parseStatement(null), /no published statement/);
  assert.throws(() => parseStatement('theorem x : True := by sorry'), /import/);
  assert.throws(() => parseStatement('import A\ntheorem x : True := trivial'), /by sorry/);
  assert.throws(() => parseStatement('import A\nexample : True := by sorry'), /theorem/);
});

test('openBounty refuses upcoming, unknown and malformed ids; targetError holds repo, commit, folder and toolchain to patterns', () => {
  assert.match(openBounty(BOUNTIES, 'b-007').error, /upcoming/);
  assert.match(openBounty(BOUNTIES, 'b-999').error, /unknown/);
  assert.match(openBounty(BOUNTIES, '../b-001').error, /not a bounty id/);
  const b = { ...B1 };
  assert.match(targetError({ ...b, repo: 'https://evil.example/x/y' }), /repo/);
  assert.match(targetError({ ...b, repo: 'https://github.com/a/b; rm -rf /' }), /repo/);
  assert.match(targetError({ ...b, commit: 'main' }), /commit/);
  assert.match(targetError({ ...b, package_dir: '../..' }), /package_dir/);
  assert.match(targetError({ ...b, package_dir: 'C:/x' }), /package_dir/);
  assert.match(targetError({ ...b, toolchain: 'v4.36.0; curl x' }), /toolchain/);
  assert.equal(targetError({ ...b, repo: 'file:///tmp/x' }, { allowFile: true }), null);
});

test('stripLean blanks comments, nested comments, strings and chars but keeps primes in names', () => {
  assert.equal(stripLean('a -- c\nb').trimEnd(), 'a     \nb');
  assert.equal(normalizeWs(stripLean('x /- a /- b -/ c -/ y')), 'x y');
  assert.equal(normalizeWs(stripLean('f "q \\" sorry" g')), 'f g');
  assert.equal(normalizeWs(stripLean("h' pool' 'c' z")), "h' pool' z");
  assert.deepEqual(leanImports(stripLean('/- hi -/\nimport A.B C\nimport D\n\ntheorem t : True := trivial')).modules, ['A.B', 'C', 'D']);
});

// ---- (a) header

test('header passes with reflowed whitespace, comments inside the header and helper lemmas before it', () => {
  const reflow = P1.replace('(hp : pool.Inv) (hs : Step config pool pool\')', '(hp : pool.Inv)\n      /- the step -/ (hs : Step config pool pool\')');
  assert.equal(checkHeader(reflow, B1.statement).ok, true);
  const helper = P1.replace('theorem TokenSwap.step', 'theorem helper (n : Nat) : n = n := rfl\n\ntheorem TokenSwap.step');
  assert.equal(checkHeader(helper, B1.statement).ok, true);
  const extraImport = P1.replace('import TokenSwap', 'import TokenSwap\nimport TokenSwap.Model');
  assert.equal(checkHeader(extraImport, B1.statement).ok, true);
});

test('header fails on a changed binder, a renamed or extra hypothesis, look-alike letters and odd spaces', () => {
  const cases = {
    'changed binder': P1.replace('(config : Config)', '(cfg : Config)'),
    'renamed hypothesis': P1.replace('(hp : pool.Inv)', "(hp' : pool.Inv)"),
    'extra hypothesis': P1.replace('(hs : Step config pool pool\')', '(hs : Step config pool pool\') (hx : False)'),
    'dropped hypothesis': P1.replace('(hp : pool.Inv) ', ''),
    'implicit binder': P1.replace('(config : Config)', '{config : Config}'),
    'cyrillic o in pool': P1.replace('(pool pool\' : Pool)', '(p\u043Eol pool\' : Pool)'),
    'no-break space': P1.replace('(hp : pool.Inv)', '(hp :\u00A0pool.Inv)'),
    'changed conclusion': P1.replace('≤\n      pool\'.effectiveA', '<\n      pool\'.effectiveA'),
    'whitespace removed inside a token pair': P1.replace('(config : Config)', '(config: Config)'),
  };
  for (const [name, text] of Object.entries(cases)) {
    const r = checkHeader(text, B1.statement);
    assert.equal(r.ok, false, name);
    assert.notEqual(r.foundSha256, r.expectedSha256, name);
  }
  assert.match(checkHeader(cases['renamed hypothesis'], B1.statement).reason, /expected "\(hp : pool\.Inv\)/);
});

test('header fails on example, lemma, private, attributes, a duplicate, missing or reserved imports and a missing open .. in', () => {
  const t = (text, re) => assert.match(why(checkHeader(text, B1.statement)), re);
  t(P1.replace('theorem TokenSwap.step_lp_share_value_nondecreasing', 'example'), /false the file does not declare/);
  t(P1.replace('theorem TokenSwap.step', 'lemma TokenSwap.step'), /declared with `lemma`/);
  t(P1.replace('theorem TokenSwap.step', 'private theorem TokenSwap.step'), /without modifiers/);
  t(P1.replace('theorem TokenSwap.step', '@[simp] theorem TokenSwap.step'), /without modifiers or attributes/);
  t(`${P1}\ntheorem TokenSwap.step_lp_share_value_nondecreasing : True := trivial\n`, /declared 2 times/);
  t(`${P1}\ndef TokenSwap.step_lp_share_value_nondecreasing : Nat := 1\n`, /declared 2 times/);
  t(P1.replace('import TokenSwap', 'import Init'), /missing: import TokenSwap/);
  t(P1.replace('import TokenSwap', 'import TokenSwap\nimport LeanDirectoryBountyExpected'), /reserved/);
  const b6 = OPEN.find((b) => b.id === 'b-006');
  assert.equal(checkHeader(proved(b6.statement), b6.statement).ok, true);
  assert.equal(checkHeader(proved(b6.statement).replace('open LeanSVM in\n', ''), b6.statement).ok, false);
});

test('header comment and string tricks: the published header in a comment or string with a different theorem fails', () => {
  const real = P1.replace('(hp : pool.Inv) ', '');
  const inComment = `${real.replace('theorem TokenSwap.step', '/- \ntheorem TokenSwap.step_lp_share_value_nondecreasing_decoy -/\ntheorem TokenSwap.step')}`;
  assert.equal(checkHeader(inComment, B1.statement).ok, false);
  const commented = `import TokenSwap\n/-\n${P1.slice('import TokenSwap\n'.length)}-/\ntheorem other : True := trivial\n`;
  assert.match(checkHeader(commented, B1.statement).reason, /does not declare/);
  const lineComments = P1.split('\n').map((l, i) => (i === 0 ? l : `-- ${l}`)).join('\n');
  assert.equal(checkHeader(lineComments, B1.statement).ok, false);
  const inString = `import TokenSwap\ndef s := "${P1.slice('import TokenSwap\n'.length).replace(/"/g, '')}"\n`;
  assert.equal(checkHeader(inString, B1.statement).ok, false);
});

// ---- (b) forbidden constructs

const bad = (src) => scanForbidden(src).map((p) => p.construct).join(' | ');
test('forbidden: each construct that can cheat or run code is refused, including in comments', () => {
  const cases = {
    'by sorry': 'theorem x : False := by sorry',
    'sorry in a comment': '-- no sorry here',
    'sorryAx': 'theorem x : False := sorryAx _',
    admit: 'theorem x : False := by admit',
    native_decide: 'theorem x : 2 = 2 := by native_decide',
    'decide +native': 'theorem x : 2 = 2 := by decide +native',
    ofReduceBool: 'theorem x := Lean.ofReduceBool',
    'local axiom': 'section\naxiom cheat : False\nend',
    implemented_by: '@[implemented_by f] def g := 1',
    extern: '@[extern "c_fn"] opaque h : Nat',
    unsafe: 'unsafe def u := 1',
    opaque: 'opaque o : Nat',
    partial: 'partial def p (n : Nat) : Nat := p n',
    'debug.skipKernelTC': 'set_option debug.skipKernelTC true in\ntheorem x : False := by simp',
    'unknown set_option': 'set_option allowUnsafeReducibility true',
    'macro redefining sorry': 'macro "done!" : tactic => `(tactic| exact trivial)',
    macro_rules: 'macro_rules | `(tactic| trivial) => `(tactic| rfl)',
    syntax: 'syntax "cheat" : tactic',
    notation: 'notation "⊥⊥" => False',
    infix: 'infixl:65 " +++ " => HAppend.hAppend',
    elab: 'elab "go" : tactic => pure ()',
    by_elab: 'theorem x : True := by_elab pure ()',
    '#exit': 'theorem x : True := trivial\n#exit',
    '#eval': '#eval 1',
    '#print axioms': '#print axioms foo',
    '#eval after a digit': 'def x := 2#eval 1',
    run_cmd: 'run_cmd pure ()',
    initialize: 'initialize pure ()',
    IO: 'def x : IO Unit := pure ()',
    'Lean.Elab': 'open Lean.Elab in def x := 1',
    'global attribute': 'attribute [simp] TokenSwap.Pool.Inv',
    'attribute erase': 'attribute [-simp] Nat.add_comm',
    'attribute irreducible global': 'attribute [irreducible] TokenSwap.Pool.Inv',
    'init attribute': '@[init] def i : IO Unit := pure ()',
    'csimp attribute': '@[csimp] theorem c : @f = @g := rfl',
    'quoted identifier': 'theorem «x» : True := trivial',
    'bidi override': 'theorem x : True := trivial -- \u202E',
    'zero width space': 'theorem x\u200B : True := trivial',
    'import mid-line': '/- -/ import Mathlib',
    'meta': 'meta def m := 1',
    prelude: 'prelude',
    'module header': 'module\nimport A',
  };
  for (const [name, src] of Object.entries(cases)) assert.notEqual(bad(src), '', name);
  assert.match(bad('x'.repeat(256 * 1024 + 1)), /larger than/);
});

test('forbidden: ordinary proof text passes', () => {
  const ok = [
    'set_option maxHeartbeats 400000 in',
    'set_option linter.unusedVariables false',
    'attribute [local simp] Nat.add_comm Nat.mul_comm',
    'attribute [local instance] Classical.propDecidable',
    '@[simp] theorem helper : 1 = 1 := rfl',
    'theorem relabel_ok (h : a = b) : b = a := h.symm',
    'def v : BitVec 8 := 0#8',
    'example (w : Nat) : BitVec w := 0#w',
    'def l := #[1, 2, 3]',
    'open LeanSVM in',
    'theorem t : ∀ n : Nat, n + 0 = n := by intro n; simp; omega',
    'instance : Inhabited Foo := ⟨⟨0⟩⟩',
  ];
  for (const src of ok) assert.equal(bad(src), '', src);
  assert.equal(bad(P1), '');
  assert.match(bad(B1.statement), /sorry/); // the published statement itself is not a proof
});

// ---- (g) payout

const wallet = () => {
  const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
  return new Uint8Array(Buffer.from(jwk.x, 'base64url'));
};
const P = (1n << 255n) - 19n;
const le = (n) => { const b = new Uint8Array(32); for (let i = 0; i < 32; i++) { b[i] = Number(n & 0xffn); n >>= 8n; } return b; };
const fromLe = (b) => b.reduceRight((a, x) => (a << 8n) | BigInt(x), 0n);
/** The same point plus the order-2 point (0, -1): (x, y) -> (-x, -y). A mixed-order point no seed produces. */
const mixed = (bytes) => {
  const y = fromLe(bytes) & ((1n << 255n) - 1n);
  const sign = bytes[31] >> 7;
  const out = le((P - y) % P);
  out[31] |= (sign ^ 1) << 7; // -x flips the sign of a nonzero x
  return out;
};

test('payout: a real wallet key passes, with surrounding whitespace and a trailing newline', () => {
  for (let i = 0; i < 20; i++) {
    const a = encodeBase58(wallet());
    assert.equal(why(checkPayout(`${a}\n`)), 'true ');
    assert.equal(checkPayout(`  ${a}\r\n\r\n`).address, a);
  }
});

test('payout: PDA, off-curve, small and mixed order, 31 and 33 bytes, two addresses, junk, BOM and non-canonical spelling fail', async () => {
  const a = encodeBase58(wallet());
  const { address: pda } = await findProgramAddress([new TextEncoder().encode("vault")], wallet());
  const t = (text, re) => assert.match(why(checkPayout(text)), re);
  t(encodeBase58(pda), /^false .*off the ed25519 curve.*PDA/);
  let off = wallet();
  while (isWalletKey(off) || checkPayout(encodeBase58(off)).reason?.includes('small')) { off = wallet(); off[0] ^= 1; } // flip bits until off-curve
  t(encodeBase58(off), /off the ed25519 curve/);
  t(encodeBase58(le(1n)), /small- or mixed-order/); // the identity point
  t(encodeBase58(new Uint8Array(32)), /small- or mixed-order/); // y = 0, order 4 (also the System Program id)
  t(encodeBase58(mixed(decodeWallet(a))), /small- or mixed-order/);
  t(encodeBase58(le(P + 1n)), /small- or mixed-order|curve/); // y >= p is not a canonical encoding
  t(encodeBase58(wallet().slice(0, 31)), /31 bytes/);
  t(`1${a}`, /33 bytes|base58/);
  t(`${a}\n${encodeBase58(wallet())}`, /exactly one address, found 2/);
  t(`${a} # my wallet`, /found 4 words/);
  t(`${a}junk`, /base58|bytes/);
  t(`\uFEFF${a}`, /byte order mark/);
  t(`${a}\u00A0`, /base58/); // a no-break space is junk, not whitespace
  t('', /found 0 words/);
  t(undefined, /missing/);
  t('0OIl'.repeat(10), /base58/);
});
const decodeWallet = (a) => { const b = new Uint8Array(32); let n = 0n; for (const c of a) n = n * 58n + BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(c)); for (let i = 31; i >= 0; i--) { b[i] = Number(n & 0xffn); n >>= 8n; } return b; };

test('payout: y >= p is refused even though it reduces to a curve point', () => {
  const w = wallet();
  const y = fromLe(w) & ((1n << 255n) - 1n);
  if (y + P < (1n << 255n)) { const alias = le(y + P); alias[31] |= w[31] & 0x80; assert.equal(isWalletKey(alias), false); }
  assert.equal(isWalletKey(le(P + 1n)), false);
});

test('payout account: only a missing or plain System-owned account is a wallet', async () => {
  assert.equal(payoutAccountError(null), null);
  assert.equal(payoutAccountError({ owner: '11111111111111111111111111111111', executable: false, data: ['', 'base64'], lamports: 5 }), null);
  assert.match(payoutAccountError({ owner: 'BPFLoaderUpgradeab1e11111111111111111111111', executable: true, data: ['', 'base64'] }), /program/);
  assert.match(payoutAccountError({ owner: '11111111111111111111111111111111', executable: true, data: ['', 'base64'] }), /is a program/);
  assert.match(payoutAccountError({ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', executable: false, data: [Buffer.alloc(82).toString('base64'), 'base64'] }), /mint, token account/);
  assert.match(payoutAccountError({ owner: '11111111111111111111111111111111', executable: false, data: [Buffer.alloc(80).toString('base64'), 'base64'] }), /80 bytes/);
  assert.match(payoutAccountError('x'), /not an account/);
  const rpc = (body, ok = true) => async () => ({ ok, json: async () => body });
  const a = encodeBase58(wallet());
  assert.equal((await checkPayoutAccount(a, { fetchImpl: rpc({ result: { value: null } }) })).ok, true);
  assert.match((await checkPayoutAccount(a, { fetchImpl: rpc({ result: { value: { owner: 'x', executable: true } } }) })).reason, /program/);
  assert.match((await checkPayoutAccount(a, { fetchImpl: rpc({ error: { message: 'x' } }) })).reason, /could not read/);
  assert.match((await checkPayoutAccount(a, { fetchImpl: async () => { throw new Error('down'); } })).reason, /could not read/);
});

// ---- files

const row = (path, status = 'A', mode = '100644') => `:000000 ${mode} ${'0'.repeat(40)} ${'a'.repeat(40)} ${status}\t${path}`;
const both = (id = 'b-001') => [row(`bounties/${id}/Proof.lean`), row(`bounties/${id}/PAYOUT.txt`)];
test('files: exactly the two files of one open bounty, added or modified as regular files', () => {
  const f = (rows) => checkFiles(rows.join('\n'), BOUNTIES);
  assert.deepEqual(f(both()), { name: 'files', ok: true, id: 'b-001' });
  assert.equal(f([row('bounties/b-001/Proof.lean', 'M'), row('bounties/b-001/PAYOUT.txt')]).ok, true);
  assert.match(f([...both(), row('.github/workflows/verify-bounty.yml', 'M')]).reason, /may change only/);
  assert.match(f([...both(), row('scripts/check-bounty.mjs', 'M')]).reason, /may change only/);
  assert.match(f([...both(), row('bounties/b-001/Extra.lean')]).reason, /may change only/);
  assert.match(f([...both(), ...both('b-003')]).reason, /exactly one bounty; it touches b-001, b-003/);
  assert.match(f([row('bounties/b-001/Proof.lean')]).reason, /must add bounties\/b-001\/PAYOUT\.txt/);
  assert.match(f([row('bounties/b-001/Proof.lean', 'A', '120000'), row('bounties/b-001/PAYOUT.txt')]).reason, /regular file/);
  assert.match(f([row('bounties/b-001/Proof.lean', 'A', '100755'), row('bounties/b-001/PAYOUT.txt')]).reason, /regular file/);
  assert.match(f([row('bounties/b-001/Proof.lean', 'D'), row('bounties/b-001/PAYOUT.txt')]).reason, /regular file/);
  assert.match(f(both('b-007')).reason, /upcoming/);
  assert.match(f(both('b-999')).reason, /unknown/);
  assert.match(f([row('README.md', 'M')]).reason, /no bounties/);
  assert.match(f(['garbage']).reason, /could not read/);
});

// ---- winner

const sub = (pr, login, pushedAt, extra = {}) => ({ pr, login, payTo: `addr-${login}`, pushedAt, accountCreatedAt: '2026-01-01T00:00:00Z', ok: true, ...extra });
test('winner: first passing push wins; failed, young and later ones do not', () => {
  const s = [sub(3, 'c', '2026-12-12T10:00:00Z'), sub(1, 'a', '2026-12-12T09:00:00Z', { ok: false }), sub(2, 'b', '2026-12-12T11:00:00Z'),
    sub(4, 'young', '2026-12-12T08:00:00Z', { accountCreatedAt: '2026-11-20T00:00:00Z' })];
  const r = pickWinner({ submissions: s });
  assert.equal(r.winner.pr, 3);
  assert.equal(r.ranked.find((x) => x.pr === 4).reason, 'account under 30 days old');
  // tie on push time: the lower PR number
  assert.equal(pickWinner({ submissions: [sub(9, 'x', '2026-12-12T10:00:00Z'), sub(8, 'y', '2026-12-12T10:00:00Z')] }).winner.pr, 8);
  // exactly 30 days old passes
  assert.equal(pickWinner({ submissions: [sub(1, 'x', '2026-12-31T00:00:00Z', { accountCreatedAt: '2026-12-01T00:00:00Z' })] }).winner.pr, 1);
  assert.equal(pickWinner({ submissions: [] }).winner, null);
});

test('winner: fair share queues a solver paid 3 times in 7 days, for 72 hours after its push', () => {
  const wins = ['2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z', '2026-12-11T12:00:00Z'].map((at) => ({ userId: 5, payTo: 'addr-q', at }));
  const q = sub(1, 'q', '2026-12-12T00:00:00Z', { userId: 5 });
  const now = Date.parse('2026-12-15T12:00:00Z');
  // someone else passes within 72 hours of the queued proof: they win
  assert.equal(pickWinner({ submissions: [q, sub(2, 'o', '2026-12-14T00:00:00Z')], priorWins: wins, now }).winner.pr, 2);
  // the other passes after 72 hours: the queued proof won
  assert.equal(pickWinner({ submissions: [q, sub(2, 'o', '2026-12-15T00:00:01Z')], priorWins: wins, now }).winner.pr, 1);
  // nobody else yet, 72 hours not up: pending; after: the queued proof wins
  const early = pickWinner({ submissions: [q], priorWins: wins, now: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(early.winner, null);
  assert.equal(early.pending.pr, 1);
  assert.equal(pickWinner({ submissions: [q], priorWins: wins, now: Date.parse('2026-12-15T00:00:00Z') }).winner.pr, 1);
  // the same payout address under another account counts as the same solver
  assert.equal(pickWinner({ submissions: [sub(1, 'alt', '2026-12-12T00:00:00Z', { userId: 6, payTo: 'addr-q' }), sub(2, 'o', '2026-12-13T00:00:00Z')], priorWins: wins, now }).winner.pr, 2);
  // the same login on another account and address does not
  assert.equal(pickWinner({ submissions: [sub(1, 'q', '2026-12-12T00:00:00Z', { userId: 6, payTo: 'addr-q2' }), sub(2, 'o', '2026-12-13T00:00:00Z')], priorWins: wins, now }).winner.pr, 1);
  // payments older than 7 days before the decision do not count
  assert.equal(pickWinner({ submissions: [q, sub(2, 'o', '2026-12-13T00:00:00Z')], priorWins: wins, now: Date.parse('2026-12-18T00:00:00Z') }).winner.pr, 1);
});

// ---- audit output

const N = 'ab'.repeat(16);
const auditOut = (lines) => [...lines.map((l) => `LDB ${N} ${l}`), `LDB ${N} DONE`].join('\n');
const GOOD = ['IMPORTS_EXPECTED false', 'FOUND theorem LeanDirectoryBountyProof', 'SAME true -', 'AXIOMS Quot.sound,propext'];
test('audit parsing ignores lines without the nonce; every audit gate bites', () => {
  assert.equal(parseBountyAudit(`LDB ${'cd'.repeat(16)} DONE`, N), null);
  assert.throws(() => parseBountyAudit('', 'x'), /nonce/);
  const forged = `LDB SAME true -\nLDB ${'cd'.repeat(16)} AXIOMS propext\n${auditOut(['FOUND theorem LeanDirectoryBountyProof', 'SAME false type', 'AXIOMS sorryAx'])}`;
  assert.deepEqual(parseBountyAudit(forged, N).axioms, ['sorryAx']);
  const checks = (lines) => auditChecks(parseBountyAudit(auditOut(lines), N), 'T.t').map(why);
  assert.deepEqual(checks(GOOD), ['true ', 'true ']);
  const swap = (i, line) => GOOD.map((l, j) => (j === i ? line : l));
  assert.match(checks(swap(3, 'AXIOMS propext,sorryAx'))[0], /false .*sorryAx/);
  assert.match(checks(swap(3, 'AXIOMS cheat,propext'))[0], /false .*cheat/);
  assert.match(checks(swap(3, 'AXIOMS Lean.ofReduceBool'))[0], /false .*ofReduceBool/);
  assert.match(checks(swap(1, 'FOUND none -'))[0], /does not declare T\.t/);
  assert.match(checks(swap(1, 'FOUND def LeanDirectoryBountyProof'))[0], /is a def, not a theorem/);
  assert.match(checks(swap(1, 'FOUND axiom LeanDirectoryBountyProof'))[0], /is a axiom|not a theorem/);
  assert.match(checks(swap(1, 'FOUND theorem TokenSwap'))[0], /declared in TokenSwap/);
  assert.match(checks([...GOOD, 'BAD unused sorryAx'])[0], /unused in Proof\.lean depends on sorryAx/);
  assert.match(checks([...GOOD, 'INIT hook'])[0], /run on import/);
  assert.match(checks(swap(2, 'SAME false type'))[1], /elaborated type differs/);
  assert.match(checks(swap(2, 'SAME false Fx.helper'))[1], /uses Fx\.helper/);
  assert.match(checks(swap(0, 'IMPORTS_EXPECTED true'))[1], /reference module/);
  assert.deepEqual(auditChecks(null, 'T.t').map((c) => c.ok), [false, false]);
});

test('verdict: ok only when every check that ran passed; a skipped payout does not pass or fail', () => {
  const checks = staticChecks(B1, P1, undefined);
  assert.equal(checks[0].skipped, true);
  const v = verdict(B1, checks);
  assert.equal(v.ok, true);
  assert.equal(v.theorem, 'TokenSwap.step_lp_share_value_nondecreasing');
  assert.match(v.notChecked, /means what its title says/);
  assert.equal(verdict(B1, staticChecks(B1, P1, 'nope')).ok, false);
  assert.equal(verdict(B1, staticChecks(B1, `${P1}\n-- sorry`, undefined)).ok, false);
  assert.equal(verdict(B1, []).ok, false);
});

// ---- the submission as CI reads it: git objects of the merge commit, never the working tree

test('readSubmission reads the files of a real merge commit; a symlink or an extra file fails', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { readSubmission } = await import('../check-bounty.mjs');
  const repo = mkdtempSync(join(tmpdir(), 'ldb-merge-'));
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.symlinks=true', ...a], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), 'base\n');
    git('add', '.'); git('commit', '-qm', 'base');
    const pr = (name, files) => {
      git('checkout', '-q', '-b', name, 'main');
      for (const [p, text] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), text); }
      git('add', '.'); git('commit', '-qm', name);
      git('checkout', '-q', 'main');
      git('checkout', '-q', '-b', `${name}-merge`);
      git('merge', '-q', '--no-ff', '-m', 'merge', name);
      git('checkout', '-q', 'main');
      return `${name}-merge`;
    };
    const ok = readSubmission(pr('good', { 'bounties/b-001/Proof.lean': P1, 'bounties/b-001/PAYOUT.txt': 'addr\n' }), BOUNTIES, repo);
    assert.equal(ok.files.ok, true, ok.files.reason);
    assert.equal(ok.proofText, P1);
    assert.equal(ok.payoutText, 'addr\n');
    assert.equal(ok.bounty.id, 'b-001');
    assert.deepEqual(ok.proofBytes, Buffer.from(P1));
    assert.equal(ok.head, git('rev-parse', 'good'));
    const extra = readSubmission(pr('extra', { 'bounties/b-001/Proof.lean': P1, 'bounties/b-001/PAYOUT.txt': 'a', 'scripts/check-bounty.mjs': '// pwned' }), BOUNTIES, repo);
    assert.match(extra.files.reason, /may change only/);
    git('checkout', '-q', '-b', 'link', 'main');
    mkdirSync(join(repo, 'bounties/b-001'), { recursive: true });
    writeFileSync(join(repo, 'bounties/b-001/PAYOUT.txt'), 'a');
    try { symlinkSync('../../README.md', join(repo, 'bounties/b-001/Proof.lean')); } catch { return; } // no symlink rights on this machine
    git('add', '.'); git('commit', '-qm', 'link'); git('checkout', '-q', 'main'); git('checkout', '-q', '-b', 'link-merge'); git('merge', '-q', '--no-ff', '-m', 'm', 'link');
    assert.match(readSubmission('link-merge', BOUNTIES, repo).files.reason, /regular file .*120000/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ---- the payout record (fields the payout rail signs: docs/bounties/PAYOUTS.md on bo-x402)

const h256 = (x) => createHash('sha256').update(x).digest('hex');
const GH = { commit: 'c'.repeat(40), base: 'b'.repeat(40), pushedAt: '2026-12-12T10:00:00Z', pr: 7, userId: 4242, login: 'solver', accountCreatedAt: '2025-01-01T00:00:00Z', run: 'r' };
const GATE_CHECKS = ['files', 'head', 'payout', 'payout_account', 'header', 'forbidden'];
const AUDIT_CHECKS = ['target_artifact', 'payout', 'header', 'forbidden', 'axioms', 'type', 'replay'];
// Complete stage results as the gate and audit stages produce them, with the Lean results stubbed as passed.
const passed = (name) => ({ name, ok: true });
function stages(b = B1, addr = encodeBase58(wallet()), bytes = Buffer.from(P1)) {
  const stat = () => staticChecks(b, P1, addr);
  const gate = withRecord(verdict(b, [passed('files'), passed('head'), ...stat(), passed('payout_account')], { stage: 'gate' }), b, bytes, GH);
  const audit = withRecord(verdict(b, [passed('target_artifact'), ...stat(), passed('axioms'), passed('type'), passed('replay')], { stage: 'audit' }), b, bytes, { commit: GH.commit, base: GH.base });
  return { gate, audit, addr, bytes };
}
const refuses = ({ gate, audit }, mut, re) => { const g = structuredClone(gate), a = structuredClone(audit); mut(g, a); assert.throws(() => payoutRecord(g, a), re); };

test('the record carries the payout fields; proofSha256 is over the exact bytes and pushedAt comes from the event', () => {
  const bytes = Buffer.from(P1.replace(/\n/g, '\r\n')); // CRLF bytes hash differently from LF text: the bytes are what count
  const s = stages(B1, undefined, bytes);
  assert.deepEqual(Object.keys(s.gate.record), ['bounty', 'proofSha256', 'statementSha256', 'bountySha256', 'base', 'commit', 'pushedAt', 'pr', 'userId', 'login', 'payTo', 'network', 'ok', 'checkedAt', 'accountCreatedAt', 'run']);
  assert.equal(s.gate.record.proofSha256, h256(bytes));
  assert.notEqual(s.gate.record.proofSha256, h256(P1));
  assert.equal(s.gate.record.statementSha256, h256(B1.statement));
  assert.equal(s.gate.record.payTo, s.addr);
  assert.equal(s.gate.record.network, NETWORK);
  assert.equal(s.gate.record.pushedAt, GH.pushedAt);
  assert.equal(s.gate.commit, B1.commit, 'top-level commit stays the target commit');
  const rec = payoutRecord(s.gate, s.audit);
  assert.equal(rec.ok, true);
  assert.equal(rec.userId, GH.userId);
  assert.equal(rec.checkedAt, s.audit.record.checkedAt);
  refuses(s, (g, a) => { a.record.commit = 'd'.repeat(40); }, /disagree on commit/);
  refuses(s, (g, a) => { a.record.proofSha256 = h256('other'); }, /disagree on proofSha256/);
  refuses(s, (g, a) => { a.record.payTo = encodeBase58(wallet()); }, /disagree on payTo/);
  refuses(s, (g, a) => { a.record.bounty = 'b-003'; }, /disagree on bounty/);
  refuses(s, (g, a) => { a.ok = false; a.record.ok = false; }, /audit did not pass/);
  refuses(s, (g) => { g.ok = false; }, /gate did not pass/);
  refuses(s, (g, a) => { a.stage = 'gate'; }, /need a gate verdict and an audit verdict/);
  // a failed payout leaves payTo null, so it can never be signed
  assert.equal(withRecord(verdict(B1, staticChecks(B1, P1, 'nope'), { stage: 'gate' }), B1, s.bytes, GH).record.payTo, null);
});

// Astra F4: payoutRecord accepted verdicts built from staticChecks alone, and checked only truthiness.
test('record_requires_complete_gate_and_audit_checks', () => {
  const s = stages();
  payoutRecord(s.gate, s.audit);
  // the old static-only fixture (no files, head, axioms, type or replay) is refused
  const addr = s.addr;
  const thin = (stage, gh) => withRecord(verdict(B1, staticChecks(B1, P1, addr), { stage }), B1, s.bytes, gh);
  assert.throws(() => payoutRecord(thin('gate', GH), s.audit), /gate check/);
  assert.throws(() => payoutRecord(s.gate, thin('audit', { commit: GH.commit, base: GH.base })), /audit check/);
  for (const [stage, names] of [['gate', GATE_CHECKS], ['audit', AUDIT_CHECKS]]) {
    for (const n of names) {
      const at = (v) => v.checks.findIndex((c) => c.name === n);
      const pick = (g, a) => (stage === 'gate' ? g : a);
      refuses(s, (g, a) => { const v = pick(g, a); v.checks.splice(at(v), 1); }, new RegExp(`${stage} check ${n}`));
      refuses(s, (g, a) => { const v = pick(g, a); v.checks[at(v)] = { name: n, ok: null, skipped: true }; }, new RegExp(`${stage} check ${n}`));
      refuses(s, (g, a) => { const v = pick(g, a); v.checks[at(v)].ok = 'true'; }, new RegExp(`${stage} check ${n}`));
      refuses(s, (g, a) => { const v = pick(g, a); v.checks[at(v)].ok = false; }, new RegExp(`${stage} check ${n}`));
    }
    // an extra failing check also refuses, and so does a duplicate whose second copy failed
    refuses(s, (g, a) => { (stage === 'gate' ? g : a).checks.push({ name: 'extra', ok: false }); }, /failed|did not pass/);
    refuses(s, (g, a) => { const v = stage === 'gate' ? g : a; v.checks.push({ ...v.checks[0], ok: false }); }, /failed|did not pass|twice/);
  }
  // strict booleans and validated ordering and account fields, not truthiness
  refuses(s, (g) => { g.ok = 1; }, /gate did not pass/);
  refuses(s, (g, a) => { a.record.ok = 'yes'; }, /audit did not pass/);
  refuses(s, (g) => { g.record.pr = '7'; }, /pr/);
  refuses(s, (g) => { g.record.pr = 0; }, /pr/);
  refuses(s, (g) => { g.record.pushedAt = null; }, /pushedAt/);
  refuses(s, (g) => { g.record.pushedAt = 'soon'; }, /pushedAt/);
  refuses(s, (g) => { g.record.accountCreatedAt = 'x'; }, /accountCreatedAt/);
  refuses(s, (g) => { g.record.userId = null; }, /userId/);
  refuses(s, (g) => { g.record.userId = '4242'; }, /userId/);
  refuses(s, (g) => { g.record.login = ''; }, /login/);
  refuses(s, (g, a) => { g.record.commit = a.record.commit = 'HEAD'; }, /commit/);
  refuses(s, (g, a) => { g.record.network = a.record.network = 'solana:devnet'; }, /network/);
});

// Astra F4: both stages must have checked the same bounty entry (target repo, commit, toolchain, statement) on the same base.
test('record_binds_target_and_checker_context', () => {
  const s = stages();
  assert.equal(s.gate.record.bountySha256, h256(JSON.stringify(B1)));
  for (const change of [{ commit: 'e'.repeat(40) }, { toolchain: 'leanprover/lean4:v4.0.0' }, { repo: 'https://github.com/x/y' }]) {
    const other = { ...B1, ...change };
    const audit = withRecord(verdict(other, s.audit.checks, { stage: 'audit' }), other, s.bytes, { commit: GH.commit, base: GH.base });
    assert.notEqual(audit.record.bountySha256, s.gate.record.bountySha256);
    assert.throws(() => payoutRecord(s.gate, audit), /disagree on bountySha256/);
  }
  refuses(s, (g, a) => { a.record.base = 'a'.repeat(40); }, /disagree on base/);
  refuses(s, (g, a) => { g.record.base = a.record.base = null; }, /base/);
  refuses(s, (g, a) => { a.record.bountySha256 = null; }, /bountySha256/);
});

// ---- who is paid: the quota is the paid ledger at decision time, identity is the numeric account id

const DAYMS = 86_400_000;
const at = (s) => Date.parse(s);
const paid = (userId, payTo, ...times) => times.map((t) => ({ userId, payTo, at: t }));

// Astra F2: wins were counted only up to the submission's push, so payments made after it were invisible.
test('winner_counts_intervening_paid_awards', () => {
  const q = sub(1, 'q', '2026-12-12T00:00:00Z', { userId: 1 });
  const o = sub(2, 'o', '2026-12-13T00:00:00Z', { userId: 2 });
  // three payments to q after q pushed and before the decision: q is queued, o passed within 72 hours and wins
  const ledger = paid(1, 'addr-q', '2026-12-12T06:00:00Z', '2026-12-12T12:00:00Z', '2026-12-12T18:00:00Z');
  const now = at('2026-12-13T12:00:00Z');
  const r = pickWinner({ submissions: [q, o], priorWins: ledger, now });
  assert.equal(r.winner.pr, 2);
  assert.match(r.ranked.find((x) => x.pr === 1).reason, /queued/);
  // alone and inside its 72 hours, the queued proof is pending; after them it wins
  assert.equal(pickWinner({ submissions: [q], priorWins: ledger, now }).pending.pr, 1);
  assert.equal(pickWinner({ submissions: [q], priorWins: ledger, now: at('2026-12-15T00:00:00Z') }).winner.pr, 1);
  // boundary: a payment exactly 7 days before the decision has left the window; one millisecond later it counts
  const edge = (t) => paid(1, 'addr-q', '2026-12-12T06:00:00Z', '2026-12-12T12:00:00Z', t);
  assert.equal(pickWinner({ submissions: [q, o], priorWins: edge(new Date(now - 7 * DAYMS).toISOString()), now }).winner.pr, 1);
  assert.equal(pickWinner({ submissions: [q, o], priorWins: edge(new Date(now - 7 * DAYMS + 1).toISOString()), now }).winner.pr, 2);
  // a payment recorded after the decision time does not count, nor do payments older than the window
  assert.equal(pickWinner({ submissions: [q, o], priorWins: edge(new Date(now + 1).toISOString()), now }).winner.pr, 1);
  assert.equal(pickWinner({ submissions: [q, o], priorWins: paid(1, 'addr-q', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z'), now }).winner.pr, 1);
  // awards decided but not yet paid go in the ledger at their decision time and count the same
  assert.equal(pickWinner({ submissions: [q, o], priorWins: paid(1, 'addr-q', '2026-12-13T11:00:00Z', '2026-12-13T11:30:00Z', '2026-12-13T12:00:00Z'), now }).winner.pr, 2);
});

// Astra F3: identity was the mutable login.
test('winner_preserves_account_identity_across_login_changes', () => {
  const now = at('2026-12-13T12:00:00Z');
  const ledger = [{ userId: 77, login: 'old-name', payTo: 'addr-1', at: '2026-12-11T00:00:00Z' }, { userId: 77, login: 'old-name', payTo: 'addr-2', at: '2026-12-12T00:00:00Z' }, { userId: 77, login: 'mid-name', payTo: 'addr-3', at: '2026-12-13T00:00:00Z' }];
  const renamed = sub(1, 'new-name', '2026-12-13T01:00:00Z', { userId: 77, payTo: 'addr-new' });
  const other = sub(2, 'other', '2026-12-13T02:00:00Z', { userId: 88 });
  assert.equal(pickWinner({ submissions: [renamed, other], priorWins: ledger, now }).winner.pr, 2);
  // a login that once belonged to a paid account, now on another account, is not that solver
  const reused = sub(1, 'old-name', '2026-12-13T01:00:00Z', { userId: 99, payTo: 'addr-x' });
  assert.equal(pickWinner({ submissions: [reused, other], priorWins: ledger, now }).winner.pr, 1);
  // the payout-address link still applies on its own
  const sameAddr = sub(1, 'fresh', '2026-12-13T01:00:00Z', { userId: 100, payTo: 'addr-2' });
  const ledger2 = paid(55, 'addr-2', '2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z', '2026-12-13T00:00:00Z');
  assert.equal(pickWinner({ submissions: [sameAddr, other], priorWins: ledger2, now }).winner.pr, 2);
  // the gate record schema requires the numeric id
  const s = stages();
  assert.equal(s.gate.record.userId, 4242);
  refuses(s, (g) => { delete g.record.userId; }, /userId/);
});

// ---- the target artifact's producer (Astra F1)

const WF = readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'verify-bounty.yml'), 'utf8').replace(/\r\n/g, '\n'); // core.autocrlf checkouts
const job = (name) => WF.split(/^ {2}(?=[a-z]+:\n)/m).find((b) => b.startsWith(`${name}:\n`)) ?? '';
test('audit_requires_target_producer_artifact_identity', () => {
  const target = job('target'), proof = job('proof'), audit = job('audit');
  assert.ok(target && proof && audit, 'the three jobs are found');
  // target publishes the immutable artifact id from its own upload step, and the digest of what it uploaded
  const up = target.match(/- id: (\w+)\n\s+uses: actions\/upload-artifact@v4/);
  assert.ok(up, 'the target upload step has an id');
  assert.match(target, new RegExp(`outputs:\\n\\s+artifact-id: \\$\\{\\{ steps\\.${up[1]}\\.outputs\\.artifact-id \\}\\}`));
  const dg = target.match(/digest: \$\{\{ steps\.(\w+)\.outputs\.digest \}\}/);
  assert.ok(dg, 'the target job outputs a digest');
  assert.match(target, new RegExp(`- id: ${dg[1]}\\n\\s+name: [^\\n]+\\n\\s+run: [^\\n]*check-bounty\\.mjs digest`));
  // audit depends on target directly, downloads that exact id, and passes the digest to the audit stage
  assert.match(audit, /needs: \[target, proof\]/);
  assert.doesNotMatch(audit, /name: bounty-target/);
  assert.match(audit, /artifact-ids: \$\{\{ needs\.target\.outputs\.artifact-id \}\}/);
  assert.match(audit, /TARGET_DIGEST: \$\{\{ needs\.target\.outputs\.digest \}\}/);
  assert.match(audit, /stage audit [^\n]*--target-digest "\$TARGET_DIGEST"/);
  // the proof job also builds against that exact artifact
  assert.match(proof, /artifact-ids: \$\{\{ needs\.target\.outputs\.artifact-id \}\}/);
  assert.doesNotMatch(proof, /name: bounty-target/);
});

test('a missing, changed or extended target artifact fails closed before any Lean runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ldb-art-'));
  try {
    const put = (p, s) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), s); };
    put('target/.lake/build/lib/lean/T.olean', 'olean');
    put('target/lean-toolchain', 'leanprover/lean4:v4.36.0\n');
    put('expected/LeanDirectoryBountyExpected.olean', 'expected');
    const d = targetDigest(dir);
    assert.match(d, /^[0-9a-f]{64}$/);
    assert.equal(checkTargetArtifact(dir, d).ok, true);
    put('proof/LeanDirectoryBountyProof.olean', 'proof'); // the proof artifact sits beside it and is not part of the digest
    assert.equal(checkTargetArtifact(dir, d).ok, true);
    for (const bad of ['', 'x', d.toUpperCase(), undefined]) assert.equal(checkTargetArtifact(dir, bad).ok, false, String(bad));
    put('expected/LeanDirectoryBountyExpected.olean', 'forged');
    assert.match(checkTargetArtifact(dir, d).reason, /digest/);
    put('expected/LeanDirectoryBountyExpected.olean', 'expected');
    put('target/.lake/build/lib/lean/Extra.olean', 'x');
    assert.equal(checkTargetArtifact(dir, d).ok, false);
    rmSync(join(dir, 'target/.lake/build/lib/lean/Extra.olean'));
    assert.equal(checkTargetArtifact(dir, d).ok, true);
    // a file moved to another path changes the digest
    rmSync(join(dir, 'target/lean-toolchain'));
    put('target/lean-toolchain2', 'leanprover/lean4:v4.36.0\n');
    assert.equal(checkTargetArtifact(dir, d).ok, false);
    rmSync(join(dir, 'target'), { recursive: true });
    assert.match(checkTargetArtifact(dir, d).reason, /missing/);
    assert.match(checkTargetArtifact(join(dir, 'nowhere'), d).reason, /missing/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stageTarget fetches the Mathlib cache before lake build when the manifest lists mathlib, and only then', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ldb-cache-'));
  try {
    const commit = 'a'.repeat(40);
    const b = { ...B1, commit, package_dir: '.' };
    const stage = (manifest, failOn) => {
      const src = join(dir, 'src');
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'lean-toolchain'), `${b.toolchain}\n`);
      if (manifest) writeFileSync(join(src, 'lake-manifest.json'), JSON.stringify(manifest));
      const calls = [];
      const runFn = (cmd, args, o = {}) => {
        const line = `${cmd.replace(/^.*[\\/]/, '').replace(/\.exe$/, '')} ${args.join(' ')}`;
        calls.push(line);
        if (line === 'git -C ' + src + ' rev-parse HEAD') return { status: 0, out: commit };
        if (line.startsWith('lean --version')) return { status: 0, out: `Lean (version ${b.toolchain.replace(/^.*:v/, '')}, release)` };
        if (failOn && line.startsWith(failOn)) return { status: 1, out: 'error: no cache' };
        if (line.startsWith('lean -o')) writeFileSync(join(o.cwd, args[1]), '');
        return { status: 0, out: '' };
      };
      return { t: stageTarget(b, dir, { src, keep: true, runFn }), calls: calls.filter((c) => c.startsWith('lake')) };
    };
    const mathlib = { packages: [{ name: 'aeneas' }, { name: 'mathlib' }, { name: 'batteries' }] };
    let r = stage(mathlib);
    assert.equal(r.t.ok, true, r.t.reason);
    assert.deepEqual(r.calls, ['lake exe cache get', 'lake build']);
    r = stage({ packages: [{ name: 'batteries' }] });
    assert.deepEqual(r.calls, ['lake build']);
    r = stage(null);
    assert.deepEqual(r.calls, ['lake build']);
    // a failed cache fetch stops before lake build would compile Mathlib from source
    r = stage(mathlib, 'lake exe cache get');
    assert.equal(r.t.ok, false);
    assert.match(r.t.reason, /lake exe cache get/);
    assert.deepEqual(r.calls, ['lake exe cache get']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exportTarget copies only the import closure, and only the files Lean reads; a path outside the target fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ldb-export-'));
  try {
    const pkg = join(dir, 'pkg');
    const put = (p, s = p) => { mkdirSync(dirname(join(pkg, p)), { recursive: true }); writeFileSync(join(pkg, p), s); };
    const ml = '.lake/packages/mathlib/.lake/build/lib/lean';
    const ae = '.lake/packages/aeneas/backends/lean/.lake/build/lib/lean';
    put('lean-toolchain', 'leanprover/lean4:v4.36.0\n');
    put('lake-manifest.json', JSON.stringify({ packages: [{ name: 'aeneas', subDir: 'backends/lean' }, { name: 'mathlib' }] }));
    for (const m of [`.lake/build/lib/lean/T`, `${ae}/Aeneas`, `${ml}/Mathlib/A`, `${ml}/Mathlib/Unused`]) {
      for (const ext of ['.olean', '.olean.server', '.olean.private', '.ir', '.ir.sig', '.ilean', '.trace', '.olean.hash', '.ir.sig.hash']) put(m + ext);
    }
    const closure = ['.lake/build/lib/lean/T', `${ae}/Aeneas`, `${ml}/Mathlib/A`].map((m) => join(pkg, `${m}.olean`));
    let args;
    const runFn = (cmd, a) => { args = a; return { status: 0, out: `${closure.join('\n')}\nDONE\n` }; };
    const out = join(dir, 'out');
    CB.exportTarget(pkg, out, ['T', 'T', 'Mathlib.A'], { runFn });
    assert.equal(args[0], '--run');
    assert.match(args[1], /bounty-closure\.lean$/);
    assert.equal(args[2], 'T,Mathlib.A');
    assert.ok(args.includes(join(pkg, ae)), 'the subDir package is a search root');
    const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(out.length + 1).split('\\').join('/')).sort();
    const want = ['lake-manifest.json', 'lean-toolchain'];
    for (const m of ['.lake/build/lib/lean/T', `${ae}/Aeneas`, `${ml}/Mathlib/A`]) for (const ext of ['.olean', '.olean.server', '.olean.private', '.ir', '.ir.sig']) want.push(m + ext);
    assert.deepEqual(files, want.sort());
    // the exported folder is read back with the same layout
    assert.deepEqual(packageDirsOf(out), [join(out, '.lake/build/lib/lean'), join(out, ae), join(out, ml)].map((p) => p.split('/').join(sep)));
    assert.throws(() => CB.exportTarget(pkg, out, ['T'], { runFn: () => ({ status: 0, out: `${join(dir, 'elsewhere', 'X.olean')}\nDONE\n` }) }), /outside/);
    assert.throws(() => CB.exportTarget(pkg, out, ['T'], { runFn: () => ({ status: 1, out: 'uncaught exception: no .olean for Nope' }) }), /import closure/);
    assert.throws(() => CB.exportTarget(pkg, out, ['T'], { runFn: () => ({ status: 0, out: closure.join('\n') }) }), /import closure/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the eleven-field verdict the payout rail signs (scripts/sign-verdict.mjs), pushedAt from GitHub's check suites

test('pushedAt is the earliest check suite GitHub created for the head commit in this repository, never a commit date', () => {
  const sha = 'c'.repeat(40);
  const suites = { total_count: 3, check_suites: [
    { head_sha: sha, created_at: '2026-12-12T10:05:00Z' }, { head_sha: sha, created_at: '2026-12-12T10:00:07Z' }, { head_sha: 'd'.repeat(40), created_at: '2026-12-01T00:00:00Z' },
  ] };
  assert.equal(CB.pushedAtFromSuites(suites, sha), '2026-12-12T10:00:07Z');
  assert.throws(() => CB.pushedAtFromSuites({ check_suites: [] }, sha), /no check suite .* re-run the gate/);
  assert.throws(() => CB.pushedAtFromSuites(suites, 'd'.repeat(39)), /no check suite/);
  assert.throws(() => CB.pushedAtFromSuites({ check_suites: [{ head_sha: sha, created_at: 'soon' }] }, sha), /no check suite/);
});

test('the record carries proofUrl at the head commit, and the verdict has exactly the signed fields', async () => {
  const s = stages();
  const gate = withRecord(structuredClone(s.gate), B1, s.bytes, { ...GH, repo: 'kaylum54/lean-directory' });
  assert.equal(gate.record.proofUrl, `https://raw.githubusercontent.com/kaylum54/lean-directory/${GH.commit}/bounties/b-001/Proof.lean`);
  const rec = payoutRecord(gate, s.audit);
  const v = CB.verdictFields(rec, { ...B1, reward_ldr: '1234.5' });
  const { FIELDS } = await import('../../packages/x402-payout/src/order.mjs');
  assert.deepEqual(Object.keys(v), FIELDS);
  assert.deepEqual(v, { accountCreatedAt: GH.accountCreatedAt, amount: '1234500000', bounty: 'b-001', checkedAt: s.audit.record.checkedAt, commit: GH.commit, decimals: 6, login: 'solver', mint: CB.LDR_MINT, network: NETWORK, payTo: s.addr, pr: 7, proofSha256: h256(s.bytes), proofUrl: gate.record.proofUrl, pushedAt: GH.pushedAt, userId: 4242 });
  assert.throws(() => CB.verdictFields(rec, B1), /reward_ldr null/, 'no reward bought yet: nothing to sign');
  assert.throws(() => CB.verdictFields(rec, { ...B1, id: 'b-003', reward_ldr: '1' }), /record is for b-001/);
  assert.throws(() => CB.verdictFields(payoutRecord(s.gate, s.audit), { ...B1, reward_ldr: '1' }), /no proofUrl/);
});

test('ldrRaw: reward_ldr is an exact decimal string of $LDR', () => {
  assert.equal(CB.ldrRaw('1'), '1000000');
  assert.equal(CB.ldrRaw('0.000001'), '1');
  assert.equal(CB.ldrRaw('8636351.175924'), '8636351175924');
  for (const bad of [1.5, '1.0000001', '-1', '0', '1e6', '', null, ' 1']) assert.throws(() => CB.ldrRaw(bad), /reward_ldr/, String(bad));
});
