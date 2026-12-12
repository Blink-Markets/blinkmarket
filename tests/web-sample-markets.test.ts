import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { computeFreshness } from "../packages/schemas/src/index.ts";
import { sampleFreshness, sampleWindowSummaries } from "../apps/web/content/sample-freshness.ts";
import {
  sampleMarkets,
  marketQuestion,
  formatBpsPercent,
  stateLabel,
  findMarket,
  consensusForecast,
  formatUtc,
  entitySlug,
  yAxisBounds,
  chartAriaLabel,
  lifecycleSteps,
  stateDetail,
  resolutionRule,
  frozenSpec,
  possessive,
  windowScheduledAt,
  isoToUnix,
} from "../apps/web/content/sample-markets.ts";

test("sample markets are REPLAY-only with unique ids and valid bps", () => {
  assert.ok(sampleMarkets.length >= 6);
  assert.equal(new Set(sampleMarkets.map((m) => m.id)).size, sampleMarkets.length);
  for (const m of sampleMarkets) {
    assert.equal(m.mode, "REPLAY");
    assert.ok(m.forecastBps >= 0 && m.forecastBps <= 10_000, m.id);
    assert.ok(m.thresholdBps > 0 && m.thresholdBps < 10_000, m.id);
    assert.match(m.updatedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(m.fiscalPeriod, /^FY\d{4}Q[1-4]$/);
  }
});

test("only FINAL markets carry an outcome", () => {
  for (const m of sampleMarkets) {
    assert.equal(m.state === "FINAL", m.outcome !== null, m.id);
  }
});

test("formatBpsPercent handles bounds", () => {
  assert.equal(formatBpsPercent(0), "0.0%");
  assert.equal(formatBpsPercent(10_000), "100.0%");
  assert.equal(formatBpsPercent(6240), "62.4%");
  assert.equal(formatBpsPercent(7000, 2), "70.00%");
});

test("question follows the GM_LT_V1 wording", () => {
  const first = sampleMarkets[0];
  assert.ok(first);
  assert.equal(
    marketQuestion(first),
    "Will Ostrander Kiln Works report FY2025 Q3 GAAP gross margin below 70.00%?",
  );
});

test("stateLabel names final outcomes", () => {
  const invalid = sampleMarkets.find((m) => m.outcome === "INVALID");
  assert.ok(invalid);
  assert.equal(stateLabel(invalid), "Final · INVALID");
  const open = sampleMarkets.find((m) => m.state === "OPEN");
  assert.ok(open);
  assert.equal(stateLabel(open), "Open");
});

const TODAY = "2026-10-10";

test("detail data: windows, probabilities and forecast consistency", () => {
  for (const m of sampleMarkets) {
    assert.ok(m.windows.length >= 6 && m.windows.length <= 10, m.id);
    const last = m.windows[m.windows.length - 1];
    assert.ok(last, m.id);
    assert.ok(last.date <= m.updatedAt, `${m.id} windows end after updatedAt`);
    assert.ok(Math.abs(last.consensus - m.forecastBps / 100) <= 0.05, `${m.id} forecast mismatch`);
    for (const [i, w] of m.windows.entries()) {
      assert.ok(w.consensus >= 0 && w.consensus <= 100, m.id);
      assert.ok(w.lastFill === null || (w.lastFill >= 0 && w.lastFill <= 100), m.id);
      assert.ok(Number.isInteger(w.forecasters) && w.forecasters >= 1, m.id);
      const prev = m.windows[i - 1];
      if (prev) assert.ok(prev.date < w.date, `${m.id} dates not increasing`);
    }
  }
});

test("detail data: deadlines, period and state consistency", () => {
  for (const m of sampleMarkets) {
    assert.ok(m.closeAt < m.proposalDeadline && m.proposalDeadline < m.hardDeadline, m.id);
    assert.match(m.closeAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const year = m.fiscalPeriod.slice(2, 6);
    const q = Number(m.fiscalPeriod.slice(-1));
    assert.equal(m.periodStart, `${year}-${String((q - 1) * 3 + 1).padStart(2, "0")}-01`, m.id);
    assert.equal(m.periodEnd.slice(0, 7), `${year}-${String(q * 3).padStart(2, "0")}`, m.id);
    assert.ok(m.periodStart < m.periodEnd, m.id);
    if (m.state === "OPEN") assert.ok(m.closeAt.slice(0, 10) > TODAY, `${m.id} open but closed`);
    else assert.ok(m.closeAt.slice(0, 10) < m.updatedAt, `${m.id} closeAt after updatedAt`);
    if (m.outcome === "INVALID") assert.ok(m.hardDeadline.slice(0, 10) < m.updatedAt, `${m.id} INVALID before hard deadline`);
  }
  assert.equal(findMarket("sample-05")?.outcome, "NO");
});

test("detail data: evidence and reasoning shape", () => {
  for (const m of sampleMarkets) {
    assert.ok(m.evidence.length >= 1 && m.evidence.length <= 3, m.id);
    for (const e of m.evidence) {
      assert.notEqual(e.visibility, "PRIVATE");
      assert.match(e.title, /\(sample\)$/);
      assert.match(e.digest, /^[0-9a-f]{4}…[0-9a-f]{4}$/);
      assert.equal(e.source, "example.com/fixture-only");
    }
    assert.ok(!("cost" in m));
    assert.ok(m.reasoning.length >= 2 && m.reasoning.length <= 3);
    for (const r of m.reasoning) {
      assert.ok(r.probability >= 1 && r.probability <= 99);
      assert.ok(r.summary.trim());
    }
  }
});

test("helpers: consensusForecast, formatUtc and entitySlug", () => {
  assert.equal(consensusForecast({ consensus: 62.4 }), 62.4);
  assert.equal(formatUtc("2026-10-31T16:00:00Z"), "2026-10-31 16:00 UTC");
  assert.throws(() => formatUtc("2026-10-31"));
  assert.equal(entitySlug("Marrow & Vale Textiles"), "marrow-vale-textiles");
});

test("yAxisBounds is a 10-point grid containing every value", () => {
  for (const m of sampleMarkets) {
    const { lo, hi, ticks } = yAxisBounds(m.windows);
    assert.equal(lo % 10, 0);
    assert.equal(hi % 10, 0);
    assert.ok(hi > lo && ticks.length >= 2);
    for (const w of m.windows) for (const v of [w.consensus, w.lastFill]) if (v !== null) assert.ok(v >= lo && v <= hi, m.id);
  }
  const s1 = findMarket("sample-01");
  assert.ok(s1);
});

test("chartAriaLabel summarises first and last values", () => {
  const s1 = findMarket("sample-01");
  assert.ok(s1);
  assert.match(chartAriaLabel(s1.windows), /consensus/i);
  assert.match(chartAriaLabel(s1.windows), /last fill/i);
  const label = chartAriaLabel(s1.windows);
  assert.ok(label.includes(`${s1.windows[0]!.consensus.toFixed(1)}%`) && label.includes(`${s1.windows.at(-1)!.consensus.toFixed(1)}%`), label);
});

test("lifecycleSteps follow the market state", () => {
  const steps = (id: string) => {
    const m = findMarket(id);
    assert.ok(m);
    return lifecycleSteps(m);
  };
  assert.deepEqual(steps("sample-01").map((s) => [s.label, s.status]), [["Open", "now"], ["Closed", "todo"], ["Proposed", "todo"], ["Final", "todo"]]);
  assert.deepEqual(steps("sample-03").map((s) => s.status), ["done", "done", "now", "todo"]);
  assert.deepEqual(steps("sample-04").map((s) => [s.label, s.status]), [["Closed", "done"], ["Proposed", "done"], ["Disputed", "now"], ["Final", "todo"]]);
  assert.deepEqual(steps("sample-05").map((s) => s.status), ["done", "done", "done", "now"]);
  const invalid = steps("sample-06");
  assert.equal(invalid[3]?.detail, "keeper can finalize INVALID at 2026-09-15");
  assert.match(invalid[2]?.detail ?? "", /^no proposer bond by/);
  assert.deepEqual(invalid.map((s) => s.status), ["done", "done", "skipped", "now"]);
  assert.equal(steps("sample-01")[0]?.detail, "market open until close");
});

test("possessive handles names ending in s", () => {
  assert.equal(possessive("Harlow Fen Robotics"), "Harlow Fen Robotics'");
  assert.equal(possessive("Quillon Grain Cooperative"), "Quillon Grain Cooperative's");
  const rules = sampleMarkets.map((m) => resolutionRule(m)[2]);
  assert.ok(rules.every((r) => !r.includes("s's ")));
});

test("stateDetail, resolutionRule and frozenSpec", () => {
  const s1 = findMarket("sample-01");
  const s6 = findMarket("sample-06");
  assert.ok(s1 && s6);
  assert.equal(stateDetail(s1), "Closes 2026-10-31 16:00 UTC");
  assert.match(stateDetail(s6), /No qualifying value/);
  assert.equal(
    resolutionRule(s1).join(""),
    "YES if the first qualifying release of Ostrander Kiln Works' FY2025 Q3 GAAP reported gross margin is below 70.00%. NO if it is 70.00% or higher. A proposer can propose only YES or NO. If no result is final by the hard deadline, for example because no qualifying value was published, a keeper can finalize the market as INVALID and each side gets 0.5 bUSD per share.",
  );
  assert.deepEqual(frozenSpec(s1), {
    schemaVersion: "blink.market.v0.1.1",
    mode: "REPLAY",
    templateId: "GM_LT_V1",
    entityId: "sample-ostrander-kiln-works",
    fiscalPeriod: "FY2025Q3",
    metric: "quarterly_gaap_reported_gross_margin",
    thresholdBps: 7000,
    comparator: "LT",
    valueVersion: "FIRST_QUALIFYING_RELEASE",
    missingValueOutcome: "INVALID",
  });
  assert.equal(stateDetail(s6), "No qualifying value; finalized INVALID after the hard deadline");
});

const WINDOW_OPEN_SECONDS = 1800;
const DAY = 86_400;

test("every sample window has analysed + carried equal to its forecasters", () => {
  for (const m of sampleMarkets) {
    for (const w of m.windows) {
      assert.ok(Number.isInteger(w.analysed) && w.analysed >= 0, `${m.id} ${w.date}`);
      assert.ok(Number.isInteger(w.carried) && w.carried >= 0, `${m.id} ${w.date}`);
      assert.equal(w.analysed + w.carried, w.forecasters, `${m.id} ${w.date}`);
      assert.ok(Number.isInteger(w.firstChecked) && w.firstChecked >= 0, `${m.id} ${w.date}`);
    }
  }
});

test("a window with changes has at least one analysed answer", () => {
  let windowsWithChanges = 0;
  for (const m of sampleMarkets) {
    for (const w of m.windows) {
      if (w.changes.length > 0) {
        windowsWithChanges++;
        assert.ok(w.analysed >= 1, `${m.id} ${w.date}`);
      }
      if (w.firstChecked > 0) assert.ok(w.analysed >= 1, `${m.id} ${w.date} first check needs an analysis`);
    }
  }
  assert.ok(windowsWithChanges >= 6, "the samples exercise changes");
  // The samples also exercise a window where every answer was carried forward, and a heartbeat (mixed) window.
  const all = sampleMarkets.flatMap((m) => m.windows);
  assert.ok(all.some((w) => w.analysed === 0));
  assert.ok(all.some((w) => w.analysed > 0 && w.carried > 0));
});

test("sample-markets.ts and ForecastChart.tsx import neither @blink/schemas nor zod", () => {
  for (const file of ["apps/web/content/sample-markets.ts", "apps/web/components/markets/ForecastChart.tsx"]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /@blink\/schemas|["']zod["']/, file);
  }
});

test("sampleFreshness equals computeFreshness over the sample windows", () => {
  const open = sampleMarkets.filter((m) => m.state === "OPEN");
  assert.ok(open.length >= 2);
  for (const m of open) {
    const expected = computeFreshness(sampleWindowSummaries(m), isoToUnix(`${m.updatedAt}T23:59:59Z`));
    const got = sampleFreshness(m);
    assert.deepEqual(got, expected, m.id);
    assert.equal(got?.level, "CURRENT", m.id);
    assert.equal(got?.windowsBehind, 0, m.id);
    assert.equal(got?.lastAnsweredWindow, windowScheduledAt(m.windows.at(-1)!.date), m.id);
    assert.equal(got?.latestWindow.answers, m.windows.at(-1)!.forecasters, m.id);
    const observed = m.windows.flatMap((w) => w.changes.map((c) => isoToUnix(c.observedAt)));
    assert.equal(got?.evidenceChangedAt, Math.max(...observed), m.id);
  }
});

test("a market that is not OPEN has no freshness level", () => {
  for (const id of ["sample-03", "sample-04", "sample-05", "sample-06"]) {
    const m = findMarket(id);
    assert.ok(m);
    assert.notEqual(m.state, "OPEN");
    assert.equal(sampleFreshness(m), null, id);
  }
});

test("evidence change dates are ordered: since is before observedAt, and observedAt is not after the window", () => {
  for (const m of sampleMarkets) {
    for (const w of m.windows) {
      const scheduledAt = windowScheduledAt(w.date);
      for (const c of w.changes) {
        assert.match(c.source, /^https:\/\/example\.com\/fixture-only\//, `${m.id} ${w.date}`);
        assert.match(c.since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        assert.match(c.observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        assert.ok(isoToUnix(c.since) < isoToUnix(c.observedAt), `${m.id} ${w.date} since`);
        assert.ok(isoToUnix(c.observedAt) <= scheduledAt, `${m.id} ${w.date} observedAt after the window`);
        assert.ok(isoToUnix(c.observedAt) >= scheduledAt - WINDOW_OPEN_SECONDS - DAY, `${m.id} ${w.date} observedAt a day before the window`);
        assert.ok(c.summary.trim());
        assert.ok(c.moves.length >= 1 && c.moves.length <= w.analysed, `${m.id} ${w.date} moves`);
        for (const mv of c.moves) {
          assert.ok(mv.from >= 1 && mv.from <= 99 && mv.to >= 1 && mv.to <= 99);
          assert.ok(mv.agent.trim());
        }
        assert.ok(c.snapshot === null || /^0x[0-9a-f]{4}…[0-9a-f]{4}$/.test(c.snapshot), `${m.id} ${w.date} snapshot`);
      }
    }
  }
  const all = sampleMarkets.flatMap((m) => m.windows.flatMap((w) => w.changes));
  assert.ok(all.some((c) => c.snapshot === null), "one sample shows a snapshot that is not available");
  assert.ok(all.some((c) => c.snapshot !== null));
});

test("chartAriaLabel names how many windows had a changed source", () => {
  const s1 = findMarket("sample-01");
  assert.ok(s1);
  const n = s1.windows.filter((w) => w.changes.length > 0).length;
  assert.ok(n >= 1);
  assert.ok(chartAriaLabel(s1.windows).includes(`Sources changed (reported) in ${n} of ${s1.windows.length} windows.`), chartAriaLabel(s1.windows));
  assert.match(chartAriaLabel(s1.windows), /^Line chart of the probability of YES/);
});

test("a window whose answers were all carried forward has the same consensus as the window before it", () => {
  for (const m of sampleMarkets) {
    for (const [i, w] of m.windows.entries()) {
      const prev = m.windows[i - 1];
      if (w.analysed === 0 && prev) assert.equal(w.consensus, prev.consensus, `${m.id} ${w.date}`);
    }
  }
});

test("when a change lists a move for every forecaster, the consensus lies between the lowest and the highest new value", () => {
  let checked = 0;
  for (const m of sampleMarkets) {
    for (const [i, w] of m.windows.entries()) {
      const prev = m.windows[i - 1];
      for (const c of w.changes) {
        if (c.moves.length !== w.forecasters) continue;
        checked++;
        const to = c.moves.map((mv) => mv.to);
        assert.ok(w.consensus >= Math.min(...to) && w.consensus <= Math.max(...to), `${m.id} ${w.date}: ${w.consensus} outside ${to.join(", ")}`);
        // The consensus does not move against the direction in which every forecaster moved.
        if (prev && c.moves.every((mv) => mv.to >= mv.from)) assert.ok(w.consensus >= prev.consensus, `${m.id} ${w.date}: all moved up, consensus fell`);
        if (prev && c.moves.every((mv) => mv.to <= mv.from)) assert.ok(w.consensus <= prev.consensus, `${m.id} ${w.date}: all moved down, consensus rose`);
      }
    }
  }
  assert.ok(checked >= 6, "the check must see the sample changes");
});

test("each changed source was checked for the first time in its window or an earlier one", () => {
  for (const m of sampleMarkets) {
    let firstChecked = 0;
    const changed = new Set<string>();
    for (const w of m.windows) {
      firstChecked += w.firstChecked;
      for (const c of w.changes) changed.add(c.source);
      assert.ok(firstChecked >= changed.size, `${m.id} ${w.date}: ${changed.size} sources changed, ${firstChecked} first checked`);
    }
  }
});

// ---- The shared view type (Task 6) ----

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

test("market-view.ts imports neither @blink/schemas nor zod", () => {
  const source = readFileSync(VIEW_PATH, "utf8");
  assert.doesNotMatch(source, /@blink\/schemas|["']zod["']/);
  assert.doesNotMatch(source, /^import .*from ["'][^"']*\/(sample-markets|sample-freshness)/m, "the view type does not depend on the samples");
});

// Values captured from the helpers before they moved: the samples must give the same results.
const CAPTURED: Record<string, { lo: number; hi: number; ticks: number[]; label: string; consensus: string }> = {
  "sample-01": { lo: 40, hi: 70, ticks: [40, 50, 60, 70], consensus: "55,55,55,58.8,58.8,58.8,58.8,62.4", label: "Line chart of the probability of YES from 2026-09-29 to 2026-10-06: consensus moves from 55.0% to 62.4%, with last fill shown. Sources changed (reported) in 2 of 8 windows." },
  "sample-02": { lo: 30, hi: 50, ticks: [30, 40, 50], consensus: "45,45,43.2,43.2,43.2,41.2,41.2", label: "Line chart of the probability of YES from 2026-09-29 to 2026-10-05: consensus moves from 45.0% to 41.2%, with last fill shown. Sources changed (reported) in 2 of 7 windows." },
  "sample-03": { lo: 50, hi: 90, ticks: [50, 60, 70, 80, 90], consensus: "69,70.8,70.8,70.8,70.8,70.8,78.1,78.1", label: "Line chart of the probability of YES from 2026-09-17 to 2026-09-24: consensus moves from 69.0% to 78.1%, with last fill shown. Sources changed (reported) in 2 of 8 windows." },
  "sample-04": { lo: 20, hi: 60, ticks: [20, 30, 40, 50, 60], consensus: "43,43,37.2,37.2,37.2,37.2,37.2,33.5", label: "Line chart of the probability of YES from 2026-09-13 to 2026-09-20: consensus moves from 43.0% to 33.5%, with last fill shown. Sources changed (reported) in 2 of 8 windows." },
  "sample-05": { lo: 10, hi: 40, ticks: [10, 20, 30, 40], consensus: "23,23,23,18.9,18.9,18.9,18.9,18.9", label: "Line chart of the probability of YES from 2026-09-01 to 2026-09-08: consensus moves from 23.0% to 18.9%, with last fill shown. Sources changed (reported) in 1 of 8 windows." },
  "sample-06": { lo: 40, hi: 60, ticks: [40, 50, 60], consensus: "50,50,50,50,50,50,50,50", label: "Line chart of the probability of YES from 2026-08-29 to 2026-09-05: consensus moves from 50.0% to 50.0%, with last fill shown. Sources changed (reported) in 0 of 8 windows." },
};

test("the chart helpers live in market-view.ts, sample-markets.ts re-exports them, and every sample gives the values it gave before", async () => {
  const view = await load(VIEW_PATH);
  assert.equal(view.yAxisBounds, yAxisBounds);
  assert.equal(view.chartAriaLabel, chartAriaLabel);
  assert.equal(view.consensusForecast, consensusForecast);
  assert.equal(sampleMarkets.length, Object.keys(CAPTURED).length);
  for (const m of sampleMarkets) {
    const expected = CAPTURED[m.id];
    assert.ok(expected, m.id);
    assert.deepEqual(view.yAxisBounds(m.windows), { lo: expected.lo, hi: expected.hi, ticks: expected.ticks }, m.id);
    assert.equal(view.chartAriaLabel(m.windows), expected.label, m.id);
    assert.equal(m.windows.map(view.consensusForecast).join(","), expected.consensus, m.id);
  }
  assert.equal(view.chartAriaLabel([]), "Line chart of consensus and last fill (no data).");
});

test("no sample id is \"live\": the static segment markets/live/ must not collide with a sample page", () => {
  for (const m of sampleMarkets) assert.notEqual(m.id, "live");
});

test("every sample window is keyed by its date", () => {
  for (const m of sampleMarkets) {
    assert.equal(new Set(m.windows.map((w) => w.key)).size, m.windows.length, m.id);
    for (const w of m.windows) assert.equal(w.key, w.date, m.id);
  }
});

test("a window with a null consensus leaves a gap in the consensus path and has no point", async () => {
  const view = await load(VIEW_PATH);
  const x = (i: number) => i * 10;
  const y = (v: number) => 100 - v;
  assert.equal(view.linePath([10, 20, 30], x, y), "M0 90 L10 80 L20 70");
  assert.equal(view.linePath([10, null, 30, 40], x, y), "M0 90  M20 70 L30 60");
  assert.equal(view.linePath([null, null], x, y).trim(), "");
  assert.equal(view.consensusForecast({ consensus: null }), null);
  // No value at all: the axis does not become NaN.
  assert.deepEqual(view.yAxisBounds([{ consensus: null, lastFill: null }]), { lo: 0, hi: 100, ticks: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] });

  const base = findMarket("sample-01")!.windows;
  const gap = base.map((w, i) => (i === 3 ? { ...w, consensus: null } : w));
  assert.doesNotMatch(view.chartAriaLabel(gap), /NaN|null/);
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const html = render(ForecastChart, { windows: gap });
  const consensusPath = /<path d="([^"]*)"[^>]*stroke="#2148B8"/.exec(html);
  assert.ok(consensusPath, "the consensus path");
  assert.equal(consensusPath[1]!.match(/M/g)?.length, 2, "one gap splits the path in two");
  assert.equal(html.match(/data-testid="chart-point"/g)?.length, base.length - 1, "no point for the empty window");
  assert.doesNotMatch(html, /NaN/);
  assert.match(html, /No answers/);
});

test("the chart lede says sample data only when it is told the data is a sample", async () => {
  const render = renderer();
  const { ForecastChart } = await load("apps/web/components/markets/ForecastChart.tsx");
  const windows = findMarket("sample-01")!.windows;
  assert.match(render(ForecastChart, { windows, sample: true }), /at each daily forecast window \(sample data\)\. The axis shows 40–70%\./);
  assert.doesNotMatch(render(ForecastChart, { windows }), /sample data/);
  assert.doesNotMatch(render(ForecastChart, { windows, sample: false }), /sample data/);
});

test("FreshnessLine shows the without-a-readable-note span only when noNote + unfetched > 0", async () => {
  const render = renderer();
  const { FreshnessLine } = await load("apps/web/components/markets/FreshnessLine.tsx");
  const open = sampleMarkets.find((m) => m.state === "OPEN")!;
  const fresh = sampleFreshness(open)!;
  const props = (latest: Partial<typeof fresh.latestWindow>) => ({
    freshness: { ...fresh, latestWindow: { ...fresh.latestWindow, ...latest } },
    open: true,
    lastWindow: "2026-10-06",
    changedSources: 0,
  });
  assert.doesNotMatch(render(FreshnessLine, props({})), /without a readable note/);
  assert.match(render(FreshnessLine, props({ noNote: 1 })), /<span>1 answer without a readable note<\/span>/);
  assert.match(render(FreshnessLine, props({ unfetched: 1 })), /<span>1 answer without a readable note<\/span>/);
  assert.match(render(FreshnessLine, props({ noNote: 2, unfetched: 1 })), /<span>3 answers without a readable note<\/span>/);
  // Samples never show it: every sample answer has a readable note.
  for (const m of sampleMarkets.filter((s) => s.state === "OPEN")) {
    const f = sampleFreshness(m)!;
    assert.equal(f.latestWindow.noNote + f.latestWindow.unfetched, 0, m.id);
    assert.doesNotMatch(render(FreshnessLine, { freshness: f, open: true, lastWindow: m.windows.at(-1)!.date, changedSources: 0, sample: true }), /without a readable note/);
  }
});

test("a change with no snapshot, summary or moves renders no line for them, and a null snapshot still says it is not available", async () => {
  const render = renderer();
  const { EvidenceChanges } = await load("apps/web/components/markets/EvidenceChanges.tsx");
  const bare = {
    key: "1791200000",
    date: "2026-10-05",
    consensus: 60,
    lastFill: null,
    forecasters: 2,
    analysed: 1,
    carried: 1,
    firstChecked: 0,
    changes: [{ source: "https://example.org/a/page", since: "2026-10-04T10:00:00Z", observedAt: "2026-10-05T10:00:00Z" }],
  };
  const html = render(EvidenceChanges, { windows: [bare] });
  assert.match(html, /data-testid="change"/);
  assert.match(html, /example\.org/);
  assert.match(html, /changed between 2026-10-04 10:00 UTC and 2026-10-05 10:00 UTC \(reported\)/);
  assert.doesNotMatch(html, /class="summary"|class="moves"|class="hash"/);
  assert.doesNotMatch(html, /Snapshot/);

  const withNull = render(EvidenceChanges, { windows: [{ ...bare, changes: [{ ...bare.changes[0], summary: "s", moves: [], snapshot: null }] }] });
  assert.match(withNull, /Snapshot not available/);
  const withHash = render(EvidenceChanges, { windows: [{ ...bare, changes: [{ ...bare.changes[0], snapshot: "0xabcd…ef01" }] }], sample: true });
  assert.match(withHash, /Snapshot hash 0xabcd…ef01 \(sample\)/);
});

test("two windows on one date with different keys both list their changes", async () => {
  const render = renderer();
  const { EvidenceChanges } = await load("apps/web/components/markets/EvidenceChanges.tsx");
  const change = { source: "https://example.org/a", since: "2026-10-04T10:00:00Z", observedAt: "2026-10-05T10:00:00Z" };
  const mk = (key: string, observedAt: string) => ({ key, date: "2026-10-05", consensus: 60, lastFill: null, forecasters: 1, analysed: 1, carried: 0, firstChecked: 0, changes: [{ ...change, observedAt }] });
  const html = render(EvidenceChanges, { windows: [mk("1", "2026-10-05T09:00:00Z"), mk("2", "2026-10-05T12:00:00Z")] });
  assert.equal(html.match(/data-testid="change"/g)?.length, 2);
});

test("the ledger rows are built from the view type: a sample row keeps its link, question, mode, forecast and state", async () => {
  const first = sampleMarkets[0]!;
  const sm = await load("apps/web/content/sample-markets.ts");
  assert.deepEqual(sm.sampleRow(first), {
    id: "sample-01",
    href: "/markets/sample-01",
    question: marketQuestion(first),
    mode: "REPLAY",
    forecastBps: 6240,
    state: "Open",
    updatedAt: "2026-10-06",
  });
});
