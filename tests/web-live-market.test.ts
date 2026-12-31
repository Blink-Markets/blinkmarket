import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertShowcaseClean } from "./showcase-claims.ts";

// The live market page (Task 8): the pure helpers it adds, the components it draws with, and the files
// that must stay in step with the page. The page itself is exercised in
// tests/browser/live-market.spec.ts against a stubbed API.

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

/** A window as the reader's mapper makes it. */
function liveWindow(i: number, extra: Loose = {}): Loose {
  const scheduledAt = Date.UTC(2026, 10, 1, 16) / 1000 + i * 86_400;
  return {
    key: String(scheduledAt),
    date: new Date(scheduledAt * 1000).toISOString().slice(0, 10),
    consensus: 50 + (i % 7),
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
  // The API returns no snapshot of a source, so the list says nothing about one.
  assert.doesNotMatch(html, /snapshot/i);
});

test("the chart lede says closed windows, and the chart has no last-fill series", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const live = render(ForecastChart, { windows: [liveWindow(0), liveWindow(1)] });
  assert.match(live, /at each closed forecast window, daily and before close\./);
  // The API has no last-fill value.
  assert.doesNotMatch(live, /last fill|No fill|stroke-dasharray/i);
});

test("the chart counts the changed sources the API left out, in the table and the change marker", async () => {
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
});

test("the date labels of a long window list are thinned so they do not overlap, and the latest stays labelled", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const labels = (html: string) => [...html.matchAll(/<text[^>]*text-anchor="middle"[^>]*>(\d{2}-\d{2})<\/text>/g)].map((m) => m[1]!);
  const windows = Array.from({ length: 30 }, (_, i) => liveWindow(i));
  const shown = labels(render(ForecastChart, { windows }));
  assert.ok(shown.length < 30 && shown.length >= 8, `${shown.length} labels`);
  assert.equal(shown.at(-1), windows.at(-1)!.date.slice(5));
  // A short list keeps every label.
  assert.equal(labels(render(ForecastChart, { windows: windows.slice(0, 8) })).length, 8);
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
  // The only links are the site's own: every href is a literal path or the Link of a fixed route, and the one
  // plain anchor goes to a fixed place on this page.
  for (const match of source.matchAll(/\bhref=\{?([^\s>]+)/g)) assert.match(match[1]!, /^"\/markets\/?"\}?$|^\{?withBase\(|^"#res-h"$/, match[0]);
  assert.deepEqual([...source.matchAll(/<a\b[^>]*>/g)].map((match) => match[0]), ['<a href="#res-h">']);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
});

test("the reasoning section draws an agent's words as text: no link, no HTML, no markdown", () => {
  const source = read("components/markets/ForecastReasoning.tsx");
  assert.doesNotMatch(source, /\bhref=|<a\b|<Link\b/);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|markdown-it|react-markdown/);
  assert.match(source, /dir="auto"/);
  assert.match(read("components/markets/ForecastReasoning.module.css"), /white-space:\s*pre-line;[^}]*overflow-wrap:\s*anywhere/);
});

// A fill's transaction is the one link built from published data, and TransactionLink the one place that builds it.
test("a transaction's link has a constant host, and the pages that show one build no other link from data", () => {
  const link = read("components/markets/TransactionLink.tsx");
  assert.deepEqual([...link.matchAll(/\bhref=\S+/g)].map((match) => match[0]), ["href={`${TRANSACTION_URL}${hash}`}"]);
  assert.match(link, /const TRANSACTION_URL = "https:\/\/sepolia\.basescan\.org\/tx\/";/);
  const reasoning = read("components/markets/TradeReasoning.tsx");
  assert.doesNotMatch(reasoning, /\bhref=|<a\b|<Link\b/);
  assert.match(reasoning, /dir="auto"/);
  // The dashboard's links, in every file of it: a market's path, which to-agent.ts builds from an id that isMarketId
  // accepted; a tab of the page; and an agent kept in this browser, whose address opened-agents.ts has checked.
  const dashboard = readdirSync("apps/web/components/dashboard").filter((name) => name.endsWith(".tsx")).map((name) => [name, read(`components/dashboard/${name}`)] as const);
  const links = dashboard.flatMap(([name, source]) => [...source.matchAll(/<(a|Link)\b[^<]*?\bhref=(\{`[^`]*`\}|\{[^}]*\}|"[^"]*")/g)].map((match) => `${name} ${match[1]} ${match[2]}`));
  assert.deepEqual(links.sort(), [
    "AgentCard.tsx a {`#${to}`}",
    "Attention.tsx Link {item.href}",
    "OpenedAgents.tsx Link {`/dashboard/?address=${address}`}",
    "Row.tsx Link {href}",
  ]);
  // No link is made another way, and the rows are handed the paths of the view only.
  assert.equal(dashboard.reduce((n, [, source]) => n + (source.match(/<(?:a|Link)\b/g)?.length ?? 0), 0), links.length);
  for (const [name, source] of dashboard) if (name === "shelves.tsx") assert.deepEqual([...new Set([...source.matchAll(/\bhref=\{([^}]*)\}/g)].map((match) => match[1]))].sort(), ["m.href", "null", "p.href", "t.href"]);
  for (const source of [link, reasoning, ...dashboard.map(([, source]) => source)]) {
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|markdown-it|react-markdown/);
    for (const match of source.matchAll(/<TransactionLink\b[^>]*>/g)) assert.match(match[0], /^<TransactionLink hash=\{(?:fill\.tx|t\.txHash)\} \/>$/);
  }
});

test("the export check lists the live page", () => {
  assert.match(readFileSync("scripts/check-pages-export.mjs", "utf8"), /"markets\/live\/index\.html"/);
});

test("the live page files carry no status words, platform names or invitations, and use the planned wording", () => {
  const files = ["app/markets/live/page.tsx", "components/markets/LiveMarket.tsx", "components/markets/ForecastReasoning.tsx", "components/markets/TradeReasoning.tsx", "components/markets/read-failure.ts"];
  const all = files.map((file) => {
    const source = read(file);
    assertShowcaseClean(source, file);
    // "Trade reasoning" names what agents published about their own trades; no other use of the word is allowed.
    assert.doesNotMatch(source.replace(/\btrade[ -]reasoning\b/gi, ""), /\b(coming soon|sign in|connect|trade|trading)\b/i, file);
    return source;
  }).join("\n");
  for (const text of [
    "No testnet market with this id.",
    "The API could not be reached.",
    "The API is busy; try again in",
    "Try again",
    "Updated ",
    "Base Sepolia testnet",
    "Testnet market",
    "Trade reasoning",
    "Blink checks neither them nor the fills",
  ]) assert.ok(all.includes(text), text);
  // The notice lines of the market page and of the list say when the data was read, and no more.
  for (const source of [all, read("components/markets/LiveMarkets.tsx")]) assert.doesNotMatch(source, /Test assets have no value|Read from the public API/);
  assert.ok(readdirSync("apps/web/app/markets").includes("live"));
});

// ---- The testnet markets section of /markets (Task 9) ----

const TO_VIEW = "apps/web/lib/api/to-view.ts";
const marketItem = (id: string, extra: Loose = {}): Loose => ({
  market: { marketId: id, state: "OPEN", replay: false, finalOutcome: null, ...extra },
  spec: { ok: true, spec: { title: `Title ${id}`, question: "q" } },
});

test("list rows are newest first and link to the live page by a validated id", async () => {
  const view = await load(TO_VIEW);
  const rows = view.toLiveRows([
    marketItem("1", { state: "FINAL" }),
    marketItem("2", { replay: true }),
    { market: { marketId: "3", state: "OPEN", replay: false }, spec: { ok: false, error: "INVALID_SPEC: title: Too small" } },
    marketItem("007"),
    marketItem("0"),
  ]);
  assert.deepEqual(rows.map((r: Loose) => r.id), ["0", "007", "3", "2", "1"]);
  const byId = Object.fromEntries(rows.map((r: Loose) => [r.id, r]));
  assert.equal(byId["2"].href, "/markets/live/?id=2");
  assert.equal(byId["2"].mode, "REPLAY");
  assert.equal(byId["1"].mode, "LIVE");
  assert.equal(byId["1"].state, "Final");
  assert.equal(byId["2"].state, "Open");
  assert.equal(byId["2"].title, "Title 2");
  // A spec that cannot be read gives "Market N", and nothing of its error text.
  assert.equal(byId["3"].title, "Market 3");
  // An id that is not a positive integer without leading zeros gets no link.
  assert.equal(byId["007"].href, null);
  assert.equal(byId["0"].href, null);
  for (const r of rows) assert.equal(r.read, null);
});

test("a page the API already answered newest first keeps its order", async () => {
  const view = await load(TO_VIEW);
  const items = [marketItem("12"), marketItem("11"), marketItem("10")];
  assert.deepEqual(view.toLiveRows(items, 0, "desc").map((r: Loose) => r.id), ["12", "11", "10"]);
  assert.deepEqual(items.map((item) => (item.market as Loose).marketId), ["12", "11", "10"], "the answer itself is left as it was");
});

test("a finished market's state names its outcome, in the list and on its page", async () => {
  const view = await load(TO_VIEW);
  const states = view.toLiveRows([
    marketItem("1", { state: "FINAL", finalOutcome: "YES" }),
    marketItem("2", { state: "FINAL", finalOutcome: "NO" }),
    marketItem("3", { state: "FINAL", finalOutcome: "INVALID" }),
    marketItem("4", { state: "FINAL" }),
    marketItem("5", { state: "PROPOSED" }),
  ]).map((r: Loose) => r.state);
  assert.deepEqual(states, ["Proposed", "Final", "Final · INVALID", "Final · NO", "Final · YES"]);
  // The market page takes the same words from the same place.
  assert.match(read("components/markets/LiveMarket.tsx"), /\{stateLabel\(m, readAt\)\}/);
});

test("the batch asks about the 20 newest markets in any state, newest first, and never about an invalid id", async () => {
  const view = await load(TO_VIEW);
  const states = ["OPEN", "FINAL", "CANCELLED", "DISPUTED", "PROPOSED", "PENDING"];
  const items = Array.from({ length: 25 }, (_, i) => marketItem(String(i + 1), { state: states[i % states.length] }));
  assert.deepEqual(view.idsToRead(view.toLiveRows(items)), Array.from({ length: 20 }, (_, i) => String(25 - i)));
  // An invalid id among the newest is skipped and not replaced by an older market.
  const bad = view.toLiveRows([marketItem("5"), ...Array.from({ length: 19 }, (_, i) => marketItem(String(i + 10))), marketItem("007")]);
  const asked: string[] = view.idsToRead(bad);
  assert.ok(!asked.includes("007") && !asked.includes("5"));
  assert.equal(asked.length, 19);
});

test("every market state is in the group its label says", async () => {
  const view = await load(TO_VIEW);
  const of = (state: string) => view.toLiveRows([marketItem("1", { state })])[0].group;
  assert.deepEqual(
    ["PENDING", "OPEN", "PROPOSED", "DISPUTED", "FINAL", "CANCELLED"].map((state) => [state, of(state)]),
    [["PENDING", "early"], ["OPEN", "open"], ["PROPOSED", "resolving"], ["DISPUTED", "resolving"], ["FINAL", "finished"], ["CANCELLED", "finished"]],
  );
});

test("an open market is Closed and in Resolving from its close on, by the time of the read", async () => {
  const view = await load(TO_VIEW);
  const at = (state: string, readAt: number) => {
    const row = view.toLiveRows([marketItem("1", { state, closeAt: 1_000 })], readAt)[0];
    return [row.state, row.group];
  };
  assert.deepEqual(at("OPEN", 999), ["Open", "open"]);
  assert.deepEqual(at("OPEN", 1_000), ["Closed", "resolving"]);
  assert.deepEqual(at("OPEN", 1_001), ["Closed", "resolving"]);
  // The other states say more than the clock.
  assert.deepEqual(at("PENDING", 2_000), ["Pending", "early"]);
  assert.deepEqual(at("PROPOSED", 2_000), ["Proposed", "resolving"]);
  assert.deepEqual(at("CANCELLED", 2_000), ["Cancelled", "finished"]);
});

test("the time of a batch is the latest clock among its items, and none when no market was computed", async () => {
  const view = await load(TO_VIEW);
  const item = (id: string, asOf: number): Loose => ({ marketId: id, freshness: { asOf }, consensusBps: null });
  assert.equal(view.batchReadAt([item("1", 100), { marketId: "2", error: "UNAVAILABLE" }, item("3", 130), item("4", 90)]), 130);
  assert.equal(view.batchReadAt([{ marketId: "2", error: "UNAVAILABLE" }]), null);
});

const batchEntry = (id: string, bps: number | null, level: string): Loose => ({
  marketId: id,
  freshness: { level, windowsBehind: 1, latestWindow: { answers: 3, analysed: 2, carried: 1, noNote: 0, unfetched: 0 } },
  consensusBps: bps,
});

test("batch items are matched to rows by id; one with an error, or none at all, leaves the row as it was", async () => {
  const view = await load(TO_VIEW);
  const rows = view.toLiveRows([marketItem("1"), marketItem("2"), marketItem("3"), marketItem("4", { state: "FINAL" }), marketItem("5", { state: "FINAL" })]);
  const merged = view.withFreshness(rows, [
    batchEntry("3", 6150, "CURRENT"),
    { marketId: "2", error: "UNAVAILABLE" },
    batchEntry("9", 5000, "STALE"),
    batchEntry("1", null, "NONE"),
    batchEntry("5", 7000, "STALE"),
  ]);
  const byId = Object.fromEntries(merged.map((r: Loose) => [r.id, r]));
  assert.deepEqual(byId["3"].read, { consensus: 61.5, level: "CURRENT", windowsBehind: 1, answers: 3, analysed: 2, unknown: 0 });
  assert.equal(byId["2"].read, null);
  assert.equal(byId["4"].read, null);
  assert.equal(byId["1"].read.consensus, null);
  assert.equal(byId["1"].read.level, "NONE");
  // A finished market has its last consensus.
  assert.equal(byId["5"].read.consensus, 70);
  assert.equal(merged.length, 5);
});

test("a row counts the answers without a note and the answers whose note was not read as unknown", async () => {
  const view = await load(TO_VIEW);
  const rows = view.toLiveRows([marketItem("1"), marketItem("2"), marketItem("3")]);
  const entry = (id: string, latestWindow: Loose): Loose => ({ marketId: id, freshness: { level: "CURRENT", windowsBehind: 0, latestWindow }, consensusBps: 5000 });
  const merged = view.withFreshness(rows, [
    entry("1", { answers: 3, analysed: 0, carried: 0, noNote: 3, unfetched: 0 }),
    entry("2", { answers: 3, analysed: 1, carried: 0, noNote: 1, unfetched: 1 }),
    // More answers than the route reads notes of: the rest are unfetched.
    entry("3", { answers: 8, analysed: 4, carried: 1, noNote: 0, unfetched: 3 }),
  ]);
  const byId = Object.fromEntries(merged.map((r: Loose) => [r.id, [r.read.answers, r.read.analysed, r.read.unknown]]));
  assert.deepEqual(byId, { 1: [3, 0, 3], 2: [3, 1, 2], 3: [8, 4, 3] });
});

test("a row's words do not count an answer of unknown status as not analysed", async () => {
  const { analysisWords } = await load(VIEW_PATH);
  // Nothing unknown: the words as before.
  assert.equal(analysisWords({ answers: 3, analysed: 2, unknown: 0 }), "2 of 3 answers analysed (reported)");
  assert.equal(analysisWords({ answers: 3, analysed: 0, unknown: 0 }), "0 of 3 answers analysed (reported)");
  assert.equal(analysisWords({ answers: 1, analysed: 1, unknown: 0 }), "1 of 1 answer analysed (reported)");
  assert.equal(analysisWords({ answers: 0, analysed: 0, unknown: 0 }), "0 of 0 answers analysed (reported)");
  // Every answer unknown.
  assert.equal(analysisWords({ answers: 3, analysed: 0, unknown: 3 }), "3 answers, analysis status unknown");
  assert.equal(analysisWords({ answers: 1, analysed: 0, unknown: 1 }), "1 answer, analysis status unknown");
  // Some unknown, also when they are the answers past the notes the route reads.
  assert.equal(analysisWords({ answers: 3, analysed: 1, unknown: 2 }), "1 of 3 answers analysed, 2 unknown (reported)");
  assert.equal(analysisWords({ answers: 3, analysed: 0, unknown: 2 }), "0 of 3 answers analysed, 2 unknown (reported)");
  assert.equal(analysisWords({ answers: 8, analysed: 4, unknown: 3 }), "4 of 8 answers analysed, 3 unknown (reported)");
});

test("the markets page reads the API only through a dynamic import, inside the live section", () => {
  const section = read("components/markets/LiveMarkets.tsx");
  assert.match(section, /^"use client";/);
  // The reader and the mapper (and so zod and the schemas) are loaded with import(), never statically.
  assert.match(section, /import\(\s*["']\.\.\/\.\.\/lib\/api\/reader\.ts["']\s*\)/);
  assert.match(section, /import\(\s*["']\.\.\/\.\.\/lib\/api\/to-view\.ts["']\s*\)/);
  for (const file of ["components/markets/LiveMarkets.tsx", "components/markets/read-failure.ts", "components/markets/recent-reads.ts", "components/markets/Skeleton.tsx", "app/markets/page.tsx", "app/page.tsx"]) {
    const source = read(file);
    for (const m of source.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s*["']([^"']+)["']/gms)) {
      // The page opens the connection to the API's origin, which the config names: it imports nothing itself.
      if (file === "app/markets/page.tsx" && m[1] === "../../lib/api/config.ts") continue;
      assert.doesNotMatch(m[1]!, /lib\/api\/|@blink\/schemas|["']zod["']/, `${file}: ${m[0]}`);
    }
  }
});

test("the home page shows the newest testnet markets through the same list, and links to all of them", () => {
  const home = read("app/page.tsx");
  assert.match(home, /<LiveMarkets newest=\{3\} \/>/);
  assert.match(home, /Testnet markets/);
  assert.match(home, /<Link href="\/markets">All testnet markets →<\/Link>/);
});

test("the live section draws no link from data the API returned but the internal live market link", () => {
  const source = read("components/markets/LiveMarkets.tsx");
  assert.doesNotMatch(source, /<a\b/);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
  // Every href is the validated row link, or the site's own /markets path.
  for (const match of source.matchAll(/\bhref=\{?([^\s>]+)/g)) assert.match(match[1]!, /^\{?row\.href\}?$|^"\/markets\/?"\}?$/, match[0]);
});

test("the markets page is the testnet markets list", () => {
  const page = read("app/markets/page.tsx");
  assert.match(page, /<LiveMarkets \/>/);
  assert.match(page, /Testnet markets/);
  assert.match(read("components/markets/LiveMarkets.tsx"), /No testnet markets yet\./);
});

test("a kept read is old after 30 seconds, is not replaced by an earlier one, and only so many are kept", async () => {
  const { RecentReads, FRESH_MS } = await load("apps/web/components/markets/recent-reads.ts");
  assert.equal(FRESH_MS, 30_000);
  const reads = new RecentReads(2);
  assert.equal(reads.peek("a"), undefined);
  assert.equal(reads.isOld("a", 0), true, "nothing kept has to be read");
  reads.keep("a", "first", 1_000);
  assert.equal(reads.isOld("a", 31_000), false);
  assert.equal(reads.isOld("a", 31_001), true);
  reads.keep("a", "late answer of an earlier read", 500);
  assert.equal(reads.peek("a"), "first");
  reads.keep("b", "b", 2_000);
  reads.keep("a", "second", 3_000);
  // "b" is now the one kept longest ago.
  reads.keep("c", "c", 4_000);
  assert.deepEqual(["a", "b", "c"].map((key) => reads.peek(key)), ["second", undefined, "c"]);
});

test("rows added to a kept read change what it holds and not how old it is", async () => {
  const { RecentReads } = await load("apps/web/components/markets/recent-reads.ts");
  const reads = new RecentReads(2);
  reads.add("a", "nothing was kept");
  assert.equal(reads.peek("a"), undefined);
  reads.keep("a", "one page", 1_000);
  reads.add("a", "two pages");
  assert.equal(reads.peek("a"), "two pages");
  assert.equal(reads.isOld("a", 31_001), true);
  assert.equal(reads.isOld("a", 31_000), false);
  // A read that began after the one kept still replaces it.
  reads.keep("a", "read anew", 1_001);
  assert.equal(reads.peek("a"), "read anew");
});

test("an incomplete read is always old, and is kept in the order the reads began", async () => {
  const { RecentReads } = await load("apps/web/components/markets/recent-reads.ts");
  const reads = new RecentReads(2);
  reads.keep("a", "the later read", 2_000, true);
  assert.equal(reads.isOld("a", 2_000), true);
  reads.keep("a", "the earlier read", 1_000, true);
  assert.equal(reads.peek("a"), "the later read");
  // A read that began before it does not replace it, complete or not.
  reads.keep("a", "an earlier complete read", 1_500);
  assert.equal(reads.peek("a"), "the later read");
  reads.keep("a", "a complete read", 3_000);
  assert.equal(reads.peek("a"), "a complete read");
  assert.equal(reads.isOld("a", 3_000), false);
});

test("a failure that is not the reader's own is told as an API that cannot be reached", async () => {
  const { failureOf } = await load("apps/web/components/markets/read-failure.ts");
  const { ReaderError } = await load("apps/web/lib/api/reader.ts");
  assert.deepEqual(failureOf(new ReaderError("RATE_LIMITED", { retryAfterSeconds: 7 })), { kind: "RATE_LIMITED", retryAfterSeconds: 7 });
  assert.equal(failureOf(new TypeError("Failed to fetch")).kind, "UNREACHABLE");
});
