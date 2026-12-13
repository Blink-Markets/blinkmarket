import {
  FORECAST_NOTE_MAX_BYTES,
  FRESHNESS_BATCH_MAX_MARKETS,
  FRESHNESS_BATCH_WINDOWS,
  FRESHNESS_WINDOWS_MAX,
  capWindowEvidence,
  computeFreshness,
  noteBelongsTo,
  parseForecastNote,
  summarizeWindow,
  type FreshnessBatchItem,
  type MarketFreshness,
  type MarketFreshnessBatch,
  type WindowAnswer,
  type WindowSummary,
} from "@blink/schemas";
import type {
  ClosedAnswerRows,
  ContentStore,
  ForecastStore,
  ForecastWindow,
  ProtocolReader,
} from "@blink/ports";
import { IdentityError } from "./identity.js";
import { windowConsensus } from "./window-consensus.js";

// The freshness reader: one market's closed windows, the signed answers of each, and the forecast
// note that each answer's contentHash names, reduced with the same summarizeWindow, computeFreshness
// and noteBelongsTo as @blink/client. What a note says is the forecaster's claim; the reader only
// checks that a note is about the answer it was found behind. Every cache is in process, bounded,
// and nothing depends on it: a restart empties them.

const MIB = 1024 * 1024;
const sec = (date: Date) => Math.floor(date.getTime() / 1000);

/** The bounds of one reader. Tests lower them; the defaults are the design's. */
export interface FreshnessLimits {
  /** How long a computed response is served again without reading anything. */
  responseTtlMs: number;
  responseMaxEntries: number;
  responseMaxBytes: number;
  /** Answer rows and consensus of closed deadlines, which never change. */
  windowMaxEntries: number;
  /** Note bytes by hash (a note never changes); a convenience, not the bound on work. */
  noteMaxBytes: number;
  /** How long a hash that no object was found for is not looked up again. */
  missingTtlMs: number;
  missingMaxEntries: number;
  /** The most note bytes one computation counts, so the work of a request is bounded. */
  singleNoteBudgetBytes: number;
  batchNoteBudgetBytes: number;
  /** Cold computations (a response-cache miss that reads the stores) running at once. */
  coldConcurrency: number;
  coldQueue: number;
  coldWaitMs: number;
}
export const FRESHNESS_LIMITS: Readonly<FreshnessLimits> = {
  responseTtlMs: 30_000,
  responseMaxEntries: 1000,
  responseMaxBytes: 16 * MIB,
  windowMaxEntries: 5000,
  noteMaxBytes: 32 * MIB,
  missingTtlMs: 60_000,
  missingMaxEntries: 10_000,
  singleNoteBudgetBytes: 16 * MIB,
  batchNoteBudgetBytes: 8 * MIB,
  coldConcurrency: 2,
  coldQueue: 8,
  coldWaitMs: 5000,
};

/** Notes per deadline that the single route reads: the client's default. */
export const FRESHNESS_NOTES_PER_DEADLINE = 20;
/** Notes per deadline that the batch route reads: the list needs the level, not every note. */
export const FRESHNESS_BATCH_NOTES_PER_DEADLINE = 5;
/** Notes fetched at the same time (the client's NOTE_CONCURRENCY). */
const NOTE_CONCURRENCY = 8;
/** What the note cache charges for the marker of an object that is over the note size limit. */
const MARKER_BYTES = 64;

/**
 * What the reader reports when the content store throws while reading a note. The cause is for
 * the operator's log only: it never reaches a response, and it carries no note bytes.
 */
export interface ContentReadFailure {
  marketId: string;
  contentHash: string;
  /** The error's name and message, as "Name: message". */
  error: string;
}

export interface FreshnessReaderOptions {
  /** The clock of the caches, in milliseconds. Default: the local clock. */
  clock?: () => number;
  limits?: Partial<FreshnessLimits>;
  /**
   * Test only: how many notes per deadline the single route reads, 0 to 20 (default 20). The
   * batch route always reads 5; a test uses this to run the same rule on the single route.
   */
  notesPerDeadline?: number;
  /**
   * Called once for each content read that throws, before the call fails with 503
   * CONTENT_UNAVAILABLE, so a damaged object leaves a trace. Default: nothing. A throw from the
   * hook is ignored.
   */
  onContentError?: (failure: ContentReadFailure) => void;
}

export interface FreshnessDeps {
  store: Pick<
    ForecastStore,
    "now" | "latestClosedWindows" | "closedAnswerRows" | "answers" | "creditStats"
  >;
  reader: Pick<ProtocolReader, "market">;
  content: Pick<ContentStore, "getUpTo">;
  /** The deployment's BlinkMarkets address, which a note must name. */
  deployment: { markets: string };
}

/** Insertion-ordered map that evicts the least recently used entry beyond its entry and byte bounds. */
class Lru<V> {
  private readonly map = new Map<string, { value: V; size: number }>();
  bytes = 0;
  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}
  get entries() {
    return this.map.size;
  }
  get(key: string): V | undefined {
    const found = this.map.get(key);
    if (!found) return undefined;
    this.map.delete(key);
    this.map.set(key, found);
    return found.value;
  }
  set(key: string, value: V, size = 0) {
    this.delete(key);
    // An entry that cannot fit by itself is not kept.
    if (size > this.maxBytes || this.maxEntries < 1) return;
    this.map.set(key, { value, size });
    this.bytes += size;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value as string;
      this.delete(oldest);
    }
  }
  delete(key: string) {
    const found = this.map.get(key);
    if (!found) return;
    this.bytes -= found.size;
    this.map.delete(key);
  }
}

type DeadlineRows = {
  withoutContent: number;
  withContent: number;
  notes: { forecaster: string; contentHash: string; receivedAt: number; horizon: 0 | 1 }[];
};
/** Everything about a closed deadline that never changes: its answer rows and each window's consensus. */
type DeadlineEntry = { rows: DeadlineRows; consensus: (number | null)[] };
type NoteEntry = { bytes: Uint8Array } | { tooLarge: true };
type ReadResult =
  | { kind: "found"; bytes: Uint8Array }
  | { kind: "none" }
  /** The object fits the note size limit but not what is left of the budget. */
  | { kind: "over" };

type Computed = {
  asOf: number;
  /** Oldest first. */
  summaries: (WindowSummary & { evidenceOmitted: number })[];
  consensus: (number | null)[];
  /** The bytes of notes this computation counted against its budget. */
  used: number;
  /** True when the budget cut the reading short: the result then depends on the budget it had. */
  truncated: boolean;
};

const busy = () =>
  new IdentityError(503, "CONTENT_UNAVAILABLE", { retryable: true, retryAfterSeconds: 1 });
const unavailable = () => new IdentityError(503, "CONTENT_UNAVAILABLE", { retryable: false });

export function createFreshnessReader(
  deps: FreshnessDeps,
  options: FreshnessReaderOptions = {},
) {
  const limits: FreshnessLimits = { ...FRESHNESS_LIMITS, ...options.limits };
  const clock = options.clock ?? Date.now;
  const reportContentError = (marketId: string, contentHash: string, cause: unknown) => {
    try {
      const error =
        cause instanceof Error
          ? `${cause.name}: ${cause.message}`
          : "NonError: a non-Error was thrown";
      options.onContentError?.({ marketId, contentHash, error });
    } catch {
      // A broken logger must not change the response.
    }
  };
  const notesPerDeadline = options.notesPerDeadline ?? FRESHNESS_NOTES_PER_DEADLINE;
  if (
    !Number.isSafeInteger(notesPerDeadline) ||
    notesPerDeadline < 0 ||
    notesPerDeadline > FRESHNESS_NOTES_PER_DEADLINE
  )
    throw new RangeError("INVALID_NOTES_PER_DEADLINE");

  const responses = new Lru<{ at: number; computed: Computed }>(
    limits.responseMaxEntries,
    limits.responseMaxBytes,
  );
  const deadlines = new Lru<DeadlineEntry>(limits.windowMaxEntries, Infinity);
  const notes = new Lru<NoteEntry>(Infinity, limits.noteMaxBytes);
  /** Hash -> the time its "not found" expires. */
  const missing = new Lru<number>(limits.missingMaxEntries, Infinity);
  const flights = new Map<string, Promise<Computed>>();
  const batchFlights = new Map<string, Promise<MarketFreshnessBatch>>();

  // ---- cold computations: at most `coldConcurrency` at once, a bounded queue behind them ---------
  let running = 0;
  const queue: { go: () => void; timer: ReturnType<typeof setTimeout> }[] = [];
  const release = () => {
    const next = queue.shift();
    if (!next) {
      running--;
      return;
    }
    clearTimeout(next.timer);
    next.go();
  };
  function acquire(): Promise<void> {
    if (running < limits.coldConcurrency) {
      running++;
      return Promise.resolve();
    }
    if (queue.length >= limits.coldQueue) return Promise.reject(busy());
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        go: resolve,
        timer: setTimeout(() => {
          queue.splice(queue.indexOf(waiter), 1);
          reject(busy());
        }, limits.coldWaitMs),
      };
      waiter.timer.unref?.();
      queue.push(waiter);
    });
  }

  // ---- notes ----------------------------------------------------------------------------------
  async function readNote(
    marketId: string,
    contentHash: string,
    maxBytes: number,
  ): Promise<ReadResult> {
    const key = contentHash.toLowerCase();
    const cached = notes.get(key);
    if (cached) {
      if ("tooLarge" in cached) return { kind: "none" };
      return cached.bytes.length > maxBytes
        ? { kind: "over" }
        : { kind: "found", bytes: cached.bytes };
    }
    const until = missing.get(key);
    if (until !== undefined) {
      // Valid only while it expires ahead, within one lifetime: an entry further ahead means the
      // clock moved backwards since it was made.
      const left = until - clock();
      if (left > 0 && left <= limits.missingTtlMs) return { kind: "none" };
      missing.delete(key);
    }
    let found;
    try {
      found = await deps.content.getUpTo(key, Math.min(FORECAST_NOTE_MAX_BYTES, maxBytes));
    } catch (cause) {
      // Damaged or unreadable bytes say nothing about the note: the call fails and is retried later.
      reportContentError(marketId, key, cause);
      throw unavailable();
    }
    if (found === null) {
      missing.set(key, clock() + limits.missingTtlMs);
      return { kind: "none" };
    }
    if (found.bytes === null) {
      // The size of a stored object never changes, so an object over the limit is remembered.
      if (found.object.size > FORECAST_NOTE_MAX_BYTES) {
        notes.set(key, { tooLarge: true }, MARKER_BYTES);
        return { kind: "none" };
      }
      return { kind: "over" };
    }
    notes.set(key, { bytes: found.bytes }, found.bytes.length);
    return { kind: "found", bytes: found.bytes };
  }

  /**
   * Reads the notes in order, at most `budget` bytes of them. The count is of the notes' own sizes,
   * so it does not depend on what the caches hold: a note that would take the total over the budget
   * and every note after it are `unfetched`. While a whole batch fits whatever it holds, notes are
   * read 8 at a time; near the end one at a time, each asked for at most what is left. `meter.used`
   * grows with every note counted, so the caller knows what was spent even when a read fails: a wave
   * that fails or stops first waits for its other reads and counts those that succeeded.
   */
  async function readNotes(
    marketId: string,
    hashes: readonly string[],
    budget: number,
    meter: { used: number },
  ): Promise<{ notes: ("unfetched" | { bytes: Uint8Array | null })[]; truncated: boolean }> {
    const out: ("unfetched" | { bytes: Uint8Array | null })[] = hashes.map(() => "unfetched");
    let at = 0;
    while (at < hashes.length) {
      const left = budget - meter.used;
      if (left <= 0) break;
      const width = left >= NOTE_CONCURRENCY * FORECAST_NOTE_MAX_BYTES ? NOTE_CONCURRENCY : 1;
      const batch = hashes.slice(at, at + width);
      // Every started read settles before the wave goes on, stops or throws, and the bytes of each
      // read that succeeded are counted first, so a failed or stopped wave counts what it read.
      const settled = await Promise.allSettled(
        batch.map((hash) => readNote(marketId, hash, left)),
      );
      for (const s of settled) {
        if (s.status === "fulfilled" && s.value.kind === "found")
          meter.used += s.value.bytes.length;
      }
      const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
      if (failed) throw failed.reason;
      const results = settled.map((s) => (s as PromiseFulfilledResult<ReadResult>).value);
      if (results.some((r) => r.kind === "over")) break;
      results.forEach((r, j) => {
        if (r.kind === "found") {
          out[at + j] = { bytes: r.bytes };
        } else out[at + j] = { bytes: null };
      });
      at += width;
    }
    return { notes: out, truncated: at < hashes.length };
  }

  // ---- one computation --------------------------------------------------------------------------
  /**
   * The latest `count` closed deadlines of a market, each reduced with the shared reducers. A
   * deadline's windows (a daily and a pre-close window that share a scheduledAt) are one window:
   * their answers are pooled, daily first, and the first `perDeadline` answers with content are read.
   */
  async function compute(
    marketId: string,
    count: number,
    perDeadline: number,
    budget: number,
    meter: { used: number } = { used: 0 },
    knownAsOf?: number,
  ): Promise<Computed> {
    const asOf = knownAsOf ?? sec(await deps.store.now());
    // A deadline holds at most two windows, so 2 * count rows hold the latest `count` deadlines.
    // A batch passes its shared time, so a deadline that passes meanwhile is not read by a later market.
    const latest =
      knownAsOf === undefined
        ? await deps.store.latestClosedWindows(marketId, 2 * count)
        : await deps.store.latestClosedWindows(marketId, 2 * count, new Date(knownAsOf * 1000));
    const byTime = new Map<number, ForecastWindow[]>();
    for (const window of latest) {
      const time = sec(window.scheduledAt);
      byTime.set(time, [...(byTime.get(time) ?? []), window]);
    }
    // Newest first, as the rows come; within a deadline the daily window first, as the client lists them.
    const groups = [...byTime.entries()]
      .slice(0, count)
      .map(([scheduledAt, windows]) => ({
        scheduledAt,
        windows: windows.sort((a, b) => (a.horizonType === b.horizonType ? 0 : a.horizonType === "DAILY" ? -1 : 1)),
      }));
    const keyOf = (windows: ForecastWindow[]) => windows.map((w) => w.id).join(",");

    const entries = new Map<string, DeadlineEntry>();
    const missed = groups.filter(({ windows }) => {
      const hit = deadlines.get(keyOf(windows));
      if (hit) entries.set(keyOf(windows), hit);
      return hit === undefined;
    });
    if (missed.length > 0) {
      const rows = await deps.store.closedAnswerRows(
        missed.map(({ windows }) => windows.map((w) => w.id)),
        FRESHNESS_NOTES_PER_DEADLINE,
      );
      const fresh: [string, DeadlineEntry][] = [];
      for (const [i, { windows }] of missed.entries()) {
        const row: ClosedAnswerRows = rows[i]!;
        const consensus: (number | null)[] = [];
        for (const window of windows)
          consensus.push((await windowConsensus(deps.store, window)).probabilityBps);
        fresh.push([
          keyOf(windows),
          {
            rows: {
              withoutContent: row.withoutContent,
              withContent: row.withContent,
              notes: row.notes.map((n) => ({ ...n, receivedAt: sec(n.receivedAt) })),
            },
            consensus,
          },
        ]);
      }
      // Cached only once the whole computation's reads of the stores have succeeded.
      for (const [key, entry] of fresh) entries.set(key, entry);
      for (const [key, entry] of fresh) deadlines.set(key, entry);
    }

    const planned = groups.map(({ windows }) =>
      entries.get(keyOf(windows))!.rows.notes.slice(0, perDeadline),
    );
    const { notes: bytes, truncated } = await readNotes(
      marketId,
      planned.flatMap((list) => list.map((n) => n.contentHash)),
      budget,
      meter,
    );

    const summaries: Computed["summaries"] = [];
    const consensus: Computed["consensus"] = [];
    let next = 0;
    for (const [i, { scheduledAt, windows }] of groups.entries()) {
      const entry = entries.get(keyOf(windows))!;
      const answers: WindowAnswer[] = [];
      for (const n of planned[i]!) {
        const read = bytes[next++]!;
        if (read === "unfetched") {
          answers.push({ note: null, noteState: "unfetched", receivedAt: n.receivedAt });
          continue;
        }
        const parsed = read.bytes === null ? null : parseForecastNote(read.bytes);
        const note =
          parsed?.ok &&
          noteBelongsTo(parsed.note, {
            marketId,
            markets: deps.deployment.markets,
            forecaster: n.forecaster,
            horizon: n.horizon,
            scheduledAt,
          })
            ? parsed.note
            : null;
        answers.push(
          note === null
            ? { note: null, noteState: "none", receivedAt: n.receivedAt }
            : { note, noteState: "read", receivedAt: n.receivedAt },
        );
      }
      // Answers without content have no note to read; those beyond the limit are not fetched.
      for (let j = 0; j < entry.rows.withoutContent; j++)
        answers.push({ note: null, noteState: "none", receivedAt: 0 });
      for (let j = planned[i]!.length; j < entry.rows.withContent; j++)
        answers.push({ note: null, noteState: "unfetched", receivedAt: 0 });
      summaries.push(
        capWindowEvidence(
          summarizeWindow(answers, {
            scheduledAt,
            openAt: Math.min(...windows.map((w) => sec(w.openAt))),
          }),
        ),
      );
      // The pre-close window's consensus is the deadline's when it has answers, otherwise the daily window's; null only when neither has.
      consensus.push(entry.consensus.reduce<number | null>((last, value) => value ?? last, null));
    }
    // Oldest first, as the response lists them.
    return {
      asOf,
      summaries: summaries.reverse(),
      consensus: consensus.reverse(),
      used: meter.used,
      truncated,
    };
  }

  /** The response cached under `key` while it is young enough, else nothing (the entry is dropped). */
  function cachedResponse(key: string): Computed | undefined {
    const cached = responses.get(key);
    if (!cached) return undefined;
    // A negative age (the clock moved backwards) is expired: the entry cannot be trusted.
    const age = clock() - cached.at;
    if (age >= 0 && age < limits.responseTtlMs) return cached.computed;
    responses.delete(key);
    return undefined;
  }
  const remember = (key: string, computed: Computed) =>
    responses.set(key, { at: clock(), computed }, Buffer.byteLength(JSON.stringify(computed)));

  async function run(marketId: string): Promise<Computed> {
    // An unknown market costs one lookup and nothing else: it neither waits nor is cached.
    if (!(await deps.reader.market(marketId))) throw new IdentityError(404, "NOT_FOUND");
    await acquire();
    try {
      const computed = await compute(
        marketId,
        FRESHNESS_WINDOWS_MAX,
        notesPerDeadline,
        limits.singleNoteBudgetBytes,
      );
      remember(marketId, computed);
      return computed;
    } finally {
      release();
    }
  }

  /**
   * The markets of one batch call, in request order, each over its latest `windows` deadlines with
   * `FRESHNESS_BATCH_NOTES_PER_DEADLINE` notes per deadline. One market that cannot be computed is
   * an error item and never fails the call. The note-byte budget belongs to the call: each market is
   * read with what the markets before it left, so a call counts at most the budget in all. A
   * market's response is cached only when the budget did not cut it (its result is then the same
   * under any budget that holds it with room to spare), and a cached one that counted as much as
   * what is left, or more, is computed again under what is left (a cached result cannot tell apart
   * a cold run whose last byte went to a note and left no budget for the next one), so the result is
   * the same cold or warm. Every market
   * reads the closed windows as of the call's one `asOf`.
   */
  async function runBatch(ids: readonly string[], windows: number): Promise<MarketFreshnessBatch> {
    let left = limits.batchNoteBudgetBytes;
    // The one cold-computation slot of the call, taken when the first market needs the stores.
    let held = false;
    let asOf: number | undefined;
    const items: FreshnessBatchItem[] = [];
    try {
      for (const marketId of ids) {
        const key = `${marketId}:${windows}`;
        let computed = cachedResponse(key);
        // A cached market is reused only when what it counted is less than what is left. At equality
        // a cold computation spends the last byte on a note and then has no budget for the next one,
        // which it reports as unfetched; a cached result cannot tell that apart. This also covers
        // an empty budget (`left <= 0`).
        if (computed && computed.used >= left) computed = undefined;
        if (!computed) {
          if (!(await deps.reader.market(marketId))) {
            items.push({ marketId, error: "NOT_FOUND" });
            continue;
          }
          if (!held) {
            await acquire();
            held = true;
          }
          const meter = { used: 0 };
          try {
            // The database clock is read once for the call: every market it computes shares it.
            asOf ??= sec(await deps.store.now());
            computed = await compute(
              marketId,
              windows,
              FRESHNESS_BATCH_NOTES_PER_DEADLINE,
              left,
              meter,
              asOf,
            );
          } catch (error) {
            left -= meter.used;
            if (error instanceof IdentityError) {
              items.push({ marketId, error: "UNAVAILABLE" });
              continue;
            }
            throw error;
          }
          if (!computed.truncated) remember(key, computed);
        }
        left -= computed.used;
        items.push({
          marketId,
          freshness: computeFreshness(computed.summaries, computed.asOf),
          // The latest window with an answer among those read (a window without answers has none).
          consensusBps: computed.consensus.reduce<number | null>((last, v) => v ?? last, null),
        });
      }
    } finally {
      if (held) release();
    }
    return { items };
  }

  return {
    limits,
    /**
     * The freshness of one market over its latest `windows` closed deadlines (1 to 60). The latest
     * 60 are always computed and cached by market; `windows` is a cut of them, so it never makes
     * new work or a new cache entry. Throws IdentityError: 404 for an unknown market, 503
     * CONTENT_UNAVAILABLE when a note cannot be read or the server is busy.
     */
    async single(marketId: string, windows: number): Promise<MarketFreshness> {
      if (!Number.isSafeInteger(windows) || windows < 1 || windows > FRESHNESS_WINDOWS_MAX)
        throw new RangeError("INVALID_WINDOWS");
      let computed = cachedResponse(marketId);
      if (!computed) {
        // Callers that ask while a computation runs share it and do not wait for a slot.
        let flight = flights.get(marketId);
        if (!flight) {
          flight = run(marketId).finally(() => flights.delete(marketId));
          flights.set(marketId, flight);
        }
        computed = await flight;
      }
      const cut = computed.summaries.slice(-windows);
      const consensus = computed.consensus.slice(-windows);
      return {
        ...computeFreshness(cut, computed.asOf),
        marketId,
        windows: cut.map((w, i) => ({ ...w, consensusBps: consensus[i]! })),
      };
    },
    /**
     * The level of up to 20 markets, each over its latest 4 or 10 closed deadlines with 5 notes per
     * deadline, in the order asked. An item is the market's FreshnessView and consensus, or an
     * error (NOT_FOUND, UNAVAILABLE). Throws IdentityError 503 CONTENT_UNAVAILABLE (retryable) when the
     * server is busy. The window and note caches are those of the single route.
     */
    async batch(ids: readonly string[], windows: number): Promise<MarketFreshnessBatch> {
      if (!(FRESHNESS_BATCH_WINDOWS as readonly number[]).includes(windows))
        throw new RangeError("INVALID_WINDOWS");
      if (
        ids.length < 1 ||
        ids.length > FRESHNESS_BATCH_MAX_MARKETS ||
        new Set(ids).size !== ids.length
      )
        throw new RangeError("INVALID_IDS");
      // Identical calls that overlap share one computation and do not wait for a slot.
      const key = `${windows}:${ids.join(",")}`;
      let flight = batchFlights.get(key);
      if (!flight) {
        flight = runBatch(ids, windows).finally(() => batchFlights.delete(key));
        batchFlights.set(key, flight);
      }
      return flight;
    },
    /** What the caches hold now, for tests and for an operator's view. */
    stats() {
      return {
        responses: { entries: responses.entries, bytes: responses.bytes },
        windows: { entries: deadlines.entries },
        notes: { entries: notes.entries, bytes: notes.bytes },
        missing: { entries: missing.entries },
        flights: flights.size + batchFlights.size,
      };
    },
  };
}
