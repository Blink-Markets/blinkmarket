import { isHttpsUrl, type MarketFreshness } from "@blink/schemas";
import type { ChangeView, WindowView } from "../../content/market-view.ts";

// Maps the freshness route's windows to the view the chart and the change list draw from. A live
// change carries no summary, moves or snapshot: those fields stay absent, and the component shows no
// line for them.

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
      // The API has no last-fill value.
      lastFill: null,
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
