// /proof and /v1/proof, replayed from real mainnet and devnet answers (fixtures/proof-rpc.json, captured
// read-only by readProof itself). Failure states come from the same answers with one read broken or one
// field changed, so every row is tested against real account bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  readProof, renderProofPage, proofJson, cachedProof, decodeStreamflow, decodeSquadsMultisig, mintClaim, escrowClaim, ledgerClaim,
  policyClaim, units, CFG, STREAMFLOW, SQUADS_V4, LABEL, SIG_LIMIT, POLICY_CAPS,
} from '../src/proof-page.mjs';
import { FUND, SPENDS } from '../src/fund-page.mjs';
import { FUND_POLICY } from '../../../registry/fund-policy.mjs';
import { needsEntry } from '../../../registry/fund-rules.mjs';
import { handleApiRequest } from '../src/worker.mjs';

const FIX = JSON.parse(readFileSync(new URL('./fixtures/proof-rpc.json', import.meta.url), 'utf8'));
const NOW = () => new Date(FIX.capturedAt);
const SQUADS_CFG = { ...CFG, fundVault: { vault: FIX.squads.vault, multisig: FIX.squads.multisig } };
const clone = (x) => JSON.parse(JSON.stringify(x));
const keyOf = (url, body) => `${url} ${JSON.stringify({ method: body.method, params: body.params })}`;
const ANSWERS = new Map(FIX.calls.map((c) => [keyOf(c.url, c), c.response]));

/**
 * A fake RPC that answers from the recorded calls. edit(response, request) may change a copy of the
 * answer; fail(request) returning true makes that call throw like a network failure.
 */
function chain({ edit, fail } = {}) {
  return async (url, init) => {
    const req = JSON.parse(init.body);
    if (fail?.(req, String(url))) throw new TypeError('fetch failed');
    const recorded = ANSWERS.get(keyOf(String(url), req));
    if (!recorded) throw new Error(`no recorded answer for ${req.method} ${JSON.stringify(req.params).slice(0, 80)}`);
    const body = clone(recorded);
    edit?.(body, req, String(url));
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
}
/** Account bytes from a recorded getMultipleAccounts answer, by address. */
const recordedBytes = (addr) => {
  const c = FIX.calls.find((x) => x.method === 'getMultipleAccounts' && x.params[0].includes(addr));
  return Buffer.from(c.response.result.value[c.params[0].indexOf(addr)].data[0], 'base64');
};
/** edit hook that rewrites one account's bytes (fn gets a Buffer copy) or fields in getMultipleAccounts. */
const editAccount = (addr, fn) => (body, req) => {
  if (req.method !== 'getMultipleAccounts') return;
  const i = req.params[0].indexOf(addr);
  if (i < 0) return;
  const v = body.result.value[i];
  if (typeof fn === 'function' && v) { const b = Buffer.from(v.data[0], 'base64'); fn(b, v); v.data[0] = b.toString('base64'); }
  else body.result.value[i] = fn;
};
const read = (opts = {}) => readProof({}, { now: NOW, fetchImpl: chain(opts), ...opts.extra });
const rowOf = async (id, opts) => (await read(opts)).rows.find((r) => r.id === id);
const htmlOf = async (opts = {}) => (await renderProofPage({}, { now: NOW, cache: null, fetchImpl: chain(opts), ...opts.extra })).text();

// ---------------------------------------------------------------------------------------------
// Each row, as mainnet answered when the fixture was captured

test('every row reads as the chain answered: mint holds, one key, lock holds, ledger holds, escrow on devnet, policy quoted', async () => {
  const p = await read();
  assert.equal(p.complete, true);
  assert.deepEqual(p.rows.map((r) => [r.id, r.status]), [
    ['mint', 'holds'], ['wallet', 'not-yet'], ['lock', 'holds'], ['ledger', 'holds'], ['escrow', 'not-yet'], ['policy', 'holds'],
  ]);
  for (const r of p.rows) assert.equal(r.label, LABEL[r.status]);
  const [mint, wallet, lock, , escrow] = p.rows;
  assert.ok(mint.lines.includes('Mint authority: none.') && mint.lines.includes('Freeze authority: none.'));
  assert.ok(mint.lines.includes('Metadata update authority: none (metadata stored in the mint).'));
  assert.ok(mint.lines.includes('Token-2022 extensions present: MetadataPointer, TokenMetadata.'));
  assert.match(wallet.lines[0], /^One key: 9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu is an ordinary System Program account/);
  assert.equal(wallet.lines[1], 'Moving to a Squads multisig.');
  assert.ok(escrow.lines[0].startsWith(`Not on mainnet yet: devnet program ${CFG.escrowProgram.devnet}, upgradeable by `));
  assert.equal(escrow.cluster, 'devnet');
  assert.ok(escrow.lines.some((l) => l.startsWith('Plan: a Lean proof')));
  // slot and read time come from the read itself
  assert.ok(Number.isSafeInteger(mint.slot) && mint.slot > 0);
  assert.equal(lock.readAt, FIX.capturedAt);
});

test('the lock row\'s figures come from the account bytes, not from text', async () => {
  const lock = await rowOf('lock');
  const amount = recordedBytes(CFG.lock.escrowTokens).readBigUInt64LE(64);
  const decimals = recordedBytes(FUND.mint)[44];
  assert.ok(lock.lines.includes(`Escrow ${CFG.lock.escrowTokens} holds ${units(amount, decimals)} $LDR.`));
  const unlock = new Date(Number(recordedBytes(CFG.lock.contract).readBigUInt64LE(441)) * 1000).toISOString().slice(0, 19).replace('T', ' ');
  assert.ok(lock.lines.some((l) => l.includes(`at once on ${unlock} UTC`)), unlock);
  assert.ok(lock.lines.includes('Cancellable by the fund: no. Cancellable by the recipient: no.'));
  assert.ok(lock.lines.some((l) => l.includes(STREAMFLOW) && /upgrade authority \w+ can change/.test(l)));
});

test('the lock row says what is locked and shows the $LDR the fund wallet holds outside the lock, from its own account', async () => {
  // Catches: public audit P1-4 (12 Dec 2026): "The fund's $LDR is locked" held while the wallet had unlocked $LDR.
  const lock = await rowOf('lock');
  assert.match(lock.claim, /^The \$LDR the fund bought on 9 and 10 Dec is locked/);
  const decimals = recordedBytes(FUND.mint)[44];
  const held = recordedBytes(CFG.lock.fundTokens).readBigUInt64LE(64);
  assert.ok(held > 0n);
  assert.ok(lock.lines.includes(`Not locked: the fund wallet's own $LDR account ${CFG.lock.fundTokens} holds ${units(held, decimals)} $LDR, bought after the lock for bounty rewards and the matching burns (policy rules 4 and 5). It can be spent by the fund wallet's key.`));
  assert.equal(lock.status, 'holds', 'the narrowed claim still holds');
  const gone = await rowOf('lock', { edit: editAccount(CFG.lock.fundTokens, null) });
  assert.ok(gone.lines.some((l) => l.startsWith(`Not locked: the fund wallet's $LDR account ${CFG.lock.fundTokens} does not exist`)));
  const other = await rowOf('lock', { edit: editAccount(CFG.lock.fundTokens, (b) => b.fill(3, 32, 64)) });
  assert.ok(other.lines.some((l) => l.includes('is not the fund wallet\'s $LDR account')));
});

test('the escrow row says payouts do not use the escrow program and that it does not read the reward accounts', async () => {
  // Catches: public audit P2-6: the row read a devnet program that payouts no longer use and said nothing about it.
  const escrow = await rowOf('escrow');
  assert.ok(escrow.lines.some((l) => l.startsWith('Mainnet payouts do not use this program') && l.includes('This row does not read those accounts.')));
  assert.ok((await read()).notChecked.some((l) => l.startsWith("Each bounty's reward account")));
});

test('decodeStreamflow\'s offsets are anchored by the real lock: sender, mint, escrow, creation time and deposit all match the chain', () => {
  const b = recordedBytes(CFG.lock.contract);
  const c = decodeStreamflow(new Uint8Array(b));
  const lockRow = FUND.rows.find((r) => r.sig === CFG.lock.tx);
  assert.equal(c.sender, FUND.wallet);
  assert.equal(c.recipient, FUND.wallet);
  assert.equal(c.mint, FUND.mint);
  assert.equal(c.escrowTokens, CFG.lock.escrowTokens);
  assert.equal(Number(c.createdAt) * 1000, Date.parse(lockRow.time), 'created_at is the lock transaction\'s block time');
  assert.equal(c.netDeposited, recordedBytes(CFG.lock.escrowTokens).readBigUInt64LE(64), 'net deposit is what the escrow holds');
  // deposit plus Streamflow's fee (u64 at 305) is exactly what left the fund wallet in the lock transaction
  assert.equal(c.netDeposited + b.readBigUInt64LE(305), BigInt(lockRow.tokens));
  assert.equal(c.cliffAmount, c.netDeposited);
  assert.equal(c.canceledAt, 0n);
  assert.equal(c.cancelableBySender, false);
  assert.equal(c.cancelableByRecipient, false);
  assert.throws(() => decodeStreamflow(new Uint8Array(400)));
});

test('units formats raw token amounts exactly', () => {
  assert.equal(units(16795295622352n, 6), '16,795,295.622352');
  assert.equal(units(0n, 6), '0');
  assert.equal(units(1000000n, 6), '1');
  assert.equal(units(5n, 6), '0.000005');
});

// ---------------------------------------------------------------------------------------------
// Row 1: the mint

test('mint: an authority, a metadata authority or a risky extension makes it not hold', async () => {
  const cases = [
    ['mint authority', (b) => { b.writeUInt32LE(1, 0); b.fill(7, 4, 36); }, /Mint authority: (?!none)/],
    ['freeze authority', (b) => { b.writeUInt32LE(1, 46); b.fill(7, 50, 82); }, /Freeze authority: (?!none)/],
  ];
  for (const [name, fn, line] of cases) {
    const r = await rowOf('mint', { edit: editAccount(FUND.mint, fn) });
    assert.equal(r.status, 'fails', name);
    assert.ok(r.lines.some((l) => line.test(l)), name);
  }
  const bytes = recordedBytes(FUND.mint);
  // TLV starts at 166: MetadataPointer (18, 64 bytes) then TokenMetadata (19); its update authority is the first 32 value bytes.
  assert.equal(bytes.readUInt16LE(166), 18);
  const metaAt = 166 + 4 + bytes.readUInt16LE(168);
  assert.equal(bytes.readUInt16LE(metaAt), 19);
  let r = await rowOf('mint', { edit: editAccount(FUND.mint, (b) => b.fill(9, metaAt + 4, metaAt + 36)) });
  assert.equal(r.status, 'fails');
  assert.ok(r.lines.some((l) => l.startsWith('Metadata update authority: ') && !l.includes('none')));
  r = await rowOf('mint', { edit: editAccount(FUND.mint, (b) => b.fill(9, 170, 202)) });
  assert.equal(r.status, 'fails', 'metadata pointer authority');
  // the 64-byte MetadataPointer slot relabelled TransferHook (also 64 bytes): a hook runs on every transfer
  r = await rowOf('mint', { edit: editAccount(FUND.mint, (b) => b.writeUInt16LE(14, 166)) });
  assert.equal(r.status, 'fails');
  assert.ok(r.lines.includes("Can move, freeze, block or tax holders' tokens: TransferHook."));
  r = await rowOf('mint', { edit: editAccount(FUND.mint, (b) => b.writeUInt16LE(99, 166)) });
  assert.equal(r.status, 'fails', 'an unknown extension is never passed');
});

test('mint: bytes that do not decode, or a missing mint, never hold', async () => {
  assert.equal((await rowOf('mint', { edit: editAccount(FUND.mint, (b) => b.writeUInt16LE(400, 168)) })).status, 'unreadable');
  assert.equal((await rowOf('mint', { edit: editAccount(FUND.mint, (b) => { b[165] = 2; }) })).status, 'unreadable');
  assert.equal((await rowOf('mint', { edit: editAccount(FUND.mint, null) })).status, 'fails');
  assert.equal(mintClaim({ owner: SQUADS_V4, lamports: 1, data: new Uint8Array(82) })[0], 'fails');
  // a plain SPL Token mint keeps its metadata outside the mint, which this page does not read
  const spl = new Uint8Array(82);
  spl[45] = 1;
  assert.equal(mintClaim({ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', lamports: 1, data: spl })[0], 'unreadable');
});

// ---------------------------------------------------------------------------------------------
// Row 2: the fund wallet, today one key, later a Squads v4 vault from registry/proof.json

test('wallet: a real Squads v4 multisig decodes, and its vault 0 is the configured vault', () => {
  const d = decodeSquadsMultisig(new Uint8Array(recordedBytes(FIX.squads.multisig)));
  assert.equal(d.threshold, 2);
  assert.equal(d.members.length, 6);
  assert.equal(d.members.filter((m) => m.permissions & 2).length, 5);
  assert.equal(d.configAuthority, null);
  assert.throws(() => decodeSquadsMultisig(new Uint8Array(200)));
});

test('wallet: the row flips with the config; it holds only once the one-key wallet is empty', async () => {
  let r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG } });
  assert.equal(r.status, 'not-yet');
  assert.ok(r.lines.includes(`Vault ${FIX.squads.vault} belongs to Squads v4 multisig ${FIX.squads.multisig}.`));
  assert.ok(r.lines.includes('2 of 5 voting members must approve each transaction.'));
  assert.ok(r.lines.some((l) => l.startsWith(`The old one-key wallet ${FUND.wallet} still holds `)));
  r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG }, edit: editAccount(FUND.wallet, (b, v) => { v.lamports = 0; }) });
  assert.equal(r.status, 'holds');
  assert.ok(!r.lines.some((l) => l.includes('still holds')));
});

test('wallet: a config authority, a threshold of 1, a foreign vault or a non-Squads account does not hold', async () => {
  const empty = editAccount(FUND.wallet, (b, v) => { v.lamports = 0; });
  const ms = (fn) => (body, req) => { empty(body, req); editAccount(FIX.squads.multisig, fn)(body, req); };
  let r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG }, edit: ms((b) => b.fill(5, 40, 72)) });
  assert.equal(r.status, 'fails');
  assert.ok(r.lines.some((l) => l.startsWith('Config authority: ') && !l.includes('none')));
  r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG }, edit: ms((b) => b.writeUInt16LE(1, 72)) });
  assert.equal(r.status, 'fails', 'threshold 1 is one key');
  r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG }, edit: ms((b) => b.writeUInt16LE(6, 72)) });
  assert.equal(r.status, 'fails', 'threshold above the voters');
  r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG }, edit: ms((b) => { b[0] ^= 1; }) });
  assert.equal(r.status, 'unreadable');
  r = await rowOf('wallet', { extra: { cfg: SQUADS_CFG }, edit: ms((b, v) => { v.owner = '11111111111111111111111111111111'; }) });
  assert.equal(r.status, 'fails');
  // a vault that is not this multisig's vault 0 (the fund wallet itself, say)
  const wrong = { ...CFG, fundVault: { vault: FUND.wallet, multisig: FIX.squads.multisig } };
  const answers = chain();
  const fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body);
    if (req.method === 'getMultipleAccounts' && req.params[0].includes(FIX.squads.multisig)) {
      req.params[0] = req.params[0].map((a, i) => (i === 4 && a === FUND.wallet ? FIX.squads.vault : a));
      return answers(url, { ...init, body: JSON.stringify(req) });
    }
    return answers(url, init);
  };
  r = (await readProof({}, { now: NOW, fetchImpl, cfg: wrong })).rows.find((x) => x.id === 'wallet');
  assert.equal(r.status, 'fails');
  assert.ok(r.lines[0].includes('is not vault 0 of the Squads multisig'));
});

test('wallet: a non-system account at the fund wallet, or none, is not called one key', async () => {
  assert.equal((await rowOf('wallet', { edit: editAccount(FUND.wallet, null) })).status, 'fails');
  const r = await rowOf('wallet', { edit: editAccount(FUND.wallet, (b, v) => { v.owner = SQUADS_V4; }) });
  assert.equal(r.status, 'fails');
});

// ---------------------------------------------------------------------------------------------
// Row 3: the lock

test('lock: cancelled, cancellable, unlocked, mismatched or empty does not hold', async () => {
  const lock = (fn) => ({ edit: editAccount(CFG.lock.contract, fn) });
  const cases = [
    ['cancellable by sender', lock((b) => { b[457] = 1; }), 'The contract can be cancelled before it unlocks.'],
    ['cancellable by recipient', lock((b) => { b[458] = 1; }), 'The contract can be cancelled before it unlocks.'],
    ['cancelled', lock((b) => b.writeBigUInt64LE(1797000000n, 25)), 'The contract was cancelled on 2026-12-11 14:40:00 UTC.'],
    ['other escrow', lock((b) => b.fill(3, 209, 241)), null],
    ['other mint', lock((b) => b.fill(3, 177, 209)), null],
    ['other sender', lock((b) => b.fill(3, 49, 81)), null],
    ['not Streamflow', lock((b, v) => { v.owner = SQUADS_V4; }), null],
    ['empty escrow', { edit: editAccount(CFG.lock.escrowTokens, (b) => b.writeBigUInt64LE(0n, 64)) }, 'The escrow is empty.'],
  ];
  for (const [name, opts, line] of cases) {
    const r = await rowOf('lock', opts);
    assert.equal(r.status, 'fails', name);
    if (line) assert.ok(r.lines.includes(line), `${name}: ${r.lines[0]}`);
  }
  const unlock = Number(recordedBytes(CFG.lock.contract).readBigUInt64LE(441)) * 1000;
  const after = await readProof({}, { now: () => new Date(unlock), fetchImpl: chain() });
  const r = after.rows.find((x) => x.id === 'lock');
  assert.equal(r.status, 'fails');
  assert.ok(r.lines[0].startsWith('The lock ended on '));
});

test('lock: a short contract account does not decode, so it is unreadable and never holds', async () => {
  const truncate = (n) => (body, req) => {
    if (req.method !== 'getMultipleAccounts') return;
    const v = body.result.value[req.params[0].indexOf(CFG.lock.contract)];
    v.data[0] = Buffer.from(v.data[0], 'base64').subarray(0, n).toString('base64');
  };
  for (const n of [0, 300, 462]) assert.equal((await rowOf('lock', { edit: truncate(n) })).status, 'unreadable', String(n));
});

// ---------------------------------------------------------------------------------------------
// Row 4: the ledger

test('ledger: with a payout sponsor set, its transactions are checked too (payouts never touch the fund wallet)', async () => {
  // Catches: Neon F3 (12 Dec 2026): a payout or sponsor spend newer than the ledger left the row at Holds.
  const SPONSOR = 'FLBqDDGmgv3dsbGxepa7jp24jA1s7veURE69XAsVc7op';
  const base = chain();
  const fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body);
    if (req.method === 'getSignaturesForAddress' && req.params[0] === SPONSOR) return Response.json({ jsonrpc: '2.0', id: 1, result: [{ signature: 'sponsorNew', slot: 1, err: null, blockTime: 1 }] });
    return base(url, init);
  };
  const p = await readProof({ X402_FEE_PAYER: SPONSOR }, { now: NOW, fetchImpl });
  const r = p.rows.find((x) => x.id === 'ledger');
  assert.equal(r.status, 'not-yet');
  assert.ok(r.lines.some((l) => l === '1 transactions on the fund wallet and the payout sponsor are newer than the ledger, so they are not classified yet.'), r.lines.join(' | '));
  assert.equal((await read()).rows.find((x) => x.id === 'ledger').status, 'holds', 'without a sponsor the wallet alone is read');
});

test('ledger: new chain transactions are not yet classified; an outgoing row without an entry does not hold', async () => {
  const sig = (s) => ({ signature: s, slot: 1, err: null, blockTime: 1, confirmationStatus: 'finalized', memo: null });
  const withNew = (n) => (body, req) => { if (req.method === 'getSignaturesForAddress') body.result = [...Array.from({ length: n }, (_, i) => sig(`new${i}`)), ...body.result].slice(0, SIG_LIMIT); };
  let r = await rowOf('ledger', { edit: withNew(1) });
  assert.equal(r.status, 'not-yet');
  assert.ok(r.lines.includes('1 transactions on the fund wallet are newer than the ledger, so they are not classified yet.'));
  r = await rowOf('ledger', { edit: withNew(SIG_LIMIT) });
  assert.ok(r.lines.some((l) => l.startsWith(`${SIG_LIMIT} or more transactions`)));
  const outgoing = FUND.rows.filter(needsEntry);
  assert.ok(outgoing.length > 0);
  r = await rowOf('ledger', { extra: { spends: SPENDS.entries.slice(1) } });
  assert.equal(r.status, 'fails');
  assert.ok(r.lines.some((l) => l.startsWith('No written entry for ')));
  assert.ok(r.lines[0].startsWith(`${outgoing.length} outgoing transactions in the ledger; ${outgoing.length - 1} of them`));
  assert.throws(() => ledgerClaim([{ nope: 1 }]));
  assert.equal(ledgerClaim([sig(FUND.rows[0].sig)])[0], 'holds');
});

// ---------------------------------------------------------------------------------------------
// Row 5: the escrow program

test('escrow: the mainnet id is a config value; upgradeable is not yet, no authority holds', async () => {
  // Streamflow's real mainnet program stands in for a mainnet escrow with an authority
  const cfg = { ...CFG, escrowProgram: { mainnet: STREAMFLOW, devnet: CFG.escrowProgram.devnet } };
  const r = (await readProof({}, { now: NOW, fetchImpl: chain(), cfg })).rows.find((x) => x.id === 'escrow');
  assert.equal(r.status, 'not-yet');
  assert.match(r.lines[0], new RegExp(`^Mainnet program ${STREAMFLOW} can still be upgraded by \\w+\\.$`));
  assert.equal(r.cluster, 'mainnet-beta');
  assert.equal(escrowClaim({ exists: true, checked: true, mutable: false, authority: null, lastDeploySlot: 5 }, cfg)[0], 'holds');
  assert.equal(escrowClaim({ exists: false, checked: true }, cfg)[0], 'fails');
  assert.equal(escrowClaim({ exists: true, checked: false }, cfg)[0], 'fails');
  assert.equal(escrowClaim({ exists: false }, CFG)[0], 'not-yet');
});

// ---------------------------------------------------------------------------------------------
// Row 6: the policy

test('policy: every cap is quoted whole from registry/fund-policy.md', () => {
  const [status, quotes, extra] = policyClaim();
  assert.equal(status, 'holds');
  assert.equal(extra.quoted, true);
  assert.equal(quotes.length, POLICY_CAPS.length);
  const plain = FUND_POLICY.replace(/\*\*|`/g, '');
  for (const q of quotes) assert.ok(plain.includes(q), q);
  for (const s of ['25% of the balance outside the reserve', 'At most 2 bounties per listing per month', 'at most 3 bounties in any rolling 7 days', 'at least 7 days before it applies', 'a change applies when it is published here and on /fund']) {
    assert.ok(quotes.some((q) => q.includes(s)), s);
  }
  assert.ok(quotes.some((q) => q.includes('at most 4 per program per month on the core track')));
  const [gone] = policyClaim(FUND_POLICY.replace('No month spends', 'Each month spends'));
  assert.equal(gone, 'fails');
});

// ---------------------------------------------------------------------------------------------
// Failures: a failed read never says "holds"

const GROUPS = {
  accounts: (req) => req.method === 'getMultipleAccounts',
  streamflow: (req) => req.method === 'getAccountInfo' && [STREAMFLOW, '796tZf2QrH1ebZTQC1mDHYP6weDqSKuqbeyaXd64Prs'].includes(req.params[0]),
  sigs: (req) => req.method === 'getSignaturesForAddress',
  devnet: (req, url) => url.includes('devnet'),
};
const NEEDS = { mint: ['accounts'], wallet: ['accounts'], lock: ['accounts', 'streamflow'], ledger: ['sigs'], escrow: ['devnet'], policy: [] };

test('every combination of failed reads: each row that needed one is unreadable, and nothing it shows says it holds', async () => {
  const names = Object.keys(GROUPS);
  for (let mask = 1; mask < 1 << names.length; mask++) {
    const down = names.filter((_, i) => mask & (1 << i));
    const p = await read({ fail: (req, url) => down.some((g) => GROUPS[g](req, url)) });
    assert.equal(p.complete, false);
    for (const r of p.rows) {
      const hit = NEEDS[r.id].some((g) => down.includes(g));
      if (hit) {
        assert.equal(r.status, 'unreadable', `${r.id} with ${down}`);
        assert.equal(r.label, 'Not readable right now');
        assert.match(r.lines[0], /^The chain could not be read just now \(rpc request failed\)\.$/);
      } else assert.notEqual(r.status, 'unreadable', `${r.id} with ${down}`);
    }
  }
});

test('an RPC error answer, a malformed answer or an HTTP error is unreadable, never holds', async () => {
  const breakers = [
    (body) => { delete body.result; body.error = { code: -32005, message: '<b>slow down</b>' }; },
    (body, req) => { if (req.method === 'getMultipleAccounts') body.result.value = body.result.value.slice(1); },
    (body, req) => { if (req.method === 'getMultipleAccounts') body.result.value[0].data = 'nope'; },
    (body, req) => { if (req.method === 'getSignaturesForAddress') body.result = [{ sig: 1 }]; },
  ];
  for (const edit of breakers) {
    const p = await read({ edit });
    assert.ok(p.rows.some((r) => r.status === 'unreadable'));
    assert.equal(p.complete, false);
  }
  const http = await readProof({}, { now: NOW, fetchImpl: async () => new Response('busy', { status: 429 }) });
  for (const r of http.rows.filter((x) => x.id !== 'policy')) assert.equal(r.status, 'unreadable', r.id);
});

test('the page for a failed read shows "Not readable right now" with a retry, never "Holds", and is not cached', async () => {
  const res = await renderProofPage({}, { now: NOW, cache: null, fetchImpl: async () => { throw new TypeError('down'); } });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  for (const id of ['mint', 'wallet', 'lock', 'ledger', 'escrow']) {
    const li = html.slice(html.indexOf(`<li class="pf" id="${id}">`), html.indexOf('</li>\n', html.indexOf(`<li class="pf" id="${id}">`)));
    assert.ok(li.includes('data-st="unreadable"'), id);
    assert.ok(li.includes('Not readable right now'), id);
    assert.ok(li.includes(`href="/proof?retry#${id}"`), id);
    assert.ok(!li.includes('data-st="holds"') && !/>Holds</.test(li), id);
  }
  assert.ok(html.includes('A read failed, so nothing on this page was cached.'));
});

// ---------------------------------------------------------------------------------------------
// Page, JSON, cache and escaping

test('the page renders every row with its claim, status, read time and the call to check it', async () => {
  const res = await renderProofPage({}, { now: NOW, cache: null, fetchImpl: chain() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  const html = await res.text();
  assert.ok(!/—|undefined|NaN|>null</.test(html));
  assert.ok(!/<script(?! src="\/theme\.js")/.test(html), 'no inline or extra scripts');
  for (const id of Object.keys(NEEDS)) assert.ok(html.includes(`<li class="pf" id="${id}">`), id);
  assert.equal((html.match(/data-st="holds"/g) || []).length, 4);
  assert.equal((html.match(/data-st="not-yet"/g) || []).length, 2);
  assert.ok(html.includes('https://api.mainnet-beta.solana.com -H &#39;content-type: application/json&#39;'));
  assert.ok(html.includes(`solana program show ${CFG.escrowProgram.devnet} --url devnet`));
  assert.ok(html.includes(`https://solscan.io/tx/${CFG.lock.tx}`));
  assert.ok(html.includes('node scripts/fund-ledger.mjs'));
  assert.ok(html.includes('<q>No month spends more than 25% of the balance outside the reserve.</q>'));
  assert.ok(html.includes('<dt>Holds</dt><dd>4</dd>'));
  assert.ok(html.includes('<dt>Does not hold yet</dt><dd>2</dd>'));
  assert.ok(!html.includes('<dt>Not readable right now</dt>'));
  assert.ok(html.includes('href="/fund">Fund</a>') && html.includes('href="/v1/proof"'));
});

test('a private RPC URL is used but never shown', async () => {
  const seen = [];
  const answers = chain();
  const fetchImpl = (url, init) => { seen.push(String(url)); return answers(String(url).replace('https://secret.rpc.test/?key=s3cret', 'https://api.mainnet-beta.solana.com'), init); };
  const env = { SOLANA_RPC_URL: 'https://secret.rpc.test/?key=s3cret' };
  const html = await (await renderProofPage(env, { now: NOW, cache: null, fetchImpl })).text();
  assert.ok(seen.includes('https://secret.rpc.test/?key=s3cret'));
  assert.ok(!html.includes('s3cret'));
  assert.ok(html.includes('SOLANA_RPC_URL (private endpoint, not shown)'));
});

test('text from config, chain and policy is escaped', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const cfg = { ...CFG, lock: { ...CFG.lock, contract: evil } };
  const fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body);
    if (req.method === 'getMultipleAccounts') {
      const real = req.params[0].map((a) => (a === evil ? CFG.lock.contract : a));
      const res = await chain()(url, { ...init, body: JSON.stringify({ ...req, params: [real, req.params[1]] }) });
      const body = await res.json();
      body.result.value[real.indexOf(CFG.lock.contract)] = null;
      return new Response(JSON.stringify(body));
    }
    return chain()(url, init);
  };
  const policy = FUND_POLICY.replace('No month spends more', 'No month spends <script>alert(1)</script> more');
  const html = await (await renderProofPage({}, { now: NOW, cache: null, fetchImpl, cfg, policy })).text();
  assert.ok(!html.includes(evil) && !html.includes('<script>alert'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('a complete read is cached for at most 60 seconds; an incomplete one is not cached', async () => {
  const store = new Map();
  const cache = { match: async (k) => store.get(k.url)?.clone(), put: async (k, v) => { store.set(k.url, v); } };
  await cachedProof({}, { now: NOW, cache, fetchImpl: chain() });
  assert.equal(store.size, 1);
  const later = () => new Date(Date.parse(FIX.capturedAt) + 30_000);
  const hit = await cachedProof({}, { now: later, cache, fetchImpl: async () => { throw new Error('a cache hit must not fetch'); } });
  assert.equal(hit.age, 30);
  assert.equal(hit.proof.rows[0].status, 'holds');
  const res = await proofJson({}, { now: later, cache, fetchImpl: async () => { throw new Error('a cache hit must not fetch'); } });
  assert.equal(res.headers.get('cache-control'), 'public, max-age=30');
  // past the TTL the cache is not used
  const stale = await cachedProof({}, { now: () => new Date(Date.parse(FIX.capturedAt) + 61_000), cache, fetchImpl: async () => { throw new TypeError('down'); } });
  assert.equal(stale.proof.complete, false);
  store.clear();
  await cachedProof({}, { now: NOW, cache, fetchImpl: async () => { throw new TypeError('down'); } });
  assert.equal(store.size, 0);
});

test('GET /v1/proof answers JSON from the same reads; other methods are not served', async () => {
  const res = await handleApiRequest(new Request('https://lean.directory/v1/proof'), {}, { fetchImpl: chain(), cache: null, now: NOW });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.rows.map((r) => r.status), ['holds', 'not-yet', 'holds', 'holds', 'not-yet', 'holds']);
  for (const r of body.rows) assert.ok(r.claim && r.label && Array.isArray(r.lines) && Array.isArray(r.check.commands), r.id);
  const post = await handleApiRequest(new Request('https://lean.directory/v1/proof', { method: 'POST' }), {}, { fetchImpl: chain(), cache: null, now: NOW });
  assert.equal(post.status, 404);
});

test('the worker serves /proof through the shared upstream budget, and /fund and /bounties link to it', async () => {
  const { default: worker, upstreamBudget, isRateLimited } = await import('../src/worker.mjs');
  const before = upstreamBudget().stats.upstreamCalls;
  const saved = globalThis.fetch;
  globalThis.fetch = chain();
  let res;
  try { res = await worker.fetch(new Request('https://lean.directory/proof'), {}); } finally { globalThis.fetch = saved; }
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('<h1 class="tp-h1">Proof</h1>'));
  assert.ok(upstreamBudget().stats.upstreamCalls > before);
  assert.equal(isRateLimited('GET', '/v1/proof'), true);
  for (const p of ['/fund', '/bounties']) assert.ok((await (await worker.fetch(new Request(`https://lean.directory${p}`), {})).text()).includes('href="/proof"'), p);
  const wr = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const first = JSON.parse(wr.match(/"run_worker_first": (\[[^\]]*\])/)[1]);
  for (const p of ['/proof', '/proof/', '/v1/*']) assert.ok(first.includes(p), p);
});
