// verifyProgram: one report for any deployed Solana program, from the chain and from our registry.
// What bytes are deployed, who can change them, whether a published build or hash matches, what is
// machine-checked about those bytes and at what level, and what is not checked.
// The CLI (lean-solana verify <programId>), GET /v1/verify/:programId, the MCP verify_program tool and
// the /programs page all call this one function. Chain reads go through programs-client.mjs; the
// ProgramData header and ELF extent use borsh-lean's mirrors of the kernel-checked Lean definitions.
// Pure apart from the injected fetchImpl.
import DEPLOYED from './deployed-programs.json' with { type: 'json' };
import STATEMENTS from './statements.json' with { type: 'json' };
import KERNEL_CHECKS from './kernel-checks.json' with { type: 'json' };
import BUILDS from './published-builds.json' with { type: 'json' };
import {
  b64, contextFor, fetchBuildRecord, getAccount, getJson, hashProgramElf, IMMUTABLE_LOADERS, isValidProgramId,
  parseOtterSecStatus, PROGRAMDATA_METADATA_LEN, PROVIDER_URLS, readAccountBytes, readProgramData, slotNumber, UPGRADEABLE_LOADER,
} from './programs-client.mjs';
import { decodeProgramDataHeader, elfExtent } from '../packages/borsh-lean/src/index.mjs';
import { encodeBase58 } from '../packages/mint-proof/src/index.mjs';

import { UpstreamError } from './programs-client.mjs';

export { UpstreamError };

export const SCHEMA_VERSION = 1;
export const CLUSTERS = Object.freeze(['mainnet-beta', 'devnet']);
export const PUBLIC_RPC = Object.freeze({ 'mainnet-beta': 'https://api.mainnet-beta.solana.com', devnet: 'https://api.devnet.solana.com' });
export const LOADER_V4 = 'LoaderV411111111111111111111111111111111111';
export const NATIVE_LOADER = 'NativeLoader1111111111111111111111111111111';
const LOADER_V4_HEADER = 48;
// LoaderV4State and LoaderV4Status (repr(C), repr(u64)): slot @0, authority_address_or_next_version @8, status @40, ELF @48.
const LOADER_V4_SOURCE = 'https://github.com/anza-xyz/solana-sdk/blob/ba1f9cdd836f9977df2bf7cb606be6e15c7b61aa/loader-v4-interface/src/state.rs';

export const LEVELS = Object.freeze({
  bytes: 'proved about deployed bytes',
  model: 'proved about a model',
  tested: 'tested against the deployed program',
  open: 'open',
});
const STATEMENT_LEVEL = { [STATEMENTS.levels.proved]: LEVELS.model, [STATEMENTS.levels.tested]: LEVELS.tested, [STATEMENTS.levels.open]: LEVELS.open };
const STATEMENT_REPO = 'https://github.com/kaylum54/lean-stake-model/blob/main/';

// Programs whose bytes validators can replace by activating a feature gate, with no key involved.
const CORE_BPF = 'https://github.com/anza-xyz/agave/blob/590e07d00408942163fb676664d8f5241ca721b8/program-binaries/src/lib.rs';
export const CORE_PROGRAMS = Object.freeze({
  AddressLookupTab1e1111111111111111111111111: { name: 'Address Lookup Table', how: 'Migrated from a builtin to Core BPF (agave CORE_BPF_PROGRAMS).', source: CORE_BPF },
  Config1111111111111111111111111111111111111: { name: 'Config', how: 'Migrated from a builtin to Core BPF (agave CORE_BPF_PROGRAMS).', source: CORE_BPF },
  Feature111111111111111111111111111111111111: { name: 'Feature Gate', how: 'Migrated from a builtin to Core BPF (agave CORE_BPF_PROGRAMS).', source: CORE_BPF },
  Stake11111111111111111111111111111111111111: { name: 'Stake', how: 'Migrated from a builtin to Core BPF (agave CORE_BPF_PROGRAMS).', source: CORE_BPF },
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: { name: 'SPL Token', how: 'Replaced with p-token by the feature gate replace_spl_token_with_p_token (SIMD-0266).', source: 'https://github.com/anza-xyz/agave/commit/e015f0bd1fef715a4cba8d81226ab4e28a552830' },
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: { name: 'Associated Token Account', how: 'The feature gate replace_ata_with_p_ata (SIMD-0567) replaces it with p-ATA when validators activate it.', source: 'https://github.com/anza-xyz/agave/commit/9260869da1098c7f51d0145567f605027773799c' },
});

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const n = (x) => Number(x).toLocaleString('en-GB');

/** Error text for a bad programId or cluster, or null. Every surface calls this before verifyProgram. */
export function verifyInputError({ programId, cluster = 'mainnet-beta' }) {
  if (!isValidProgramId(programId)) return 'Provide a valid base58 Solana program ID (32 bytes).';
  if (!CLUSTERS.includes(cluster)) return `cluster must be one of ${CLUSTERS.join(', ')}.`;
  return null;
}

/**
 * The page's pinned-ELF rule, shared: the first elfBytes after the header hash to sha256 and every
 * byte after them is zero. region is the account data from the start of the ELF.
 */
export async function pinnedElfMatch(region, { elfBytes, sha256: pinned }) {
  if (region.length < elfBytes) return false;
  return (await sha256(region.subarray(0, elfBytes))) === pinned && region.subarray(elfBytes).every((b) => b === 0);
}

/** Exit-code rule: the deployed bytes do not match a hash we, OtterSec or the program's authors publish for this deploy. */
export const hasMismatch = (report) => report.builds.registry?.match === false || report.builds.ottersec?.hashMatch === false
  || report.builds.published?.match === false;

/** The published-build record for this program on this cluster (registry/published-builds.json), or null. */
export const publishedBuild = (programId, cluster) => BUILDS.builds.find((b) => b.id === programId && b.cluster === cluster) ?? null;

/**
 * Compare the deployed ELF region with a published build, like with like: a whole-.so sha256 of
 * rec.bytes bytes matches when those first bytes hash to it and the rest are zero. match is null, with a
 * reason, when no bytes were read, the record is for another deploy, or its hash form is not that one.
 */
export async function publishedBuildMatch(rec, region, lastDeploySlot) {
  const out = {
    name: rec.name, repo: rec.repo, commit: rec.commit, build: rec.build, sha256: rec.sha256, bytes: rec.bytes,
    hashForm: rec.hashForm, hashKind: `sha256 of the whole ${n(rec.bytes)}-byte .so, compared with the first ${n(rec.bytes)} deployed bytes, the rest zero`,
    deploySlot: rec.deploySlot, deploySlotFrom: rec.deploySlotFrom, source: rec.source, ...(rec.note ? { note: rec.note } : {}), match: null, reason: null,
  };
  if (!region) out.reason = 'no deployed bytes were hashed';
  else if (rec.deploySlot !== lastDeploySlot) out.reason = `the record is for an earlier deploy, at slot ${n(rec.deploySlot)}; the program was last deployed at slot ${n(lastDeploySlot)}`;
  else if (rec.hashForm !== 'so-file') out.reason = `the record's hash form (${rec.hashForm}) is not the whole-.so sha256 this compares`;
  else out.match = await pinnedElfMatch(region, { elfBytes: rec.bytes, sha256: rec.sha256 });
  return out;
}

/** Every upstream read answered (the API caches only these). */
export const isComplete = (report) => report.builds.ottersec?.available !== false && report.builds.ottersec?.buildRecordAvailable !== false;

/** Hashes and extent of the ELF region (account data from the first ELF byte). */
async function elfFacts(region, solanaVerifyHash) {
  const extent = elfExtent(region);
  return {
    extent,
    elfSha256: extent === null ? null : await sha256(region.subarray(0, extent)),
    solanaVerifyHash,
    trailingNonZero: extent === null ? null : region.subarray(extent).some((b) => b !== 0),
  };
}

/** solana-verify's rule (hashProgramElf) for an ELF that does not sit behind a ProgramData header. */
async function trimmedHash(region) {
  let end = region.length;
  while (end > 0 && region[end - 1] === 0) end--;
  return sha256(region.subarray(0, end));
}

function registryPin(programId) {
  const d = DEPLOYED.programs.find((p) => p.id === programId);
  if (d) return { elfBytes: d.elfBytes, sha256: d.sha256, source: d.hashSource.href, label: d.hashSource.label };
  const s = STATEMENTS.programs.find((p) => p.id === programId);
  if (s) return { elfBytes: s.elfBytes, sha256: s.elfSha256, source: 'https://lean.directory/statements', label: `registry/statements.json (${s.source})` };
  return null;
}

const absolute = (href) => (href.startsWith('/') ? `https://lean.directory${href}` : href);

/** Machine-checked facts about this program from our registry, each tied to the bytes it was pinned to. */
export async function checkedFacts(programId, region) {
  // Stale: pinned to other bytes. Unknown (null) when the deployed bytes were not read.
  const staleFor = async (pin) => (region ? !(await pinnedElfMatch(region, pin)) : null);
  const out = [];
  const d = DEPLOYED.programs.find((p) => p.id === programId);
  const stale = d && (await staleFor(d));
  for (const c of d?.checked ?? []) {
    if (c.level) out.push({ level: c.level, text: c.text, evidence: [absolute(c.href)], pinnedSha256: d.sha256, stale });
    else if (!c.text && out.length) out.at(-1).evidence.push(absolute(c.href)); // a bare link belongs to the fact before it
  }
  const receipt = d?.listing && KERNEL_CHECKS[d.listing];
  if (receipt) {
    out.push({
      level: LEVELS.model,
      text: `The program's Lean source (listing ${d.listing}) passed our kernel check at commit ${receipt.commit.slice(0, 12)}: ${receipt.modules} modules, ${receipt.theorems} theorems, axioms ${receipt.axioms.join(', ')}. That is a check of the source, not of these bytes.`,
      axioms: receipt.axioms,
      receipt: { slug: d.listing, theorems: receipt.theorems, axioms: receipt.axioms, commit: receipt.commit, run: receipt.run },
      evidence: [receipt.run, `https://lean.directory/tools/${d.listing}`],
      pinnedSha256: d.sha256,
      stale,
    });
  }
  const pin = STATEMENTS.programs.find((p) => p.id === programId);
  const statementStale = pin && (await staleFor({ elfBytes: pin.elfBytes, sha256: pin.elfSha256 }));
  for (const s of STATEMENTS.statements.filter((x) => x.program === programId)) {
    out.push({
      level: STATEMENT_LEVEL[s.level] ?? LEVELS.open,
      text: s.statement,
      ...(s.lean ? { theorem: s.lean.name } : {}),
      instructions: s.instructions,
      notes: s.notes,
      evidence: s.evidence.map((e) => (e.startsWith('lean-stake/') ? STATEMENT_REPO + e.slice('lean-stake/'.length) : e)),
      pinnedSha256: pin?.elfSha256 ?? null,
      stale: statementStale ?? null,
    });
  }
  return out;
}

async function ottersecBuild(ctx, providerBase, programId, liveHash, authority, wantRecord) {
  const endpoint = `${providerBase}/status/${programId}`;
  let p;
  try {
    p = parseOtterSecStatus(await getJson(ctx.fetchImpl, 'ottersec', endpoint, { headers: { accept: 'application/json' } }, ctx.timeoutMs));
  } catch (err) {
    return { available: false, endpoint, reason: err?.message?.startsWith('ottersec') ? err.message : 'ottersec request failed' };
  }
  const out = {
    available: true, endpoint, isVerified: p.isVerified, onChainHash: p.onChainHash, executableHash: p.executableHash,
    repoUrl: p.repoUrl, commit: p.commit, lastVerifiedAt: p.lastVerifiedAt, isFrozen: p.isFrozen, isClosed: p.isClosed,
    onChainHashAgrees: p.onChainHash && liveHash ? p.onChainHash === liveHash : null,
    // A record whose own chain hash is not these bytes was made for an earlier deploy: it says nothing about them.
    hashMatch: p.executableHash && liveHash && !(p.onChainHash && p.onChainHash !== liveHash) ? p.executableHash === liveHash : null,
    matchedOn: 'solanaVerifyHash',
  };
  if (wantRecord) {
    try { out.buildRecord = await fetchBuildRecord(ctx, programId, authority); } catch { out.buildRecord = null; out.buildRecordAvailable = false; }
  }
  return out;
}

/**
 * Build the report. Throws (an UpstreamError from programs-client) when the RPC cannot be read; an
 * OtterSec failure leaves a report with builds.ottersec.available false.
 * cfg: { programId, cluster, fetchImpl, rpcUrl, now, providerUrl?, timeoutMs?, elfHashMaxBytes? }
 */
export async function verifyProgram(cfg) {
  const { programId, cluster = 'mainnet-beta', now = () => new Date() } = cfg;
  const bad = verifyInputError({ programId, cluster });
  if (bad) throw new TypeError(bad);
  const rpcUrl = cfg.rpcUrl || PUBLIC_RPC[cluster];
  const ctx = contextFor({ ...cfg, rpcUrl, timeoutMs: cfg.timeoutMs ?? 15000 });
  const sources = new Set([rpcUrl === PUBLIC_RPC[cluster] ? rpcUrl : 'SOLANA_RPC_URL (private endpoint, not shown)']);

  const { value: acct, slot: firstSlot } = await getAccount(ctx, programId, { offset: 0, length: LOADER_V4_HEADER }, { withSlot: true });
  ctx.minContextSlot = firstSlot; // every later read is at this slot or newer (getAccount)
  const report = {
    schema: SCHEMA_VERSION, programId, cluster, firstSlot, slot: firstSlot, readAt: now().toISOString(),
    state: 'program', loader: acct?.owner ?? null, executable: acct?.executable ?? null,
    upgrade: { canUpgrade: 'unknown', authority: null, lastDeploySlot: null, route: '' },
    bytes: { programDataAddress: null, extent: null, accountDataLength: null, elfSha256: null, solanaVerifyHash: null, trailingNonZero: null },
    builds: { ottersec: null, registry: null, published: null },
    checked: [], notChecked: [], sources: [],
  };
  const notes = [];
  const core = CORE_PROGRAMS[programId];
  const keyless = (fallback) => (core
    ? { canUpgrade: 'feature-gate', route: `Not by a key. Can be replaced by a feature-gate activation that validators adopt. ${core.how}` }
    : { canUpgrade: 'no', route: fallback });
  if (core) sources.add(core.source);

  let region = null; // account data from the first ELF byte
  let verifyHash = null;
  const tooBig = (space) => {
    report.bytes.hashSkipped = `The account holds ${n(space)} bytes, above the ${n(ctx.elfHashMaxBytes)}-byte read limit, so it was not downloaded or hashed.`;
    notes.push(report.bytes.hashSkipped);
  };

  if (!acct) {
    report.state = 'not-found';
    report.upgrade.route = `No account exists at this address on ${cluster}.`;
  } else if (!acct.executable) {
    report.state = 'not-executable';
    report.upgrade.route = 'This account is not executable, so it is not a program.';
  } else if (acct.owner === NATIVE_LOADER) {
    report.state = 'native';
    Object.assign(report.upgrade, { canUpgrade: 'feature-gate', route: 'Native builtin, part of the validator; not sBPF bytes. It changes when validators run new software, usually behind a feature gate.' });
    notes.push('A native builtin has no deployed bytes to hash; its code is part of each validator release.');
  } else if (IMMUTABLE_LOADERS.includes(acct.owner)) {
    Object.assign(report.upgrade, keyless('No. Deployed with a loader that has no upgrade path.'));
    report.bytes.accountDataLength = acct.space;
    if (acct.space > ctx.elfHashMaxBytes) tooBig(acct.space);
    else {
      region = await readAccountBytes(ctx, programId, acct.space, acct.owner);
      verifyHash = await trimmedHash(region);
    }
  } else if (acct.owner === LOADER_V4) {
    sources.add(LOADER_V4_SOURCE);
    const head = b64(acct.data?.[0] ?? '');
    report.bytes.accountDataLength = acct.space;
    if (head.length < LOADER_V4_HEADER) {
      report.state = 'malformed';
      report.upgrade.route = 'The loader v4 account is shorter than its 48-byte header.';
    } else {
      const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
      const key = encodeBase58(head.subarray(8, 40));
      const status = v.getBigUint64(40, true);
      report.upgrade.lastDeploySlot = slotNumber(v.getBigUint64(0, true));
      if (status === 2n) Object.assign(report.upgrade, keyless(`No. Finalized under loader v4; the address field ${key} names the next version, not an authority.`));
      else if (status === 0n || status === 1n) Object.assign(report.upgrade, { canUpgrade: 'yes', authority: key, route: `Yes. Loader v4 authority ${key} can replace the code (status ${status === 0n ? 'retracted' : 'deployed'}).` });
      else {
        report.state = 'malformed';
        report.upgrade.route = `Loader v4 status ${status} is not one this tool knows; the authority is not reported.`;
      }
      // Retracted code cannot be invoked, so its stored bytes are not hashed or matched as a deployment.
      if (status === 0n) {
        report.state = 'retracted';
        notes.push('Retracted under loader v4: the stored bytes are not deployed, so they were not hashed or compared with any build.');
      } else if (report.state === 'malformed') notes.push('The loader v4 status did not decode, so no bytes were hashed.');
      else if (acct.space > ctx.elfHashMaxBytes) tooBig(acct.space);
      else {
        const full = await readAccountBytes(ctx, programId, acct.space, LOADER_V4);
        const after = await getAccount(ctx, programId, { offset: 0, length: LOADER_V4_HEADER });
        // The header (deploy slot, authority, status) must not move during or after the slices.
        if (!sameBytes(full.subarray(0, LOADER_V4_HEADER), head) || !sameBytes(b64(after?.owner === LOADER_V4 ? after.data?.[0] ?? '' : ''), head)) {
          throw new UpstreamError('rpc program changed during read');
        }
        region = full.subarray(LOADER_V4_HEADER);
        verifyHash = await trimmedHash(region);
      }
    }
  } else if (acct.owner === UPGRADEABLE_LOADER) {
    const data = b64(acct.data?.[0] ?? '');
    if (data.length < 36 || new DataView(data.buffer, data.byteOffset).getUint32(0, true) !== 2) {
      report.state = 'malformed';
      report.upgrade.route = 'The program account does not hold an upgradeable-loader Program state.';
    } else {
      const address = encodeBase58(data.subarray(4, 36));
      report.bytes.programDataAddress = address;
      const pd = await getAccount(ctx, address, { offset: 0, length: PROGRAMDATA_METADATA_LEN });
      const header = pd?.owner === UPGRADEABLE_LOADER ? decodeProgramDataHeader(b64(pd.data?.[0] ?? '')) : null;
      if (!pd) {
        report.state = 'closed';
        Object.assign(report.upgrade, { canUpgrade: 'no', route: 'No. The program was closed: its ProgramData account no longer exists, so there are no bytes to run, and a closed program cannot be redeployed.' });
      } else if (!header) {
        report.state = 'malformed';
        report.bytes.accountDataLength = pd.space ?? null;
        report.upgrade.route = 'The ProgramData account did not decode (it needs 45 bytes, tag 3 and an option tag of 0 or 1), so the authority is unknown.';
        notes.push('The ProgramData header did not decode, so no bytes were hashed.');
      } else {
        const authority = header.authority ? encodeBase58(header.authority) : null;
        report.upgrade.lastDeploySlot = slotNumber(header.slot);
        report.upgrade.authority = authority;
        Object.assign(report.upgrade, authority
          ? { canUpgrade: 'yes', route: `Yes. Upgrade authority ${authority} can replace the code.` }
          : keyless('No. The upgrade authority is removed.'));
        report.bytes.accountDataLength = pd.space;
        if (pd.space > ctx.elfHashMaxBytes) tooBig(pd.space);
        else {
          const buf = await readProgramData(ctx, address, pd.space, { lastDeploySlot: report.upgrade.lastDeploySlot, authority });
          region = buf.subarray(PROGRAMDATA_METADATA_LEN);
          verifyHash = await hashProgramElf(buf);
        }
      }
    }
  } else {
    report.upgrade.route = `Owned by ${acct.owner}, which is not a loader this tool reads.`;
  }

  if (region) {
    Object.assign(report.bytes, await elfFacts(region, verifyHash));
    if (report.bytes.extent === null) notes.push('The deployed bytes are not an ELF64 little-endian image this tool can measure, so elfSha256 is not given.');
    if (report.bytes.trailingNonZero) notes.push('Bytes after the ELF end are not all zero. They are outside elfSha256 and inside solanaVerifyHash.');
  }

  const pin = registryPin(programId);
  const pinMatch = pin && region ? await pinnedElfMatch(region, pin) : null;
  if (pin) {
    report.builds.registry = { sha256: pin.sha256, elfBytes: pin.elfBytes, source: pin.source, label: pin.label, hashKind: 'elfSha256 of the pinned length, rest zero', match: pinMatch };
    sources.add(pin.source);
  }
  const published = publishedBuild(programId, cluster);
  if (published) {
    report.builds.published = await publishedBuildMatch(published, region, report.upgrade.lastDeploySlot);
    sources.add(published.source.href);
  }
  const providerBase = (cfg.providerUrl || PROVIDER_URLS[cluster] || '').replace(/\/+$/, '');
  if (providerBase && acct?.executable) { // nothing to ask OtterSec about an account that is not a program
    report.builds.ottersec = await ottersecBuild(ctx, providerBase, programId, verifyHash, report.upgrade.authority, acct.owner === UPGRADEABLE_LOADER && !!region);
    sources.add(report.builds.ottersec.endpoint);
  }

  report.checked = await checkedFacts(programId, region);
  for (const c of report.checked) for (const e of c.evidence) sources.add(e);
  const d = DEPLOYED.programs.find((p) => p.id === programId);
  for (const c of d?.checked ?? []) sources.add(absolute(c.href));

  report.slot = ctx.minContextSlot;
  const o = report.builds.ottersec;
  const slots = report.slot === firstSlot ? `at slot ${n(firstSlot)}` : `in reads from slot ${n(firstSlot)} to ${n(report.slot)}, each no older than the one before`;
  report.notChecked = [
    'Whether the program is safe or does what its authors say. A matching hash and a removed upgrade authority are facts about the bytes, not a safety claim.',
    `That the RPC node answered honestly: every chain fact here is what it returned ${slots}.`,
    ...(d?.notChecked ? [d.notChecked] : []),
    ...(report.checked.length ? [] : ['Nothing about this program is machine-checked in Lean Directory\'s records.']),
    ...(report.checked.some((c) => c.stale) ? ['Every fact above marked stale was pinned to other bytes than the ones deployed now, so it says nothing about this deployment.'] : []),
    ...(report.checked.some((c) => c.stale === null) ? ['Every fact above marked binding unknown is a registry record whose pinned bytes were not compared with this address, because no deployed bytes were read here.'] : []),
    ...(o && !o.available ? [`OtterSec's verified-build service did not answer (${o.reason}), so no build comparison from it.`] : []),
    ...(o?.buildRecordAvailable === false ? ['The Otter Verify build record could not be read.'] : []),
    ...(region && !pin && !published && !o?.executableHash ? ['No published build or hash to compare with: OtterSec has no verified build hash, our registry has no hash for it and no published build is recorded.'] : []),
    ...(region && report.builds.published?.match === null ? [`The published build was not compared: ${report.builds.published.reason}.`] : []),
    ...notes,
  ];
  report.sources = [...sources];
  return report;
}

// ---------------------------------------------------------------------------------------------
// Human output (CLI). Plain prose, fits 100 columns, colour only when asked.

const WIDTH = 100;
function wrap(text, indent, hang = indent) {
  const lines = [];
  let line = indent;
  // Upstream strings never steer the terminal: control characters become spaces.
  const words = String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').split(/\s+/).filter(Boolean)
    // A word (a long URL) that cannot fit on any line is cut at the width.
    .flatMap((w) => (w.length > WIDTH - hang.length ? w.match(new RegExp(`.{1,${WIDTH - hang.length}}`, 'g')) : [w]));
  for (const word of words) {
    if (line.trim() && line.length + 1 + word.length > WIDTH) { lines.push(line); line = hang; }
    line += (line.trim() ? ' ' : '') + word;
  }
  if (line.trim()) lines.push(line);
  return lines.join('\n');
}

const HUMAN_STATE = {
  'not-found': 'No account at this address.',
  native: 'Native builtin program.',
  'not-executable': 'Not a program: the account is not executable.',
  closed: 'Closed program: the ProgramData account no longer exists.',
  malformed: 'The loader state did not decode.',
  retracted: 'Retracted under loader v4: the code is not deployed and cannot be invoked.',
};

/** The human report, in the order the spec fixes. color: wrap headings in ANSI bold. */
export function formatReport(r, { color = false } = {}) {
  const h = (s) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const out = [];
  const push = (s = '') => out.push(s);
  push(h(`${r.programId} on ${r.cluster}`));
  if (HUMAN_STATE[r.state]) push(wrap(HUMAN_STATE[r.state], '  '));
  if (r.loader) push(wrap(`Loader: ${r.loader}`, '  '));
  push();
  push(h('Who can change it'));
  push(wrap(r.upgrade.route, '  '));
  if (r.upgrade.lastDeploySlot !== null) push(wrap(`Last deployed at slot ${n(r.upgrade.lastDeploySlot)}.`, '  '));
  push();
  push(h('Deployed bytes'));
  const b = r.bytes;
  if (b.programDataAddress) push(wrap(`ProgramData account: ${b.programDataAddress}`, '  '));
  if (b.accountDataLength !== null) push(wrap(`Account data: ${n(b.accountDataLength)} bytes. ELF length from its headers: ${b.extent === null ? 'not measured' : `${n(b.extent)} bytes`}.`, '  '));
  if (b.elfSha256) push(wrap(`elfSha256 (exactly the ELF): ${b.elfSha256}`, '  '));
  if (b.solanaVerifyHash) push(wrap(`solanaVerifyHash (trailing zeros trimmed, as solana-verify and OtterSec hash): ${b.solanaVerifyHash}`, '  '));
  if (b.trailingNonZero) push(wrap('Bytes after the ELF end are not all zero.', '  '));
  if (b.hashSkipped) push(wrap(b.hashSkipped, '  '));
  if (!b.elfSha256 && !b.solanaVerifyHash && !b.hashSkipped) push('  No bytes to hash.');
  push();
  push(h('Matches a published build?'));
  const reg = r.builds.registry;
  if (reg) {
    const verdict = reg.match === true ? 'Yes' : reg.match === false ? 'NO' : 'Not compared';
    push(wrap(`Our registry: ${verdict}. Pinned ${n(reg.elfBytes)}-byte ELF sha256 ${reg.sha256} from ${reg.label} (compared on elfSha256).`, '  '));
  } else push('  Our registry: no hash published for this program.');
  const p = r.builds.published;
  if (p) {
    const verdict = p.match === true ? 'Yes' : p.match === false ? 'NO' : `Not compared (${p.reason})`;
    push(wrap(`Published build: ${verdict}. ${p.build} of ${p.repo} at ${p.commit.slice(0, 12)}, sha256 ${p.sha256} from ${p.source.label} (${p.hashKind}).`, '  '));
  } else push(wrap(`Published build: no record for this program on ${r.cluster}.`, '  '));
  const o = r.builds.ottersec;
  if (!o) push('  OtterSec: not asked (no provider for this cluster or no account).');
  else if (!o.available) push(wrap(`OtterSec: unavailable (${o.reason}).`, '  '));
  else {
    const verdict = o.hashMatch === true ? 'Yes' : o.hashMatch === false ? 'NO' : o.executableHash && o.onChainHashAgrees === false ? "OtterSec's record is for an earlier deploy; not compared" : o.executableHash ? 'Not compared: no deployed bytes were hashed' : 'No verified build hash to compare';
    push(wrap(`OtterSec verified build: ${verdict}${o.isVerified ? ' (verified)' : ' (not verified)'}${o.executableHash ? `, build hash ${o.executableHash}` : ''}${o.repoUrl ? `, ${o.repoUrl}${o.commit ? ` at ${o.commit.slice(0, 12)}` : ''}` : ''}${o.hashMatch === null ? '' : ' (compared on solanaVerifyHash)'}.`, '  '));
    if (o.onChainHashAgrees === false) push(wrap(`OtterSec's own hash of the chain, ${o.onChainHash}, differs from ours.`, '  '));
  }
  push();
  push(h('Machine-checked'));
  if (!r.checked.length) push('  Nothing.');
  for (const level of Object.values(LEVELS)) {
    const group = r.checked.filter((c) => c.level === level);
    if (!group.length) continue;
    push(wrap(`${level[0].toUpperCase()}${level.slice(1)} (${group.length}):`, '  '));
    for (const c of group) {
      push(wrap(`- ${c.stale ? '[stale: pinned to other bytes] ' : c.stale === null ? '[binding unknown: deployed bytes not read] ' : ''}${c.text}${c.theorem ? ` Theorem: ${c.theorem}.` : ''}${c.instructions ? ` Instructions: ${c.instructions.join(', ')}.` : ''}`, '    ', '      '));
      for (const e of c.evidence) push(wrap(e, '      '));
    }
  }
  push();
  push(h('Not checked'));
  for (const t of r.notChecked) push(wrap(`- ${t}`, '  ', '    '));
  push();
  push(`Read at slot ${r.firstSlot === r.slot ? n(r.slot) : `${n(r.firstSlot)} to ${n(r.slot)}`} (${r.readAt}).`);
  return out.join('\n');
}
