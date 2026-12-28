import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The view type that the market components draw from, its pure helpers, and the components that show a
// market read from the public API. The website shows no invented market: the last tests pin that.

const VIEW_PATH = "apps/web/content/market-view.ts";
type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
// The components are .tsx files with CSS modules: they load through a non-literal specifier so the
// root type check does not follow them, and a hook stands in for the CSS modules (a class name is its key).
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_t, k) => String(k) });" };
    return nextLoad(url, context);
  },
});
const load = (path: string): Promise<Loose> => import(pathToFileURL(resolve(path)).href);
const webRequire = createRequire(pathToFileURL(resolve("apps/web/package.json")).href);

function renderer(): (component: unknown, props: object) => string {
  const React = webRequire("react");
  // The root tsconfig has no JSX setting, so tsx compiles the web components with the classic runtime.
  (globalThis as Loose).React = React;
  const { renderToStaticMarkup } = webRequire("react-dom/server");
  return (component, props) => renderToStaticMarkup(React.createElement(component, props));
}

/** One window per consensus value, a day apart from 2026-11-01. */
function windowsOf(values: readonly (number | null)[], extra: Record<number, Loose> = {}): Loose[] {
  return values.map((consensus, i) => {
    const scheduledAt = Date.UTC(2026, 10, 1 + i, 16) / 1000;
    return {
      key: String(scheduledAt),
      date: new Date(scheduledAt * 1000).toISOString().slice(0, 10),
      consensus,
      forecasters: 2,
      analysed: 1,
      carried: 1,
      noNote: 0,
      unfetched: 0,
      changes: [],
      changesOmitted: 0,
      firstChecked: 0,
      ...extra[i],
    };
  });
}

const change = { source: "https://example.org/a/page", since: "2026-11-01T10:00:00Z", observedAt: "2026-11-02T10:00:00Z", witnesses: 1 };

test("market-view.ts and ForecastChart.tsx import neither @blink/schemas nor zod", () => {
  for (const file of [VIEW_PATH, "apps/web/components/markets/ForecastChart.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /@blink\/schemas|["']zod["']/, file);
  }
});

test("formatUtc writes the minute of an ISO time and refuses a date with no time", async () => {
  const view = await load(VIEW_PATH);
  assert.equal(view.formatUtc("2026-10-31T16:00:00Z"), "2026-10-31 16:00 UTC");
  assert.throws(() => view.formatUtc("2026-10-31"));
});

test("yAxisBounds is a 10-point grid containing every value", async () => {
  const view = await load(VIEW_PATH);
  assert.deepEqual(view.yAxisBounds(windowsOf([55, 58.8, 62.4])), { lo: 50, hi: 70, ticks: [50, 60, 70] });
  assert.deepEqual(view.yAxisBounds(windowsOf([1, 99])), { lo: 0, hi: 100, ticks: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] });
  for (const values of [[45, 41.2], [23, null, 18.9], [50], [0], [100]]) {
    const { lo, hi, ticks } = view.yAxisBounds(windowsOf(values));
    assert.ok(lo % 10 === 0 && hi % 10 === 0 && hi > lo && ticks.length >= 2, String(values));
    for (const v of values) if (v !== null) assert.ok(v >= lo && v <= hi, String(values));
  }
  // No value at all: the axis does not become NaN.
  assert.deepEqual(view.yAxisBounds(windowsOf([null])), { lo: 0, hi: 100, ticks: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] });
});

test("chartAriaLabel names the first and last consensus and how many windows had a changed source", async () => {
  const view = await load(VIEW_PATH);
  assert.equal(
    view.chartAriaLabel(windowsOf([55, 58.8, 62.4], { 1: { changes: [change] } })),
    "Line chart of the probability of YES from 2026-11-01 to 2026-11-03: consensus moves from 55.0% to 62.4%. Sources changed (reported) in 1 of 3 windows.",
  );
  assert.match(view.chartAriaLabel(windowsOf([null, null])), /no window has a consensus/);
  assert.doesNotMatch(view.chartAriaLabel(windowsOf([55, null, 60])), /NaN|null/);
  assert.equal(view.chartAriaLabel([]), "Line chart of consensus (no data).");
});

test("a window with a null consensus leaves a gap in the consensus path and has no point", async () => {
  const view = await load(VIEW_PATH);
  const x = (i: number) => i * 10;
  const y = (v: number) => 100 - v;
  assert.equal(view.linePath([10, 20, 30], x, y), "M0 90 L10 80 L20 70");
  assert.equal(view.linePath([10, null, 30, 40], x, y), "M0 90  M20 70 L30 60");
  assert.equal(view.linePath([null, null], x, y).trim(), "");
  assert.equal(view.consensusForecast({ consensus: 62.4 }), 62.4);
  assert.equal(view.consensusForecast({ consensus: null }), null);

  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const html = renderer()(ForecastChart, { windows: windowsOf([55, 55, 58, null, 60, 61]) });
  const consensusPath = /<path d="([^"]*)"[^>]*stroke="#2148B8"/.exec(html);
  assert.ok(consensusPath, "the consensus path");
  assert.equal(consensusPath[1]!.match(/M/g)?.length, 2, "one gap splits the path in two");
  assert.equal(html.match(/data-testid="chart-point"/g)?.length, 5, "no point for the empty window");
  assert.doesNotMatch(html, /NaN/);
  assert.match(html, /No answers/);
});

test("FreshnessLine shows the unknown-analysis-status span only when noNote + unfetched > 0", async () => {
  const render = renderer();
  const { FreshnessLine } = await load("apps/web/components/markets/FreshnessLine.tsx");
  const props = (latest: Loose) => ({
    freshness: { level: "CURRENT", windowsBehind: 0, latestWindow: { answers: 3, analysed: 2, carried: 1, noNote: 0, unfetched: 0, ...latest } },
    open: true,
    lastWindow: "2026-11-06",
    changedSources: 0,
  });
  assert.doesNotMatch(render(FreshnessLine, props({})), /unknown analysis status/);
  assert.match(render(FreshnessLine, props({ noNote: 1 })), /<span>1 answer with unknown analysis status<\/span>/);
  assert.match(render(FreshnessLine, props({ unfetched: 1 })), /<span>1 answer with unknown analysis status<\/span>/);
  assert.match(render(FreshnessLine, props({ noNote: 2, unfetched: 1 })), /<span>3 answers with unknown analysis status<\/span>/);
});

test("FreshnessLine counts the changed sources, singular and plural", async () => {
  const render = renderer();
  const { FreshnessLine } = await load("apps/web/components/markets/FreshnessLine.tsx");
  const line = (changedSources: number) =>
    render(FreshnessLine, {
      freshness: { level: "CURRENT", windowsBehind: 0, latestWindow: { answers: 3, analysed: 2, carried: 1, noNote: 0, unfetched: 0 } },
      open: true,
      lastWindow: "2026-11-06",
      changedSources,
    });
  assert.match(line(0), /<span>0 sources changed \(reported\)<\/span>/);
  assert.match(line(1), /<span>1 source changed \(reported\)<\/span>/);
  assert.match(line(3), /<span>3 sources changed \(reported\)<\/span>/);
});

// What the public API answers for a market whose notes are not in the expected format.
const unreadNotes = { forecasters: 3, analysed: 0, carried: 0, noNote: 3 };

test("windowStatus is analysed, carried only when every answer carried, and unknown otherwise", async () => {
  const view = await load(VIEW_PATH);
  const status = (w: Loose) => view.windowStatus({ forecasters: 3, analysed: 0, carried: 0, ...w });
  assert.equal(status({ analysed: 3 }), "analysed");
  assert.equal(status({ analysed: 1, carried: 2 }), "analysed", "one new analysis is enough");
  assert.equal(status({ analysed: 1 }), "analysed", "also next to unknown answers");
  assert.equal(status({ carried: 3 }), "carried");
  assert.equal(status({}), "unknown", "no readable note");
  assert.equal(status({ carried: 2 }), "unknown", "carried and unknown mixed");
  assert.equal(status({ forecasters: 0 }), "unknown", "no answers: nothing was carried forward");
});

const pointsOf = (html: string) => [...html.matchAll(/<circle [^>]*data-testid="chart-point"[^>]*>/g)].map(([tag]) => ({
  status: /data-status="([^"]*)"/.exec(tag)?.[1],
  carried: /data-carried="([^"]*)"/.exec(tag)?.[1],
  fill: /fill="([^"]*)"/.exec(tag)?.[1],
}));
const headersOf = (html: string) => [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);

async function chartHtml(windows: Loose[]): Promise<string> {
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  // React separates adjacent text parts with a comment in server HTML.
  return renderer()(ForecastChart, { windows }).replaceAll("<!-- -->", "");
}

test("a window whose notes could not be read is not drawn or counted as carried forward", async () => {
  const html = await chartHtml(windowsOf([55, 58], { 0: unreadNotes, 1: { ...unreadNotes, noNote: 2, unfetched: 1 } }));
  const points = pointsOf(html);
  assert.equal(points.length, 2);
  for (const point of points) {
    assert.equal(point.status, "unknown");
    assert.equal(point.carried, "false");
    assert.notEqual(point.fill, "#FFFFFF", "not the hollow point");
    assert.notEqual(point.fill, "#2148B8", "not the filled point");
  }
  assert.match(html, /Analysis status unknown<\/span>/);
  assert.deepEqual(headersOf(html), ["Window", "Consensus", "Signed forecasts", "New analysis / carried / unknown", "Sources changed"]);
  assert.equal(html.match(/>0 \/ 0 \/ 3<\/td>/g)?.length, 2, "noNote and unfetched are both unknown");
  assert.match(html, /Unknown means that no note read for the answer states, in the expected format, whether it is a new analysis\./);
});

test("the server HTML draws the wide chart, 1000 units across", async () => {
  const html = await chartHtml(windowsOf([55, 58]));
  assert.match(html, /<svg viewBox="0 0 1000 340"/);
  assert.match(html, /<circle [^>]*cx="850"[^>]*r="4"/, "the latest window, with the wide right margin");
});

test("the chart adds no words about unknown status when every answer's status is known", async () => {
  const html = await chartHtml(windowsOf([55, 58, null], { 1: { analysed: 0, carried: 2 }, 2: { forecasters: 0, analysed: 0, carried: 0 } }));
  assert.deepEqual(pointsOf(html), [
    { status: "analysed", carried: "false", fill: "#2148B8" },
    { status: "carried", carried: "true", fill: "#FFFFFF" },
  ]);
  assert.doesNotMatch(html, /unknown(?!")/i);
  assert.deepEqual(headersOf(html), ["Window", "Consensus", "Signed forecasts", "New analysis / carried", "Sources changed"]);
  assert.match(html, />0 \/ 2<\/td>/);
});

test("an unknown answer in an analysed window is counted, without an unknown point or legend entry", async () => {
  const html = await chartHtml(windowsOf([55, 58], { 1: { forecasters: 3, noNote: 1 } }));
  assert.deepEqual(pointsOf(html).map((p) => p.status), ["analysed", "analysed"]);
  assert.doesNotMatch(html, /Analysis status unknown/);
  assert.match(html, />1 \/ 1 \/ 0<\/td>/);
  assert.match(html, />1 \/ 1 \/ 1<\/td>/);
  assert.match(html, /Unknown means that no note read/);
});

test("the change list is newest first, and a window with no change says so", async () => {
  const render = renderer();
  const { EvidenceChanges } = await load("apps/web/components/markets/EvidenceChanges.tsx");
  const later = { ...change, source: "https://example.org/b", observedAt: "2026-11-03T10:00:00Z" };
  const html = render(EvidenceChanges, { windows: windowsOf([55, 58, 60], { 1: { changes: [change] }, 2: { changes: [later] } }) });
  assert.deepEqual([...html.matchAll(/data-observed="([^"]+)"/g)].map((m) => m[1]), ["2026-11-03T10:00:00Z", "2026-11-02T10:00:00Z"]);
  assert.match(html, /changed between 2026-11-01 10:00 UTC and 2026-11-02 10:00 UTC \(reported\)/);
  assert.match(render(EvidenceChanges, { windows: windowsOf([55]) }), /No source change was reported in these windows\./);
});

test("two windows on one date with different keys both list their changes", async () => {
  const { EvidenceChanges } = await load("apps/web/components/markets/EvidenceChanges.tsx");
  const [a, b] = windowsOf([60, 60], { 0: { changes: [change] }, 1: { changes: [{ ...change, observedAt: "2026-11-02T12:00:00Z" }] } });
  const html = renderer()(EvidenceChanges, { windows: [a, { ...b, date: a!.date }] });
  assert.equal(html.match(/data-testid="change"/g)?.length, 2);
});

// ---- The website shows only markets read from the public API ----

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(path) ? [path] : [];
  });
}

test("no page, component or content file shows a sample market", () => {
  const files = ["app", "components", "content", "lib"].flatMap((dir) => sources(join("apps/web", dir)));
  assert.ok(files.length > 30, "the scan must see the website sources");
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /sample[- ]?(market|data|row|freshness)|REPLAY sample|fictional|example\.com\/fixture-only/i, file);
  }
});

test("the only market pages are the list and the live page", () => {
  assert.deepEqual(readdirSync("apps/web/app/markets").sort(), ["live", "page.module.css", "page.tsx"]);
  assert.ok(!existsSync("apps/web/content/sample-markets.ts"));
  assert.doesNotMatch(readFileSync("scripts/check-pages-export.mjs", "utf8"), /markets\/sample/);
});

test("the home page sends the reader to the markets list", () => {
  assert.match(readFileSync("apps/web/components/home/Hero.tsx", "utf8"), /<Link href="\/markets"[^>]*>Browse markets<\/Link>/);
});

test("a question is for the top of a market's page only when it is short and names no address", async () => {
  const { isShortQuestion } = await load(VIEW_PATH);
  assert.equal(isShortQuestion("Will Base Sepolia remain operational above block 67467469 before market close?"), true);
  assert.equal(isShortQuestion("x".repeat(200)), true);
  assert.equal(isShortQuestion("x".repeat(201)), false);
  // Characters, not UTF-16 units.
  assert.equal(isShortQuestion("\u{1F600}".repeat(200)), true);
  assert.equal(isShortQuestion("\u{1F600}".repeat(201)), false);
  for (const address of ["http://example.com", "https://example.com/a", "HTTPS://EXAMPLE.COM"]) {
    assert.equal(isShortQuestion(`Is ${address} up?`), false, address);
  }
  // A name without a scheme is not what the rule is about.
  assert.equal(isShortQuestion("Will github.com/nodejs/node get 5 commits?"), true);
});

test("a time is written to the minute, or to the second where it decides the result", async () => {
  const { formatUnixUtc } = await load(VIEW_PATH);
  const at = Date.UTC(2026, 11, 27, 21, 22, 49) / 1000;
  assert.equal(formatUnixUtc(at), "2026-12-27 21:22 UTC");
  assert.equal(formatUnixUtc(at, true), "2026-12-27 21:22:49 UTC");
  assert.equal(formatUnixUtc(-1, true), null);
});

/** Runs `read` with the process in the time zone `zone`: Node reads TZ again when it is set. */
function inZone<T>(zone: string, read: () => T): T {
  const before = process.env["TZ"];
  process.env["TZ"] = zone;
  try {
    return read();
  } finally {
    if (before === undefined) delete process.env["TZ"];
    else process.env["TZ"] = before;
  }
}

test("the visitor's own time carries the offset of that date, and there is none on UTC", async () => {
  const { formatUnixLocal } = await load(VIEW_PATH);
  const winter = Date.UTC(2026, 11, 27, 21, 22, 49) / 1000;
  const summer = Date.UTC(2026, 6, 1, 12, 0, 0) / 1000;
  const cases: [string, number, string | null][] = [
    ["Asia/Taipei", winter, "2026-12-28 05:22 your time (UTC+8)"],
    ["Asia/Kolkata", winter, "2026-12-28 02:52 your time (UTC+5:30)"],
    // Newfoundland: half an hour, and daylight saving in summer only.
    ["America/St_Johns", winter, "2026-12-27 17:52 your time (UTC-3:30)"],
    ["America/St_Johns", summer, "2026-07-01 09:30 your time (UTC-2:30)"],
    ["America/New_York", winter, "2026-12-27 16:22 your time (UTC-5)"],
    ["America/New_York", summer, "2026-07-01 08:00 your time (UTC-4)"],
    ["Asia/Kathmandu", winter, "2026-12-28 03:07 your time (UTC+5:45)"],
    // London is on UTC in winter and not in summer.
    ["Europe/London", winter, null],
    ["Europe/London", summer, "2026-07-01 13:00 your time (UTC+1)"],
    ["UTC", winter, null],
    ["UTC", summer, null],
  ];
  for (const [zone, at, text] of cases) assert.equal(inZone(zone, () => formatUnixLocal(at)), text, `${zone} ${at}`);
  assert.equal(inZone("Asia/Taipei", () => formatUnixLocal(winter, true)), "2026-12-28 05:22:49 your time (UTC+8)");
  // A time no date can write, here or on the visitor's clock.
  assert.equal(inZone("Asia/Taipei", () => formatUnixLocal(Number.MAX_SAFE_INTEGER)), null);
  assert.equal(inZone("Asia/Taipei", () => formatUnixLocal(Date.UTC(9999, 11, 31, 23) / 1000)), null);
  assert.equal(inZone("America/New_York", () => formatUnixLocal(0)), null);
});

test("an address is its host and path as text, without query or fragment", async () => {
  const { addressParts } = await load(VIEW_PATH);
  assert.deepEqual(addressParts("https://www.ndbc.noaa.gov/data/realtime2/51001.txt"), { host: "www.ndbc.noaa.gov", path: "/data/realtime2/51001.txt" });
  assert.deepEqual(addressParts("https://sepolia.basescan.org"), { host: "sepolia.basescan.org", path: "" });
  assert.deepEqual(addressParts("https://user:secret@example.com:8443/a?token=SECRET#frag"), { host: "example.com:8443", path: "/a" });
  // A look-alike host is written in the form that cannot be mistaken.
  assert.equal(addressParts("https://аpple.com/x").host.startsWith("xn--"), true);
  assert.equal(addressParts("not an address"), null);
});
