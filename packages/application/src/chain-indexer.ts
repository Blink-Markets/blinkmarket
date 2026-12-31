import {
  advanceProtocolProjection,
  ChainProjectionError,
  compareEvents,
  emptyProtocolProjection,
  foldProtocolEvents,
  foldProtocolEventsInto,
  mapInParallel,
  projectionChanges,
  type ProtocolProjection,
  type ProtocolEvent,
} from "@blink/domain";
import type { FoldParams } from "@blink/schemas";
import { CHAIN_READS_AT_ONCE } from "@blink/ports";
import type {
  ChainBlock,
  ChainGateReason,
  ChainIndexStore,
  ChainLease,
  ChainLogReader,
  IndexCursor,
  ProjectionChanges,
} from "@blink/ports";

export interface ChainIndexHealth {
  deploymentId: string;
  blockNumber: string;
  headNumber: string;
  lagBlocks: string;
  syncedAt: string | null;
  ageMs: number | null;
  gateReason: string | null;
  ready: boolean;
}

export interface ChainSyncResult {
  advancedTo: bigint | null;
  reorgedTo: bigint | null;
  gateReason: string | null;
}

// Both timestamp lag and stopped-index age have a 30-second budget.
const MAX_LAG_SECONDS = 30n;
const MAX_AGE_MS = 30_000;

export function chainIndexHealth(
  deploymentId: string,
  cursor: IndexCursor | null,
  now: Date,
): ChainIndexHealth {
  if (!cursor)
    return {
      deploymentId,
      blockNumber: "0",
      headNumber: "0",
      lagBlocks: "0",
      syncedAt: null,
      ageMs: null,
      gateReason: null,
      ready: false,
    };
  const lag = cursor.headNumber - cursor.blockNumber;
  const ageMs = Math.max(0, now.getTime() - cursor.syncedAt.getTime());
  return {
    deploymentId,
    blockNumber: cursor.blockNumber.toString(),
    headNumber: cursor.headNumber.toString(),
    lagBlocks: lag.toString(),
    syncedAt: cursor.syncedAt.toISOString(),
    ageMs,
    gateReason: cursor.gateReason,
    ready:
      (cursor.headTimestamp ?? cursor.blockTimestamp) - cursor.blockTimestamp <=
        MAX_LAG_SECONDS &&
      ageMs <= MAX_AGE_MS &&
      !cursor.gateReason,
  };
}

export function assertBaseSepolia(chainId: number) {
  if (chainId === 8453) throw new Error("MAINNET_REFUSED");
  if (chainId !== 84532) throw new Error("CHAIN_ID_MISMATCH");
}

const sameHash = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const eventKey = (e: ProtocolEvent) =>
  `${e.blockHash}:${e.txHash}:${e.logIndex}`.toLowerCase();

/** The generation Params and the collateral unit of the deployment the fold serves. */
type FoldRules = { params: FoldParams; unit: bigint };

// A contradiction between events and projection is a gate condition, not a crash.
function tryFold(
  events: readonly ProtocolEvent[],
  { params, unit }: FoldRules,
): ProtocolProjection | null {
  try {
    return foldProtocolEvents(events, params, unit);
  } catch (error) {
    if (error instanceof ChainProjectionError) return null;
    throw error;
  }
}
/** Changes `base` itself; after an event it refuses, `base` is as before. */
function tryAdvance(
  base: ProtocolProjection,
  events: readonly ProtocolEvent[],
  { params, unit }: FoldRules,
) {
  try {
    return advanceProtocolProjection(base, events, params, unit);
  } catch (error) {
    if (error instanceof ChainProjectionError) return null;
    throw error;
  }
}

export function createChainIndexer(deps: {
  store: ChainIndexStore;
  reader: ChainLogReader;
  deploymentId: string;
  marketAddress: string;
  deploymentBlock: bigint;
  workerId: string;
  rangeSize?: number;
  leaseMs?: number;
  /** How long the projection in memory is used before the stored rows and the journal are read and compared again. */
  auditMs?: number;
}) {
  const { store, reader, deploymentId, marketAddress, workerId } = deps;
  const rangeSize = BigInt(deps.rangeSize ?? 500);
  const leaseMs = deps.leaseMs ?? 30_000;
  const auditMs = deps.auditMs ?? 3_600_000;
  if (rangeSize < 1n) throw new Error("INVALID_CHAIN_INDEXER_RANGE_SIZE");
  // The cursor starts at the block before the deployment block, so that block must exist.
  if (deps.deploymentBlock < 1n)
    throw new Error("INVALID_CHAIN_INDEXER_DEPLOYMENT_BLOCK");
  const baselineNumber = deps.deploymentBlock - 1n;
  let chainVerified = false;
  let rules: FoldRules;
  // The blocks one call reads at most. A provider may refuse a range with many logs, or not answer in time, and would do
  // so every time: a range that fails is halved for the next call, and one that is stored doubles it again. After a
  // single block fails, the full size is next: a provider may answer contract reads only for a range that ends near the head.
  let window = rangeSize;
  let reading = 0n;
  // The projection at the cursor this process stored last. Every write of a projection moves the cursor's version, so
  // another version or block means that another process wrote, and the rows are read again.
  let memory: {
    version: bigint;
    blockHash: string;
    projection: ProtocolProjection;
    auditedAt: number;
  } | null = null;
  // Folds the journal in parts: the events of a long history do not fit in memory at once.
  const refold = async (
    through: bigint,
    events: readonly ProtocolEvent[] = [],
  ): Promise<ProtocolProjection | null> => {
    const { params, unit } = rules;
    const projection = emptyProtocolProjection();
    try {
      for await (const part of store.canonicalEvents(deploymentId, through))
        foldProtocolEventsInto(projection, part, params, unit);
      foldProtocolEventsInto(projection, events, params, unit);
      return projection;
    } catch (error) {
      if (error instanceof ChainProjectionError) return null;
      throw error;
    }
  };

  const result = (
    gateReason: string | null,
    progress: Partial<ChainSyncResult> = {},
  ): ChainSyncResult => ({
    advancedTo: null,
    reorgedTo: null,
    gateReason,
    ...progress,
  });
  const finalizedOf = (cursor: IndexCursor, fresh: bigint | null) =>
    cursor.finalizedNumber === null ||
    (fresh !== null && fresh > cursor.finalizedNumber)
      ? fresh
      : cursor.finalizedNumber;

  async function reorg(
    lease: ChainLease,
    cursor: IndexCursor,
    head: bigint,
    freshFinalized: bigint | null,
  ): Promise<ChainSyncResult> {
    memory = null;
    // Close the gate before anything else; it stays closed until a sync reaches the head.
    const version = await store.setGate(
      lease,
      cursor.version,
      "REORG_IN_PROGRESS",
    );
    const finalized = finalizedOf(cursor, freshFinalized);
    const stop = async (reason: ChainGateReason) => {
      await store.setGate(lease, version, reason);
      return result(reason);
    };
    let ancestor: ChainBlock | null = null;
    let finalizedMismatch = false;
    for (let probe = cursor.blockNumber; ;) {
      const stored = await store.canonicalBlockAtOrBelow(deploymentId, probe);
      if (!stored) break;
      const live = await reader.block(stored.number);
      if (live && sameHash(live.hash, stored.hash)) ancestor ??= stored;
      else if (
        live &&
        finalized !== null &&
        stored.number <= finalized
      )
        finalizedMismatch = true;
      if (stored.number === 0n) break;
      probe = stored.number - 1n;
    }
    // Finalized history conflicts only when a stored finalized header proves it changed.
    if (finalizedMismatch)
      return stop("FINALIZED_CONFLICT");
    if (!ancestor) return stop("PROJECTION_MISMATCH");
    const projection = await refold(ancestor.number);
    if (!projection) return stop("PROJECTION_MISMATCH");
    await store.commitReorg(lease, {
      expectedVersion: version,
      ancestor,
      projection,
      headNumber: head,
      finalizedNumber: finalized,
    });
    return result("REORG_IN_PROGRESS", { reorgedTo: ancestor.number });
  }

  const indexer = {
    async syncRange(signal?: AbortSignal): Promise<ChainSyncResult> {
      const checkpoint = () => {
        if (signal?.aborted)
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error("CHAIN_SYNC_ABORTED");
      };
      checkpoint();
      if (!chainVerified) {
        assertBaseSepolia(await reader.chainId());
        rules = await store.protocolRules(deploymentId);
        chainVerified = true;
      }
      if (!(await store.loadCursor(deploymentId))) {
        const first = await reader.head();
        const baseline =
          first.number >= baselineNumber
            ? await reader.block(baselineNumber)
            : null;
        if (!baseline) return result(null);
        await store.initializeCursor({
          deploymentId,
          baseline,
          headNumber: first.number,
          headTimestamp: first.timestamp,
          finalizedNumber: await reader.finalized(),
        });
      }
      const lease = await store.claimLease(deploymentId, workerId, leaseMs);
      // Read after the claim: the version to fence on is the one the lease holder sees.
      const cursor = (await store.loadCursor(deploymentId))!;
      if (!lease || cursor.gateReason === "FINALIZED_CONFLICT")
        return result(cursor.gateReason);
      checkpoint();

      const headObservedAt = await store.now();
      const head = await reader.head();
      const finalized = finalizedOf(cursor, await reader.finalized());
      // A provider behind our cursor is lagging, not reorganized: change nothing.
      if (head.number < cursor.blockNumber) return result(cursor.gateReason);
      const live = await reader.block(cursor.blockNumber);
      if (!live || !sameHash(live.hash, cursor.blockHash))
        return reorg(lease, cursor, head.number, finalized);

      const to =
        head.number < cursor.blockNumber + window
          ? head.number
          : cursor.blockNumber + window;
      const atHead = to === head.number;
      // The reorg gate lifts once a verified sync reaches the head. A mismatch gate lifts only
      // below, after a cross-check that passed in this very call.
      const gateReason: ChainGateReason | null =
        cursor.gateReason === "REORG_IN_PROGRESS" && !atHead
          ? "REORG_IN_PROGRESS"
          : null;
      if (to === cursor.blockNumber) {
        // An idle poll compares nothing, so it cannot vouch for a mismatched projection.
        if (cursor.gateReason === "PROJECTION_MISMATCH")
          return result(cursor.gateReason);
        const version = await store.refreshCursor(lease, cursor.version, {
          headNumber: head.number,
          headTimestamp: head.timestamp,
          headObservedAt,
          finalizedNumber: finalized,
          gateReason,
        });
        if (memory?.version === cursor.version) memory.version = version;
        return result(gateReason);
      }

      reading = to - cursor.blockNumber;
      // Pin the range end before reading anything that belongs to the range.
      const end = await reader.block(to);
      if (!end) return result(cursor.gateReason);
      const events: ProtocolEvent[] = [];
      const seen = new Set<string>();
      for (const event of await reader.logs(
        marketAddress,
        cursor.blockNumber + 1n,
        to,
      )) {
        // Logs at or below the cursor were already folded; repeats of one log count once.
        if (event.blockNumber <= cursor.blockNumber) continue;
        if (event.blockNumber > to) throw new Error("CHAIN_LOG_OUT_OF_RANGE");
        if (seen.has(eventKey(event))) continue;
        seen.add(eventKey(event));
        events.push(event);
      }
      events.sort(compareEvents);
      checkpoint();

      const headers = new Map<bigint, ChainBlock>([[to, end]]);
      if (
        finalized !== null &&
        finalized > baselineNumber &&
        finalized <= to
      ) {
        const finalizedBlock =
          headers.get(finalized) ?? (await reader.block(finalized));
        if (!finalizedBlock) return result(cursor.gateReason);
        headers.set(finalized, finalizedBlock);
      }
      const heights = [...new Set(events.map((e) => e.blockNumber))].filter(
        (height) => !headers.has(height),
      );
      const found = await mapInParallel(heights, CHAIN_READS_AT_ONCE, (height) =>
        reader.block(height),
      );
      for (const [i, header] of found.entries()) {
        if (!header) return result(cursor.gateReason);
        headers.set(heights[i]!, header);
      }
      // A log whose block is not the header read for its height in this pass came from another branch.
      if (
        events.some(
          (e) => !sameHash(headers.get(e.blockNumber)!.hash, e.blockHash),
        )
      )
        return result(cursor.gateReason);
      // Read the anchors again: the cursor, the pinned end and every event block must be unchanged,
      // or part of the range may belong to a branch the end is not on. Retry on the next poll.
      const anchors: Array<[bigint, string]> = [
        [cursor.blockNumber, cursor.blockHash],
        ...[...headers].map(([height, h]): [bigint, string] => [
          height,
          h.hash,
        ]),
      ];
      const unchanged = await mapInParallel(
        anchors,
        CHAIN_READS_AT_ONCE,
        async ([height, hash]) => {
          const again = await reader.block(height);
          return !!again && sameHash(again.hash, hash);
        },
      );
      if (!unchanged.every(Boolean)) return result(cursor.gateReason);

      // The projection in memory is taken out while it changes, and put back only when it is known to match the cursor.
      const held =
        memory?.version === cursor.version &&
        sameHash(memory.blockHash, cursor.blockHash) &&
        cursor.gateReason !== "PROJECTION_MISMATCH" &&
        headObservedAt.getTime() - memory.auditedAt < auditMs
          ? memory
          : null;
      memory = null;
      const base = held?.projection ?? (await store.loadProjection(deploymentId));
      const step = tryAdvance(base, events, rules);
      // Without a projection in memory, the stored rows are audited: they must be what the journal folds to.
      const refolded = held ? null : await refold(cursor.blockNumber, events);
      const complete =
        held ||
        (refolded &&
          Object.values(projectionChanges(base, refolded)).every(
            (keys) => keys.length === 0,
          ));
      let after: ProtocolProjection | null = null;
      let changes: ProjectionChanges | null = null;
      let agreed = false;
      try {
        agreed = !!step && !!complete && (await reader.agrees(end.hash, base, events));
      } catch (error) {
        // The provider failed, not the projection.
        if (held) {
          step!.undo();
          memory = held;
        }
        throw error;
      }
      if (agreed) {
        after = base;
        changes = step!.changes;
      } else {
        // The projection may have drifted: compare the fold of every canonical event.
        const whole = refolded ?? (held ? await refold(cursor.blockNumber, events) : null);
        if (whole && (await reader.agrees(end.hash, whole, events)))
          after = whole; // `changes` stays null: the stored rows are rewritten wholesale
      }
      if (!after) {
        if (cursor.gateReason !== "PROJECTION_MISMATCH")
          await store.setGate(lease, cursor.version, "PROJECTION_MISMATCH");
        return result("PROJECTION_MISMATCH");
      }

      const version = await store.commitRange(lease, {
        expectedVersion: cursor.version,
        block: end,
        blocks: [...headers.values()].sort((a, b) =>
          a.number < b.number ? -1 : a.number > b.number ? 1 : 0,
        ),
        events,
        projection: after,
        changes,
        headNumber: head.number,
        headTimestamp: head.timestamp,
        headObservedAt,
        finalizedNumber: finalized,
        gateReason,
        newMarketIds: events
          .filter((e) => e.name === "MarketCreated")
          .map((e) => BigInt(e.args.marketId as string).toString()),
      });
      memory = {
        version,
        blockHash: end.hash,
        projection: after,
        auditedAt: held && changes ? held.auditedAt : headObservedAt.getTime(),
      };
      return result(gateReason, { advancedTo: to });
    },

    async health(): Promise<ChainIndexHealth> {
      return chainIndexHealth(
        deploymentId,
        await store.loadCursor(deploymentId),
        await store.now(),
      );
    },
  };
  return {
    async syncOnce(signal?: AbortSignal): Promise<ChainSyncResult> {
      reading = 0n;
      try {
        const synced = await indexer.syncRange(signal);
        if (synced.advancedTo !== null)
          window = window * 2n < rangeSize ? window * 2n : rangeSize;
        return synced;
      } catch (error) {
        if (reading > 0n && !signal?.aborted)
          window = reading > 1n ? reading / 2n : rangeSize;
        throw error;
      }
    },
    health: indexer.health,
  };
}

function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : "CHAIN_SYNC_FAILED";
}

export function startChainIndexer(options: {
  indexer: ReturnType<typeof createChainIndexer>;
  pollIntervalMs: number;
  signal?: AbortSignal;
  onError?: (code: string) => void;
}) {
  if (
    !Number.isSafeInteger(options.pollIntervalMs) ||
    options.pollIntervalMs < 1
  )
    throw new Error("INVALID_CHAIN_INDEXER_POLL_INTERVAL_MS");
  const controller = new AbortController();
  if (options.signal?.aborted) controller.abort();
  else
    options.signal?.addEventListener("abort", () => controller.abort(), {
      once: true,
    });
  let wake: (() => void) | null = null;
  const pause = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, options.pollIntervalMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const loop = (async () => {
    while (!controller.signal.aborted) {
      let progressed = false;
      try {
        const synced = await options.indexer.syncOnce(controller.signal);
        // Keep reading without waiting while a range or a rollback just made progress.
        progressed = synced.advancedTo !== null || synced.reorgedTo !== null;
      } catch (error) {
        if (!controller.signal.aborted) options.onError?.(errorCode(error));
      }
      if (!progressed && !controller.signal.aborted) await pause();
    }
  })();
  return {
    async stop() {
      controller.abort();
      wake?.();
      await loop;
    },
    health: () => options.indexer.health(),
  };
}

export interface ChainRebuildReport {
  deploymentId: string;
  eventCount: number;
  /** Entries whose stored projection differs from the fold of the canonical events. */
  differences: string[];
  rewritten: boolean;
}

// Recomputes the projections from the canonical events. With `verify` it only compares; otherwise it
// takes the cursor lease (so no running indexer can commit meanwhile) and rewrites any difference.
export async function rebuildChainProjection(
  store: ChainIndexStore,
  deploymentId: string,
  options: {
    verify: boolean;
    workerId: string;
    leaseMs?: number;
    reader?: ChainLogReader;
  },
): Promise<ChainRebuildReport> {
  if (!(await store.loadCursor(deploymentId)))
    throw new Error("CHAIN_CURSOR_NOT_FOUND");
  const lease = options.verify
    ? null
    : await store.claimLease(
        deploymentId,
        options.workerId,
        options.leaseMs ?? 60_000,
      );
  if (!options.verify && !lease) throw new Error("CHAIN_INDEX_LEASE_HELD");
  try {
    const snapshot = await store.loadSnapshot(deploymentId);
    const rebuilt = tryFold(
      snapshot.events,
      await store.protocolRules(deploymentId),
    );
    if (!rebuilt) throw new Error("INCONSISTENT_EVENT");
    if (
      options.reader &&
      !(await options.reader.agrees(snapshot.cursor.blockHash, rebuilt))
    )
      throw new Error("PROJECTION_MISMATCH");
    const changes = projectionChanges(snapshot.projection, rebuilt);
    const differences = [
      ...Object.entries(changes)
        .filter(([kind]) => kind !== "removed")
        .flatMap(([kind, keys]) => keys.map((key) => `${kind}:${key}`)),
      ...changes.removed,
    ];
    if (lease && differences.length)
      await store.replaceProjection(lease, snapshot.cursor.version, rebuilt);
    return {
      deploymentId,
      eventCount: snapshot.events.length,
      differences,
      rewritten: !!lease && differences.length > 0,
    };
  } finally {
    if (lease) await store.releaseLease(lease);
  }
}
