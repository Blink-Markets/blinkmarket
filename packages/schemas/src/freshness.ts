import { z } from "zod";
import { PositiveUint256 } from "./core.ts";
import { FreshnessView, WindowSummary } from "./forecast-note.ts";

// The read-only freshness routes: one market's windows (GET /v1/markets/:id/freshness) and the level
// of up to 20 markets at once (GET /v1/markets/freshness). The server reduces the forecasters'
// notes with the same summarizeWindow and computeFreshness as @blink/client. Everything here is what
// forecasters reported: the platform never checks a note when an answer is submitted.

/** The most deadlines the single route computes, and the most `windows` it accepts. */
export const FRESHNESS_WINDOWS_MAX = 60;
/** The default `windows` of the single route. */
export const FRESHNESS_WINDOWS_DEFAULT = 30;
/** The batch route accepts these `windows` values only: two values keep its cache key space small. */
export const FRESHNESS_BATCH_WINDOWS = [4, 10] as const;
export const FRESHNESS_BATCH_WINDOWS_DEFAULT = 4;
/** The most markets in one batch call. */
export const FRESHNESS_BATCH_MAX_MARKETS = 20;
/** A response carries at most this many changed sources per window... */
export const FRESHNESS_EVIDENCE_MAX_ENTRIES = 5;
/** ...and, past the first, at most this many bytes of their urls as written on the wire. */
export const FRESHNESS_EVIDENCE_MAX_URL_BYTES = 8192;

const Count = z.number().int().min(0);
/** The credit-weighted consensus in basis points, as in the signed forecast. */
const ConsensusBps = z.number().int().min(1).max(9999);

/** A closed window as the freshness route returns it: its summary, its consensus and what was left out. */
export const FreshnessWindow = WindowSummary.extend({
  /** The credit-weighted consensus of the window, or null when it has no answers. */
  consensusBps: ConsensusBps.nullable(),
  /** How many changed sources the response dropped from `evidence` (see capWindowEvidence). */
  evidenceOmitted: Count,
});
export type FreshnessWindow = z.infer<typeof FreshnessWindow>;

/** The route's answer: the market's freshness and its closed windows, oldest first. */
export const MarketFreshness = FreshnessView.extend({
  marketId: PositiveUint256,
  windows: z.array(FreshnessWindow).max(FRESHNESS_WINDOWS_MAX),
});
export type MarketFreshness = z.infer<typeof MarketFreshness>;

export const FreshnessBatchItem = z.union([
  z.strictObject({
    marketId: PositiveUint256,
    freshness: FreshnessView,
    /** The consensus of the latest window with an answer among the windows read, else null. */
    consensusBps: ConsensusBps.nullable(),
  }),
  z.strictObject({
    marketId: PositiveUint256,
    error: z.enum(["NOT_FOUND", "UNAVAILABLE"]),
  }),
]);
export type FreshnessBatchItem = z.infer<typeof FreshnessBatchItem>;
/** One item per requested market, in request order. */
export const MarketFreshnessBatch = z.strictObject({
  items: z.array(FreshnessBatchItem).max(FRESHNESS_BATCH_MAX_MARKETS),
});
export type MarketFreshnessBatch = z.infer<typeof MarketFreshnessBatch>;

/**
 * `windows` is a cut of the latest closed deadlines the server always computes, so it adds no work.
 * There is no asOf (the database clock is used) and no notes-per-window query.
 */
export const FreshnessQuery = z.strictObject({
  windows: z.coerce
    .number()
    .int()
    .min(1)
    .max(FRESHNESS_WINDOWS_MAX)
    .default(FRESHNESS_WINDOWS_DEFAULT),
});
export type FreshnessQuery = z.infer<typeof FreshnessQuery>;

const distinct = (values: readonly string[]) => new Set(values).size === values.length;
/** `ids` is a comma-separated list of 1 to 20 distinct positive integers, as the market ids are. */
export const FreshnessBatchQuery = z.strictObject({
  ids: z
    .string()
    .max(FRESHNESS_BATCH_MAX_MARKETS * 79)
    .transform((value) => value.split(","))
    .pipe(
      z
        .array(PositiveUint256)
        .min(1)
        .max(FRESHNESS_BATCH_MAX_MARKETS)
        .refine(distinct, "Market ids must be distinct"),
    ),
  windows: z.coerce
    .number()
    .pipe(z.union([z.literal(4), z.literal(10)]))
    .default(FRESHNESS_BATCH_WINDOWS_DEFAULT),
});
export type FreshnessBatchQuery = z.infer<typeof FreshnessBatchQuery>;

const encoder = new TextEncoder();
/** The bytes a url takes on the wire: its UTF-8 length once JSON.stringify has quoted and escaped it. */
const wireBytes = (url: string) => encoder.encode(JSON.stringify(url)).length;

/**
 * Cuts the evidence of one window for a response. `summarizeWindow` can merge up to 400 changed
 * sources of 2,048 characters into one window, far more than a response should carry. This keeps
 * the newest entries (the list is newest first) while there are at most FRESHNESS_EVIDENCE_MAX_ENTRIES
 * of them and their urls take at most FRESHNESS_EVIDENCE_MAX_URL_BYTES on the wire, and counts the
 * rest in `evidenceOmitted`. The first entry is always kept, so one window holds at most the
 * 12,290 bytes of one url of 2,048 code points that all escape to six bytes (plus its quotes).
 *
 * The level does not change: computeFreshness reads only the largest observedAt of the evidence,
 * which belongs to the first entry.
 */
export function capWindowEvidence<W extends WindowSummary>(
  window: W,
): W & { evidenceOmitted: number } {
  const kept: W["evidence"] = [];
  let bytes = 0;
  for (const change of window.evidence) {
    if (kept.length >= FRESHNESS_EVIDENCE_MAX_ENTRIES) break;
    const size = wireBytes(change.url);
    if (kept.length > 0 && bytes + size > FRESHNESS_EVIDENCE_MAX_URL_BYTES) break;
    kept.push(change);
    bytes += size;
  }
  return { ...window, evidence: kept, evidenceOmitted: window.evidence.length - kept.length };
}
