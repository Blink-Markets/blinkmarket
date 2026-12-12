// The view types the market components draw from. A sample market (content/sample-markets.ts) and a
// market read from the API are both mapped to these, so the chart, the "What changed" list and the
// ledger do not know which one they show. This module imports nothing from the schemas package or the
// validation library: the chart's module graph, and so its client bundle, stays free of them
// (tests/web-sample-markets.test.ts pins it).

/**
 * A source that forecasters reported as changed in a window (status CHANGED; a first check is counted
 * apart). The optional fields exist for samples: a change read from the API leaves them undefined, and
 * the component then shows no line for an absent field. An absent `snapshot` is "not shown"; only a
 * `null` snapshot means that no snapshot was archived.
 */
export type ChangeView = {
  /** The https URL of the source. */
  source: string;
  /** The earlier moment the source was last seen unchanged (ISO UTC). */
  since: string;
  /** The moment the change was seen (ISO UTC). */
  observedAt: string;
  /** How many answers reported this change. */
  witnesses?: number;
  summary?: string;
  /** Each analysing forecaster's signed probability of YES (percent) before and after this window. */
  moves?: readonly { agent: string; from: number; to: number }[];
  /** The hash of the archived bytes, or null when no snapshot was archived. */
  snapshot?: string | null;
};

/** One forecast window as the chart and the change list read it. */
export type WindowView<C extends ChangeView = ChangeView> = {
  /** Unique per window: a sample uses its date. A daily and a pre-close window can share a date. */
  key: string;
  /** The date (UTC, "YYYY-MM-DD") of the window's deadline. */
  date: string;
  /** Percent of YES, or null for a window with no answers (the chart leaves a gap). */
  consensus: number | null;
  lastFill: number | null;
  forecasters: number;
  /** Answers whose note says the model ran in the window. */
  analysed: number;
  /** Answers that signed the earlier probability again. */
  carried: number;
  /** Answers without a readable note (live windows only). */
  noNote?: number;
  /** Answers whose note was not fetched (live windows only). */
  unfetched?: number;
  changes: readonly C[];
  /** Changed sources the response dropped from `changes` (live windows only). */
  changesOmitted?: number;
  /** Sources checked for the first time in the window: never a change. */
  firstChecked: number;
};

/** One row of the market ledger. */
export type MarketRowView = {
  id: string;
  /** The page the row links to. */
  href: string;
  question: string;
  /** The mode tag as shown. */
  mode: string;
  forecastBps: number;
  /** The state as shown. */
  state: string;
  /** The date shown in the Updated column (ISO date). */
  updatedAt: string;
};

/** What one batch freshness item says about an open market: the row shows it, with "(reported)" where a note is the source. */
export type LiveRowRead = {
  /** The latest answered window's consensus (percent of YES), or null when no window read had an answer. */
  consensus: number | null;
  level: "CURRENT" | "AGING" | "STALE" | "NONE";
  windowsBehind: number;
  /** The latest window's answers, and how many of them reported a new analysis (note-derived). */
  answers: number;
  analysed: number;
};

/** One row of the testnet markets list, read from the public API. */
export type LiveRowView = {
  id: string;
  /** The live market page, built from a validated id; null when the id is not a market id (the row then has no link). */
  href: string | null;
  /** The spec's title, else "Market N". */
  title: string;
  mode: "REPLAY" | "LIVE";
  /** The state as shown. */
  state: string;
  open: boolean;
  /** Null when no freshness was read for this market (beyond the newest 20, not open, or its item had an error). */
  read: LiveRowRead | null;
};

/** The consensus of a window in percent, or null when it has none. */
export function consensusForecast(w: Pick<WindowView, "consensus">): number | null {
  return w.consensus;
}

/**
 * Y-axis band: floor(min-5) to ceil(max+5), rounded outward to 10s and clamped to 0-100. With no value
 * at all the band is the whole 0-100 range.
 */
export function yAxisBounds(windows: readonly Pick<WindowView, "consensus" | "lastFill">[]): { lo: number; hi: number; ticks: number[] } {
  const all = windows.flatMap((w) => [w.consensus, w.lastFill].filter((v): v is number => v !== null));
  const lo = all.length === 0 ? 0 : Math.max(0, Math.floor((Math.min(...all) - 5) / 10) * 10);
  const hi = all.length === 0 ? 100 : Math.min(100, Math.ceil((Math.max(...all) + 5) / 10) * 10);
  const ticks: number[] = [];
  for (let v = lo; v <= hi; v += 10) ticks.push(v);
  return { lo, hi, ticks };
}

export function chartAriaLabel(windows: readonly WindowView[]): string {
  const first = windows[0];
  const last = windows[windows.length - 1];
  if (!first || !last) return "Line chart of consensus and last fill (no data).";
  const changed = windows.filter((w) => w.changes.length > 0).length;
  const values = windows.flatMap((w) => (w.consensus === null ? [] : [w.consensus]));
  const from = values[0];
  const to = values[values.length - 1];
  // A live market has no last-fill series: the label names it only when some window has a value.
  const fill = windows.some((w) => w.lastFill !== null) ? ", with last fill shown" : "";
  const moves = from == null || to == null ? "no window has a consensus" : `consensus moves from ${from.toFixed(1)}% to ${to.toFixed(1)}%${fill}`;
  return `Line chart of the probability of YES from ${first.date} to ${last.date}: ${moves}. Sources changed (reported) in ${changed} of ${windows.length} windows.`;
}

/**
 * The SVG path of a line over one value per window. A null value leaves a gap: the line starts again
 * (M) at the next value.
 */
export function linePath(values: readonly (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  return values.map((v, i) => (v === null ? "" : `${i === 0 || values[i - 1] === null ? "M" : "L"}${x(i)} ${y(v)}`)).join(" ");
}

/**
 * Unix seconds as "YYYY-MM-DD HH:MM UTC", or null when the value has no four-digit-year form (a time the
 * schemas accept but a date cannot write: negative, past the Date range or past the year 9999).
 */
export function formatUnixUtc(seconds: number): string | null {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(seconds) || Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970 || date.getUTCFullYear() > 9999) return null;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
