// The view types the market components draw from. A market read from the API is mapped to these
// (lib/api/to-view.ts), so the chart, the "What changed" list and the markets list do not depend on the
// API's response shapes. This module imports nothing from the schemas package or the validation library:
// the chart's module graph, and so its client bundle, stays free of them
// (tests/web-market-view.test.ts pins it).

/** A source that forecasters reported as changed in a window (status CHANGED; a first check is counted apart). */
export type ChangeView = {
  /** The https URL of the source. */
  source: string;
  /** The earlier moment the source was last seen unchanged (ISO UTC). */
  since: string;
  /** The moment the change was seen (ISO UTC). */
  observedAt: string;
  /** How many answers reported this change. */
  witnesses: number;
};

/** One forecast window as the chart and the change list read it. */
export type WindowView = {
  /** Unique per window: a daily and a pre-close window can share a date. */
  key: string;
  /** The date (UTC, "YYYY-MM-DD") of the window's deadline. */
  date: string;
  /** Percent of YES, or null for a window with no answers (the chart leaves a gap). */
  consensus: number | null;
  forecasters: number;
  /** Answers whose note says the model ran in the window. */
  analysed: number;
  /** Answers that signed the earlier probability again. */
  carried: number;
  /** Answers without a readable note. */
  noNote: number;
  /** Answers whose note was not fetched. */
  unfetched: number;
  changes: readonly ChangeView[];
  /** Changed sources the response dropped from `changes`. */
  changesOmitted: number;
  /** Sources checked for the first time in the window: never a change. */
  firstChecked: number;
};

/** What one batch freshness item says about a market: the row shows it, with "(reported)" where a note is the source. */
export type LiveRowRead = {
  /** The latest answered window's consensus (percent of YES), or null when no window read had an answer. */
  consensus: number | null;
  level: "CURRENT" | "AGING" | "STALE" | "NONE";
  windowsBehind: number;
  /** The latest window's answers, and how many of them reported a new analysis (note-derived). */
  answers: number;
  analysed: number;
  /** Answers without a readable note or whose note was not fetched: nothing says whether they analysed. */
  unknown: number;
};

/**
 * What a visitor can expect of a market: "early" before it opens, "open" while it is open, "resolving" once a
 * result is proposed or disputed, or once the close of an open market has passed, "finished" when it is final
 * or was cancelled.
 */
export type LiveGroup = "early" | "open" | "resolving" | "finished";

/** One row of the testnet markets list, read from the public API. */
export type LiveRowView = {
  id: string;
  /** The live market page, built from a validated id; null when the id is not a market id (the row then has no link). */
  href: string | null;
  /** The spec's title, else "Market N". */
  title: string;
  mode: "REPLAY" | "LIVE";
  /** The state as shown; a finished market names its outcome. */
  state: string;
  group: LiveGroup;
  /** Null when the batch gave nothing for this market (beyond the newest 20, or its item had an error). */
  read: LiveRowRead | null;
};

/**
 * What the answers' notes say about a window: "analysed" when an answer reported a new analysis,
 * "carried" when every answer reported that it carried forward, else "unknown". An answer without a
 * readable note says neither.
 */
export function windowStatus(w: Pick<WindowView, "analysed" | "carried" | "forecasters">): "analysed" | "carried" | "unknown" {
  if (w.analysed > 0) return "analysed";
  return w.carried > 0 && w.carried === w.forecasters ? "carried" : "unknown";
}

/**
 * What a row of the markets list says about the analysis of its latest window's answers. An answer of
 * unknown status is never counted as not analysed: the words name it, or give no count at all.
 */
export function analysisWords({ answers, analysed, unknown }: Pick<LiveRowRead, "answers" | "analysed" | "unknown">): string {
  const all = `${answers} ${answers === 1 ? "answer" : "answers"}`;
  if (unknown === 0) return `${analysed} of ${all} analysed (reported)`;
  if (unknown >= answers) return `${all}, analysis status unknown`;
  return `${analysed} of ${all} analysed, ${unknown} unknown (reported)`;
}

/** The consensus of a window in percent, or null when it has none. */
export function consensusForecast(w: Pick<WindowView, "consensus">): number | null {
  return w.consensus;
}

/**
 * Y-axis band: floor(min-5) to ceil(max+5), rounded outward to 10s and clamped to 0-100. With no value
 * at all the band is the whole 0-100 range.
 */
export function yAxisBounds(windows: readonly Pick<WindowView, "consensus">[]): { lo: number; hi: number; ticks: number[] } {
  const all = windows.flatMap((w) => (w.consensus === null ? [] : [w.consensus]));
  const lo = all.length === 0 ? 0 : Math.max(0, Math.floor((Math.min(...all) - 5) / 10) * 10);
  const hi = all.length === 0 ? 100 : Math.min(100, Math.ceil((Math.max(...all) + 5) / 10) * 10);
  const ticks: number[] = [];
  for (let v = lo; v <= hi; v += 10) ticks.push(v);
  return { lo, hi, ticks };
}

export function chartAriaLabel(windows: readonly WindowView[]): string {
  const first = windows[0];
  const last = windows[windows.length - 1];
  if (!first || !last) return "Line chart of consensus (no data).";
  const changed = windows.filter((w) => w.changes.length > 0).length;
  const values = windows.flatMap((w) => (w.consensus === null ? [] : [w.consensus]));
  const from = values[0];
  const to = values[values.length - 1];
  const moves = from == null || to == null ? "no window has a consensus" : `consensus moves from ${from.toFixed(1)}% to ${to.toFixed(1)}%`;
  return `Line chart of the probability of YES from ${first.date} to ${last.date}: ${moves}. Sources changed (reported) in ${changed} of ${windows.length} windows.`;
}

/**
 * The SVG path of a line over one value per window. A null value leaves a gap: the line starts again
 * (M) at the next value.
 */
export function linePath(values: readonly (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  return values.map((v, i) => (v === null ? "" : `${i === 0 || values[i - 1] === null ? "M" : "L"}${x(i)} ${y(v)}`)).join(" ");
}

/** An ISO UTC time as "YYYY-MM-DD HH:MM UTC". */
export function formatUtc(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  if (!m) throw new Error(`not an ISO UTC string: ${iso}`);
  return `${m[1]} ${m[2]} UTC`;
}

/**
 * Unix seconds as "YYYY-MM-DD HH:MM UTC" (with seconds when `toSeconds`), or null when the value has no
 * four-digit-year form (a time the schemas accept but a date cannot write: negative, past the Date range or
 * past the year 9999).
 */
export function formatUnixUtc(seconds: number, toSeconds = false): string | null {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(seconds) || Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970 || date.getUTCFullYear() > 9999) return null;
  return `${date.toISOString().slice(0, toSeconds ? 19 : 16).replace("T", " ")} UTC`;
}

/**
 * The same moment on the clock of the time zone this runs in (the visitor's, in a browser) with the offset it
 * has on that date, so daylight saving is right: "2026-12-28 05:22 your time (UTC+8)". Null when that clock
 * reads UTC at that moment, or when either time cannot be written.
 */
export function formatUnixLocal(seconds: number, toSeconds = false): string | null {
  if (formatUnixUtc(seconds) === null) return null;
  /** Minutes east of UTC. */
  const offset = -new Date(seconds * 1000).getTimezoneOffset();
  const shifted = offset === 0 ? null : formatUnixUtc(seconds + offset * 60, toSeconds);
  if (shifted === null) return null;
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  const rest = minutes === 0 ? "" : `:${String(minutes).padStart(2, "0")}`;
  return `${shifted.slice(0, -" UTC".length)} your time (UTC${offset > 0 ? "+" : "-"}${hours}${rest})`;
}

/** The longest question shown at the top of a market's page. */
const SHORT_QUESTION_CHARS = 200;

/**
 * Whether a spec's question can stand under the market's title: it is short and names no address. A longer one
 * is read under "How it resolves", where every question is shown whole.
 */
export function isShortQuestion(question: string): boolean {
  return Array.from(question).length <= SHORT_QUESTION_CHARS && !/https?:\/\//i.test(question);
}

/** A source address as text: its host and its path, with no user, query or fragment; null when it is not an address. */
export function addressParts(url: string): { host: string; path: string } | null {
  try {
    const u = new URL(url);
    return { host: u.host, path: u.pathname === "/" ? "" : u.pathname };
  } catch {
    return null;
  }
}
