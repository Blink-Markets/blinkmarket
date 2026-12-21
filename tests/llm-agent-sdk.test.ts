import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAbiItem } from 'viem';
import Anthropic from '../examples/llm-agent/node_modules/@anthropic-ai/sdk/index.mjs';
import { createTools, redact } from '../examples/llm-agent/src/tools.ts';
import { createClient, createToolDefinitions, endpointOptions } from '../examples/llm-agent/src/main.ts';

const key = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
async function invoke(input: unknown) {
  let calls = 0;
  const transcript: string[] = [];
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async () => { calls++; return Response.json({ nested: [{ apiKey: 'other-secret' }] }); } });
  const definitions = createToolDefinitions(tools, async (entry) => { transcript.push(redact(JSON.stringify(entry), tools.secrets)); }, () => tools.secrets);
  let requests = 0;
  let toolResult: { content: string; is_error?: boolean } | undefined;
  const client = new Anthropic({ apiKey: 'fixture-key', webhookKey: null, baseURL: 'https://fixture.invalid', maxRetries: 0, fetch: async (url, init) => {
    if (String(url) !== 'https://fixture.invalid/v1/messages') throw new Error('unexpected fixture URL: ' + String(url));
    const body = JSON.parse(String(init?.body));
    requests++;
    if (requests === 2) toolResult = body.messages.at(-1).content[0];
    assert.ok(requests <= 2);
    return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content: requests === 1 ? [{ type: 'tool_use', id: 'tool_fixture', name: 'api_request', input }] : [{ type: 'text', text: 'done' }], stop_reason: requests === 1 ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  } });
  for await (const _message of client.beta.messages.toolRunner({ model: 'fixture', max_tokens: 100, tools: definitions, messages: [{ role: 'user', content: 'test' }] })) { /* consume fixture */ }
  assert.equal(requests, 2);
  assert.ok(toolResult);
  return { toolResult, transcript: transcript.join('\n'), calls };
}
test('SDK tool runner validates inside the transcript wrapper', async () => {
  const result = await invoke({ method: 'DELETE', path: '/v1/x', body: { privateKey: key } });
  assert.equal(result.toolResult.is_error, true);
  assert.deepEqual(JSON.parse(result.toolResult.content), { code: 'INVALID_INPUT' });
  assert.equal(result.calls, 0);
  assert.match(result.transcript, /tool_call/); assert.match(result.transcript, /tool_result/);
  assert.doesNotMatch(result.transcript, new RegExp(key));
});
test('SDK tool wrapper refuses encoded paths and masks keys on unrelated routes', async () => {
  const encoded = await invoke({ method: 'POST', path: '/v1/auth/wallet-verification%73' });
  assert.equal(encoded.toolResult.is_error, true);
  assert.deepEqual(JSON.parse(encoded.toolResult.content), { code: 'API_PATH' });
  assert.equal(encoded.calls, 0);
  const result = await invoke({ method: 'GET', path: '/v1/markets' });
  assert.equal(result.calls, 1);
  assert.doesNotMatch(result.toolResult.content + result.transcript, /other-secret/);
  assert.match(result.toolResult.content, /\[REDACTED\]/);
});
test('model-facing typed signing refuses a string chain ID before signing', async () => {
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1 });
  const definitions = createToolDefinitions(tools, async () => {}, () => tools.secrets);
  const tool = definitions.find((definition) => definition.name === 'sign_typed_data');
  assert.ok(tool);
  await assert.rejects(async () => tool.run({ domain: '{"chainId":"84532"}', types: '{"X":[{"name":"x","type":"uint256"}]}', primaryType: 'X', message: '{"x":1}' }), /WRONG_CHAIN/);
});
// A server with the default client's thread support, as main.ts builds it. It answers one tool call, then ends.
async function bodiesSentTo(baseURL: string) {
  const bodies: Record<string, unknown>[] = [];
  const headers: (string | null)[] = [];
  const client = new Anthropic({ apiKey: 'fixture-key', webhookKey: null, baseURL, maxRetries: 0, fetch: async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    headers.push(new Headers(init?.headers as HeadersInit).get('anthropic-beta'));
    const first = bodies.length === 1;
    return Response.json({ id: `msg_${bodies.length}`, type: 'message', role: 'assistant', model: 'fixture', content: first ? [{ type: 'tool_use', id: 'tool_fixture', name: 'wait', input: { seconds: 0 } }] : [{ type: 'text', text: 'done' }], stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  } });
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1 });
  const runner = client.beta.messages.toolRunner({ model: 'fixture', max_tokens: 100, ...endpointOptions(client.baseURL), tools: createToolDefinitions(tools, async () => {}, () => tools.secrets), messages: [{ role: 'user', content: 'test' }] });
  for await (const _message of runner) { /* consume fixture */ }
  assert.equal(bodies.length, 2);
  return { bodies, headers };
}
test('another Messages endpoint gets the full history and no Anthropic-only fields', async () => {
  const { bodies, headers } = await bodiesSentTo('https://fixture.invalid/inference');
  for (const body of bodies) for (const field of ['thread', 'fallbacks', 'cache_control']) assert.equal(field in body, false, field);
  assert.deepEqual(headers, [null, null]);
  assert.deepEqual((bodies[1]!.messages as { role: string }[]).map((message) => message.role), ['user', 'assistant', 'user']);
});
test('the Anthropic API keeps the fallback and the prompt cache', async () => {
  const { bodies, headers } = await bodiesSentTo('https://api.anthropic.com');
  assert.equal(bodies[0]!.fallbacks, 'default');
  assert.deepEqual(bodies[0]!.cache_control, { type: 'ephemeral' });
  assert.match(headers[0] ?? '', /server-side-fallback-2026-07-01/);
  assert.ok('thread' in bodies[0]!, 'thread');
});
test('the chain tools show a signature that the parser accepts', () => {
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1 });
  const definitions = createToolDefinitions(tools, async () => {}, () => tools.secrets);
  for (const name of ['chain_read', 'chain_write']) {
    const tool = definitions.find((definition) => definition.name === name);
    const example = /"(function [^"]+)"/.exec(tool && 'description' in tool ? String(tool.description) : '')?.[1];
    assert.ok(example, name);
    assert.equal(parseAbiItem(example as string).type, 'function');
  }
});
test('a request body given as JSON text reaches the API as an object, not as text', async () => {
  const sent: string[] = [];
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1,
    fetch: async (_url, init) => { sent.push(String(init?.body)); return Response.json({}); } });
  const tool = createToolDefinitions(tools, async () => {}, () => tools.secrets).find((definition) => definition.name === 'api_request');
  assert.ok(tool);
  await tool.run({ method: 'POST', path: '/v1/suggestions', body: '{"text":"hello"}' });
  assert.deepEqual(sent, ['{"text":"hello"}']);
  for (const body of ['not json', '"text"', '[]', 'null']) await assert.rejects(async () => tool.run({ method: 'POST', path: '/v1/suggestions', body }), /JSON_OBJECT/);
  assert.equal(sent.length, 1);
});
test('no tool has a field without a type, which a model would have to guess', async () => {
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1 });
  for (const definition of createToolDefinitions(tools, async () => {}, () => tools.secrets)) {
    const { properties = {} } = (definition as unknown as { input_schema: { properties?: Record<string, { type?: string }> } }).input_schema;
    for (const [name, field] of Object.entries(properties)) assert.ok(field.type && field.type !== 'object', `${definition.name}.${name}`);
  }
});
test('typed signing refuses a malformed types value with INVALID_INPUT, not a schema dump', async () => {
  const tools = createTools({ webUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3001', rpcUrl: 'http://localhost:8545', privateKey: key, maxTxs: 1 });
  const tool = createToolDefinitions(tools, async () => {}, () => tools.secrets).find((definition) => definition.name === 'sign_typed_data');
  assert.ok(tool);
  for (const types of ['{"X":"uint256"}', '{"X":[{"name":"x"}]}', '{"X":[1]}'])
    await assert.rejects(async () => tool.run({ domain: '{"chainId":84532}', types, primaryType: 'X', message: '{"x":1}' }), (error: Error) => { assert.deepEqual(JSON.parse(error.message), { code: 'INVALID_INPUT' }); return true; });
});
// The client for another endpoint must never fall back to a stored Anthropic profile or send an Anthropic credential there.
const thirdParty = { ANTHROPIC_BASE_URL: 'https://fixture.invalid/inference' };
test('a client for another endpoint needs an explicit credential of that provider', () => {
  for (const env of [thirdParty, { ...thirdParty, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' }])
    assert.throws(() => createClient(env), /ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN/);
});
test('a client for another endpoint refuses an Anthropic credential and never prints the value', () => {
  const secret = 'sk-ant-api03-secretvalue';
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])
    assert.throws(() => createClient({ ...thirdParty, [name]: secret }), (error: Error) => { assert.match(error.message, new RegExp(name)); assert.doesNotMatch(error.message, /secretvalue/); return true; });
});
test('a client for another endpoint uses the given credential at the given base URL', () => {
  const withKey = createClient({ ...thirdParty, ANTHROPIC_API_KEY: 'third-key', ANTHROPIC_AUTH_TOKEN: 'third-token' });
  assert.equal(withKey.baseURL, 'https://fixture.invalid/inference'); assert.equal(withKey.apiKey, 'third-key'); assert.equal(withKey.authToken, null);
  const withToken = createClient({ ...thirdParty, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: 'third-token' });
  assert.equal(withToken.apiKey, null); assert.equal(withToken.authToken, 'third-token');
});
test('the Anthropic API client keeps the SDK credential order and pins its base URL', () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-ok';
  try {
    for (const env of [{}, { ANTHROPIC_BASE_URL: '' }, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }]) {
      const client = createClient(env);
      assert.equal(client.baseURL, 'https://api.anthropic.com');
      assert.equal((client as unknown as { _baseURLIsExplicit: boolean })._baseURLIsExplicit, true);
      assert.equal(client.apiKey, 'sk-ant-api03-ok');
    }
  } finally { if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved; }
});
