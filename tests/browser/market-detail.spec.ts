import { expect, test, type Locator, type Page } from "@playwright/test";
import { CHANGED_URL, FIRST_DEADLINE, MARKET_TITLE, agentNote, batchBody, batchItem, freshnessBody, freshnessWindow, listItem, marketBody, marketsPageBody, noteHash, reasoningRoutes } from "./live-fixtures.ts";
import { stubApi } from "./helpers.ts";

// The way from the markets list to a market, and the chart, the change list and the layout of its page,
// against a stubbed API. What the page reads and how it fails is in live-market.spec.ts.

const DAY = 86_400;
const HOUR = 3_600;
const at = (day: number) => FIRST_DEADLINE + day * DAY;
const dateOf = (day: number) => new Date(at(day) * 1000).toISOString().slice(0, 10);
const changed = (day: number, url: string) => ({ url, since: at(day - 1) - 2 * HOUR, observedAt: at(day) - HOUR, witnesses: 1 });

/** Six windows: day 1 is all carried forward, days 2 and 4 have changed sources (day 4 has two and one more left out). */
const windows = [
  freshnessWindow({ scheduledAt: at(0), consensusBps: 5500, firstChecked: 2 }),
  freshnessWindow({ scheduledAt: at(1), consensusBps: 5500, analysed: 0, carried: 3 }),
  freshnessWindow({ scheduledAt: at(2), consensusBps: 5880, evidence: [changed(2, CHANGED_URL)] }),
  freshnessWindow({ scheduledAt: at(3), consensusBps: 5880 }),
  freshnessWindow({ scheduledAt: at(4), consensusBps: 6240, evidence: [changed(4, "https://example.com/a"), changed(4, "https://example.org/b")], evidenceOmitted: 1 }),
  freshnessWindow({ scheduledAt: at(5), consensusBps: 6240 }),
];
const changedDays = [{ day: 2, sources: 1 }, { day: 4, sources: 3 }];

const routes = (state = "OPEN") => ({
  "/v1/markets": { body: marketsPageBody([listItem("7")]) },
  "/v1/markets/freshness": { body: { items: [] } },
  "/v1/markets/7": { body: marketBody({ state }) },
  "/v1/markets/7/freshness": { body: freshnessBody(windows) },
  ...reasoningRoutes(),
});

async function openMarket(page: Page, state = "OPEN", shown = windows) {
  await stubApi(page, { ...routes(state), "/v1/markets/7/freshness": { body: freshnessBody(shown) } });
  await page.goto("./markets/live/?id=7");
  const chart = page.getByRole("img", { name: /Line chart of the probability of YES/ });
  await expect(chart).toBeVisible();
  // The button is drawn with the chart, by the script that also handles the pointer.
  await expect(page.getByRole("button", { name: "Show table" })).toBeVisible();
  return chart;
}

test("a row of the markets list opens the market's page with its chart", async ({ page }) => {
  await stubApi(page, routes());
  await page.goto("./markets");
  await page.getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page).toHaveURL(/\/markets\/live\/?\?id=7$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await expect(page.getByRole("img", { name: /Line chart of the probability of YES/ })).toBeVisible();
});

test("the markets list shows only what the API returned, and says so when there is nothing", async ({ page }) => {
  await stubApi(page, { "/v1/markets": { body: marketsPageBody([]) } });
  await page.goto("./markets");
  await expect(page.getByTestId("live-markets-empty")).toHaveText("No testnet markets yet.");
  await expect(page.locator("main")).not.toContainText(/sample|fictional/i);
  await expect(page.locator('main a[href*="/markets/"]')).toHaveCount(0);
});

test("the markets list does not count an answer of unknown status as not analysed", async ({ page }) => {
  await stubApi(page, {
    "/v1/markets": { body: marketsPageBody([1, 2, 3, 4].map((id) => listItem(String(id)))) },
    "/v1/markets/freshness": {
      body: batchBody([
        batchItem("4", { analysed: 0, noNote: 3 }),
        batchItem("3", { analysed: 1, noNote: 1, unfetched: 1 }),
        batchItem("2", { answers: 1, analysed: 0, noNote: 1 }),
        batchItem("1"),
      ]),
    },
  });
  await page.goto("./markets");
  // Newest first.
  const words = [
    "3 answers, analysis status unknown",
    "1 of 3 answers analysed, 2 unknown (reported)",
    "1 answer, analysis status unknown",
    "2 of 3 answers analysed (reported)",
  ];
  const cells = page.getByTestId("live-row-freshness");
  await expect(cells).toHaveCount(words.length);
  const check = async () => {
    for (const [i, text] of words.entries()) await expect(cells.nth(i).locator("span").last()).toHaveText(text);
  };
  await check();

  await page.setViewportSize({ width: 375, height: 812 });
  await check();
  const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
  const clipped = await cells.locator("span").evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().right > window.innerWidth).map((el) => el.textContent));
  expect(clipped).toEqual([]);
});

test("the outcome of a finished market fits the State column on one line", async ({ page }) => {
  const outcomes = ["YES", "NO", "INVALID"];
  await stubApi(page, { "/v1/markets": { body: marketsPageBody(outcomes.map((finalOutcome, i) => listItem(String(i + 1), { state: "FINAL", finalOutcome }))) } });
  await page.goto("./markets");
  const states = page.getByTestId("live-row-state");
  await expect(states).toHaveText(["State: Final · INVALID", "State: Final · NO", "State: Final · YES"]);
  // The words take one line when the text of the cell has a single line box.
  const lines = await states.evaluateAll((els) => els.map((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.lastChild!);
    return range.getClientRects().length;
  }));
  expect(lines, "lines of each outcome").toEqual([1, 1, 1]);
});

test("a market page that does not exist returns 404", async ({ page }) => {
  for (const path of ["./markets/sample-01", "./markets/7"]) expect((await page.goto(path))?.status(), path).toBe(404);
});

test("Show table reveals one row per window, with new analysis / carried and sources changed", async ({ page }) => {
  await openMarket(page);
  const table = page.getByRole("table");
  await expect(table).toBeHidden();
  await page.getByRole("button", { name: "Show table" }).click();
  await expect(table).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide table" })).toHaveAttribute("aria-expanded", "true");
  await expect(table.getByRole("columnheader")).toHaveText(["Window", "Consensus", "Signed forecasts", "New analysis / carried", "Sources changed"]);
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(windows.length);
  for (const [i, w] of windows.entries()) {
    const sources = changedDays.find((c) => c.day === i)?.sources ?? 0;
    await expect(rows.nth(i).locator("td")).toHaveText([dateOf(i), `${(w.consensusBps! / 100).toFixed(1)}%`, "3", `${w.analysed} / ${w.carried}`, String(sources)]);
  }
});

test("the chart marks each window with changes and each all-carried window, and its tooltip names both", async ({ page }, info) => {
  const chart = await openMarket(page);
  await expect(chart).toHaveAttribute("aria-label", /Sources changed \(reported\) in 2 of 6 windows\.$/);
  await expect(chart.getByTestId("chart-point")).toHaveCount(windows.length);
  const markers = chart.getByTestId("chart-change-marker");
  await expect(markers).toHaveCount(changedDays.length);
  expect(await markers.evaluateAll((els) => els.map((el) => el.getAttribute("data-window")))).toEqual(changedDays.map(({ day }) => dateOf(day)));
  // A window whose answers were all carried forward has its own point style.
  const hollow = chart.locator('[data-testid="chart-point"][data-carried="true"]');
  expect(await hollow.evaluateAll((els) => els.map((el) => el.getAttribute("data-window")))).toEqual([dateOf(1)]);

  test.skip(!info.project.name.endsWith("-desktop"), "hover needs a pointer: desktop projects only");
  const tip = page.getByTestId("chart-tip");
  await expect(tip).toHaveCount(0);
  // Moves the pointer over window i. The box is read after scrolling and again for every move, so a
  // scroll or a layout shift cannot leave it stale.
  async function hoverWindow(i: number) {
    await chart.scrollIntoViewIfNeeded();
    const svg = await chart.boundingBox();
    expect(svg).not.toBeNull();
    const scale = svg!.width / 1000;
    // Plot geometry of ForecastChart: left 52, right margin 150, width 1000 in viewBox units.
    await page.mouse.move(svg!.x + (52 + (i * (1000 - 52 - 150)) / (windows.length - 1)) * scale, svg!.y + 150 * scale);
  }
  for (const { day, sources } of [...changedDays, { day: 1, sources: 0 }]) {
    await hoverWindow(day);
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(dateOf(day));
    await expect(tip).toContainText("Consensus");
    await expect(tip).toContainText(`Sources changed: ${sources} (reported)`);
    await expect(tip).toContainText(`New analysis ${windows[day]!.analysed}, carried ${windows[day]!.carried}`);
  }
});

test("answers whose notes could not be read show as unknown, not as carried forward", async ({ page }, info) => {
  // What the public API answers for a market whose notes are not in the expected format.
  const unread = [5500, 5880, 6240].map((consensusBps, day) => freshnessWindow({ scheduledAt: at(day), consensusBps, analysed: 0, carried: 0, noNote: 3 }));
  const chart = await openMarket(page, "OPEN", unread);
  const points = chart.getByTestId("chart-point");
  await expect(points).toHaveCount(unread.length);
  for (const point of await points.all()) {
    await expect(point).toHaveAttribute("data-status", "unknown");
    await expect(point).toHaveAttribute("data-carried", "false");
    await expect(point).toHaveAttribute("fill", "#A6B6E3");
  }
  await expect(page.getByText("Analysis status unknown", { exact: true })).toBeVisible();
  await expect(page.getByText("Unknown means that no note read for the answer states")).toBeVisible();
  await expect(page.getByTestId("freshness-line")).toContainText("3 answers with unknown analysis status");

  if (info.project.name.endsWith("-desktop")) {
    await chart.scrollIntoViewIfNeeded();
    const svg = (await chart.boundingBox())!;
    const scale = svg.width / 1000;
    // Over the first window: the plot starts at 52 of 1000 viewBox units.
    await page.mouse.move(svg.x + 52 * scale, svg.y + 150 * scale);
    await expect(page.getByTestId("chart-tip")).toContainText("New analysis 0, carried 0, unknown 3");
    // At the latest window the tooltip is to the left of the line, not over the window's point.
    await page.mouse.move(svg.x + 850 * scale, svg.y + 150 * scale);
    await expect(page.getByTestId("chart-tip")).toContainText(dateOf(2));
    const tip = (await page.getByTestId("chart-tip").boundingBox())!;
    const latest = (await points.last().boundingBox())!;
    expect(tip.x + tip.width).toBeLessThanOrEqual(latest.x);
  }

  await page.getByRole("button", { name: "Show table" }).click();
  const table = page.getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveText(["Window", "Consensus", "Signed forecasts", "New analysis / carried / unknown", "Sources changed"]);
  await expect(table.locator("tbody tr td:nth-child(4)")).toHaveText(unread.map(() => "0 / 0 / 3"));

  await page.setViewportSize({ width: 375, height: 812 });
  const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
});

test("What changed lists the changes newest first, between the chart and How it resolves", async ({ page }) => {
  await openMarket(page);
  const items = page.locator('section[aria-labelledby="changes-h"]').getByTestId("change");
  await expect(items).toHaveCount(3);
  const observed = await items.evaluateAll((els) => els.map((el) => el.getAttribute("data-observed")!));
  expect(observed).toEqual([...observed].sort().reverse());
  await expect(items.first()).toContainText(/changed between \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC and \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(reported\)/);
  expect(await page.locator("main h2").allTextContents()).toEqual(["Forecast history", "Forecasts and reasoning", "What changed", "How it resolves"]);
});

test("the freshness line counts the latest window's changed sources, with the ones the API left out", async ({ page }) => {
  // The first five windows: the latest one lists two changed sources and leaves one out.
  await openMarket(page, "OPEN", windows.slice(0, 5));
  await expect(page.getByTestId("freshness-line")).toContainText("3 sources changed (reported)");
});

test("the facts row fits at 900 px", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await openMarket(page);
  const tight = await page.locator('[class*="fact"]').evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className));
  expect(tight).toEqual([]);
});

test("the market page does not overflow at 375 px, also with a long unbroken word in a reasoning", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const long = `Long${"unbroken".repeat(60)}`;
  // Registered after openMarket's stub, so it answers first.
  const note = (scheduledAt: number) => ({ contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(agentNote({ summary: long, scheduledAt })) });
  for (const state of ["OPEN", "FINAL"]) {
    await openMarket(page, state, windows.slice(0, 4));
    await page.route(`**/v1/content/${noteHash(1)}`, (route) => route.fulfill(note(at(3))));
    await page.reload();
    await expect(page.getByTestId("reasoning-text").first()).toHaveText(long);
    const overflow = await page.evaluate(() => {
      const limit = window.innerWidth + 1;
      const out: string[] = [];
      for (const el of Array.from(document.body.querySelectorAll("*"))) {
        if (el.closest('svg, pre, [class*="tableWrap"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.right > limit) out.push(`${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "")} right=${r.right.toFixed(1)}`);
      }
      return { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, out: out.slice(0, 10) };
    });
    expect(overflow.out, `${state}: elements beyond the viewport`).toEqual([]);
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
  }
});

// The chart on a narrow screen. Sizes are read from the drawn boxes, in CSS pixels.

/** Thirty windows with all three point styles and some changed sources. */
const thirty = Array.from({ length: 30 }, (_, day) =>
  freshnessWindow({
    scheduledAt: at(day),
    consensusBps: 5000 + (day % 7) * 150,
    ...(day % 3 === 1 ? { analysed: 0, carried: 3 } : day % 3 === 2 ? { analysed: 0, carried: 0, noNote: 3 } : {}),
    evidence: day % 5 === 0 && day > 0 ? [changed(day, CHANGED_URL)] : [],
  }),
);

const drawn = (chart: Locator) =>
  chart.evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    const rect = (el: Element) => {
      const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    };
    const of = (selector: string) => Array.from(svg.querySelectorAll(selector));
    return {
      viewBox: svg.getAttribute("viewBox")!.split(" ").map(Number),
      box: rect(svg),
      points: of('[data-testid="chart-point"]').map(rect),
      markers: of('[data-testid="chart-change-marker"]').map(rect),
      labels: of("text").map((el) => ({
        ...rect(el),
        text: el.textContent!,
        px: Number(el.getAttribute("font-size")) * (el as SVGTextElement).getScreenCTM()!.a,
      })),
    };
  });

/** Waits until one viewBox unit is one CSS pixel, then reads the chart. */
async function drawnAtTrueSize(chart: Locator) {
  await expect.poll(async () => {
    const { viewBox, box } = await drawn(chart);
    return Math.abs(viewBox[2]! - box.width);
  }, { message: "the viewBox is as wide as the chart" }).toBeLessThan(1);
  return drawn(chart);
}

const overflowOfPage = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const width of [375, 320]) {
  test(`at ${width} px the chart draws points and labels at true size, with 1, 6 and 30 windows`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 640 });
    for (const shown of [windows.slice(0, 1), windows, thirty]) {
      const chart = await openMarket(page, "OPEN", shown);
      const { box, points, markers, labels } = await drawnAtTrueSize(chart);
      const where = `${shown.length} windows`;
      expect(points).toHaveLength(shown.length);
      for (const point of points) expect(point.width, `${where}: point diameter`).toBeGreaterThanOrEqual(7);
      for (const marker of markers) expect(marker.width, `${where}: change marker width`).toBeGreaterThanOrEqual(7);
      for (const label of labels) {
        expect(label.px, `${where}: size of ${label.text}`).toBeGreaterThanOrEqual(11);
        expect(label.px, `${where}: size of ${label.text}`).toBeLessThanOrEqual(12.5);
        expect(label.left, `${where}: ${label.text} is cut on the left`).toBeGreaterThanOrEqual(box.left);
        expect(label.right, `${where}: ${label.text} is cut on the right`).toBeLessThanOrEqual(box.right);
        expect(label.bottom, `${where}: ${label.text} is cut below`).toBeLessThanOrEqual(box.bottom);
      }
      const collisions = labels.flatMap((a, i) =>
        labels.slice(i + 1).filter((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom).map((b) => `${a.text} / ${b.text}`),
      );
      expect(collisions, `${where}: overlapping labels`).toEqual([]);
      // The latest window is always labelled.
      expect(labels.map((l) => l.text)).toContain(dateOf(shown.length - 1).slice(5));
      expect(await overflowOfPage(page), `${where}: page overflow`).toBeLessThanOrEqual(0);
    }
  });

  test(`at ${width} px the chart's tooltip stays inside the chart and clear of the pointed window`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 640 });
    const chart = await openMarket(page, "OPEN", thirty);
    await drawnAtTrueSize(chart);
    await chart.scrollIntoViewIfNeeded();
    const tip = page.getByTestId("chart-tip");
    for (const i of [0, 7, 14, 22, 29]) {
      const svg = (await chart.boundingBox())!;
      const point = (await chart.getByTestId("chart-point").nth(i).boundingBox())!;
      await page.mouse.move(point.x + point.width / 2, svg.y + svg.height / 2);
      await expect(tip).toContainText(dateOf(i));
      const box = (await tip.boundingBox())!;
      expect(box.x, `window ${i}: left`).toBeGreaterThanOrEqual(svg.x - 0.5);
      expect(box.x + box.width, `window ${i}: right`).toBeLessThanOrEqual(svg.x + svg.width + 0.5);
      expect(box.y, `window ${i}: top`).toBeGreaterThanOrEqual(svg.y - 0.5);
      expect(box.y + box.height, `window ${i}: bottom`).toBeLessThanOrEqual(svg.y + svg.height + 0.5);
      const covered = box.x < point.x + point.width && point.x < box.x + box.width && box.y < point.y + point.height && point.y < box.y + box.height;
      expect(covered, `window ${i}: the tooltip covers its point`).toBe(false);
      expect(await overflowOfPage(page), `window ${i}: page overflow`).toBeLessThanOrEqual(0);
    }
    // A finger can still scroll the page from the chart.
    await expect(chart.getByTestId("chart-hit")).toHaveCSS("touch-action", "pan-y");
  });
}

test("the chart redraws when the window is resized and takes its wide shape back", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const chart = await openMarket(page, "OPEN", thirty);
  await expect(chart).toHaveAttribute("viewBox", "0 0 1000 340");
  await page.setViewportSize({ width: 375, height: 812 });
  const narrow = await drawnAtTrueSize(chart);
  expect(narrow.viewBox[2]).toBeLessThan(400);
  // Turned on its side: still narrow, and drawn to the new width.
  await page.setViewportSize({ width: 640, height: 360 });
  await expect.poll(async () => (await drawn(chart)).viewBox[2]).toBeGreaterThan(narrow.viewBox[2]!);
  await drawnAtTrueSize(chart);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(chart).toHaveAttribute("viewBox", "0 0 1000 340");
});

test("leaving the market page disconnects the observer that measures the chart", async ({ page }) => {
  await page.addInitScript(() => {
    const Native = window.ResizeObserver;
    const watching = new Set<ResizeObserver>();
    (window as unknown as { chartObservers: Set<ResizeObserver> }).chartObservers = watching;
    window.ResizeObserver = class extends Native {
      observe(target: Element, options?: ResizeObserverOptions) {
        if (target.querySelector('svg[aria-label^="Line chart"]')) watching.add(this);
        super.observe(target, options);
      }
      disconnect() {
        watching.delete(this);
        super.disconnect();
      }
    };
  });
  await openMarket(page);
  const watching = () => page.evaluate(() => (window as unknown as { chartObservers: Set<unknown> }).chartObservers.size);
  await expect.poll(watching).toBe(1);
  // A client-side navigation, so the page's scripts stay and only the chart goes away.
  await page.getByRole("main").getByRole("link", { name: /Markets/ }).first().click();
  await expect(page.getByRole("img", { name: /Line chart/ })).toHaveCount(0);
  await expect.poll(watching).toBe(0);
});
