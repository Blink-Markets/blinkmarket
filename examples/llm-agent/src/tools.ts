import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http, parseAbiItem, type Abi, type AbiParameter, type Address, type Hex, type TypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { agentAbi, checkWalletChallenge } from '@blink/client';

const CHAIN = 84532;
const MAX_DOC = 200_000;
export const DEFAULT_MAX_WAIT_SECONDS = 21_600;
const WAIT_STEP_MS = 60_000;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
type ChainInput = { address: string; signature: string; args: unknown[] };
type TypedInput = { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };
type WaitInput = { seconds?: number | undefined; until?: number | undefined };
type Options = { webUrl: string; apiUrl: string; rpcUrl: string; privateKey: Hex; maxTxs: number; maxWaitSeconds?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; fetch?: typeof fetch; chainId?: () => Promise<number>; write?: () => Promise<string>; receipt?: (hash: Hex) => Promise<{ status: string; transactionHash?: Hex }> };
const ERRORS = [...new Map(Object.values(agentAbi).flatMap((items) => (items as Abi).filter((item) => item.type === 'error')).map((item) => [JSON.stringify(item), item])).values()];
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
// viem reads a struct argument given as an object by the names of its fields; with no names it fails inside the encoder (`reading 'length'`).
function checkStruct(parameter: AbiParameter, value: unknown, position: number): void {
  if (!parameter.type.startsWith('tuple') || !('components' in parameter) || !parameter.components) return;
  const parts = parameter.type.endsWith(']') ? (Array.isArray(value) ? value : []) : [value];
  const components = parameter.components;
  for (const part of parts) {
    if (isPlainObject(part) && components.some((component) => !component.name)) throw new Error(`STRUCT_ARG: argument ${position} is a struct whose fields have no names in the signature. Pass it as an array of its fields in order, or name the fields in the signature to pass an object`);
    components.forEach((component, index) => checkStruct(component, Array.isArray(part) ? part[index] : isPlainObject(part) && component.name ? part[component.name] : undefined, position));
  }
}
const shown = (value: unknown): string => typeof value === 'bigint' ? value.toString() : typeof value === 'string' || typeof value === 'object' ? JSON.stringify(value, (_, inner: unknown) => typeof inner === 'bigint' ? inner.toString() : inner) : String(value);
// A reverted call becomes one short line: the error and its arguments, or the selector of an error that the ABI does not know. Any other error keeps its message.
function explain(error: unknown): never {
  const reverted = error instanceof BaseError ? error.walk((cause) => cause instanceof ContractFunctionRevertedError) : undefined;
  if (reverted instanceof ContractFunctionRevertedError) {
    if (reverted.data) return fail(`REVERTED: ${reverted.data.errorName}(${(reverted.data.args ?? []).map(shown).join(', ')})`);
    if (reverted.signature) return fail(`REVERTED: ${reverted.signature} (an error that is not in the agent ABI)`);
  }
  throw error;
}
const fail = (message: string): never => { throw new Error(message); };
export function redact(text: string, secrets: readonly string[]): string {
  return secrets.filter(Boolean).reduce((s, secret) => s.replaceAll(secret, '[REDACTED]'), text);
}
export function createTools(options: Options) {
  const fetcher = options.fetch ?? fetch;
  const account = privateKeyToAccount(options.privateKey);
  const publicClient = createPublicClient({ transport: http(options.rpcUrl) });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(options.rpcUrl) });
  let apiKey = '';
  let txs = 0;
  let lastWrite: Promise<unknown> = Promise.resolve();
  let lastWait: Promise<unknown> = Promise.resolve();
  let waitedMs = 0;
  const maxWaitSeconds = options.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS;
  const maxWaitMs = maxWaitSeconds * 1000;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const challenges = new Set<string>();
  const secrets: string[] = [options.privateKey];
  // viem puts `URL: <rpcUrl>` in HTTP errors. A provider key rides in the path, the query or the credentials; a plain origin is public.
  const rpc = new URL(options.rpcUrl);
  if (rpc.pathname !== '/' || rpc.search || rpc.username || rpc.password) secrets.push(options.rpcUrl, rpc.href, `${rpc.pathname}${rpc.search}`, rpc.username, rpc.password);
  async function fetchDoc({ path }: { path: string }) {
    const base = new URL(options.webUrl);
    // A relative path resolves under the site's base path (GitHub Pages); a root-absolute llms.txt link keeps its own.
    const url = new URL(path, base.pathname.endsWith('/') ? base : new URL(`${base.pathname}/`, base));
    if (url.origin !== base.origin || url.username || url.password) throw new Error('ORIGIN');
    const response = await fetcher(url, { redirect: 'error' });
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (length < MAX_DOC) {
        const next = await reader.read();
        if (next.done) break;
        const chunk = next.value.subarray(0, MAX_DOC - length);
        chunks.push(chunk); length += chunk.length;
      }
    } finally { await reader.cancel(); }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder().decode(bytes);
  }
  async function apiRequest({ method, path, body, idempotencyKey }: { method: 'GET' | 'POST'; path: string; body?: unknown; idempotencyKey?: string | undefined }) {
    const base = new URL(options.apiUrl);
    const url = new URL(path, base);
    if (url.origin !== base.origin || !url.pathname.startsWith('/v1/') || url.pathname.includes('%') || url.username || url.password) throw new Error('API_PATH');
    // The API's IdempotencyHeaders rule (packages/schemas/src/http.ts): 1-128 printable ASCII characters.
    if (idempotencyKey !== undefined && (method !== 'POST' || !IDEMPOTENCY_KEY.test(idempotencyKey))) throw new Error('IDEMPOTENCY_KEY');
    const headers: Record<string, string> = {};
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetcher(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error' });
    const text = await response.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = text; }
    if (response.ok && method === 'POST' && typeof data === 'object' && data !== null) {
      if (url.pathname === '/v1/auth/wallet-verifications' && 'apiKey' in data && typeof data.apiKey === 'string') apiKey = data.apiKey;
      if (url.pathname === '/v1/auth/wallet-challenges' && typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).every((key) => ['address', 'action', 'keyId'].includes(key)) && 'address' in body && typeof body.address === 'string' && body.address.toLowerCase() === account.address.toLowerCase() && 'action' in body && (body.action === 'issue' || body.action === 'revoke') && (!('keyId' in body) || typeof body.keyId === 'string')) {
        const challenge = checkWalletChallenge(data, { origin: base.origin, address: body.address, action: body.action, ...('keyId' in body ? { keyId: body.keyId as string } : {}), now: new Date() });
        challenges.add(challenge.message);
      }
    }
    function mask(value: unknown): void {
      if (typeof value !== 'object' || value === null) return;
      for (const [key, child] of Object.entries(value)) {
        if (key === 'apiKey' && typeof child === 'string') {
          secrets.push(child);
          (value as Record<string, unknown>)[key] = '[REDACTED]';
        } else mask(child);
      }
    }
    mask(data);
    return { status: response.status, data, retryAfter: response.headers.get('retry-after') };
  }
  async function guard(address: string) {
    if ((await (options.chainId ?? (() => publicClient.getChainId()))()) !== CHAIN) throw new Error('WRONG_CHAIN');
    const result = await apiRequest({ method: 'GET', path: '/v1/deployment' });
    if (result.status !== 200 || typeof result.data !== 'object' || result.data === null || !('deployment' in result.data)) throw new Error('DEPLOYMENT');
    const deployment = result.data.deployment;
    if (typeof deployment !== 'object' || deployment === null || !('chainId' in deployment) || deployment.chainId !== CHAIN) throw new Error('WRONG_CHAIN');
    const record = deployment as Record<string, unknown>;
    const sections = ['shared', 'generation'] as const;
    const addresses = sections.flatMap((section) => section in record && typeof record[section] === 'object' && record[section] !== null ? Object.values(record[section]) : []);
    if (!addresses.some((a) => typeof a === 'string' && a.toLowerCase() === address.toLowerCase())) throw new Error('ADDRESS');
  }
  // The call's own function, plus the custom errors of the agent ABI, so that a revert shows its name and not only its selector.
  function abi(input: ChainInput) {
    const item = parseAbiItem(input.signature);
    if (item.type !== 'function') throw new Error('ABI');
    item.inputs.forEach((parameter, index) => checkStruct(parameter, input.args[index], index + 1));
    return { item, abi: [item, ...ERRORS] as Abi };
  }
  async function chainRead(input: ChainInput) {
    await guard(input.address);
    const { item, abi: callAbi } = abi(input);
    return publicClient.readContract({ address: input.address as Address, abi: callAbi, functionName: item.name, args: input.args }).catch(explain);
  }
  // One at a time, each after the last receipt: a model calls tools in parallel, and two sends would take the same nonce.
  function chainWrite(input: ChainInput) {
    const write = lastWrite.then(() => writeOnce(input));
    lastWrite = write.catch(() => undefined);
    return write;
  }
  async function writeOnce(input: ChainInput) {
    await guard(input.address);
    const { item, abi: callAbi } = abi(input);
    if (txs >= options.maxTxs) throw new Error('TX_LIMIT');
    txs++;
    const hash = (options.write ? await options.write() : await wallet.writeContract({ address: input.address as Address, abi: callAbi, functionName: item.name, args: input.args }).catch(explain)) as Hex;
    // After the send, a failed wait is not a failed transaction: report `unknown` so the model looks the hash up and does not send again.
    const receipt = await (options.receipt ?? ((sent: Hex) => publicClient.waitForTransactionReceipt({ hash: sent })))(hash).catch(() => undefined);
    if (!receipt) return { hash, status: 'unknown' };
    // viem resolves with the receipt of a replacement (speed-up, cancel) when the sent hash was replaced.
    if (receipt.transactionHash && receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) return { hash: receipt.transactionHash, status: 'replaced' };
    return { hash, status: receipt.status };
  }
  const secondsLeft = () => Math.max(0, Math.floor((maxWaitMs - waitedMs) / 1000));
  // Exactly one of `seconds` and `until` (Unix time in seconds). Waits run one after another, so five of 120 s take 600 s.
  async function wait(input: WaitInput) {
    const { seconds, until } = input;
    if ((seconds === undefined) === (until === undefined)) throw new Error('INVALID_INPUT');
    if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)) throw new Error('INVALID_INPUT');
    if (until !== undefined && (typeof until !== 'number' || !Number.isSafeInteger(until))) throw new Error('INVALID_INPUT');
    const run = lastWait.then(() => waitOnce(seconds === undefined ? until! * 1000 : undefined, seconds));
    lastWait = run.catch(() => undefined);
    return run;
  }
  async function waitOnce(untilMs: number | undefined, seconds: number | undefined) {
    const start = now();
    // `until` is measured now, when its turn has come; a time already past waits for nothing.
    const target = untilMs ?? start + seconds! * 1000;
    const wanted = Math.max(0, target - start);
    if (wanted > maxWaitMs - waitedMs) throw new Error(`WAIT_LIMIT: ${secondsLeft()} seconds left`);
    try {
      // Steps against the clock: a host that was suspended does not stretch the wait, and `setTimeout` never gets a delay it cannot hold.
      for (let remaining = target - now(); remaining > 0; remaining = target - now()) await sleep(Math.min(remaining, WAIT_STEP_MS));
    } finally { waitedMs += Math.max(0, now() - start); }
    const end = now();
    return { waited: Math.round((end - start) / 1000), now: Math.floor(end / 1000), left: secondsLeft() };
  }
  async function signTypedData(input: TypedInput) {
    if (typeof input.domain.chainId !== 'number' || input.domain.chainId !== CHAIN) throw new Error('WRONG_CHAIN');
    if ('EIP712Domain' in input.types) throw new Error('DOMAIN_TYPE');
    return account.signTypedData({ domain: input.domain, types: input.types as unknown as TypedData, primaryType: input.primaryType, message: input.message });
  }
  return { fetchDoc, apiRequest, chainRead, chainWrite, wait, maxWaitSeconds, signTypedData, signMessage: async ({ message }: { message: string }) => { if (!challenges.delete(message)) throw new Error('CHALLENGE'); return account.signMessage({ message }); }, secrets, address: account.address };
}
