import { collateralOf, createBlinkClient } from "@blink/client";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Chain,
  type HttpTransport,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Log } from "./log.ts";
import { createLogger } from "./log.ts";
import type { SourceFetcher } from "./fetcher.ts";
import type { Model } from "./model.ts";
import {
  DEFAULT_LOG_BLOCK_RANGE,
  DEFAULT_LOG_CHUNKS_PER_TICK,
  DEFAULT_LOG_CONFIRMATIONS,
  MAX_LOG_BLOCK_RANGE,
  MAX_LOG_CHUNKS_PER_TICK,
  MAX_LOG_CONFIRMATIONS,
  initChainState,
  rolesScan,
} from "./events.ts";
import { jurorMinClaimDefaultOf } from "./sizes.ts";
import { loadStateFile, saveState, type AgentState } from "./state.ts";

export const CHAIN_ID = 84532;
export const ROLE_NAMES = [
  "creator",
  "maker",
  "trader",
  "forecaster",
  "proposer",
  "challenger",
  "juror",
  "keeper",
] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/** The longest the forecaster goes without an analysis when no source changed: 14 days. */
export const DEFAULT_HEARTBEAT_HOURS = 336;
const DEFAULT_JUROR_STAKE = 10;

/** BLINK_JUROR_MIN_CLAIM_BUSD: whole units, at most six fraction digits, above zero. */
const MIN_CLAIM_PATTERN = /^(\d{1,18})(?:\.(\d{1,6}))?$/;
const MIN_CLAIM_SCALE = 1_000_000n;

/**
 * The juror's smallest claim in base units of the deployment's collateral: `whole` units (the text of
 * BLINK_JUROR_MIN_CLAIM_BUSD), or `fallback` (base units; `jurorMinClaimDefaultOf`) when it is unset. `unit` is `collateralOf(deployment).unit`.
 * A fraction the unit cannot show rounds up, so a set minimum never becomes zero.
 */
export function jurorMinClaimOf(whole: string | undefined, unit: bigint, fallback: bigint): bigint {
  if (whole === undefined) return fallback;
  const match = MIN_CLAIM_PATTERN.exec(whole);
  if (!match) throw new Error("INVALID_ENV:BLINK_JUROR_MIN_CLAIM_BUSD");
  const scaled = BigInt(match[1]! + (match[2] ?? "").padEnd(6, "0"));
  return (scaled * unit + MIN_CLAIM_SCALE - 1n) / MIN_CLAIM_SCALE;
}
/** The shortest BLINK_AGENT_TICK_MS accepted. */
export const MIN_TICK_MS = 500;
/** The longest BLINK_AGENT_TICK_MS accepted: one hour. Node's setTimeout fires after 1 ms above 2147483647. */
export const MAX_TICK_MS = 3_600_000;
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];
/** A path segment or a query value shorter than this is not masked alone (`v2`, `1`): it would shred the log. The whole path and query are masked either way. */
const MIN_SECRET_SEGMENT = 8;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const KEY_PATTERN = /^0x[0-9a-fA-F]{64}$/;

/** The values of BLINK_SOURCE_FETCHER: the world file's fixtures, or the real URLs. */
export const SOURCE_FETCHERS = ["fixture", "https"] as const;
export type SourceFetcherName = (typeof SOURCE_FETCHERS)[number];

/** What an agent process is given: its name and roles, its key, two URLs, a world file and a state directory. */
export type AgentEnv = {
  name: string;
  roles: RoleName[];
  apiUrl: string;
  rpcUrl: string;
  /** Never logged. */
  key: Hex;
  worldPath: string;
  stateDir: string;
  /**
   * BLINK_FORECAST_HEARTBEAT_HOURS in seconds: an analysis runs when the last one is older than
   * this, even if no source changed. Always set by `loadAgentEnv`; 14 days when absent.
   */
  heartbeatSeconds?: number;
  /**
   * BLINK_AGENT_TICK_MS: the pause between rounds of ticks. Set by `loadAgentEnv` only when the
   * variable is; `main.ts` keeps the default (`TICK_MS`, 2 seconds). A fleet on a remote testnet sets it higher to stay under API and RPC rate limits.
   */
  tickMs?: number;
  /**
   * BLINK_SOURCE_FETCHER: how a role reads a source page. `fixture` (the default, also for an unset
   * or empty variable) serves only the files the world file lists and never touches the network;
   * `https` reads the real URLs with `httpsFetcher`. Always set by `loadAgentEnv`; `main.ts` treats
   * an absent value as `fixture`.
   */
  sourceFetcher?: SourceFetcherName;
  /**
   * BLINK_JUROR_MIN_CLAIM_BUSD in whole units, as written: the juror claims its streamed rewards once
   * they reach this (or once the stream has ended). Set by `loadAgentEnv` only when the variable is;
   * `createContext` scales it to the deployment's unit, or takes minRoleStake / 100 when it is absent.
   */
  jurorMinClaimBusd?: string;
  /** BLINK_JUROR_STAKE: what a juror stakes, in whole shares (default 10). Not read without a vault. */
  jurorStake?: number;
  /**
   * BLINK_LOG_BLOCK_RANGE: the most blocks one event read asks the node for, a plain integer from 1
   * to 100000. Set by `loadAgentEnv` only when the variable is; `createContext` then uses
   * `DEFAULT_LOG_BLOCK_RANGE` (200, what the public Base Sepolia endpoint allows).
   */
  logBlockRange?: number;
  /**
   * BLINK_LOG_CHUNKS_PER_TICK: the most chunks of that size one role tick reads, a plain integer
   * from 1 to 1000. Set only when the variable is; `createContext` then uses `DEFAULT_LOG_CHUNKS_PER_TICK` (20).
   */
  logChunksPerTick?: number;
  /**
   * BLINK_LOG_CONFIRMATIONS: how many of the newest blocks an event read leaves unread, a plain
   * integer from 0 to 1000. Set only when the variable is; `createContext` then uses
   * `DEFAULT_LOG_CONFIRMATIONS` (3).
   */
  logConfirmations?: number;
  /**
   * BLINK_LOG_FROM_BLOCK: the block the event reads of a state that has none yet start at, a plain
   * integer. Only a state with no origin (a new one, or one written by an earlier version) reads it.
   * Set only when the variable is.
   */
  logFromBlock?: number;
  /** BLINK_TRADE_EDGE_BPS: how far a price must be from the trader's own probability to enter, and to leave (default 500). */
  tradeEdgeBps?: number;
  /** BLINK_TRADE_GAIN_BPS: the gain on its cost at which the trader leaves once the edge is gone (default 2000, a fifth). */
  tradeGainBps?: number;
};

export type BlinkClient = ReturnType<typeof createBlinkClient>;
export type AgentDeployment = Awaited<ReturnType<BlinkClient["getDeployment"]>>["deployment"];

/** The saved state and the way to save it, so a role writes with one call. */
export type StateHandle = { readonly data: AgentState; save(): Promise<void> };

export type AgentContext = {
  name: string;
  roles: RoleName[];
  apiUrl: string;
  /** Anonymous until `onboard` has an API key; `onboard` then replaces it. */
  client: BlinkClient;
  publicClient: PublicClient<HttpTransport, Chain>;
  /** Any viem local account: a private key, or a custody service that signs (a CDP server wallet). */
  walletClient: WalletClient<HttpTransport, Chain, LocalAccount>;
  account: LocalAccount;
  /** The generation the API serves; nothing is read from a file. */
  deployment: AgentDeployment;
  model: Model;
  /** How a role reads a source page. There is no default: whoever builds the context chooses (see fetcher.ts). */
  fetcher: SourceFetcher;
  /** The forecaster's staleness limit, in seconds (see `AgentEnv.heartbeatSeconds`). */
  heartbeatSeconds: number;
  /** The juror's claim threshold, in base units of the deployment's collateral (see `AgentEnv.jurorMinClaimBusd`). */
  jurorMinClaim: bigint;
  /** What a juror stakes, in base units of the collateral (see `AgentEnv.jurorStake`). */
  jurorStake: bigint;
  /** The most blocks one event read asks for (see `AgentEnv.logBlockRange`); `DEFAULT_LOG_BLOCK_RANGE` when absent. */
  logBlockRange?: number;
  /** The most chunks one role tick reads (see `AgentEnv.logChunksPerTick`); `DEFAULT_LOG_CHUNKS_PER_TICK` when absent. */
  logChunksPerTick?: number;
  /** How many of the newest blocks an event read leaves unread (see `AgentEnv.logConfirmations`); `DEFAULT_LOG_CONFIRMATIONS` when absent. */
  logConfirmations?: number;
  /** The trader's limits (see `AgentEnv.tradeEdgeBps` and `tradeGainBps`); 500 and 2000 when absent. */
  tradeEdgeBps?: number;
  tradeGainBps?: number;
  /** Where the state file lives; the forecaster keeps its archived source bytes beside it. */
  stateDir: string;
  state: StateHandle;
  log: Log;
};

/**
 * What in an RPC URL must never reach a log: a provider key can sit in the path, in the query or in
 * the credentials. The whole URL, its normalized form and each part of them are returned; a path
 * segment or a query value is a part only from `MIN_SECRET_SEGMENT` characters on. The origin (scheme and host) is
 * not a secret and is not listed.
 */
export function rpcUrlSecrets(rpcUrl: string): string[] {
  const secrets = new Set<string>([rpcUrl]);
  let url: URL;
  try {
    url = new URL(rpcUrl);
  } catch {
    return [...secrets];
  }
  secrets.add(url.href);
  if (url.username) secrets.add(url.username);
  if (url.password) secrets.add(url.password);
  if (url.pathname !== "/") secrets.add(url.pathname);
  for (const segment of url.pathname.split("/")) if (segment.length >= MIN_SECRET_SEGMENT) secrets.add(segment);
  if (url.search) secrets.add(url.search);
  for (const value of url.searchParams.values()) if (value.length >= MIN_SECRET_SEGMENT) secrets.add(value);
  if (url.hash) secrets.add(url.hash);
  return [...secrets];
}

/**
 * Reads the agent's environment. Rejects with `MISSING_ENV:<name>` for a missing variable,
 * `INVALID_ENV:<name>` for a malformed one (the value is never part of the message; the optional
 * `BLINK_FORECAST_HEARTBEAT_HOURS` must be a finite number of hours above zero, and the optional
 * `BLINK_RPC_ALLOW_REMOTE` is exactly `1` or unset, and the optional `BLINK_AGENT_TICK_MS` is a
 * plain integer from 500 to 3600000, the optional `BLINK_JUROR_STAKE` a plain integer above zero, and the optional `BLINK_JUROR_MIN_CLAIM_BUSD` a plain decimal
 * above zero with at most six fraction digits, and the optional `BLINK_SOURCE_FETCHER` exactly
 * `fixture` (the default) or `https`, and the optional `BLINK_LOG_BLOCK_RANGE` a plain integer from 1
 * to 100000, `BLINK_LOG_CHUNKS_PER_TICK` one from 1 to 1000, `BLINK_LOG_CONFIRMATIONS` one from 0 to
 * 1000 and `BLINK_LOG_FROM_BLOCK` a plain
 * integer of at most 15 digits), and `WRONG_CHAIN` unless the node's
 * `eth_chainId` is 84532.
 *
 * Transactions are signed in this process, so the key never leaves it: the RPC node receives only
 * signed transactions and read calls. A node on this machine (loopback) is the default. A remote
 * node is an explicit opt-in, `BLINK_RPC_ALLOW_REMOTE=1`, and then only over `https:` (otherwise
 * `RPC_NOT_LOOPBACK`, or `RPC_NOT_HTTPS` for a remote `http:` URL). The RPC URL may carry a provider
 * key, so no error here names it. `options.fetchFn` replaces the `fetch` of the chain probe (tests).
 */
export async function loadAgentEnv(
  env: Record<string, string | undefined>,
  options: { fetchFn?: typeof fetch } = {},
): Promise<AgentEnv> {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`MISSING_ENV:${name}`);
    return value;
  };
  const name = need("BLINK_AGENT_NAME");
  const rolesRaw = need("BLINK_AGENT_ROLES");
  const apiUrl = need("BLINK_API_URL");
  const rpcUrl = need("BLINK_RPC_URL");
  const key = need("BLINK_AGENT_KEY");
  const worldPath = need("BLINK_WORLD");
  const stateDir = need("BLINK_AGENT_STATE_DIR");
  if (!NAME_PATTERN.test(name)) throw new Error("INVALID_ENV:BLINK_AGENT_NAME");
  const roles = rolesRaw.split(",").map((r) => r.trim());
  if (roles.some((r) => !ROLE_NAMES.includes(r as RoleName)))
    throw new Error("INVALID_ENV:BLINK_AGENT_ROLES");
  if (!KEY_PATTERN.test(key)) throw new Error("INVALID_ENV:BLINK_AGENT_KEY");
  const heartbeatRaw = env["BLINK_FORECAST_HEARTBEAT_HOURS"]?.trim();
  let heartbeatHours = DEFAULT_HEARTBEAT_HOURS;
  if (heartbeatRaw) {
    // Plain decimal digits only: no sign, exponent, hex or "Infinity", and the value must be above zero.
    heartbeatHours = /^(\d+\.?\d*|\.\d+)$/.test(heartbeatRaw) ? Number(heartbeatRaw) : Number.NaN;
    if (!Number.isFinite(heartbeatHours) || heartbeatHours <= 0)
      throw new Error("INVALID_ENV:BLINK_FORECAST_HEARTBEAT_HOURS");
  }
  const tickRaw = env["BLINK_AGENT_TICK_MS"]?.trim();
  let tickMs: number | undefined;
  if (tickRaw) {
    // Plain decimal digits only: no sign, fraction, exponent or hex.
    tickMs = /^\d{1,15}$/.test(tickRaw) ? Number(tickRaw) : Number.NaN;
    if (!Number.isSafeInteger(tickMs) || tickMs < MIN_TICK_MS || tickMs > MAX_TICK_MS) throw new Error("INVALID_ENV:BLINK_AGENT_TICK_MS");
  }
  const logBlockRange = plainInteger(env, "BLINK_LOG_BLOCK_RANGE", 1, MAX_LOG_BLOCK_RANGE);
  const logChunksPerTick = plainInteger(env, "BLINK_LOG_CHUNKS_PER_TICK", 1, MAX_LOG_CHUNKS_PER_TICK);
  const logConfirmations = plainInteger(env, "BLINK_LOG_CONFIRMATIONS", 0, MAX_LOG_CONFIRMATIONS);
  const logFromBlock = plainInteger(env, "BLINK_LOG_FROM_BLOCK", 0, Number.MAX_SAFE_INTEGER);
  const tradeEdgeBps = plainInteger(env, "BLINK_TRADE_EDGE_BPS", 1, 9999);
  const tradeGainBps = plainInteger(env, "BLINK_TRADE_GAIN_BPS", 1, 1_000_000);
  const jurorStake = plainInteger(env, "BLINK_JUROR_STAKE", 1, Number.MAX_SAFE_INTEGER);
  const minClaimRaw = env["BLINK_JUROR_MIN_CLAIM_BUSD"]?.trim();
  let jurorMinClaimBusd: string | undefined;
  if (minClaimRaw) {
    // Plain decimal digits only, at most six of them after the point: no sign, exponent or hex, and above zero.
    // It stays in whole units here; `createContext` scales it once the deployment's unit is known.
    if (jurorMinClaimOf(minClaimRaw, MIN_CLAIM_SCALE, 0n) <= 0n) throw new Error("INVALID_ENV:BLINK_JUROR_MIN_CLAIM_BUSD");
    jurorMinClaimBusd = minClaimRaw;
  }
  const sourceFetcherRaw = env["BLINK_SOURCE_FETCHER"]?.trim();
  // Exactly `fixture` or `https`: any other spelling is refused, so a typo cannot silently pick the other one.
  if (sourceFetcherRaw && !(SOURCE_FETCHERS as readonly string[]).includes(sourceFetcherRaw))
    throw new Error("INVALID_ENV:BLINK_SOURCE_FETCHER");
  const sourceFetcher: SourceFetcherName = sourceFetcherRaw === "https" ? "https" : "fixture";
  const allowRemoteRaw = env["BLINK_RPC_ALLOW_REMOTE"]?.trim();
  if (allowRemoteRaw && allowRemoteRaw !== "1") throw new Error("INVALID_ENV:BLINK_RPC_ALLOW_REMOTE");
  let rpc: URL;
  try {
    rpc = new URL(rpcUrl);
    createBlinkClient(apiUrl);
  } catch {
    throw new Error("INVALID_ENV:BLINK_RPC_URL or BLINK_API_URL");
  }
  if (!LOOPBACK.includes(rpc.hostname)) {
    if (allowRemoteRaw !== "1") throw new Error("RPC_NOT_LOOPBACK");
    if (rpc.protocol !== "https:") throw new Error("RPC_NOT_HTTPS");
  }
  let chainId: number;
  try {
    chainId = await createPublicClient({
      transport: http(rpcUrl, { retryCount: 0, ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}) }),
    }).getChainId();
  } catch {
    throw new Error("RPC_UNREACHABLE");
  }
  if (chainId !== CHAIN_ID) throw new Error("WRONG_CHAIN");
  return {
    name,
    roles: roles as RoleName[],
    apiUrl,
    rpcUrl,
    key: key as Hex,
    worldPath,
    stateDir,
    heartbeatSeconds: heartbeatHours * 3600,
    sourceFetcher,
    ...(tickMs === undefined ? {} : { tickMs }),
    ...(jurorMinClaimBusd === undefined ? {} : { jurorMinClaimBusd }),
    ...(jurorStake === undefined ? {} : { jurorStake }),
    ...(logBlockRange === undefined ? {} : { logBlockRange }),
    ...(logChunksPerTick === undefined ? {} : { logChunksPerTick }),
    ...(logConfirmations === undefined ? {} : { logConfirmations }),
    ...(logFromBlock === undefined ? {} : { logFromBlock }),
    ...(tradeEdgeBps === undefined ? {} : { tradeEdgeBps }),
    ...(tradeGainBps === undefined ? {} : { tradeGainBps }),
  };
}

/** An optional variable that is a plain integer from `min` to `max` (digits only: no sign, fraction, exponent or hex); empty counts as unset. */
function plainInteger(env: Record<string, string | undefined>, name: string, min: number, max: number): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = /^\d{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`INVALID_ENV:${name}`);
  return value;
}

/**
 * The chain clients, the saved state and the generation the API serves. The API client is
 * anonymous until `onboard`. The process may only hold this key against chain 84532. It signs
 * locally; the RPC node (loopback by default, see `loadAgentEnv`) sees only signed transactions
 * and reads.
 */
export async function createContext(
  env: AgentEnv,
  options: {
    model: Model;
    fetcher: SourceFetcher;
    heartbeatSeconds?: number;
    /** Base units of the deployment's collateral; overrides BLINK_JUROR_MIN_CLAIM_BUSD. */
    jurorMinClaim?: bigint;
    logBlockRange?: number;
    logChunksPerTick?: number;
    logConfirmations?: number;
    log?: Log;
    pollingIntervalMs?: number;
  },
): Promise<AgentContext> {
  const log = options.log ?? createLogger(env.name, [env.key]);
  log.redact(env.key);
  // The RPC URL may carry a provider key (in the path or the query): masked like the wallet key.
  for (const secret of rpcUrlSecrets(env.rpcUrl)) log.redact(secret);
  const chain = defineChain({
    id: CHAIN_ID,
    name: "Blink local",
    nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
  });
  const account = privateKeyToAccount(env.key);
  const client = createBlinkClient(env.apiUrl);
  const { deployment } = await client.getDeployment();
  if (deployment.chainId !== CHAIN_ID) throw new Error("DEPLOYMENT_CHAIN_MISMATCH");
  const { state: data, existed } = await loadStateFile(env.stateDir);
  const publicClient = createPublicClient({
    chain,
    transport: http(env.rpcUrl, { retryCount: 0 }),
    pollingInterval: options.pollingIntervalMs ?? 1000,
    cacheTime: 0,
  });
  // The block the event reads of this state start at (see lib/events.ts), recorded before anything is sent.
  await initChainState({
    data,
    existed,
    publicClient,
    address: account.address,
    startBlock: Number(deployment.startBlock),
    fromBlock: env.logFromBlock,
    scansEvents: rolesScan(env.roles),
    save: () => saveState(env.stateDir, data),
  });
  return {
    name: env.name,
    roles: env.roles,
    apiUrl: env.apiUrl,
    client,
    publicClient,
    walletClient: createWalletClient({
      account,
      chain,
      transport: http(env.rpcUrl, { retryCount: 0 }),
    }),
    account,
    deployment,
    model: options.model,
    fetcher: options.fetcher,
    heartbeatSeconds: options.heartbeatSeconds ?? env.heartbeatSeconds ?? DEFAULT_HEARTBEAT_HOURS * 3600,
    jurorMinClaim: options.jurorMinClaim ?? jurorMinClaimOf(env.jurorMinClaimBusd, collateralOf(deployment).unit, jurorMinClaimDefaultOf(deployment.params)),
    jurorStake: BigInt(env.jurorStake ?? DEFAULT_JUROR_STAKE) * collateralOf(deployment).unit,
    logBlockRange: options.logBlockRange ?? env.logBlockRange ?? DEFAULT_LOG_BLOCK_RANGE,
    logChunksPerTick: options.logChunksPerTick ?? env.logChunksPerTick ?? DEFAULT_LOG_CHUNKS_PER_TICK,
    logConfirmations: options.logConfirmations ?? env.logConfirmations ?? DEFAULT_LOG_CONFIRMATIONS,
    ...(env.tradeEdgeBps === undefined ? {} : { tradeEdgeBps: env.tradeEdgeBps }),
    ...(env.tradeGainBps === undefined ? {} : { tradeGainBps: env.tradeGainBps }),
    stateDir: env.stateDir,
    state: { data, save: () => saveState(env.stateDir, data) },
    log,
  };
}
