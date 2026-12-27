import {
  FORECAST_NOTE_MAX_SUMMARY_CHARS,
  FORECAST_NOTE_SCHEMA,
  isHttpsUrl,
  type MarketFreshness,
  type MarketFreshnessBatch,
  type MarketStateName,
} from "@blink/schemas";
import type { ChangeView, LiveRowView, WindowView } from "../../content/market-view.ts";
import { isMarketId, type listMarkets } from "./reader.ts";

type MarketListItems = Awaited<ReturnType<typeof listMarkets>>["items"];

const stateNames: Record<MarketStateName, string> = {
  PENDING: "Pending",
  OPEN: "Open",
  PROPOSED: "Proposed",
  DISPUTED: "Disputed",
  FINAL: "Final",
  CANCELLED: "Cancelled",
};

/** A market's state as shown: a finished market names its outcome. */
export function stateLabel(market: Pick<MarketListItems[number]["market"], "state" | "finalOutcome">): string {
  const name = stateNames[market.state];
  return market.state === "FINAL" && market.finalOutcome !== null ? `${name} · ${market.finalOutcome}` : name;
}

/** The batch is asked about the open markets among this many of the newest. */
export const LIVE_FRESHNESS_ROWS = 20;

/**
 * The rows of the testnet markets list, newest first. The route lists oldest first by id, so this is the
 * reverse of one page. The title is the spec's, else "Market N" (nothing of a spec error is kept). The
 * link is built from the id only when it is a market id; an address from the API is never a link.
 */
export function toLiveRows(items: MarketListItems): LiveRowView[] {
  return items
    .map((item): LiveRowView => {
      const id = String(item.market.marketId);
      return {
        id,
        href: isMarketId(id) ? `/markets/live/?id=${id}` : null,
        title: item.spec.ok ? item.spec.spec.title : `Market ${id}`,
        mode: item.market.replay ? "REPLAY" : "LIVE",
        state: stateLabel(item.market),
        open: item.market.state === "OPEN",
        read: null,
      };
    })
    .reverse();
}

/** The ids for the one batch request: the open markets among the newest rows that can be linked, newest first. */
export function idsToRead(rows: readonly LiveRowView[]): string[] {
  return rows.slice(0, LIVE_FRESHNESS_ROWS).filter((r) => r.open && r.href !== null).map((r) => r.id);
}

/**
 * The rows with what the batch said about each open market. An item with an error, an id that is not a
 * row and a row that is not open leave the row as it was; with no batch (the call failed) every row is
 * as it was.
 */
export function withFreshness(rows: readonly LiveRowView[], batch: MarketFreshnessBatch["items"] | null): LiveRowView[] {
  if (batch === null) return [...rows];
  const byId = new Map<string, MarketFreshnessBatch["items"][number]>();
  for (const item of batch) byId.set(String(item.marketId), item);
  return rows.map((row) => {
    const item = byId.get(row.id);
    if (!row.open || item === undefined || !("freshness" in item)) return row;
    const { freshness, consensusBps } = item;
    return {
      ...row,
      read: {
        consensus: consensusBps === null ? null : consensusBps / 100,
        level: freshness.level,
        windowsBehind: freshness.windowsBehind,
        answers: freshness.latestWindow.answers,
        analysed: freshness.latestWindow.analysed,
        unknown: freshness.latestWindow.noNote + freshness.latestWindow.unfetched,
      },
    };
  });
}

// Maps the freshness route's windows to the view the chart and the change list draw from.

/**
 * Unix seconds as an ISO UTC string without milliseconds ("2026-12-08T15:41:00Z"), or null when the
 * value has no four-digit-year form. The response schema has no maximum for a unix time, so a value
 * past the Date range (which makes toISOString throw) or past the year 9999 (which makes it write an
 * expanded year) is possible.
 */
function isoFromUnix(seconds: number): string | null {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999) return null;
  return date.toISOString().replace(".000Z", "Z");
}

/**
 * The windows of a freshness response (oldest first, as the route returns them) as chart windows.
 * A window whose deadline cannot be written as a date is dropped. A change whose url is not an https
 * URL, or whose times cannot be written, is dropped: the urls are what forecasters reported, and the
 * schema only checks that they are strings.
 */
export function toWindowViews(freshness: Pick<MarketFreshness, "windows">): WindowView[] {
  const views: WindowView[] = [];
  for (const w of freshness.windows) {
    const scheduled = isoFromUnix(w.scheduledAt);
    if (scheduled === null) continue;
    const changes: ChangeView[] = [];
    for (const e of w.evidence) {
      if (!isHttpsUrl(e.url)) continue;
      const since = isoFromUnix(e.since);
      const observedAt = isoFromUnix(e.observedAt);
      if (since === null || observedAt === null) continue;
      changes.push({ source: e.url, since, observedAt, witnesses: e.witnesses });
    }
    views.push({
      // The deadline is unique per window; a daily and a pre-close window can share a date.
      key: String(w.scheduledAt),
      date: scheduled.slice(0, 10),
      consensus: w.consensusBps === null ? null : w.consensusBps / 100,
      forecasters: w.answers,
      analysed: w.analysed,
      carried: w.carried,
      noNote: w.noNote,
      unfetched: w.unfetched,
      changes,
      // Only what the API left out. A change dropped here for its url or its times is not counted:
      // the count would then differ from the API's evidenceOmitted, which the component may show.
      changesOmitted: w.evidenceOmitted,
      firstChecked: w.firstChecked,
    });
  }
  return views;
}

/** What a note has to name to be about an answer: the market, its signer and its window. */
export type ReasoningSubject = { marketId: string; forecaster: string; horizon: number; scheduledAt: number };

/**
 * The reasoning a forecaster published with an answer: the summary of the note its contentHash names, or
 * null when `body` is not a note about this answer. An empty text is a note with no reasoning.
 *
 * This is a reader for display, not parseForecastNote: agents publish notes with other keys and without
 * some that a strict note requires, so only what is shown and what ties it to the answer is checked. The
 * note's `markets` address is not checked, and neither is that the bytes hash to the contentHash: the
 * site has no hash library, so it relies on the content store to return what the hash names.
 */
export function reasoningOf(body: unknown, subject: ReasoningSubject): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { schema, summary, marketId, forecaster, horizon, scheduledAt } = body as Record<string, unknown>;
  if (schema !== FORECAST_NOTE_SCHEMA || typeof summary !== "string") return null;
  // A strict note writes the market id as a string; published notes also write it as a number.
  if (!(typeof marketId === "string" || Number.isSafeInteger(marketId)) || String(marketId) !== subject.marketId)
    return null;
  if (typeof forecaster !== "string" || forecaster.toLowerCase() !== subject.forecaster.toLowerCase()) return null;
  if (horizon !== subject.horizon || scheduledAt !== subject.scheduledAt) return null;
  // Only spaces, format and control characters: nothing a reader could see.
  if (!/[^\p{White_Space}\p{Cf}\p{Cc}]/u.test(summary)) return "";
  const characters = Array.from(summary.trim());
  return characters.length <= FORECAST_NOTE_MAX_SUMMARY_CHARS
    ? characters.join("")
    : `${characters.slice(0, FORECAST_NOTE_MAX_SUMMARY_CHARS).join("")}…`;
}
