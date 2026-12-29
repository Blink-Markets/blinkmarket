import Anthropic from '@anthropic-ai/sdk';
import { betaTool } from '@anthropic-ai/sdk/helpers/beta/json-schema';
import { ToolError } from '@anthropic-ai/sdk/resources/beta/messages';
import { z } from 'zod';
import { appendFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { createTools, DEFAULT_MAX_WAIT_SECONDS, redact } from './tools.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
function limit(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${name}`);
  return value;
}
// Free-form objects arrive as JSON text. Given a field without a type, a model sends text or an empty object instead.
const JsonText = (example: string) => z.string().describe(`A JSON object as text, such as ${example}`);
function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('JSON_OBJECT'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('JSON_OBJECT');
  return value as Record<string, unknown>;
}
const TypedFields = z.record(z.string(), z.array(z.object({ name: z.string(), type: z.string() })));
function parseTypes(text: string) {
  const types = TypedFields.safeParse(parseObject(text));
  if (!types.success) throw new Error('INVALID_INPUT');
  return types.data;
}
export function createToolDefinitions(tools: ReturnType<typeof createTools>, log: (entry: unknown) => Promise<void>, secrets: () => readonly string[]) {
  function define<T>(name: string, description: string, schema: z.ZodType<T>, fn: (input: T) => Promise<unknown>) {
    const inputSchema = z.toJSONSchema(schema) as { type: 'object' };
    return betaTool({ name, description, inputSchema, run: wrap(name, schema, fn) });
  }
  function wrap<T>(name: string, schema: z.ZodType<T>, fn: (input: T) => Promise<unknown>) {
    return async (input: unknown) => {
      await log({ type: 'tool_call', name, input });
      try {
        const parsed = schema.safeParse(input);
        if (!parsed.success) throw new Error('INVALID_INPUT');
        const result = await fn(parsed.data);
        const json = JSON.stringify(result, (_, value: unknown) => typeof value === 'bigint' ? value.toString() : value) ?? 'null';
        await log({ type: 'tool_result', name, result });
        return redact(json, secrets());
      } catch (error) {
        const code = error instanceof Error ? error.message : 'TOOL_ERROR';
        const json = redact(JSON.stringify({ code }), secrets());
        await log({ type: 'tool_result', name, is_error: true, result: JSON.parse(json) });
        throw new ToolError(json);
      }
    };
  }
  const chainInput = z.object({ address: z.string(), signature: z.string(), args: z.array(z.unknown()) });
  return [
    define('fetch_doc', 'Read a documentation path on the supplied web origin.', z.object({ path: z.string() }), tools.fetchDoc),
    define('api_request', 'Call the Blink API. The session key is attached automatically. Operations that need an Idempotency-Key header (such as forecasts) take idempotencyKey: 1-128 printable ASCII characters, POST only.', z.object({ method: z.enum(['GET', 'POST']), path: z.string(), body: JsonText('{"address":"0x…","action":"issue"}').optional(), idempotencyKey: z.string().optional() }), async ({ body, ...request }) => tools.apiRequest({ ...request, ...(body === undefined ? {} : { body: parseObject(body) }) })),
    define('chain_read', 'Read a deployed contract using one human-readable function signature, such as "function balanceOf(address) view returns (uint256)". A struct argument is an array of its fields in order, or an object when the signature names the fields. A reverted call is reported as REVERTED with the error name and its arguments.', chainInput, tools.chainRead),
    define('chain_write', 'Send a transaction to a deployed contract and wait for its receipt, using one human-readable function signature, such as "function approve(address, uint256) returns (bool)". A struct argument is an array of its fields in order, or an object when the signature names the fields. A call that reverts when it is sent is reported as REVERTED with the error name and its arguments. Returns the hash and a status: success, reverted, replaced (another transaction took its place; the hash is the mined one) or unknown (sent, but the receipt is not known: look the hash up, do not send again).', chainInput, tools.chainWrite),
    define('sign_typed_data', 'Sign EIP-712 typed data on chain 84532.', z.object({ domain: JsonText('{"chainId":84532}'), types: JsonText('{"Quote":[{"name":"maker","type":"address"}]}'), primaryType: z.string(), message: JsonText('{"maker":"0x…"}') }), async ({ domain, types, primaryType, message }) => tools.signTypedData({ domain: parseObject(domain), types: parseTypes(types), primaryType, message: parseObject(message) })),
    define('sign_message', 'Sign an outstanding wallet challenge message exactly once using personal sign.', z.object({ message: z.string() }), tools.signMessage),
    define('wait', `Wait without sending anything, with exactly one of seconds (how long, 0 or more) or until (a Unix time in seconds, such as the openAt, closeAt or challengeEnd the API and the contracts give; a time already past returns at once). Waits sent in the same message run one after another, not at the same time, so five waits of 120 seconds take 600. The whole run may wait ${tools.maxWaitSeconds} seconds in total; a wait that does not fit in what is left is refused and nothing is waited. Returns waited (whole seconds), now (the Unix time now) and left (the seconds of waiting left in the run).`, z.object({ seconds: z.number().optional().describe('Seconds to wait, 0 or more'), until: z.number().optional().describe('Unix time in seconds to wait until') }), tools.wait),
  ];
}
// Only the Anthropic API documents these fields, so another Messages endpoint may reject them. One that ignores `thread`
// would lose the conversation: with it the runner sends only the new messages after the first turn.
export function endpointOptions(baseURL: string) {
  if (new URL(baseURL).hostname !== 'api.anthropic.com') return { thread: false as const };
  return { cache_control: { type: 'ephemeral' as const }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const };
}
// The base URL is always explicit, so a stored profile's own `base_url` cannot differ from what `endpointOptions` sees. Another
// host never falls back to a stored Anthropic profile: it gets a credential set for it, and never an Anthropic one.
export function createClient(env: Record<string, string | undefined> = process.env) {
  const baseURL = env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
  if (new URL(baseURL).hostname === 'api.anthropic.com') return new Anthropic({ baseURL });
  const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;
  const set = names.filter((name) => env[name]);
  if (set.length === 0) throw new Error('Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN to a credential of the endpoint in ANTHROPIC_BASE_URL');
  for (const name of set) if (env[name]!.startsWith('sk-ant-')) throw new Error(`${name} is an Anthropic credential; ANTHROPIC_BASE_URL names another endpoint`);
  return env.ANTHROPIC_API_KEY ? new Anthropic({ baseURL, apiKey: env.ANTHROPIC_API_KEY }) : new Anthropic({ baseURL, authToken: env.ANTHROPIC_AUTH_TOKEN! });
}
async function main() {
  const client = createClient();
  const key = required('BLINK_AGENT_KEY') as Hex;
  const maxWaitSeconds = limit('BLINK_LLM_MAX_WAIT_SECONDS', DEFAULT_MAX_WAIT_SECONDS);
  const tools = createTools({ webUrl: required('BLINK_WEB_URL'), apiUrl: required('BLINK_API_URL'), rpcUrl: required('BLINK_RPC_URL'), privateKey: key, maxTxs: limit('BLINK_LLM_MAX_TXS', 50), maxWaitSeconds });
  const llms = await tools.fetchDoc({ path: 'llms.txt' });
  const dir = fileURLToPath(new URL('../../../tmp/llm-agent/', import.meta.url));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replaceAll(':', '-')}.jsonl`);
  const secrets = () => [...tools.secrets, process.env.ANTHROPIC_API_KEY ?? '', process.env.ANTHROPIC_AUTH_TOKEN ?? ''];
  const log = async (entry: unknown) => appendFile(file, redact(JSON.stringify(entry, (_, value: unknown) => typeof value === 'bigint' ? value.toString() : value), secrets()) + '\n', { mode: 0o600 });
  const definitions = createToolDefinitions(tools, log, secrets);
  const runner = client.beta.messages.toolRunner({ model: process.env.BLINK_LLM_MODEL ?? 'claude-opus-5-5', max_tokens: 16000, output_config: { effort: 'high' }, ...endpointOptions(client.baseURL), system: llms, tools: definitions, messages: [{ role: 'user', content: `Explore Blink, choose your own roles and participate. Your wallet address is ${tools.address}.` }] });
  let turns = 0;
  for await (const message of runner) {
    await log({ type: 'assistant', model: message.model, content: message.content, stop_reason: message.stop_reason });
    if (message.stop_reason === 'refusal') throw new Error('MODEL_REFUSAL');
    if (++turns >= limit('BLINK_LLM_MAX_TURNS', 60)) break;
  }
  console.log(`Transcript: ${file}`);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch(() => { console.error('LLM agent failed; inspect the redacted transcript.'); process.exitCode = 1; });
