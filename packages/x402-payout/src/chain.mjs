// One small chain interface with two backends: LiteSVM for tests (no network) and a JSON-RPC node for devnet.
import {
  pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, signTransactionMessageWithSigners, getSignatureFromTransaction,
  getBase64EncodedWireTransaction, getBase64Encoder, getTransactionDecoder, partiallySignTransaction, createSolanaRpcFromTransport,
  createDefaultRpcTransport, getSolanaErrorFromJsonRpcError, getCompiledTransactionMessageDecoder, getAddressDecoder,
} from '@solana/kit';

export const decodeWire = (b64) => getTransactionDecoder().decode(getBase64Encoder().encode(b64));

const failure = (r) => (typeof r?.err === 'function' ? r : null); // litesvm returns FailedTransactionMetadata on failure
const failText = (r) => `${r.toString()} | ${r.meta().logs().join(' | ')}`;

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** Lamports and Token-2022 balances of a transaction's accounts, as RPC meta has them (LiteSVM keeps no such meta). */
function snapshot(svm, keys) {
  return keys.map((k) => {
    const a = svm.getAccount(k);
    const d = a?.exists && a.programAddress === TOKEN_2022 && a.data.length >= 165 ? a.data : null;
    return { lamports: svm.getBalance(k) ?? 0n, tok: d && { mint: getAddressDecoder().decode(d.slice(0, 32)), owner: getAddressDecoder().decode(d.slice(32, 64)), amount: new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(64, true) } };
  });
}
/** Same shape as rpcChain: [{ address, mint, owner, pre, post }] for every token account the transaction touched. */
const tokenBalancesOf = (keys, pre, post) => keys.map((address, i) => (pre[i].tok || post[i].tok
  ? { address, mint: (post[i].tok ?? pre[i].tok).mint, owner: (post[i].tok ?? pre[i].tok).owner, pre: pre[i].tok?.amount ?? 0n, post: post[i].tok?.amount ?? 0n } : null)).filter(Boolean);
const recorded = new WeakMap();

export function litesvmChain(svm) {
  if (!recorded.has(svm)) {
    // Every send on this LiteSVM (ours, the facilitator's, a test's) records its balances before and after.
    const metas = new Map();
    const send = svm.sendTransaction.bind(svm);
    svm.sendTransaction = (tx) => {
      const keys = getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts;
      const pre = snapshot(svm, keys);
      const r = send(tx);
      // LiteSVM's default fee: 5000 lamports per signature (no priority fee in these tests).
      if (!failure(r)) metas.set(getSignatureFromTransaction(tx), { keys, pre, post: snapshot(svm, keys), fee: 5000n * BigInt(Object.keys(tx.signatures).length) });
      return r;
    };
    recorded.set(svm, metas);
  }
  const metas = recorded.get(svm);
  return {
    name: 'litesvm',
    async blockhash() { return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1n << 62n }; },
    async rentExempt(size) { return svm.minimumBalanceForRentExemption(BigInt(size)); },
    async getBalance(address) { return svm.getBalance(address) ?? 0n; },
    async blockHeight() { return 0n; }, // LiteSVM blockhashes never expire here (lastValidBlockHeight is 2^62)
    /** Successful transactions that touched the address, newest first (LiteSVM keeps no history: the ones recorded here). */
    async signaturesFor(address) { return [...metas].filter(([, m]) => m.keys.includes(address)).map(([sig]) => sig).reverse(); },
    async txStatus(sig) {
      const r = svm.getTransaction(sig);
      if (!r) return { found: false };
      const f = failure(r);
      const m = metas.get(sig);
      return {
        found: true, err: f ? f.toString() : null, logs: (f ? f.meta() : r).logs(),
        feePayerDelta: m ? m.pre[0].lamports - m.post[0].lamports : null, tokenBalances: m ? tokenBalancesOf(m.keys, m.pre, m.post) : null,
        fee: m?.fee ?? null, balances: m ? m.keys.map((address, i) => ({ address, pre: m.pre[i].lamports, post: m.post[i].lamports })) : null,
      };
    },
    async getAccount(address) {
      const a = svm.getAccount(address);
      return a.exists ? { owner: a.programAddress, data: a.data } : null;
    },
    async send(tx) {
      const r = svm.sendTransaction(tx);
      if (failure(r)) throw new Error(`transaction failed: ${failText(r)}`);
      return getSignatureFromTransaction(tx);
    },
  };
}

/** createSolanaRpc(url), except a JSON-RPC error code kit has no message for (-32000, 429, ...) throws the RPC's own
 *  message: kit's formatter throws "Cannot read properties of undefined (reading 'length')" on those. */
export function rpcFor(url) {
  const transport = createDefaultRpcTransport({ url });
  return createSolanaRpcFromTransport(async (req) => {
    const res = await transport(req);
    if (res?.error) {
      try { getSolanaErrorFromJsonRpcError(res.error); } catch { throw new Error(`JSON-RPC error ${res.error.code}: ${res.error.message}`); }
    }
    return res;
  });
}

export function rpcChain(url) {
  const rpc = rpcFor(url);
  return {
    name: 'rpc',
    rpc,
    async blockhash() { return (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value; },
    async rentExempt(size) { return rpc.getMinimumBalanceForRentExemption(BigInt(size)).send(); },
    async getBalance(address) { return (await rpc.getBalance(address, { commitment: 'confirmed' }).send()).value; },
    async blockHeight() { return rpc.getBlockHeight({ commitment: 'confirmed' }).send(); },
    /** The address's recent signatures (newest first, up to 100; failed ones dropped). */
    async signaturesFor(address) { return (await rpc.getSignaturesForAddress(address, { limit: 100, commitment: 'confirmed' }).send()).filter((x) => !x.err).map((x) => x.signature); },
    async txStatus(sig) {
      const t = await rpc.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 1, encoding: 'json' }).send();
      if (!t) return { found: false };
      const m = t.meta;
      // Never guess from a degraded answer: a payout or burn check must not pass or clear on missing data.
      if (!m) throw new Error(`getTransaction ${sig} came back with no meta; retry or use another RPC`);
      const keys = [...t.transaction.message.accountKeys, ...(m.loadedAddresses?.writable ?? []), ...(m.loadedAddresses?.readonly ?? [])];
      const at = (list, i) => (list ?? []).find((x) => x.accountIndex === i);
      const idx = [...new Set([...(m.preTokenBalances ?? []), ...(m.postTokenBalances ?? [])].map((x) => x.accountIndex))];
      return {
        found: true, err: m.err ? JSON.stringify(m.err, (_, x) => (typeof x === 'bigint' ? String(x) : x)) : null, logs: m.logMessages ?? [],
        feePayerDelta: BigInt(m.preBalances[0]) - BigInt(m.postBalances[0]), fee: BigInt(m.fee),
        balances: keys.map((address, i) => ({ address, pre: BigInt(m.preBalances[i]), post: BigInt(m.postBalances[i]) })),
        tokenBalances: idx.map((i) => { const a = at(m.preTokenBalances, i); const b = at(m.postTokenBalances, i); return { address: keys[i], mint: (b ?? a).mint, owner: (b ?? a).owner ?? null, pre: BigInt(a?.uiTokenAmount.amount ?? 0), post: BigInt(b?.uiTokenAmount.amount ?? 0) }; }),
      };
    },
    async getAccount(address) {
      const { value } = await rpc.getAccountInfo(address, { encoding: 'base64', commitment: 'confirmed' }).send();
      return value ? { owner: value.owner, data: Uint8Array.from(Buffer.from(value.data[0], 'base64')) } : null;
    },
    async send(tx) {
      const sig = await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
      for (let i = 0; i < 60; i++) {
        const [st] = (await rpc.getSignatureStatuses([sig]).send()).value;
        if (st?.err) throw new Error(`transaction ${sig} failed: ${JSON.stringify(st.err, (_, x) => (typeof x === 'bigint' ? String(x) : x))}`);
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error(`transaction ${sig} not confirmed in 60 s`);
    },
  };
}

/** Build, sign and send one transaction; the first signer pays the fee. */
export async function sendIxs(chain, feePayer, instructions) {
  const bh = await chain.blockhash();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return chain.send(await signTransactionMessageWithSigners(msg));
}

/**
 * FacilitatorSvmSigner (the @x402/svm facilitator interface) backed by LiteSVM.
 * Devnet uses the official toFacilitatorSvmSigner over RPC instead.
 * LiteSVM checks signatures, so simulation signs with the fee payer first (the facilitator owns that key).
 */
export function litesvmFacilitatorSigner(svm, feePayer) {
  const sign = async (b64) => getBase64EncodedWireTransaction(await partiallySignTransaction([feePayer.keyPair], decodeWire(b64)));
  return {
    getAddresses: () => [feePayer.address],
    signTransaction: (b64) => sign(b64),
    async simulateTransaction(b64) {
      const r = svm.simulateTransaction(decodeWire(await sign(b64)));
      if (failure(r)) throw new Error(`simulation failed: ${failText(r)}`);
    },
    async sendTransaction(b64) {
      const tx = decodeWire(b64);
      const r = svm.sendTransaction(tx);
      if (failure(r)) throw new Error(`transaction failed: ${failText(r)}`);
      return getSignatureFromTransaction(tx);
    },
    async confirmTransaction() {}, // LiteSVM executes synchronously: sendTransaction already threw on failure
  };
}
