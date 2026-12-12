// Catches: rpcChain.txStatus asking for maxSupportedTransactionVersion 0, so mainnet refuses to return a v1 swap
// (Phantom/Jupiter build v1) and the matching-buy check for the b-rehearsal burn could not read Kay's buy (12 Dec 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rpcChain } from '../src/chain.mjs';

test('rpcChain.txStatus can read a version 1 transaction', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const { id, params } = JSON.parse(body);
      const v = params[1]?.maxSupportedTransactionVersion;
      res.setHeader('content-type', 'application/json');
      // The real RPC's answer for a v1 transaction when the client allows less.
      res.end(JSON.stringify(v >= 1 ? { jsonrpc: '2.0', id, result: null }
        : { jsonrpc: '2.0', id, error: { code: -32015, message: 'Transaction version (1) is not supported by the requesting client.' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const chain = rpcChain(`http://127.0.0.1:${server.address().port}`);
    assert.deepEqual(await chain.txStatus('4taTYair4kvs1wgbxVzpVpc3iwRAaXRrackbtah1WKjquWP7NA4X4s4z6a2tRYPpXXQv68daU7zDDzib7tnNsojG'), { found: false });
  } finally { server.close(); }
});
