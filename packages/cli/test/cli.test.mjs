import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { REGISTRY } from '../../../registry/index.mjs';
import { VALID_TEMPLATES } from '../../../registry/templates.mjs';
import { fakeChain, upgradeable, TOURNAMENT, TOURNAMENT_PD, TOURNAMENT_ELF } from '../../../apps/workbench/test/fake-chain.mjs';

/** Serve a fakeChain over HTTP for the CLI child: RPC at /, OtterSec /status/:id. Returns { url, close }. */
async function serveChain(chain) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const r = await chain.fetchImpl(`http://x${req.url}`, { method: req.method, body: body || undefined }).catch(() => new Response('', { status: 502 }));
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(await r.text());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { env: { SOLANA_RPC_URL: `${url}/`, OTTERSEC_VERIFY_API_URL: url }, close: () => server.close() };
}

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const CLI = resolve(import.meta.dirname, '..', 'bin', 'leansvm.mjs');
const ELAN_BIN = join(homedir(), '.elan', 'bin');
const ENV = {
  ...process.env,
  PATH: existsSync(ELAN_BIN) ? `${ELAN_BIN}${delimiter}${process.env.PATH}` : process.env.PATH,
};
const LAKE_BIN =
  process.platform === 'win32' && existsSync(join(ELAN_BIN, 'lake.exe'))
    ? join(ELAN_BIN, 'lake.exe')
    : 'lake';
const CORE = REGISTRY.tools.filter((t) => t.tier === 'core');
const ECOSYSTEM = JSON.parse(readFileSync(join(ROOT, 'registry', 'ecosystem.json'), 'utf8'));
const MAINNET_TX = JSON.parse(readFileSync(join(ROOT, 'packages/agent-guard/test/fixtures/mainnet-txs.json'), 'utf8'))
  .transactions.find((t) => t.version === 'legacy').raw;

const runCli = (args, { cli = CLI, cwd, input } = {}) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, env: ENV, encoding: 'utf8', input });

// For tests that serve HTTP from this process: spawnSync would block the server.
const runCliAsync = (args, env = {}) => new Promise((done) => {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...ENV, ...env } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => done({ status, stdout, stderr }));
});

// Test-only: point every [[require]] at this checkout instead of the release tag, so packages that
// are not in a published tag yet still build. Production templates are never rewritten.
function localLakefile(lakefile) {
  return lakefile.replace(
    /\[\[require\]\]\nname = "([a-z0-9-]+)"\ngit = "[^"]+"\nsubDir = "([^"]+)"\nrev = "[^"]+"/g,
    (_, name, subDir) => `[[require]]\nname = "${name}"\npath = "${join(ROOT, subDir).replace(/\\/g, '/')}"`
  );
}

describe('@leansvm/cli (leansvm / lean-solana)', () => {
  it('lists all kernel-audited core and ecosystem tools with --json', () => {
    const r = runCli(['list', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.apiVersion, 'v1');
    assert.equal(data.stats.coreTools, readdirSync(join(ROOT, 'registry', 'manifests')).filter((f) => f.endsWith('.json')).length);
    assert.equal(data.stats.ecosystemTools, ECOSYSTEM.length);
    assert.equal(data.stats.totalTools, data.stats.coreTools + ECOSYSTEM.length);
    assert.equal(data.stats.totalTheorems, CORE.reduce((n, t) => n + t.verification.theoremCount, 0));
    assert.equal(data.stats.totalSorrys, 0);
    assert.equal(data.stats.totalCustomAxioms, 0);
  });

  it('verify prints every ecosystem tool without crashing and says we did not kernel-check it', () => {
    for (const t of REGISTRY.tools.filter((t) => t.tier === 'ecosystem')) {
      const r = runCli(['verify', t.slug]);
      assert.equal(r.status, 0, `${t.slug}: ${r.stderr}`);
      assert.doesNotMatch(r.stdout, /undefined/, t.slug);
      assert.match(r.stdout, /not kernel-checked by Lean Directory/, t.slug);
      assert.ok(r.stdout.includes(t.repository.url), t.slug);
    }
  });

  it('prints machine-readable kernel verification receipt with verify <slug>', () => {
    const r = runCli(['verify', 'vault-specs', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.slug, 'vault-specs');
    assert.equal(data.verification.theoremCount, CORE.find((t) => t.slug === 'vault-specs').verification.theoremCount);
    assert.equal(data.verification.sorryCount, 0);
    assert.equal(data.verification.customAxiomCount, 0);
    assert.match(data.verification.sourceSha256, /^[0-9a-f]{64}$/);
  });

  it('prints upgrade diff and migration path with diff <slug>', () => {
    const r = runCli(['diff', 'mint-proof', '--from', '0.1.0', '--to', '0.2.0', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.from, '0.1.0');
    assert.equal(data.to, '0.2.0');
    assert.equal(data.breaking, false);
    assert.ok(data.releases.length >= 1);
  });

  it('boolean flags before a positional, --version, and unknown flags on built-in commands', () => {
    const before = runCli(['verify', '--json', 'svm-model']);
    assert.equal(before.status, 0, before.stderr);
    assert.equal(JSON.parse(before.stdout).slug, 'svm-model');
    const version = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8')).version;
    for (const flag of ['--version', '-v']) assert.equal(runCli([flag]).stdout.trim(), version);
    const unknown = runCli(['list', '--jsn']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown option --jsn/);
    const noValue = runCli(['init', 'full', '--dir']);
    assert.equal(noValue.status, 1);
    assert.match(noValue.stderr, /--dir needs a value/);
  });

  it('diff works for ecosystem tools, which have no changelog', () => {
    for (const t of REGISTRY.tools.filter((t) => t.tier === 'ecosystem')) {
      const r = runCli(['diff', t.slug, '--json']);
      assert.equal(r.status, 0, `${t.slug}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).ok, true);
    }
  });

  it('init --api refuses plain http off loopback and any bundle path outside the target directory', async () => {
    const http = runCli(['init', 'full', '--dir', join(tmpdir(), 'leansvm-never'), '--api', 'http://example.com']);
    assert.equal(http.status, 1);
    assert.match(http.stderr, /must use https/);

    const scratch = mkdtempSync(join(tmpdir(), 'leansvm-api-'));
    const bundles = [
      [{ path: '../escape.txt', content: 'x' }],
      [{ path: 'ok.txt', content: 'x' }, { path: 'a/../../escape.txt', content: 'x' }],
      [{ path: resolve(scratch, 'abs.txt'), content: 'x' }],
      [{ path: 'C:escape.txt', content: 'x' }],
    ];
    let next = 0;
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, template: 'full', registrySha256: '0'.repeat(64), files: bundles[next++] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      for (let i = 0; i < bundles.length; i++) {
        const target = join(scratch, `t${i}`);
        const r = await runCliAsync(['init', 'full', '--dir', target, '--api', `http://127.0.0.1:${server.address().port}`]);
        assert.equal(r.status, 1, `bundle ${i}: ${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /escapes the target directory|invalid file path/, `bundle ${i}`);
        assert.ok(!existsSync(target), `bundle ${i} wrote files before failing`);
      }
      assert.ok(!existsSync(join(scratch, 'escape.txt')));
      assert.ok(!existsSync(join(scratch, 'abs.txt')));
    } finally {
      server.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('delegated subcommands reject unknown flags and flags missing a value with exit 1', () => {
    const vault = join(ROOT, 'packages/vault-specs/rust-core');
    const cases = [
      // A misspelled policy flag used to fall back to the default rent floor and pass.
      [['firewall', MAINNET_TX, '--balance', '1000000', '--max-outflow', '1', '--min-rnet', '2000000'], /unknown option --min-rnet/],
      [['firewall', MAINNET_TX, '--balance'], /--balance needs a value/],
      [['firewall', MAINNET_TX, '--min-rent', '--json'], /--min-rent needs a value/],
      [['prove', vault, '--sepc', 'share-math'], /unknown option --sepc/],
      [['prove', vault, '--spec', '--json'], /--spec needs a value/],
      [['audit-annotations', vault, '--jsn'], /unknown option --jsn/],
      [['mint', 'USDC', '--rcp', 'http://127.0.0.1:1'], /Unknown argument: --rcp/],
      [['mint', 'USDC', '--rpc', '--json'], /--rpc needs a value/],
      [['program', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', '--clster', 'devnet'], /unknown option --clster/],
      [['program', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', '--cluster'], /--cluster needs mainnet-beta or devnet/],
      [['mcp', '--http'], /takes no arguments/],
    ];
    for (const [args, message] of cases) {
      const r = runCli(args);
      assert.equal(r.status, 1, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
      assert.match(r.stderr, message, args.join(' '));
    }
  });

  it('firewall --json is a boolean flag in any position', () => {
    const before = runCli(['firewall', '--json', MAINNET_TX, '--balance', '1000000']);
    const after = runCli(['firewall', MAINNET_TX, '--balance', '1000000', '--json']);
    assert.equal(before.stderr, after.stderr);
    assert.equal(before.status, after.status);
    assert.deepEqual(JSON.parse(before.stdout), JSON.parse(after.stdout));
  });

  it('unmodified starters pin every library to a full commit sha on the public repo (the commit its receipt hashes; check:pins)', () => {
    for (const tmpl of VALID_TEMPLATES) {
      const dest = mkdtempSync(join(tmpdir(), `leansvm-pin-${tmpl}-`));
      try {
        assert.equal(runCli(['init', tmpl, '--dir', dest, '--force', '--json']).status, 0);
        const lakefile = readFileSync(join(dest, 'lakefile.toml'), 'utf8');
        const requires = lakefile.match(/\[\[require\]\]/g) ?? [];
        assert.equal(requires.length, tmpl === 'full' ? CORE.length : 1, tmpl);
        assert.equal((lakefile.match(/git = "https:\/\/github\.com\/kaylum54\/lean-directory"\nsubDir = "packages\/[a-z-]+"\nrev = "[0-9a-f]{40}"/g) ?? []).length, requires.length, lakefile);
        assert.doesNotMatch(lakefile, /path = /);
      } finally {
        rmSync(dest, { recursive: true, force: true });
      }
    }
  });

  it(`scaffolds all ${VALID_TEMPLATES.length} templates and compiles each with real lake build against this checkout`, () => {
    const scratch = mkdtempSync(join(tmpdir(), 'leansvm-cli-test-'));
    try {
      for (const tmpl of VALID_TEMPLATES) {
        const dest = join(scratch, `starter-${tmpl}`);
        const initRes = runCli(['init', tmpl, '--dir', dest, '--name', `starter-${tmpl}`, '--json']);
        assert.equal(initRes.status, 0, `init ${tmpl} failed: ${initRes.stderr}`);
        assert.equal(JSON.parse(initRes.stdout).ok, true);
        const lock = JSON.parse(readFileSync(join(dest, 'leansvm.lock.json'), 'utf8'));
        assert.ok(lock.tools.length >= 1);
        assert.match(lock.registrySha256, /^[0-9a-f]{64}$/);

        const lakefile = readFileSync(join(dest, 'lakefile.toml'), 'utf8');
        const local = localLakefile(lakefile);
        assert.doesNotMatch(local, /\brev = /, `every require must be substituted for ${tmpl}`);
        writeFileSync(join(dest, 'lakefile.toml'), local);

        const buildRes = spawnSync(LAKE_BIN, ['build'], { cwd: dest, env: ENV, encoding: 'utf8' });
        assert.equal(buildRes.status, 0, `lake build failed for generated ${tmpl} starter:\n${buildRes.stderr}\n${buildRes.stdout}`);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

describe('verify <programId>', () => {
    it('prints the human report (exit 0) and --json gives the same report', async () => {
      const chain = await serveChain(fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD) }));
      try {
        const human = await runCliAsync(['verify', TOURNAMENT], chain.env);
        assert.equal(human.status, 0, human.stderr);
        const order = ['on mainnet-beta', 'Who can change it', 'Deployed bytes', 'Matches a published build?', 'Machine-checked', 'Not checked', 'Read at slot'];
        const at = order.map((h) => human.stdout.indexOf(h));
        assert.ok(at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1])), `sections in order: ${at}`);
        assert.ok(human.stdout.split(/\r?\n/).every((l) => l.length <= 100));
        assert.ok(!human.stdout.includes(String.fromCharCode(27)), 'no colour when stdout is not a TTY');
        assert.match(human.stdout, /Our registry: Yes\./);
        assert.match(human.stdout, /Published build: Yes\. lean-svm build --certify/);
        const json = await runCliAsync(['verify', '--json', TOURNAMENT], chain.env);
        assert.equal(json.status, 0, json.stderr);
        const r = JSON.parse(json.stdout);
        assert.equal(r.schema, 1);
        assert.equal(r.builds.registry.match, true);
        assert.equal(r.upgrade.canUpgrade, 'no');
        // The fake OtterSec shares the fake RPC's host, so check the RPC source entry itself.
        assert.ok(!r.sources.includes(chain.env.SOLANA_RPC_URL) && r.sources.includes('SOLANA_RPC_URL (private endpoint, not shown)'));
      } finally {
        chain.close();
      }
    });

    it('exits 2 when the deployed bytes do not match the published hash', async () => {
      const elf = Uint8Array.from(TOURNAMENT_ELF);
      elf[64] ^= 1;
      const chain = await serveChain(fakeChain({ accounts: upgradeable(TOURNAMENT, TOURNAMENT_PD, { elf }) }));
      try {
        const r = await runCliAsync(['verify', TOURNAMENT, '--json'], chain.env);
        assert.equal(r.status, 2, r.stderr);
        assert.equal(JSON.parse(r.stdout).builds.registry.match, false);
        assert.equal(JSON.parse(r.stdout).builds.published.match, false);
      } finally {
        chain.close();
      }
    });

    it('exits 1 on a bad id, a bad cluster or an RPC error, and a missing program is still a report', async () => {
      for (const [args, re] of [
        [['verify', 'not-a-program'], /Unknown tool "not-a-program", and it is not a valid program ID/],
        [['verify', TOURNAMENT, '--cluster', 'testnet'], /cluster must be one of mainnet-beta, devnet/],
        [['verify', TOURNAMENT, '--cluster'], /--cluster needs mainnet-beta or devnet/],
        [['verify', TOURNAMENT, TOURNAMENT], /exactly one/],
      ]) {
        const r = runCli(args);
        assert.equal(r.status, 1, args.join(' '));
        assert.match(r.stderr, re);
      }
      const down = await serveChain(fakeChain({ fail: 429 }));
      try {
        const r = await runCliAsync(['verify', TOURNAMENT], down.env);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /Could not read the program: rpc http 429\./);
        assert.ok(!r.stderr.includes(down.env.SOLANA_RPC_URL));
      } finally {
        down.close();
      }
      const empty = await serveChain(fakeChain());
      try {
        const r = await runCliAsync(['verify', TOURNAMENT, '--json'], empty.env);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(JSON.parse(r.stdout).state, 'not-found');
      } finally {
        empty.close();
      }
    });

    it('a registry slug keeps the tool receipt path', () => {
      const r = runCli(['verify', 'svm-model', '--json']);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(Object.keys(JSON.parse(r.stdout)), ['slug', 'version', 'verification']);
      assert.match(runCli(['verify', 'svm-model', '--cluster', 'devnet']).stderr, /unknown option --cluster/);
    });
  });

  it('npm pack output, extracted outside the repo, runs list, verify, firewall, mint, program, mcp and prove', () => {
    const pack = spawnSync(process.execPath, [join(ROOT, 'packages/cli/pack.mjs')], { encoding: 'utf8' });
    assert.equal(pack.status, 0, pack.stderr);
    const scratch = mkdtempSync(join(tmpdir(), 'lean-solana-pack-'));
    try {
      const npmPack = spawnSync('npm', ['pack', '--pack-destination', scratch, '--json'], {
        cwd: join(ROOT, 'packages/cli/npm'),
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
      assert.equal(npmPack.status, 0, npmPack.stderr);
      const [{ filename, files }] = JSON.parse(npmPack.stdout);
      assert.ok(!files.some((f) => f.path.startsWith('apps/')), 'tarball must not ship apps/workbench');
      // relative names: some tar builds read "C:" in an absolute path as a remote host
      const tar = spawnSync('tar', ['-xzf', filename], { cwd: scratch, encoding: 'utf8' });
      assert.equal(tar.status, 0, tar.stderr);
      const pkg = join(scratch, 'package');
      const packed = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
      const server = JSON.parse(readFileSync(join(ROOT, 'server.json'), 'utf8'));
      assert.equal(packed.mcpName, server.name);
      assert.equal(packed.name, server.packages[0].identifier);
      assert.equal(packed.version, server.version);
      assert.ok(existsSync(join(pkg, 'packages', 'amm-math', 'AmmMath', 'ConstantProduct.lean')), 'AmmMath bundled for prove --spec amm-cp');
      assert.ok(existsSync(join(pkg, 'packages', 'svm-model', 'SvmModel', 'Transfer.lean')), 'SvmModel bundled for prove --spec svm-transfer');
      const bin = join(pkg, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).bin['lean-solana']);
      const run = (args, input) => runCli(args, { cli: bin, cwd: scratch, input });

      assert.ok(run(['--help']).stdout.startsWith(`lean-solana v${packed.version} `), 'help names the published version');
      const list = run(['list', '--json']);
      assert.equal(list.status, 0, list.stderr);
      assert.equal(JSON.parse(list.stdout).stats.coreTools, CORE.length);

      const verify = run(['verify', 'share-math', '--json']);
      assert.equal(verify.status, 0, verify.stderr);
      assert.equal(JSON.parse(verify.stdout).verification.sorryCount, 0);

      const fw = run(['firewall', MAINNET_TX, '--json']);
      assert.ok(['no_top_level_violation', 'block'].includes(JSON.parse(fw.stdout).verdict), fw.stderr);

      // No network in tests: invalid input exercises each command's full import graph and fails closed.
      const mint = run(['mint', 'not-a-mint', '--json']);
      assert.equal(mint.status, 1);
      assert.equal(JSON.parse(mint.stdout).errorCode, 'INVALID_ADDRESS');
      const verifyId = run(['verify', TOURNAMENT, '--cluster', 'testnet']);
      assert.equal(verifyId.status, 1);
      assert.match(verifyId.stderr, /cluster must be one of/);
      const program = run(['program', 'not-a-program']);
      assert.equal(program.status, 1);
      assert.equal(JSON.parse(program.stdout).ok, false);

      const mcp = run(['mcp'], `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
      assert.equal(mcp.status, 0, mcp.stderr);
      assert.equal(JSON.parse(mcp.stdout.trim()).result.tools.length, 11);

      // prove resolves its spec sources inside the package: every annotation in the reference Anchor programs resolves.
      const audit = run(['audit-annotations', join(ROOT, 'packages/vault-specs/anchor'), '--json']);
      assert.equal(audit.status, 0, audit.stdout + audit.stderr);
      assert.equal(JSON.parse(audit.stdout).ok, true);
      const prove = run(['prove', join(ROOT, 'packages/vault-specs/rust-core'), '--spec', 'no-such-spec']);
      assert.equal(prove.status, 1);
      assert.match(prove.stderr, /unknown spec/);
      // prove's Lean workspace and runner assets ship at the paths its code reads them from.
      for (const rel of ['docker/Dockerfile.aeneas', 'docker/install.sh', 'lean/Audit.lean', 'lean/ProveLib']) {
        assert.ok(existsSync(join(pkg, 'packages/prove', rel)), rel);
      }
      // No toolchain on PATH: doctor and a real prove run (crate discovery, spec catalogue, wrapper lint) both end at exit 2.
      const noTools = { env: { ...ENV, PATH: '', Path: '', LEANSVM_PROVE_RUNNER: 'none' } };
      const doctor = spawnSync(process.execPath, [bin, 'prove', 'doctor'], { ...noTools, cwd: scratch, encoding: 'utf8' });
      assert.equal(doctor.status, 2, doctor.stdout + doctor.stderr);
      assert.match(doctor.stdout, /no runner is ready/);
      const noRunner = spawnSync(process.execPath, [bin, 'prove', join(ROOT, 'packages/share-math/rust-core'), '--spec', 'share-math'], { ...noTools, cwd: scratch, encoding: 'utf8' });
      assert.equal(noRunner.status, 2, noRunner.stdout + noRunner.stderr);
      assert.match(noRunner.stderr, /no prove toolchain found/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
