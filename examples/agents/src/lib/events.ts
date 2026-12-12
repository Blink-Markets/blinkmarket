// Reading contract events without ever asking for a long range of blocks.
//
// A role answers "did I already do this?" from the chain's events. A node may refuse any
// `eth_getLogs` that spans more than a few hundred blocks (the public Base Sepolia endpoint refuses
// more than 200), and the chain only grows, so a read from the deployment's first block to the head
// stops working for good. Instead each kind of question keeps a cursor in the saved state: the first
// block not read yet, and what was found before it. `scanEvents` reads forward from the cursor in
// chunks of at most `BLINK_LOG_BLOCK_RANGE` blocks and reads at most `BLINK_LOG_CHUNKS_PER_TICK`
// chunks per role tick, so that a long downtime is caught up over several ticks.
//
// A fact that was found is final. The absence of a fact means "not on the chain" only once the
// cursor has reached the head (`complete`): until then, a role must not do what the fact would
// have forbidden (no second creation, deposit or appeal).
//
// A fresh cursor starts at the state's `origin`: the head when the state was first created. The
// events of a wallet cannot predate the first run of that wallet with that state, which is why the
// first run does not have to read the chain's whole history. `initChainState` records the origin
// and refuses a new state for a wallet that has sent transactions before (see its comment).
import type { Abi, Hex, PublicClient } from "viem";
import type { AgentContext } from "./env.ts";
import type { AgentState, EventScan } from "./state.ts";

/** The widest range of blocks of one read. The public Base Sepolia endpoint refuses more than 200. */
export const DEFAULT_LOG_BLOCK_RANGE = 200;
/** The widest `BLINK_LOG_BLOCK_RANGE` accepted. */
export const MAX_LOG_BLOCK_RANGE = 100_000;
/** How many chunks one role tick reads over all of its scans: with the default range, 4,000 blocks; with a range of 10, 200. */
export const DEFAULT_LOG_CHUNKS_PER_TICK = 20;
/** The most `BLINK_LOG_CHUNKS_PER_TICK` accepted. */
export const MAX_LOG_CHUNKS_PER_TICK = 1_000;

/** One kind of question about the chain's events. */
export type ScanSpec = {
  /** Where the cursor and the facts are kept (`state.chain.scans[key]`); one per kind of question. */
  key: string;
  address: Hex;
  abi: Abi;
  eventName: string;
  /** The indexed arguments the node filters by. */
  args?: Record<string, unknown>;
  /** The block a scan that has no cursor yet starts at; the state's origin when absent. Asked once. */
  startAt?: () => Promise<number>;
  /** The fact an event adds (a string of the caller's choosing), or undefined for an event that is not one. */
  fact: (args: Record<string, unknown>) => string | undefined;
};

export type ScanResult = {
  /** Every fact found so far, whether or not the scan is complete. */
  found: ReadonlySet<string>;
  /** True when the cursor has reached the head this call saw: what is not in `found` is not on the chain. */
  complete: boolean;
};

const rangeOf = (ctx: AgentContext) => ctx.logBlockRange ?? DEFAULT_LOG_BLOCK_RANGE;
const chunksOf = (ctx: AgentContext) => ctx.logChunksPerTick ?? DEFAULT_LOG_CHUNKS_PER_TICK;
/** The first block a scan without a cursor reads; a context that was not made by `createContext` starts at the deployment. */
export const chainOrigin = (ctx: AgentContext) => ctx.state.data.chain?.origin ?? Number(ctx.deployment.startBlock);

const budgets = new WeakMap<AgentContext, { left: number }>();

/**
 * Runs one role tick with a budget of `BLINK_LOG_CHUNKS_PER_TICK` chunk reads, shared by every scan
 * the tick makes. A scan made outside a tick has a budget of its own.
 */
export async function withScanBudget<T>(ctx: AgentContext, run: () => Promise<T>): Promise<T> {
  const outer = budgets.get(ctx);
  budgets.set(ctx, { left: chunksOf(ctx) });
  try {
    return await run();
  } finally {
    if (outer) budgets.set(ctx, outer);
    else budgets.delete(ctx);
  }
}

// What a node says when a range or an answer is too big. The public Base Sepolia endpoint:
// code -32614, "eth_getLogs is limited to a 200 range". Code -32005 is not enough: nodes also use it
// for rate limits and quotas ("rate limit exceeded", "daily request count exceeded"), which pass
// through as they are, so every other code needs a message about the size.
const RANGE_MESSAGE =
  /block range|range (?:is )?too (?:large|wide|big)|limited to \d+ (?:blocks?|range)|exceed(?:s|ed)? (?:the )?(?:max(?:imum)? )?(?:block )?range|more than \d+ results|too many (?:logs|results)|(?:log|response) size (?:exceed|limit)/i;
/** Codes that only ever mean a size refusal. */
const RANGE_CODES = [-32614];

/** True when the node refused the read for its size: the range (or the number of logs) is above what it allows. */
function isRangeRefusal(error: unknown): boolean {
  for (let e = error as { code?: unknown; message?: unknown; details?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 8; e = e.cause as typeof e, depth++) {
    if (typeof e.code === "number" && RANGE_CODES.includes(e.code)) return true;
    if (RANGE_MESSAGE.test(String(e.message ?? "")) || RANGE_MESSAGE.test(String(e.details ?? ""))) return true;
  }
  return false;
}

/** A short code for the log, with no URL and no message text: a code-like message, else the HTTP status, else the error's code, else its name. */
function failureCode(error: unknown): string {
  for (let e = error as { message?: unknown; status?: unknown; code?: unknown; name?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 8; e = e.cause as typeof e, depth++) {
    const match = /^[A-Z][A-Z0-9_]{2,63}$/.exec(String(e.message ?? ""));
    if (match) return match[0];
    if (typeof e.status === "number") return `HTTP_${e.status}`;
    if (typeof e.code === "number" || typeof e.code === "string") return String(e.code);
  }
  return typeof (error as { name?: unknown } | undefined)?.name === "string" ? (error as { name: string }).name : "UNKNOWN";
}

/** Cursors that were last written to the disk at this block: a cursor is saved when it moved by a whole chunk, or found something. */
const persisted = new WeakMap<EventScan, number>();
/** The scans of a context that were reported as behind, so that each is said once. */
const reportedBehind = new WeakMap<AgentContext, Set<string>>();

/**
 * Reads the events of `spec` forward from its cursor, at most `BLINK_LOG_BLOCK_RANGE` blocks per
 * call to the node and at most the tick's budget of chunks, and returns what has been found so far
 * and whether the cursor has reached the head. A node that refuses the range raises
 * `LOG_RANGE_REFUSED` (the cursor stays, nothing is skipped); lower `BLINK_LOG_BLOCK_RANGE`. Any other
 * failure of the node is raised as it is.
 */
export async function scanEvents(ctx: AgentContext, spec: ScanSpec): Promise<ScanResult> {
  const chain = (ctx.state.data.chain ??= { origin: chainOrigin(ctx), scans: {} });
  let scan = chain.scans[spec.key];
  if (!scan) {
    scan = { next: spec.startAt ? await spec.startAt() : chain.origin, found: [] };
    chain.scans[spec.key] = scan;
  }
  const range = rangeOf(ctx);
  const budget = budgets.get(ctx) ?? { left: chunksOf(ctx) };
  const found = new Set(scan.found);
  const savedAt = persisted.get(scan) ?? scan.next;
  persisted.set(scan, savedAt);
  const head = Number(await ctx.publicClient.getBlockNumber());
  let learned = false;
  while (scan.next <= head && budget.left > 0) {
    const toBlock = Math.min(scan.next + range - 1, head);
    let logs: readonly { args?: unknown }[];
    budget.left--;
    try {
      logs = (await ctx.publicClient.getContractEvents({
        address: spec.address,
        abi: spec.abi,
        eventName: spec.eventName,
        ...(spec.args ? { args: spec.args } : {}),
        fromBlock: BigInt(scan.next),
        toBlock: BigInt(toBlock),
      } as never)) as unknown as readonly { args?: unknown }[];
    } catch (error) {
      if (!isRangeRefusal(error)) throw error;
      ctx.log("log_range_refused", { scan: spec.key, range });
      throw new Error("LOG_RANGE_REFUSED", { cause: error });
    }
    for (const log of logs) {
      const fact = spec.fact((log.args ?? {}) as Record<string, unknown>);
      if (fact !== undefined && !found.has(fact)) {
        found.add(fact);
        learned = true;
      }
    }
    scan.next = toBlock + 1;
    scan.found = [...found];
  }
  if (learned || scan.next - persisted.get(scan)! >= range) {
    // What a scan holds is read from the chain again after a restart, so a save that fails here
    // costs only some re-reading, and must not stop the role: its own saves report a broken disk.
    try {
      await ctx.state.save();
      persisted.set(scan, scan.next);
    } catch {
      ctx.log("scan_save_failed", { scan: spec.key });
    }
  }
  const complete = scan.next > head;
  const behind = reportedBehind.get(ctx) ?? new Set<string>();
  reportedBehind.set(ctx, behind);
  if (!complete && !behind.has(spec.key)) {
    behind.add(spec.key);
    ctx.log("chain_scan_behind", { scan: spec.key, next: scan.next, head });
  } else if (complete && behind.delete(spec.key)) {
    ctx.log("chain_scan_caught_up", { scan: spec.key, head });
  }
  return { found, complete };
}

/**
 * `scanEvents` for the catch-up scans at the top of a tick, whose only job is to keep the cursor near
 * the head: a failure (a rate limit, a dropped connection, `LOG_RANGE_REFUSED`) is logged once as
 * `scan_failed` with the scan's key and a code, and the tick goes on. The result is then `complete:
 * false` with the facts found so far, so nothing that waits for a complete scan acts on it. Do not
 * use it for a scan whose answer gates an action that cannot be undone: there a failure must stop the tick.
 */
export async function scanBestEffort(ctx: AgentContext, spec: ScanSpec): Promise<ScanResult> {
  try {
    return await scanEvents(ctx, spec);
  } catch (error) {
    ctx.log("scan_failed", { scan: spec.key, code: failureCode(error) });
    return { found: new Set(ctx.state.data.chain?.scans[spec.key]?.found ?? []), complete: false };
  }
}

/**
 * The first block whose timestamp is at least `seconds`, or the head when none is: a block at or
 * before the one that holds anything which happened at that time. About log2 of the chain's length
 * block reads, none of them a log query.
 */
export async function blockAtOrAfter(ctx: AgentContext, seconds: number): Promise<number> {
  let low = Number(ctx.deployment.startBlock);
  let high = Number(await ctx.publicClient.getBlockNumber());
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const block = await ctx.publicClient.getBlock({ blockNumber: BigInt(middle) });
    if (Number(block.timestamp) >= seconds) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * Gives the state its origin, once, and saves it. A new state (no file yet) starts at the head: a
 * wallet's events cannot predate its first run under this state. That fails for an operator who
 * deleted the state directory and kept the key: its earlier creations, deposits and appeals are
 * below the head, and a new state would not look for them. So a new state refuses a wallet that
 * has already sent a transaction (`STATE_NEW_WALLET_USED`), unless the operator names the block
 * to read from (`BLINK_LOG_FROM_BLOCK`; the deployment's start block is always safe, and the
 * catch-up then takes several ticks). A state file from before this record existed has no origin
 * and starts at the deployment's start block, as the reads always did.
 */
export async function initChainState(options: {
  data: AgentState;
  /** True when the state file existed. */
  existed: boolean;
  publicClient: Pick<PublicClient, "getBlockNumber" | "getTransactionCount">;
  address: Hex;
  startBlock: number;
  /** `BLINK_LOG_FROM_BLOCK`. */
  fromBlock?: number | undefined;
  save: () => Promise<void>;
}): Promise<void> {
  const { data, publicClient } = options;
  if (data.chain !== undefined) return;
  let origin: number;
  if (options.fromBlock !== undefined) {
    if (options.fromBlock > Number(await publicClient.getBlockNumber())) throw new Error("LOG_FROM_BLOCK_AHEAD");
    origin = options.fromBlock;
  } else if (options.existed) {
    origin = options.startBlock;
  } else {
    origin = Number(await publicClient.getBlockNumber());
    if ((await publicClient.getTransactionCount({ address: options.address })) > 0) throw new Error("STATE_NEW_WALLET_USED");
  }
  data.chain = { origin, scans: {} };
  await options.save();
}
