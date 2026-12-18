import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTools, redact } from '../examples/llm-agent/src/tools.ts';
import { createToolDefinitions } from '../examples/llm-agent/src/main.ts';

const key = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const address = '0x0000000000000000000000000000000000000001';
function setup(chain = 84532, maxTxs = 50) {
  return createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs,
    fetch: async (input) => String(input).includes('/v1/deployment') ? Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }) : new Response('x'.repeat(210_000)),
    chainId: async () => chain, write: async () => '0xabc', receipt: async () => ({ status: 'success' }) });
}
test('fetch_doc refuses another origin and truncates at 200 KB', async () => {
  const tools = setup();
  await assert.rejects(tools.fetchDoc({ path: 'http://evil.test/' }), /ORIGIN/);
  assert.equal((await tools.fetchDoc({ path: '/docs.md' })).length, 200_000);
});
test('chain_write refuses an address outside the deployment, a non-84532 chain and the 51st transaction', async () => {
  const input = { address, signature: 'function claim()', args: [] };
  await assert.rejects(setup().chainWrite({ ...input, address: '0x0000000000000000000000000000000000000002' }), /ADDRESS/);
  await assert.rejects(setup(1).chainWrite(input), /CHAIN/);
  const tools = setup();
  for (let i = 0; i < 50; i++) await tools.chainWrite(input);
  await assert.rejects(tools.chainWrite(input), /TX_LIMIT/);
});
test('sign_typed_data refuses a foreign chainId', async () => {
  await assert.rejects(setup().signTypedData({ domain: { chainId: 1 }, types: {}, primaryType: 'X', message: {} }), /CHAIN/);
});
test('transcript redacts the key and the API secret', () => {
  assert.equal(redact(`key ${key} api secret`, [key, 'secret']), 'key [REDACTED] api [REDACTED]');
});
test('wallet verification captures the API key and uses it only for API calls', async () => {
  const requests: RequestInit[] = [];
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async (_url, init) => { requests.push(init ?? {}); return requests.length === 1 ? Response.json({ apiKey: 'session-secret', keyId: 'id' }) : Response.json({ ok: true }); } });
  const issued = await tools.apiRequest({ method: 'POST', path: '/v1/auth/wallet-verifications', body: {} });
  assert.deepEqual(issued.data, { apiKey: '[REDACTED]', keyId: 'id' });
  await tools.apiRequest({ method: 'GET', path: '/v1/markets' });
  assert.equal((requests[1]?.headers as Record<string, string>).Authorization, 'Bearer session-secret');
  await assert.rejects(tools.apiRequest({ method: 'GET', path: 'http://evil.test/v1/markets' }), /API_PATH/);
});
test('api_request sends a valid Idempotency-Key on POST only and refuses an invalid key or a GET with one', async () => {
  const requests: RequestInit[] = [];
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async (_url, init) => { requests.push(init ?? {}); return Response.json({ ok: true }); } });
  await tools.apiRequest({ method: 'POST', path: '/v1/markets/m1/forecasts', body: {}, idempotencyKey: 'forecast-1' });
  assert.equal((requests[0]?.headers as Record<string, string>)['Idempotency-Key'], 'forecast-1');
  await tools.apiRequest({ method: 'POST', path: '/v1/markets/m1/forecasts', body: {} });
  assert.equal('Idempotency-Key' in (requests[1]?.headers as Record<string, string>), false);
  for (const bad of ['', 'has space', 'x'.repeat(129), 'caf\u00e9'])
    await assert.rejects(tools.apiRequest({ method: 'POST', path: '/v1/x', body: {}, idempotencyKey: bad }), /IDEMPOTENCY_KEY/);
  await assert.rejects(tools.apiRequest({ method: 'GET', path: '/v1/markets', idempotencyKey: 'k' }), /IDEMPOTENCY_KEY/);
  assert.equal(requests.length, 2);
});
test('fetch_doc resolves root-absolute llms.txt links against the origin and relative paths under the base path', async () => {
  const urls: string[] = [];
  const tools = createTools({ webUrl: 'https://pages.test/blinkmarket', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async (url) => { urls.push(String(url)); return new Response('ok'); } });
  await tools.fetchDoc({ path: 'llms.txt' });
  await tools.fetchDoc({ path: '/blinkmarket/docs/agents.md' });
  assert.deepEqual(urls, ['https://pages.test/blinkmarket/llms.txt', 'https://pages.test/blinkmarket/docs/agents.md']);
});

test('typed data rejects a caller-supplied domain type', async () => {
  await assert.rejects(setup().signTypedData({ domain: { chainId: 84532 }, types: { EIP712Domain: [], X: [{ name: 'x', type: 'uint256' }] }, primaryType: 'X', message: { x: 1 } }), /DOMAIN_TYPE/);
});
test('personal signing only consumes an outstanding wallet challenge once', async () => {
  const account = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
  const other = '0x0000000000000000000000000000000000000002';
  const issued = new Date().toISOString();
  const expires = new Date(Date.now() + 300_000).toISOString();
  const message = ['Blink Market wallet identity binding v1', 'This signature only binds your identity. It does not authorize trading, token approvals, or withdrawals.', 'Origin: http://localhost:3001', 'Chain ID: 84532', `Address: ${account}`, 'Action: issue', 'Challenge ID: id', 'Nonce: nonce', `Issued At: ${issued}`, `Expires At: ${expires}`].join('\n');
  let returned = message;
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async () => Response.json({ challengeId: 'id', message: returned, expiresAt: expires }) });
  await assert.rejects(tools.signMessage({ message: 'arbitrary' }), /CHALLENGE/);
  await tools.apiRequest({ method: 'POST', path: '/v1/auth/wallet-challenges', body: { address: other, action: 'issue' } });
  await assert.rejects(tools.signMessage({ message }), /CHALLENGE/);
  for (const invalid of [message.replace(account, other), message.replace('Chain ID: 84532', 'Chain ID: 1')]) {
    returned = invalid;
    await assert.rejects(tools.apiRequest({ method: 'POST', path: '/v1/auth/wallet-challenges', body: { address: account, action: 'issue' } }), /WALLET_CHALLENGE_MISMATCH/);
    await assert.rejects(tools.signMessage({ message: invalid }), /CHALLENGE/);
  }
  returned = message.replace('Origin: http://localhost:3001', 'Origin: https://foreign.test').replace('Action: issue', 'Action: revoke\nKey ID: key');
  await assert.rejects(tools.apiRequest({ method: 'POST', path: '/v1/auth/wallet-challenges', body: { address: account, action: 'issue' } }), /WALLET_CHALLENGE_MISMATCH/);
  await assert.rejects(tools.signMessage({ message: returned }), /CHALLENGE/);
  returned = message;
  await tools.apiRequest({ method: 'POST', path: '/v1/auth/wallet-challenges', body: { address: account.toUpperCase(), action: 'issue' } });
  assert.match(await tools.signMessage({ message }), /^0x/);
  await assert.rejects(tools.signMessage({ message }), /CHALLENGE/);
});
test('parallel chain_write calls are sent one at a time, each after the last receipt', async () => {
  const input = { address, signature: 'function claim()', args: [] };
  const events: string[] = [];
  let sends = 0;
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 3,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: input.address } } }), chainId: async () => 84532,
    write: async () => { sends++; events.push(`send ${sends}`); if (sends === 2) throw new Error('REVERTED'); return `0x${sends}`; },
    receipt: async (hash) => { await new Promise((resolve) => setTimeout(resolve, 5)); events.push(`mined ${hash}`); return { status: 'success' }; } });
  const results = await Promise.allSettled([tools.chainWrite(input), tools.chainWrite(input), tools.chainWrite(input)]);
  assert.deepEqual(events, ['send 1', 'mined 0x1', 'send 2', 'send 3', 'mined 0x3']);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual((results[0] as PromiseFulfilledResult<unknown>).value, { hash: '0x1', status: 'success' });
});
test('a reverted receipt is returned with status reverted', async () => {
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }), chainId: async () => 84532, write: async () => '0xabc', receipt: async () => ({ status: 'reverted' }) });
  assert.deepEqual(await tools.chainWrite({ address, signature: 'function claim()', args: [] }), { hash: '0xabc', status: 'reverted' });
});
// A stub RPC that refuses every call with 401. viem puts `URL: <rpcUrl>` in the error text, which reaches the transcript and the model.
async function refusingRpc(path: string, run: (rpcUrl: string, hits: () => number) => Promise<void>) {
  let hits = 0;
  const server = createServer((_request, response) => { hits++; response.writeHead(401).end('unauthorized'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, () => hits); } finally { server.close(); }
}
async function failingChainCall(rpcUrl: string, name: 'chain_read' | 'chain_write') {
  const transcript: string[] = [];
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl, privateKey: key, maxTxs: 1,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }), chainId: async () => 84532 });
  const tool = createToolDefinitions(tools, async (entry) => { transcript.push(JSON.stringify(entry)); }, () => tools.secrets).find((definition) => definition.name === name);
  assert.ok(tool);
  const signature = name === 'chain_read' ? 'function balanceOf(address) view returns (uint256)' : 'function approve(address, uint256) returns (bool)';
  const args = name === 'chain_read' ? [address] : [address, 1];
  let thrown = '';
  await assert.rejects(async () => tool.run({ address, signature, args }), (error: Error) => { thrown = error.message; return true; });
  return { thrown, log: transcript.join('\n') };
}
for (const name of ['chain_read', 'chain_write'] as const) {
  test(`${name} keeps a keyed RPC URL out of the error and the log`, async () => {
    for (const path of ['/v2/KEYSECRET1', '/?apikey=KEYSECRET1']) await refusingRpc(path, async (rpcUrl, hits) => {
      const { thrown, log } = await failingChainCall(rpcUrl, name);
      assert.ok(hits() > 0);
      assert.match(thrown, /401/);
      for (const text of [thrown, log]) { assert.doesNotMatch(text, /KEYSECRET1/); assert.doesNotMatch(text, /apikey=/); }
    });
  });
}
test('a plain public RPC origin is not redacted from an error', async () => {
  await refusingRpc('', async (rpcUrl) => {
    const { thrown } = await failingChainCall(rpcUrl, 'chain_read');
    assert.match(thrown, /401/);
    assert.ok(thrown.includes(rpcUrl), 'origin stays visible');
  });
});
function receiptTools(receipt: (hash: Hex) => Promise<{ status: string; transactionHash?: Hex }>, write: () => Promise<string> = async () => '0xabc') {
  return createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 3,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }), chainId: async () => 84532, write, receipt });
}
const claim = { address, signature: 'function claim()', args: [] };
test('a sent transaction whose receipt wait fails is reported as unknown, and the next write still runs', async () => {
  let waits = 0;
  const tools = receiptTools(async () => { if (++waits === 1) throw new Error('RPC_DOWN'); return { status: 'success' }; });
  assert.deepEqual(await tools.chainWrite(claim), { hash: '0xabc', status: 'unknown' });
  assert.deepEqual(await tools.chainWrite(claim), { hash: '0xabc', status: 'success' });
});
test('an error from the send itself still throws', async () => {
  const tools = receiptTools(async () => ({ status: 'success' }), async () => { throw new Error('SEND_FAILED'); });
  await assert.rejects(tools.chainWrite(claim), /SEND_FAILED/);
});
test('a replacement receipt is returned with the mined hash and status replaced', async () => {
  const tools = receiptTools(async () => ({ status: 'success', transactionHash: '0xdef' }));
  assert.deepEqual(await tools.chainWrite(claim), { hash: '0xdef', status: 'replaced' });
  assert.deepEqual(await receiptTools(async () => ({ status: 'success', transactionHash: '0xABC' })).chainWrite(claim), { hash: '0xabc', status: 'success' });
});
