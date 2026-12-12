import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { findMarket, sampleMarkets } from "../apps/web/content/sample-markets.ts";
import { assertShowcaseClean } from "./showcase-claims.ts";

// The live market page (Task 8): the pure helpers it adds, the changes to the shared components that
// keep sample pages as they were, and the files that must stay in step with the page. The page itself
// is exercised in tests/browser/live-market.spec.ts against a stubbed API.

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
  (globalThis as Loose).React = React;
  const { renderToStaticMarkup } = webRequire("react-dom/server");
  return (component, props) => renderToStaticMarkup(React.createElement(component, props));
}

const read = (path: string) => readFileSync(join("apps/web", path), "utf8");
const VIEW_PATH = "apps/web/content/market-view.ts";

/** A window as the reader's mapper makes it: no summary, moves or snapshot, and no last fill. */
function liveWindow(i: number, extra: Loose = {}): Loose {
  const scheduledAt = Date.UTC(2026, 10, 1, 16) / 1000 + i * 86_400;
  return {
    key: String(scheduledAt),
    date: new Date(scheduledAt * 1000).toISOString().slice(0, 10),
    consensus: 50 + (i % 7),
    lastFill: null,
    forecasters: 3,
    analysed: 2,
    carried: 1,
    noNote: 0,
    unfetched: 0,
    changes: [],
    changesOmitted: 0,
    firstChecked: 0,
    ...extra,
  };
}

const liveChange = { source: "https://example.org/a/page?x=1#y", since: "2026-11-04T10:00:00Z", observedAt: "2026-11-05T10:00:00Z", witnesses: 2 };

test("formatUnixUtc writes a UTC minute and refuses a time with no four-digit-year form", async () => {
  const view = await load(VIEW_PATH);
  assert.equal(view.formatUnixUtc(Date.UTC(2026, 11, 4, 16, 5, 59) / 1000), "2026-12-04 16:05 UTC");
  assert.equal(view.formatUnixUtc(0), "1970-01-01 00:00 UTC");
  assert.equal(view.formatUnixUtc(1e16), null);
  assert.equal(view.formatUnixUtc(Number.MAX_SAFE_INTEGER), null);
  assert.equal(view.formatUnixUtc(-1), null);
  assert.equal(view.formatUnixUtc(Number.NaN), null);
  assert.doesNotMatch(readFileSync(VIEW_PATH, "utf8"), /@blink\/schemas|["']zod["']/, "the view module stays free of the schemas");
});

test("the snapshot sentence of the change list shows only where a snapshot line is shown", async () => {
  const render = renderer();
  const { EvidenceChanges } = await load("apps/web/components/markets/EvidenceChanges.tsx");
  const sentence = "Reported by the forecasters; an archived snapshot can be checked against its hash.";
  // A live change has no snapshot field: no sentence.
  const live = render(EvidenceChanges, { windows: [liveWindow(0, { changes: [liveChange] })] });
  assert.match(live, /data-testid="change"/);
  assert.doesNotMatch(live, /archived snapshot|Snapshot/);
  // The live list with no change says so, with no sentence either.
  assert.doesNotMatch(render(EvidenceChanges, { windows: [liveWindow(0)] }), /archived snapshot/);
  // Every sample page keeps the sentence, whether or not it lists a change.
  for (const m of sampleMarkets) {
    assert.ok(render(EvidenceChanges, { windows: m.windows, sample: true }).includes(sentence), m.id);
  }
  // A change that carries a snapshot (or a null one) brings the sentence back, sample or not.
  const withHash = render(EvidenceChanges, { windows: [liveWindow(0, { changes: [{ ...liveChange, snapshot: "0xabcd…ef01" }] })] });
  assert.ok(withHash.includes(sentence));
});

test("a live change shows its address as host and path text, never a link, and the changes the API left out", async () => {
  const render = renderer();
  const { EvidenceChanges } = await load("apps/web/components/markets/EvidenceChanges.tsx");
  const html = render(EvidenceChanges, { windows: [liveWindow(0, { changes: [liveChange], changesOmitted: 2 }), liveWindow(1, { changesOmitted: 1 }), liveWindow(2)] });
  assert.match(html, /<b>example\.org<\/b>/);
  assert.match(html, />\/a\/page</);
  assert.doesNotMatch(html, /<a[\s>]|href=/);
  assert.doesNotMatch(html, /x=1|#y/, "the query and the fragment are not shown");
  assert.match(html, /seen in 2 answers \(reported\)/i);
  assert.match(html, /2 more changed sources \(reported\)/);
  assert.match(html, /1 more changed source \(reported\)/);
  assert.equal(html.match(/data-testid="changes-omitted"/g)?.length, 2, "only a window with something omitted says so");
  // A sample change has no witnesses and no omitted count: neither line appears.
  const sample = render(EvidenceChanges, { windows: findMarket("sample-01")!.windows, sample: true });
  assert.doesNotMatch(sample, /seen in|more changed source|changes-omitted/i);
});

test("the chart lede says closed windows for a live market and keeps the sample wording for a sample", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const live = render(ForecastChart, { windows: [liveWindow(0), liveWindow(1)] });
  assert.match(live, /at each closed forecast window, daily and before close\./);
  assert.doesNotMatch(live, /daily forecast window|sample/i);
  const sample = render(ForecastChart, { windows: findMarket("sample-01")!.windows, sample: true });
  assert.match(sample, /at each daily forecast window \(sample data\)\. The axis shows 40–70%\./);
});

test("the chart counts the changed sources the API left out, in the table and the change marker, and a sample is unchanged", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  // A capped window: five entries returned, one more omitted. Six sources changed in all.
  const five = Array.from({ length: 5 }, () => liveChange);
  const capped = render(ForecastChart, { windows: [liveWindow(0, { changes: five, changesOmitted: 1 }), liveWindow(1)] });
  const cells = [...capped.matchAll(/<td class="num">(\d+)<\/td><\/tr>/g)].map((m) => m[1]);
  assert.deepEqual(cells, ["6", "0"], "the table's Sources changed column adds the omitted count");
  // The change marker still draws for a window with only omitted changes.
  const onlyOmitted = render(ForecastChart, { windows: [liveWindow(0, { changes: [], changesOmitted: 3 })] });
  assert.match(onlyOmitted, /data-testid="chart-change-marker"/);
  assert.deepEqual([...onlyOmitted.matchAll(/<td class="num">(\d+)<\/td><\/tr>/g)].map((m) => m[1]), ["3"]);
  // A sample window has no changesOmitted: its count is its list length.
  const sample = findMarket("sample-01")!;
  const html = render(ForecastChart, { windows: sample.windows, sample: true });
  const counts = [...html.matchAll(/<td class="num">(\d+)<\/td><\/tr>/g)].map((m) => Number(m[1]));
  assert.deepEqual(counts, sample.windows.map((w: Loose) => w.changes.length));
});

test("the last fill series, legend entry, column and note appear only when some window has a fill", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const view = await load(VIEW_PATH);
  const live = render(ForecastChart, { windows: [liveWindow(0), liveWindow(1)] });
  assert.doesNotMatch(live, /Last fill|last fill|stroke-dasharray|No fill/);
  assert.doesNotMatch(view.chartAriaLabel([liveWindow(0), liveWindow(1)]), /last fill/);
  // One window with a fill brings all of it back.
  const filled = render(ForecastChart, { windows: [liveWindow(0), liveWindow(1, { lastFill: 52 })] });
  assert.match(filled, /Last fill/);
  assert.match(filled, /stroke-dasharray/);
  assert.match(view.chartAriaLabel([liveWindow(0), liveWindow(1, { lastFill: 52 })]), /last fill shown/);
  // Every sample has a fill somewhere: its chart is unchanged.
  for (const m of sampleMarkets) {
    const html = render(ForecastChart, { windows: m.windows, sample: true });
    assert.match(html, /Last fill/, m.id);
    assert.match(html, /stroke-dasharray/, m.id);
    assert.match(view.chartAriaLabel(m.windows), /last fill shown/, m.id);
  }
});

test("the date labels of a long window list are thinned so they do not overlap, and the latest stays labelled", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const labels = (html: string) => [...html.matchAll(/<text[^>]*text-anchor="middle"[^>]*>(\d{2}-\d{2})<\/text>/g)].map((m) => m[1]!);
  const windows = Array.from({ length: 30 }, (_, i) => liveWindow(i));
  const shown = labels(render(ForecastChart, { windows }));
  assert.ok(shown.length < 30 && shown.length >= 8, `${shown.length} labels`);
  assert.equal(shown.at(-1), windows.at(-1)!.date.slice(5));
  for (const m of sampleMarkets) assert.equal(labels(render(ForecastChart, { windows: m.windows, sample: true })).length, m.windows.length, m.id);
});

// ---- Files that stay in step with the page ----

test("the live page is a pre-built page that reads the id inside Suspense, is not indexed and is not in the sitemap", () => {
  const page = read("app/markets/live/page.tsx");
  assert.match(page, /<Suspense/);
  assert.match(page, /robots:\s*\{\s*index:\s*false/);
  assert.match(page, /needs JavaScript/);
  const component = read("components/markets/LiveMarket.tsx");
  assert.match(component, /^"use client";/);
  assert.match(component, /useSearchParams\(\)/);
  assert.doesNotMatch(read("app/sitemap.ts"), /markets\/live/);
  assert.ok(existsSync("apps/web/app/markets/live/page.tsx"));
});

test("the live market component draws no link from data the API returned", () => {
  const source = read("components/markets/LiveMarket.tsx");
  // The only links are the site's own: every href is a literal path or the Link of a fixed route.
  for (const match of source.matchAll(/\bhref=\{?([^\s>]+)/g)) assert.match(match[1]!, /^"\/markets\/?"\}?$|^\{?withBase\(/, match[0]);
  assert.doesNotMatch(source, /<a\b/);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
});

test("the export check lists the live page", () => {
  assert.match(readFileSync("scripts/check-pages-export.mjs", "utf8"), /"markets\/live\/index\.html"/);
});

test("the live page files carry no status words, platform names or invitations, and use the planned wording", () => {
  const files = ["app/markets/live/page.tsx", "components/markets/LiveMarket.tsx"];
  const all = files.map((file) => {
    const source = read(file);
    assertShowcaseClean(source, file);
    assert.doesNotMatch(source, /\b(coming soon|sign in|connect|trade|trading)\b/i, file);
    return source;
  }).join("\n");
  for (const text of [
    "No testnet market with this id.",
    "The API could not be reached.",
    "The API is busy; try again in",
    "Try again",
    "Read from the public API at",
    "Base Sepolia testnet",
    "Test assets have no value",
    "Testnet market",
  ]) assert.ok(all.includes(text), text);
  assert.ok(readdirSync("apps/web/app/markets").includes("live"));
});
