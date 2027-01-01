import {
  FORECAST_NOTE_MAX_SUMMARY_CHARS,
  FORECAST_NOTE_SCHEMA,
  isHttpsUrl,
  type MarketFreshness,
  type MarketFreshnessBatch,
  type MarketStateName,
} from "@blink/schemas";
import type { ChangeView, LiveGroup, LiveRowView, WindowView } from "../../content/market-view.ts";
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

type MarketState = Pick<MarketListItems[number]["market"], "state" | "finalOutcome" | "closeAt">;

/** The contract keeps a market OPEN after its close until a result is proposed. `readAt` is in unix seconds, like closeAt. */
const isPastClose = (market: MarketState, readAt: number) => market.state === "OPEN" && readAt >= market.closeAt;

/** A market's state as shown: a finished market names its outcome, and an open one is closed once its close has passed. */
export function stateLabel(market: MarketState, readAt: number): string {
  if (isPastClose(market, readAt)) return "Closed";
  const name = stateNames[market.state];
  return market.state === "FINAL" && market.finalOutcome !== null ? `${name} · ${market.finalOutcome}` : name;
}

/** Disputed is a disputed result: a challenged creation leaves the market pending. */
const groups: Record<MarketStateName, LiveGroup> = {
  PENDING: "early",
  OPEN: "open",
  PROPOSED: "resolving",
  DISPUTED: "resolving",
  FINAL: "finished",
  CANCELLED: "finished",
};

/** The batch is asked about this many of the newest markets: the most one request takes. */
export const LIVE_FRESHNESS_ROWS = 20;

/**
 * The rows of a list of markets, newest first. `order` is the order the items are in: the route's own is oldest
 * first by id. The title is the spec's, else "Market N" (nothing of a spec error is kept). The link is built from
 * the id only when it is a market id; an address from the API is never a link. `readAt` (unix seconds) is when the
 * list was read.
 */
export function toLiveRows(items: MarketListItems, readAt: number, order: "asc" | "desc" = "asc"): LiveRowView[] {
  return (order === "asc" ? [...items].reverse() : items)
    .map((item): LiveRowView => {
      const id = String(item.market.marketId);
      return {
        id,
        href: isMarketId(id) ? `/markets/live/?id=${id}` : null,
        title: item.spec.ok ? item.spec.spec.title : `Market ${id}`,
        mode: item.market.replay ? "REPLAY" : "LIVE",
        state: stateLabel(item.market, readAt),
        group: isPastClose(item.market, readAt) ? "resolving" : groups[item.market.state],
        read: null,
      };
    });
}

/** The ids for the one batch request: the newest rows that can be linked, in any state, newest first. */
export function idsToRead(rows: readonly LiveRowView[]): string[] {
  return rows.slice(0, LIVE_FRESHNESS_ROWS).filter((r) => r.href !== null).map((r) => r.id);
}

/** The API's clock when it answered the batch (unix seconds), or null when it computed no market. */
export function batchReadAt(batch: MarketFreshnessBatch["items"]): number | null {
  const times = batch.flatMap((item) => ("freshness" in item ? [item.freshness.asOf] : []));
  return times.length === 0 ? null : Math.max(...times);
}

/**
 * The rows with what the batch said about each market. An item with an error and an id that is not a row
 * leave the rows as they were.
 */
export function withFreshness(rows: readonly LiveRowView[], batch: MarketFreshnessBatch["items"]): LiveRowView[] {
  const byId = new Map<string, MarketFreshnessBatch["items"][number]>();
  for (const item of batch) byId.set(String(item.marketId), item);
  return rows.map((row) => {
    const item = byId.get(row.id);
    if (item === undefined || !("freshness" in item)) return row;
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
  return shownText(summary);
}

/** A forecaster's text as it is shown: trimmed and cut, or empty when nobody could see any of it. */
function shownText(text: string): string {
  // Only spaces, format and control characters: nothing a reader could see.
  if (!/[^\p{White_Space}\p{Cf}\p{Cc}]/u.test(text)) return "";
  const characters = Array.from(text.trim());
  return characters.length <= FORECAST_NOTE_MAX_SUMMARY_CHARS
    ? characters.join("")
    : `${characters.slice(0, FORECAST_NOTE_MAX_SUMMARY_CHARS).join("")}…`;
}

// The reasoning an agent published about its trade: the `tradeTheses` of its note, or of the document the
// note names in `detail`. The same kind of reader as reasoningOf: what is shown is checked and the rest is
// ignored, `schema` included.

/** The most fills of one trade that are shown. */
const MAX_FILLS = 10;

export type TradeSide = "YES" | "NO";
/** A maker's or a taker's text; `quote` is the number in its key (1 for a key without one). */
export type TradeThesis = { role: "maker" | "taker"; quote: number; text: string };
export type TradeFill = { side: TradeSide; priceBps: number; tx: string | null };
export type TradeReasoning = { theses: TradeThesis[]; takerSide: TradeSide | null; fills: TradeFill[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sideOf = (value: unknown): TradeSide | null => (value === "YES" || value === "NO" ? value : null);

function fillOf(value: unknown): TradeFill | null {
  if (!isRecord(value)) return null;
  const side = sideOf(value["side"]);
  const price = value["priceBps"];
  const tx = value["tx"] ?? null;
  if (side === null || typeof price !== "number" || !Number.isInteger(price) || price < 1 || price > 9999) return null;
  if (tx !== null && !(typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx))) return null;
  return { side, priceBps: price, tx };
}

/** A fill's price, which is exact: up to two decimals and at least one. */
export const fillPrice = (priceBps: number): string => `${(priceBps / 100).toFixed(2).replace(/0$/, "")}%`;

/** The trade reasoning of `body.tradeTheses`, or null when it holds no text and no fill to show. */
export function tradeReasoningOf(body: unknown): TradeReasoning | null {
  if (!isRecord(body) || !isRecord(body["tradeTheses"])) return null;
  const published = body["tradeTheses"];
  const theses: TradeThesis[] = [];
  for (const role of ["maker", "taker"] as const) {
    for (let quote = 1; quote <= 9; quote++) {
      const value = published[`${role}Thesis${quote === 1 ? "" : quote}`];
      const text = typeof value === "string" ? shownText(value) : "";
      if (text !== "") theses.push({ role, quote, text });
    }
  }
  const listed: unknown[] = Array.isArray(published["fills"]) ? published["fills"] : [];
  const fills = listed.flatMap((value) => fillOf(value) ?? []).slice(0, MAX_FILLS);
  if (theses.length === 0 && fills.length === 0) return null;
  return { theses, takerSide: sideOf(published["takerSide"]), fills };
}

/** Reasoning that several agents published alike, once, with each of them in the order they come. */
export function groupTradeReasoning(
  published: readonly { forecaster: string; reasoning: TradeReasoning }[],
): { key: string; forecasters: string[]; reasoning: TradeReasoning }[] {
  const groups = new Map<string, { key: string; forecasters: string[]; reasoning: TradeReasoning }>();
  for (const { forecaster, reasoning } of published) {
    // tradeReasoningOf builds every object with its keys in one order.
    const key = JSON.stringify(reasoning);
    const group = groups.get(key) ?? { key, forecasters: [], reasoning };
    if (!group.forecasters.includes(forecaster)) group.forecasters.push(forecaster);
    groups.set(key, group);
  }
  return [...groups.values()];
}
