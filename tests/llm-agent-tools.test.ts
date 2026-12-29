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

// A fake clock: `sleep` moves time forward and never really waits. `jump` adds extra time to every sleep, as a suspended host does.
function waitTools(options: { maxWaitSeconds?: number; start?: number; jump?: (call: number) => number } = {}) {
  const clock = { now: (options.start ?? 1_800_000_000) * 1000, sleeps: [] as number[], active: 0, peak: 0 };
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 3,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }), chainId: async () => 84532, write: async () => '0xabc', receipt: async () => ({ status: 'success' }),
    maxWaitSeconds: options.maxWaitSeconds ?? 21_600,
    now: () => clock.now,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.peak = Math.max(clock.peak, ++clock.active);
      await Promise.resolve();
      clock.now += ms + (options.jump?.(clock.sleeps.length) ?? 0);
      clock.active--;
    } });
  return { tools, clock, startSeconds: options.start ?? 1_800_000_000 };
}
test('wait with seconds waits that long and reports whole seconds, the time now and the seconds left', async () => {
  const { tools, startSeconds } = waitTools({ maxWaitSeconds: 1000 });
  assert.deepEqual(await tools.wait({ seconds: 90 }), { waited: 90, now: startSeconds + 90, left: 910 });
  assert.deepEqual(await tools.wait({ seconds: 0 }), { waited: 0, now: startSeconds + 90, left: 910 });
});
test('wait with until sleeps up to that Unix time, and an until in the past returns at once', async () => {
  const { tools, clock, startSeconds } = waitTools({ maxWaitSeconds: 1000 });
  assert.deepEqual(await tools.wait({ until: startSeconds + 150 }), { waited: 150, now: startSeconds + 150, left: 850 });
  const before = clock.sleeps.length;
  assert.deepEqual(await tools.wait({ until: startSeconds }), { waited: 0, now: startSeconds + 150, left: 850 });
  assert.equal(clock.sleeps.length, before);
});
test('wait takes exactly one of seconds and until, each a valid number', async () => {
  const { tools, clock, startSeconds } = waitTools();
  const bad: Record<string, unknown>[] = [{}, { seconds: 1, until: startSeconds + 1 }, { seconds: -1 }, { seconds: Number.NaN }, { seconds: Number.POSITIVE_INFINITY }, { seconds: '5' },
    { until: startSeconds + 0.5 }, { until: Number.NaN }, { until: 2 ** 53 }, { until: '1800000000' }, { seconds: null }, { until: null }];
  for (const input of bad) await assert.rejects(tools.wait(input as never), /INVALID_INPUT/, JSON.stringify(input));
  assert.deepEqual(clock.sleeps, []);
  assert.equal((await tools.wait({ seconds: 1 })).left, 21_599);
});
test('five parallel waits of 120 seconds run one after another and take 600 seconds', async () => {
  const { tools, clock, startSeconds } = waitTools();
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => tools.wait({ seconds: 120 })));
  assert.equal(clock.peak, 1, 'never two sleeps at once');
  assert.deepEqual(results.map((result) => result.now), [120, 240, 360, 480, 600].map((s) => startSeconds + s));
  assert.deepEqual(results.map((result) => result.left), [21_480, 21_360, 21_240, 21_120, 21_000]);
  assert.equal(clock.now / 1000 - startSeconds, 600);
});
test('until is measured when its turn comes, not when it was sent', async () => {
  const { tools, startSeconds } = waitTools();
  const [first, second] = await Promise.all([tools.wait({ seconds: 100 }), tools.wait({ until: startSeconds + 160 })]);
  assert.equal(first.waited, 100);
  assert.deepEqual(second, { waited: 60, now: startSeconds + 160, left: 21_600 - 160 });
});
test('the limit covers the whole run: a wait that does not fit is refused before it starts, with the seconds left', async () => {
  const { tools, clock, startSeconds } = waitTools({ maxWaitSeconds: 300 });
  await tools.wait({ seconds: 100 });
  await tools.wait({ until: startSeconds + 250 });
  const before = clock.sleeps.length;
  await assert.rejects(tools.wait({ seconds: 51 }), /WAIT_LIMIT.*\b50\b/);
  await assert.rejects(tools.wait({ until: startSeconds + 251 + 50 }), /WAIT_LIMIT.*\b50\b/);
  assert.equal(clock.sleeps.length, before, 'no partial wait');
  assert.deepEqual(await tools.wait({ seconds: 50 }), { waited: 50, now: startSeconds + 300, left: 0 });
  await assert.rejects(tools.wait({ seconds: 1 }), /WAIT_LIMIT.*\b0\b/);
  assert.deepEqual(await tools.wait({ seconds: 0 }), { waited: 0, now: startSeconds + 300, left: 0 });
});
test('a refused wait does not block the next one, and neither does a failed one', async () => {
  const { tools, startSeconds } = waitTools({ maxWaitSeconds: 100 });
  const results = await Promise.allSettled([tools.wait({ seconds: 60 }), tools.wait({ seconds: 1000 }), tools.wait({ seconds: Number.NaN } as never), tools.wait({ seconds: 40 })]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected', 'rejected', 'fulfilled']);
  assert.match(String((results[1] as PromiseRejectedResult).reason), /WAIT_LIMIT/);
  assert.deepEqual((results[3] as PromiseFulfilledResult<unknown>).value, { waited: 40, now: startSeconds + 100, left: 0 });
  let calls = 0;
  const failing = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1, maxWaitSeconds: 100,
    now: () => 0, sleep: async () => { if (++calls === 1) throw new Error('SLEEP_FAILED'); } });
  const [broken, next] = await Promise.allSettled([failing.wait({ seconds: 10 }), failing.wait({ seconds: 0 })]);
  assert.equal(broken.status, 'rejected');
  assert.equal(next.status, 'fulfilled');
});
test('a wait does not hold up the other tools', async () => {
  let release: () => void = () => undefined;
  let time = 0;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 3,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }), chainId: async () => 84532, write: async () => '0xabc', receipt: async () => ({ status: 'success' }),
    maxWaitSeconds: 1000, now: () => time, sleep: async (ms) => { await hold; time += ms; } });
  const waiting = tools.wait({ seconds: 500 });
  assert.deepEqual(await tools.chainWrite(claim), { hash: '0xabc', status: 'success' });
  assert.equal((await tools.apiRequest({ method: 'GET', path: '/v1/deployment' })).status, 200);
  release();
  await waiting;
});
test('a long wait sleeps in steps of at most 60 seconds', async () => {
  const { tools, clock } = waitTools();
  await tools.wait({ seconds: 150 });
  assert.deepEqual(clock.sleeps, [60_000, 60_000, 30_000]);
  clock.sleeps.length = 0;
  await tools.wait({ seconds: 4 * 3600 });
  assert.equal(clock.sleeps.length, 240);
  assert.ok(clock.sleeps.every((ms) => ms > 0 && ms <= 60_000));
});
test('a clock that jumps ahead during a step ends the wait at once and counts the time that passed', async () => {
  const { tools, clock, startSeconds } = waitTools({ jump: (call) => call === 1 ? 3_600_000 : 0 });
  assert.deepEqual(await tools.wait({ seconds: 3000 }), { waited: 3660, now: startSeconds + 3660, left: 21_600 - 3660 });
  assert.deepEqual(clock.sleeps, [60_000], 'no sleep after the target has passed');
  const again = waitTools({ jump: (call) => call === 1 ? 3_600_000 : 0 });
  assert.deepEqual(await again.tools.wait({ seconds: 7200 }), { waited: 7200, now: startSeconds + 7200, left: 21_600 - 7200 });
  assert.equal(again.clock.sleeps.length, 60, 'one step, the jump, then the rest in steps');
});
test('wait reaches the model through createToolDefinitions with a type on every field and a description of both inputs, the queue and the limit', () => {
  const { tools } = waitTools({ maxWaitSeconds: 21_600 });
  const found = createToolDefinitions(tools, async () => undefined, () => tools.secrets).find((tool) => tool.name === 'wait');
  assert.ok(found);
  const definition = found as unknown as { description: string; input_schema: { properties: Record<string, { type?: unknown }> } };
  const properties = definition.input_schema.properties;
  assert.deepEqual(Object.keys(properties).sort(), ['seconds', 'until']);
  for (const [name, field] of Object.entries(properties)) assert.ok(field.type, `${name} has a type`);
  assert.match(definition.description, /seconds/);
  assert.match(definition.description, /until/);
  assert.match(definition.description, /Unix/);
  assert.match(definition.description, /one after another|one at a time/i);
  assert.match(definition.description, /21600 seconds|21,600 seconds/);
});
test('the wait tool runs through the definition: parses input, returns JSON, and a refusal is a tool error', async () => {
  const { tools } = waitTools({ maxWaitSeconds: 10 });
  const definition = createToolDefinitions(tools, async () => undefined, () => tools.secrets).find((tool) => tool.name === 'wait');
  assert.ok(definition);
  assert.deepEqual(JSON.parse(String(await definition.run({ seconds: 4 }))), { waited: 4, now: 1_800_000_004, left: 6 });
  await assert.rejects(async () => definition.run({ seconds: 7 }), /WAIT_LIMIT/);
  await assert.rejects(async () => definition.run({ seconds: 1, until: 1 }), /INVALID_INPUT/);
});

// A stub RPC that answers a few chain calls and fails `eth_call` and `eth_estimateGas` the way a node does for a reverted call.
async function revertingRpc(data: string, run: (rpcUrl: string, calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk; });
    request.on('end', () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: [{ data?: string }?] };
      if (method === 'eth_call' || method === 'eth_estimateGas') calls.push(params[0]?.data ?? '');
      const reply = method === 'eth_call' || method === 'eth_estimateGas' ? { error: { code: 3, message: 'execution reverted', data } }
        : { result: method === 'eth_getTransactionCount' ? '0x0' : method === 'eth_getBlockByNumber' ? { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' } : '0x1' };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls); } finally { server.close(); }
}
function toolsAt(rpcUrl: string, write?: () => Promise<string>) {
  return createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl, privateKey: key, maxTxs: 3,
    fetch: async () => Response.json({ deployment: { chainId: 84532, shared: { busd: address }, generation: {} } }), chainId: async () => 84532, ...(write ? { write, receipt: async () => ({ status: 'success' }) } : {}) });
}
const open = { address, signature: 'function open(uint256 id)', args: [1] };
for (const name of ['chainRead', 'chainWrite'] as const) {
  test(`${name} names a reverted custom error of the agent ABI`, async () => {
    await revertingRpc('0xbaf3f0f7', async (rpcUrl) => {
      await assert.rejects(toolsAt(rpcUrl)[name](open), (error: Error) => { assert.equal(error.message, 'REVERTED: InvalidState()'); return true; });
    });
  });
  test(`${name} shows the selector of a revert that is not in the agent ABI`, async () => {
    await revertingRpc('0xdeadbeef', async (rpcUrl) => {
      await assert.rejects(toolsAt(rpcUrl)[name](open), (error: Error) => { assert.match(error.message, /^REVERTED: 0xdeadbeef/); assert.doesNotMatch(error.message, /Unable to decode/); return true; });
    });
  });
}
test('chain_write names a custom error with its arguments', async () => {
  await revertingRpc('0x08c379a0' + '0000000000000000000000000000000000000000000000000000000000000020' + '0000000000000000000000000000000000000000000000000000000000000004' + '6e6f7065' + '0'.repeat(56), async (rpcUrl) => {
    await assert.rejects(toolsAt(rpcUrl).chainWrite(open), (error: Error) => { assert.equal(error.message, 'REVERTED: Error("nope")'); return true; });
  });
});
const unnamed = 'function createMarket((bytes32,bytes32,string,bool,uint64,uint64,uint64,uint64))';
const named = 'function createMarket((bytes32 templateId, bytes32 specHash, string specURI, bool replay, uint64 closeAt, uint64 proposalDeadline, uint64 hardDeadline, uint64 maxPairs) a)';
const fields = { templateId: `0x${'11'.repeat(32)}`, specHash: `0x${'22'.repeat(32)}`, specURI: 'https://x.test/spec', replay: false, closeAt: 10, proposalDeadline: 20, hardDeadline: 30, maxPairs: 5 };
const asArray = Object.values(fields);
test('a struct given as an object for unnamed fields is refused before anything is sent', async () => {
  let sends = 0;
  const tools = toolsAt('http://127.0.0.1:1', async () => { sends++; return '0xabc'; });
  for (const run of [() => tools.chainWrite({ address, signature: unnamed, args: [fields] }), () => tools.chainRead({ address, signature: unnamed, args: [fields] })])
    await assert.rejects(run(), (error: Error) => { assert.match(error.message, /^STRUCT_ARG: /); assert.match(error.message, /array/); assert.match(error.message, /name the fields/); return true; });
  assert.equal(sends, 0);
});
test('a refused struct object never reaches the node', async () => {
  await revertingRpc('0xbaf3f0f7', async (rpcUrl, calls) => {
    await assert.rejects(toolsAt(rpcUrl).chainWrite({ address, signature: unnamed, args: [fields] }), /STRUCT_ARG/);
    await assert.rejects(toolsAt(rpcUrl).chainRead({ address, signature: `function f((uint256,(address,bool)[]))`, args: [[1, [{ a: 1 }]]] }), /STRUCT_ARG/);
    assert.deepEqual(calls, []);
  });
});
// The stub reverts every call, so a revert shows that the arguments were encoded and reached the node; `calls` holds the call data.
for (const name of ['chainRead', 'chainWrite'] as const)
  test(`${name} encodes a struct given as an array, and as an object for named fields, to the same call data`, async () => {
    const seen: string[] = [];
    for (const [signature, arg] of [[unnamed, asArray], [named, fields]] as const)
      await revertingRpc('0xbaf3f0f7', async (rpcUrl, calls) => {
        await assert.rejects(toolsAt(rpcUrl)[name]({ address, signature, args: [arg] }), (error: Error) => { assert.equal(error.message, 'REVERTED: InvalidState()'); return true; });
        seen.push(...calls);
      });
    assert.equal(seen.length, 2);
    assert.equal(seen[0], seen[1]);
  });
test('another encoding error keeps its own message', async () => {
  await assert.rejects(toolsAt('http://127.0.0.1:1').chainRead({ address, signature: 'function f(uint256)', args: ['not a number'] }), (error: Error) => { assert.doesNotMatch(error.message, /^STRUCT_ARG|^REVERTED/); assert.match(error.message, /not a number|Invalid|uint256/i); return true; });
});
