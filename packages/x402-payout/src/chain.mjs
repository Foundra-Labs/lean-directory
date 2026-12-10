// One small chain interface with two backends: LiteSVM for tests (no network) and a JSON-RPC node for devnet.
import {
  pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, signTransactionMessageWithSigners, getSignatureFromTransaction,
  getBase64EncodedWireTransaction, getBase64Encoder, getTransactionDecoder, partiallySignTransaction, createSolanaRpc,
} from '@solana/kit';

export const decodeWire = (b64) => getTransactionDecoder().decode(getBase64Encoder().encode(b64));

const failure = (r) => (typeof r?.err === 'function' ? r : null); // litesvm returns FailedTransactionMetadata on failure
const failText = (r) => `${r.toString()} | ${r.meta().logs().join(' | ')}`;

export function litesvmChain(svm) {
  return {
    name: 'litesvm',
    async blockhash() { return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1n << 62n }; },
    async rentExempt(size) { return svm.minimumBalanceForRentExemption(BigInt(size)); },
    async getBalance(address) { return svm.getBalance(address) ?? 0n; },
    async blockHeight() { return 0n; }, // LiteSVM blockhashes never expire here (lastValidBlockHeight is 2^62)
    async txStatus(sig) {
      const r = svm.getTransaction(sig);
      if (!r) return { found: false };
      const f = failure(r);
      return { found: true, err: f ? f.toString() : null, logs: (f ? f.meta() : r).logs(), feePayerDelta: null };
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

export function rpcChain(url) {
  const rpc = createSolanaRpc(url);
  return {
    name: 'rpc',
    rpc,
    async blockhash() { return (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value; },
    async rentExempt(size) { return rpc.getMinimumBalanceForRentExemption(BigInt(size)).send(); },
    async getBalance(address) { return (await rpc.getBalance(address, { commitment: 'confirmed' }).send()).value; },
    async blockHeight() { return rpc.getBlockHeight({ commitment: 'confirmed' }).send(); },
    async txStatus(sig) {
      const t = await rpc.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0, encoding: 'json' }).send();
      if (!t) return { found: false };
      return { found: true, err: t.meta.err ? JSON.stringify(t.meta.err, (_, x) => (typeof x === 'bigint' ? String(x) : x)) : null, logs: t.meta.logMessages ?? [], feePayerDelta: BigInt(t.meta.preBalances[0]) - BigInt(t.meta.postBalances[0]) };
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
