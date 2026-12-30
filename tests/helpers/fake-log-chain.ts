import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import type { AgentContext } from "../../examples/agents/src/lib/env.ts";
import { createLogger } from "../../examples/agents/src/lib/log.ts";
import { emptyState, loadState, saveState, type AgentState } from "../../examples/agents/src/lib/state.ts";

/** Where `p2-alpha-1` starts and about where its head is: a chain millions of blocks long. */
export const START_BLOCK = 67_377_024;
export const LONG_HEAD = 70_600_000;
export const GENESIS_SECONDS = 1_700_000_000;
export const SECONDS_PER_BLOCK = 2;
export const timestampOf = (block: number) => GENESIS_SECONDS + block * SECONDS_PER_BLOCK;

export const ME = ("0x" + "aa".repeat(20)) as Hex;
export const OTHER = ("0x" + "bb".repeat(20)) as Hex;
export const THIRD = ("0x" + "cc".repeat(20)) as Hex;
export const MARKETS = ("0x" + "11".repeat(20)) as Hex;
export const RESOLUTION = ("0x" + "22".repeat(20)) as Hex;

export type FakeLog = { block: number; address: Hex; eventName: string; args: Record<string, unknown> };
export type EventRead = { eventName: string; fromBlock: number; toBlock: number; args: Record<string, unknown> | undefined };

const sameValue = (a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * A node that holds a long chain of events and, like the public Base Sepolia endpoint, refuses an
 * `eth_getLogs` that spans more than `maxRange` blocks (error code -32614). Every read is recorded.
 */
export class FakeLogChain {
  head: number;
  maxRange: number;
  nonce = 0;
  /**
   * When set, the wallet's transaction count at a block: the last `[block, count]` at or before it (0 before the first).
   * Without it every block answers with `nonce`.
   */
  nonceHistory: [block: number, count: number][] = [];
  /** How many blocks the node that serves `eth_getLogs` is behind the one that answers `eth_blockNumber`. */
  lag = 0;
  logs: FakeLog[] = [];
  reads: EventRead[] = [];
  /** Names of every other call, in order. */
  calls: string[] = [];
  /** A fault to raise from the next `getContractEvents` instead of answering. */
  failNext: Error | undefined;

  constructor(options: { head?: number; maxRange?: number } = {}) {
    this.head = options.head ?? LONG_HEAD;
    this.maxRange = options.maxRange ?? 200;
  }

  add(block: number, address: Hex, eventName: string, args: Record<string, unknown>) {
    this.logs.push({ block, address, eventName, args });
  }
  widest() {
    return this.reads.reduce((w, r) => Math.max(w, r.toBlock - r.fromBlock + 1), 0);
  }
  lowest() {
    return this.reads.reduce((w, r) => Math.min(w, r.fromBlock), Number.MAX_SAFE_INTEGER);
  }
  callsOf(name: string) {
    return this.calls.filter((c) => c === name).length;
  }

  async getBlockNumber() {
    this.calls.push("getBlockNumber");
    return BigInt(this.head);
  }
  async getTransactionCount(query: { blockNumber?: bigint; blockTag?: string } = {}) {
    this.calls.push("getTransactionCount");
    if (query.blockNumber === undefined || this.nonceHistory.length === 0) return this.nonce;
    const at = Number(query.blockNumber);
    return this.nonceHistory.filter(([block]) => block <= at).at(-1)?.[1] ?? 0;
  }
  async getBlock(query: { blockNumber?: bigint; blockTag?: string } = {}) {
    this.calls.push("getBlock");
    const number = query.blockNumber === undefined ? this.head : Number(query.blockNumber);
    if (number > this.head || number < 0) throw new Error("BLOCK_NOT_FOUND");
    return { number: BigInt(number), timestamp: BigInt(timestampOf(number)) };
  }
  async getContractEvents(query: {
    address: Hex;
    eventName: string;
    args?: Record<string, unknown>;
    fromBlock?: bigint | string;
    toBlock?: bigint | string;
  }) {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    const from = typeof query.fromBlock === "bigint" ? Number(query.fromBlock) : 0;
    const to = typeof query.toBlock === "bigint" ? Number(query.toBlock) : this.head;
    const served = this.head - this.lag;
    this.reads.push({ eventName: query.eventName, fromBlock: from, toBlock: to, args: query.args });
    if (to - from + 1 > this.maxRange) throw rangeError(this.maxRange);
    return this.logs
      .filter(
        (l) =>
          l.eventName === query.eventName &&
          sameValue(l.address, query.address) &&
          l.block >= from &&
          l.block <= to &&
          l.block <= served &&
          Object.entries(query.args ?? {}).every(([name, value]) => sameValue(l.args[name], value)),
      )
      .map((l) => ({ blockNumber: BigInt(l.block), eventName: l.eventName, args: l.args }));
  }
}

/** What viem raises for the public endpoint's refusal of a wide range. */
export function rangeError(max: number) {
  return Object.assign(
    new Error(`RPC Request failed.\n\nStatus: 200\nDetails: eth_getLogs is limited to a ${max} range`),
    { name: "RpcRequestError", code: -32614 },
  );
}

export type FakeAgent = {
  ctx: AgentContext;
  chain: FakeLogChain;
  dir: string;
  lines: Record<string, unknown>[];
  /** Everything a role may send: the names of the wallet and estimate calls it made. */
  sent: string[];
  /** The agent as a restarted process builds it: the state is read back from the directory. */
  restart(): Promise<FakeAgent>;
};

export type FakeAgentOptions = {
  dir?: string;
  range?: number;
  chunks?: number;
  /** `BLINK_LOG_CONFIRMATIONS`; 0 unless a test is about the blocks that are not yet confirmed. */
  confirmations?: number;
  /** Where the state says it was first created; `undefined` leaves the state without a record (an old state file). */
  origin?: number | undefined;
  startBlock?: number;
  parts?: Record<string, unknown>;
  readContract?: (request: { functionName: string; args?: unknown[] }) => unknown;
};

const dirs: string[] = [];
export async function cleanFakeDirs() {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
}

/** An agent context that runs against `chain` in memory; its state is saved to a real directory. */
export async function fakeAgent(chain: FakeLogChain, options: FakeAgentOptions = {}): Promise<FakeAgent> {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "blink-log-scan-")));
  if (!options.dir) dirs.push(dir);
  const data: AgentState = await loadState(dir).catch(() => emptyState());
  if ("origin" in options && options.origin !== undefined && data.chain === undefined)
    data.chain = { origin: options.origin, scans: {} };
  const lines: Record<string, unknown>[] = [];
  const sent: string[] = [];
  const log = createLogger("fake", [], (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
  const publicClient = {
    getBlockNumber: () => chain.getBlockNumber(),
    getBlock: (query?: { blockNumber?: bigint; blockTag?: string }) => chain.getBlock(query),
    getTransactionCount: (query?: { blockNumber?: bigint; blockTag?: string }) => chain.getTransactionCount(query),
    getContractEvents: (query: never) => chain.getContractEvents(query),
    readContract: async (request: { functionName: string; args?: unknown[] }) => {
      chain.calls.push("readContract:" + request.functionName);
      if (options.readContract) return options.readContract(request);
      throw new Error("UNEXPECTED_READ:" + request.functionName);
    },
    estimateContractGas: async (request: { functionName: string }) => {
      chain.calls.push("estimateContractGas:" + request.functionName);
      sent.push(request.functionName);
      return 100_000n;
    },
    waitForTransactionReceipt: async () => ({ status: "success", logs: [], transactionHash: "0x" + "ee".repeat(32) }),
  };
  const walletClient = {
    writeContract: async (request: { functionName: string }) => {
      chain.calls.push("writeContract:" + request.functionName);
      return "0x" + "dd".repeat(32);
    },
  };
  const ctx = {
    name: "fake",
    roles: [],
    account: { address: ME },
    deployment: {
      startBlock: options.startBlock ?? START_BLOCK,
      generation: { markets: MARKETS, resolution: RESOLUTION, jurors: ME, registry: ME },
      // A p2-alpha-1 deployment, whose dispute events these fakes use.
      contracts: { BlinkResolution: { abiHash: "0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e" } },
      shared: { busd: ME, faucet: ME },
      // p2-alpha-1's cap on a fill, so a maker deposits 100 units and a trader trades 10 (6-decimal collateral).
      params: { maxFillShares: 100 },
    },
    publicClient,
    walletClient,
    client: {},
    model: {},
    jurorMinClaim: 1_000_000n,
    jurorStake: 10_000_000n,
    stateDir: dir,
    state: { data, save: () => saveState(dir, data) },
    log,
    ...(options.range === undefined ? {} : { logBlockRange: options.range }),
    ...(options.chunks === undefined ? {} : { logChunksPerTick: options.chunks }),
    logConfirmations: options.confirmations ?? 0,
    ...options.parts,
  } as unknown as AgentContext;
  return {
    ctx,
    chain,
    dir,
    lines,
    sent,
    restart: () => fakeAgent(chain, { ...options, dir }),
  };
}
