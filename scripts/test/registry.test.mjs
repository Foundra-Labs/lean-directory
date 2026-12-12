// Negative tests for scripts/build-registry.mjs: compiler-trusting axioms and fabricated program receipts are refused.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ALLOWED_STANDARD_AXIOMS, assertStandardAxioms, buildProgramsIndex, FORBIDDEN_TOKEN, hashable, kernelCheckError, kernelCheckFlags, parseAxiomOutput, staleOutputs, THEOREM_DECL } from '../build-registry.mjs';
import { AUDIT_POLICY } from '../audit-listing.mjs';
import { encodeBase58 } from '../../packages/mint-proof/src/index.mjs';
import { REGISTRY } from '../../registry/index.mjs';
import { PROGRAMS_INDEX } from '../../registry/programs.index.mjs';

const ELAN_BIN = join(homedir(), '.elan', 'bin');
const LEAN = process.platform === 'win32' && existsSync(join(ELAN_BIN, 'lean.exe')) ? join(ELAN_BIN, 'lean.exe') : 'lean';
const PROGRAM = encodeBase58(new Uint8Array(32).fill(7));
const IMAGE = 'solanafoundation/solana-verifiable-build@sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd';
const input = (over = {}) => ({
  schemaVersion: 2,
  programId: PROGRAM,
  cluster: 'mainnet-beta',
  name: 'Example Vault',
  repository: {
    url: 'https://github.com/org/repo',
    commit: '3742e5521a3e833f24a4c6bc024dd1aa5385d010',
    subDir: '.',
    programTarget: 'vault_a',
    buildConfig: { baseImage: IMAGE },
  },
  proof: { method: 'aeneas-core-extract', crateDir: 'crates/vault-core', refinements: [{ function: 'vault_core::withdraw', spec: 'token-vault.withdraw' }] },
  ...over,
});

function checkout(files) {
  const root = mkdtempSync(join(tmpdir(), 'registry-programs-'));
  for (const [rel, value] of Object.entries(files)) {
    const p = join(root, 'registry', 'programs', rel);
    mkdirSync(resolve(p, '..'), { recursive: true });
    writeFileSync(p, JSON.stringify(value));
  }
  return root;
}

describe('source scan', () => {
  it('flags sorry and its equivalents', () => {
    for (const [src, hit] of [['  admit', 'admit'], ['by native_decide', 'native_decide'], ['set_option debug.skipKernelTC true in', 'debug.skipKernelTC'], ['exact sorry', 'sorry']]) {
      assert.equal(src.match(FORBIDDEN_TOKEN)?.[1], hit, src);
    }
    assert.equal('theorem admits_all : True := trivial'.match(FORBIDDEN_TOKEN), null);
  });
  it('counts theorems declared with attributes or modifiers, not private ones', () => {
    const name = (l) => l.match(THEOREM_DECL)?.[1] ?? null;
    assert.equal(name('@[simp] theorem a_eq : a = a := rfl'), 'a_eq');
    assert.equal(name('protected theorem b_eq : b = b := rfl'), 'b_eq');
    assert.equal(name('@[simp, grind] protected lemma c_eq : c = c := rfl'), 'c_eq');
    assert.equal(name('theorem d_eq : d = d := rfl'), 'd_eq');
    assert.equal(name('private theorem e_eq : e = e := rfl'), null);
  });
});

describe('axiom allowlist', () => {
  it('allows exactly propext, Classical.choice and Quot.sound', () => {
    assert.deepEqual([...ALLOWED_STANDARD_AXIOMS].sort(), ['Classical.choice', 'Quot.sound', 'propext']);
    assert.doesNotThrow(() => assertStandardAxioms(['propext', 'Quot.sound', 'Classical.choice'], 'ok'));
  });

  for (const ax of ['Lean.ofReduceBool', 'Lean.trustCompiler']) {
    it(`rejects ${ax}`, () => {
      const { allAxioms } = parseAxiomOutput(`'Foo.bar' depends on axioms: [propext, ${ax}]\n`);
      assert.throws(() => assertStandardAxioms(allAxioms, 'Foo'), new RegExp(`FORBIDDEN axioms in Foo: ${ax.replace('.', '\\.')}`));
    });
  }

  it('rejects a real native_decide proof as the kernel reports it', () => {
    const r = spawnSync(LEAN, ['--stdin'], {
      input: 'theorem two_plus_two : 2 + 2 = 4 := by native_decide\n#print axioms two_plus_two\n',
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const { perTheorem, allAxioms } = parseAxiomOutput(r.stdout);
    assert.ok(perTheorem.two_plus_two, r.stdout);
    // Older toolchains report Lean.ofReduceBool; v4.36.0 reports a generated `<thm>._native...` axiom.
    assert.ok([...allAxioms].some((a) => a === 'Lean.ofReduceBool' || a.includes('native_decide')), r.stdout);
    assert.throws(() => assertStandardAxioms(allAxioms, 'two_plus_two'), /FORBIDDEN axioms/);
  });

  it('the generated registry records only the three standard axioms', () => {
    for (const t of REGISTRY.tools.filter((x) => x.tier === 'core')) {
      for (const ax of t.verification.axioms) assert.ok(ALLOWED_STANDARD_AXIOMS.has(ax), `${t.slug}: ${ax}`);
    }
  });

  it('every core library passed the declaration audit listings get, under the current policy', () => {
    const core = REGISTRY.tools.filter((x) => x.tier === 'core');
    assert.ok(core.length > 0);
    for (const t of core) assert.equal(t.verification.auditPolicy, AUDIT_POLICY, t.slug);
  });
});

describe('kernel-check receipts', () => {
  const kc = (over) => ({ commit: 'a'.repeat(40), theorems: 3, ok: true, run: 'https://github.com/kaylum54/lean-directory/actions/runs/48087303980', ...over });
  it('accepts run null (checked locally) or a lean-directory Actions run', () => {
    assert.equal(kernelCheckError(kc()), null);
    assert.equal(kernelCheckError(kc({ run: null })), null);
    assert.equal(kernelCheckError(kc({ runId: 48087303980 })), null);
  });
  it('rejects a missing, foreign or mismatched run', () => {
    for (const run of [undefined, '', 'https://github.com/x/y/actions/runs/1', 'https://github.com/kaylum54/lean-directory/actions/runs/1/x']) {
      assert.match(kernelCheckError(kc({ run })), /run must be/);
    }
    assert.match(kernelCheckError(kc({ runId: 123 })), /does not match runId/);
    assert.match(kernelCheckError(kc({ commit: 'abc' })), /full commit/);
  });

  // Open item 2: a record names what it checked, under which policy, and is bound to the listing it sits on.
  const listing = { slug: 'x', repository: { owner: 'o', repo: 'r' }, version: 'main', install: { lakeRequire: 'name = "x"\nsubDir = "formal"' } };
  const cur = (over) => kc({ repo: 'o/r', ref: 'main', subdir: 'formal', toolchain: 'leanprover/lean4:v4.36.0', policy: AUDIT_POLICY, digest: 'd'.repeat(64), exempt: [], ...over });
  it('a record under the current policy carries its subject, toolchain, digest and trusted packages, and must match its listing', () => {
    assert.equal(kernelCheckError(cur(), listing), null);
    assert.match(kernelCheckError(cur({ digest: undefined }), listing), /digest/);
    for (const toolchain of [undefined, null, '', 'v4.36.0']) assert.match(kernelCheckError(cur({ toolchain }), listing), /toolchain/);
    assert.match(kernelCheckError(cur({ toolchain: undefined, run: null }), listing), /toolchain/);
    assert.match(kernelCheckError(cur({ exempt: [{ name: 'mathlib', rev: 'master' }] }), listing), /exempt/);
    // policy 3: a trusted package must be on TRUSTED_DEPS at a pinned rev (none are pinned yet)
    assert.match(kernelCheckError(cur({ exempt: [{ name: 'mathlib', rev: 'e'.repeat(40) }] }), listing), /exempt/);
    assert.match(kernelCheckError(cur({ policy: AUDIT_POLICY + 1 }), listing), /policy/);
    assert.match(kernelCheckError(cur({ repo: 'o/other' }), listing), /o\/other.*o\/r/);
    assert.match(kernelCheckError(cur({ subdir: '' }), listing), /subdir/);
  });
  it('flags records from an older policy or an older version for re-audit, and marks local ones as maintainer assertions', () => {
    assert.deepEqual(kernelCheckFlags(cur(), listing), {});
    assert.deepEqual(kernelCheckFlags(kc(), listing), { reaudit: [`audit policy 1, current ${AUDIT_POLICY}`] });
    assert.deepEqual(kernelCheckFlags(cur({ ref: 'v1' }), listing), { reaudit: ['checked v1, listing is at main'] });
    assert.deepEqual(kernelCheckFlags(cur({ ref: 'v1', commit: 'f'.repeat(40) }), { ...listing, version: 'f'.repeat(40) }), {});
    assert.deepEqual(kernelCheckFlags(cur({ run: null }), listing), { assertion: 'maintainer' });
  });
  it('the generated registry flags every receipt recorded before the current policy', () => {
    for (const t of REGISTRY.tools.filter((x) => x.kernelCheck)) {
      if ((t.kernelCheck.policy ?? 1) < AUDIT_POLICY) assert.ok(t.kernelCheck.reaudit?.length, t.slug);
      if (t.kernelCheck.run === null) assert.equal(t.kernelCheck.assertion, 'maintainer', t.slug);
    }
  });
});

describe('programs index', () => {
  it('ships with 0 attested programs', () => {
    assert.equal(PROGRAMS_INDEX.attestedPrograms, 0);
    assert.equal(REGISTRY.stats.attestedPrograms, 0);
  });

  it('keeps a valid attestation without a record as not CI-reproduced', () => {
    const root = checkout({ [`${PROGRAM}.json`]: input() });
    try {
      const idx = buildProgramsIndex(root);
      assert.equal(idx.submittedPrograms, 1);
      assert.equal(idx.attestedPrograms, 0);
      assert.equal(idx.entries[0].record, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects hand-typed receipt fields in a submitted attestation', () => {
    const root = checkout({ [`${PROGRAM}.json`]: input({ theoremCount: 12, sorryCount: 0, axioms: ['propext'] }) });
    try {
      assert.throws(() => buildProgramsIndex(root), /computed by CI/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a fabricated reproduction record', () => {
    const fake = { input: input(), reproducedAt: '2026-12-03T10:00:00Z', ciReproduced: true, prove: { ok: true } };
    const root = checkout({ [`${PROGRAM}.json`]: input(), [`records/${PROGRAM}.json`]: fake });
    try {
      assert.throws(() => buildProgramsIndex(root), /records\//);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('committed programs.index.json matches the committed attestations', () => {
    const committed = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../registry/programs.index.json'), 'utf8'));
    assert.deepEqual(committed, buildProgramsIndex());
  });
});

describe('build-registry --check compares the .mjs outputs too', () => {
  it('passes on the committed outputs and fails when only a .mjs output is edited', () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-check-'));
    try {
      const outputs = [['index', 'REGISTRY'], ['programs.index', 'PROGRAMS_INDEX']].map(([base, name]) => {
        const json = join(dir, `${base}.json`);
        const mjs = join(dir, `${base}.mjs`);
        writeFileSync(json, readFileSync(resolve(import.meta.dirname, `../../registry/${base}.json`)));
        writeFileSync(mjs, readFileSync(resolve(import.meta.dirname, `../../registry/${base}.mjs`)));
        return [json, mjs, name, JSON.parse(readFileSync(json, 'utf8'))];
      });
      assert.deepEqual(staleOutputs(outputs), []);

      const [[, indexMjs], [, programsMjs]] = outputs;
      const stale = readFileSync(indexMjs, 'utf8').replace(/"theoremCount": (\d+)/, (_, n) => `"theoremCount": ${Number(n) + 1}`);
      writeFileSync(indexMjs, stale);
      writeFileSync(programsMjs, readFileSync(programsMjs, 'utf8').replace('"attestedPrograms": 0', '"attestedPrograms": 1'));
      assert.deepEqual(staleOutputs(outputs), [indexMjs, programsMjs]);

      writeFileSync(indexMjs, 'export const REGISTRY = {};\n');
      assert.deepEqual(staleOutputs(outputs.slice(0, 1)), [indexMjs]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('hashable ignores refresh timestamps and keeps every other field', () => {
  const t = (at, stars) => ({ slug: 'x', github: { stars, pushedAt: at, indexedAt: at }, kernelCheck: { checkedAt: at, commit: 'abc' } });
  assert.equal(hashable(t('2026-12-01T00:00:00Z', 3)), hashable(t('2026-12-09T00:00:00Z', 3)));
  assert.notEqual(hashable(t('2026-12-01T00:00:00Z', 3)), hashable(t('2026-12-01T00:00:00Z', 4)));
});
