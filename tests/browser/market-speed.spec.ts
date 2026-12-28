import { expect, test, type Page } from "@playwright/test";
import { FIRST_DEADLINE, FORECASTERS, MARKET_TITLE, SUMMARIES, agentNote, batchBody, batchItem, freshnessBody, freshnessWindow, listItem, liveRoutes, marketBody, marketsPageBody, noteHash } from "./live-fixtures.ts";
import { stubApi, type StubResponse } from "./helpers.ts";

// How the market pages load, against a stubbed API: nothing jumps, a visitor who comes back finds the page as it
// was left, and the API and the site are asked no more than needed.

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const rows = (page: Page) => page.getByTestId("live-market-row");
const group = (page: Page, name: RegExp) => page.getByTestId("live-markets-filter").getByRole("button", { name });

/** Forty markets: 40 is open, 39 disputed, 38 cancelled and 37 proposed; the older ones are final. */
const states: Record<number, string> = { 40: "OPEN", 39: "DISPUTED", 38: "CANCELLED", 37: "PROPOSED" };
const forty = Array.from({ length: 40 }, (_, i) =>
  listItem(String(i + 1), { title: `Testnet question ${i + 1}`, state: states[i + 1] ?? "FINAL", ...(states[i + 1] === undefined ? { finalOutcome: "YES" } : {}) }),
);
const twenty = Array.from({ length: 20 }, (_, i) => batchItem(String(40 - i)));
const listRoutes = () => ({ "/v1/markets": { body: marketsPageBody(forty) }, "/v1/markets/freshness": { body: batchBody(twenty) } });

type Shifts = { __cls: number; __shifts: string[] };
/** Adds up the layout shifts of the page; read() gives the total and what moved. Only Chromium reports them. */
async function watchShifts(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Shifts;
    w.__cls = 0;
    w.__shifts = [];
    if (!PerformanceObserver.supportedEntryTypes.includes("layout-shift")) return;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources: { node: Node | null }[] }[]) {
        if (entry.hadRecentInput) continue;
        w.__cls += entry.value;
        w.__shifts.push(`${entry.value.toFixed(3)} ${entry.sources.map((s) => s.node?.nodeName).join(",")}`);
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  return async () => {
    // Two frames, so that what is on screen has been drawn and its shifts reported.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));
    return page.evaluate(() => ({ cls: (window as unknown as Shifts).__cls, shifts: (window as unknown as Shifts).__shifts }));
  };
}

/** An answer that waits until `release` is called, so that the loading state is drawn first. */
function held(response: () => StubResponse) {
  let release: () => void = () => undefined;
  const until = new Promise<void>((resolve) => (release = resolve));
  return { handler: async () => (await until, response()), release: () => release() };
}

for (const [device, size] of [["a phone", PHONE], ["a desktop", DESKTOP]] as const) {
  const listCases: { name: string; response: StubResponse; shown: string }[] = [
    { name: "a list", response: { body: marketsPageBody(forty) }, shown: "live-market-row" },
    { name: "no market", response: { body: marketsPageBody([]) }, shown: "live-markets-empty" },
    { name: "an error", response: { status: 503, body: {} }, shown: "live-markets-error" },
  ];
  for (const { name, response, shown } of listCases) {
    test(`on ${device} the markets page does not jump when it is given ${name}`, async ({ page }) => {
      await page.setViewportSize(size);
      const shifts = await watchShifts(page);
      const list = held(() => response);
      await stubApi(page, { ...listRoutes(), "/v1/markets": list.handler });
      await page.goto("./markets");
      await expect(page.getByTestId("skeleton")).toBeAttached();
      await expect(page.getByRole("status")).toHaveText("Reading the testnet markets from the public API.");
      await expect(page.locator("footer")).not.toBeInViewport();
      list.release();
      await expect(page.getByTestId(shown).first()).toBeVisible();
      await expect(page.locator("footer")).not.toBeInViewport();
      const { cls, shifts: moved } = await shifts();
      expect(cls, moved.join("; ")).toBeLessThan(0.05);
    });
  }

  const marketCases: { name: string; response: StubResponse; shown: string }[] = [
    { name: "the market", response: { body: marketBody() }, shown: "live-consensus" },
    { name: "no such market", response: { status: 404, body: {} }, shown: "live-not-found" },
    { name: "an error", response: { abort: true }, shown: "live-error" },
  ];
  for (const { name, response, shown } of marketCases) {
    test(`on ${device} the market page does not jump when it is given ${name}`, async ({ page }) => {
      await page.setViewportSize(size);
      const shifts = await watchShifts(page);
      const market = held(() => response);
      await stubApi(page, { ...liveRoutes(), "/v1/markets/7": market.handler });
      await page.goto("./markets/live/?id=7");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Testnet market 7");
      await expect(page.getByRole("status")).toHaveText("Reading the market from the public API.");
      await expect(page.locator("footer")).not.toBeInViewport();
      market.release();
      await expect(page.getByTestId(shown)).toBeVisible();
      await expect(page.locator("footer")).not.toBeInViewport();
      const { cls, shifts: moved } = await shifts();
      expect(cls, moved.join("; ")).toBeLessThan(0.05);
    });
  }
}

for (const [device, size] of [["a phone", PHONE], ["a desktop", DESKTOP]] as const) {
  test(`on ${device} the market page does not jump when the notes and then the trade reasoning arrive`, async ({ page }) => {
    await page.setViewportSize(size);
    const shifts = await watchShifts(page);
    const detail = `0x${"d".repeat(64)}`;
    const long = "The readings have held for four reports, so YES is cheap at these quotes. ".repeat(8);
    const document = held(() => ({ body: { tradeTheses: { makerThesis: long, takerThesis: long, takerSide: "YES", fills: [{ side: "YES", priceBps: 7800 }] } } }));
    const notes = held(() => ({}));
    const note = (n: number) => async () => (await notes.handler(), { body: agentNote({ summary: SUMMARIES[n - 1]!, forecaster: FORECASTERS[n - 1]!, detail }) });
    await stubApi(page, { ...liveRoutes(), ...Object.fromEntries([1, 2, 3].map((n) => [`/v1/content/${noteHash(n)}`, note(n)])), [`/v1/content/${detail}`]: document.handler });
    await page.goto("./markets/live/?id=7");
    await expect(page.getByTestId("reasoning-answer")).toHaveCount(3);
    notes.release();
    await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
    document.release();
    await expect(page.getByTestId("thesis-text")).toHaveCount(2);
    const { cls, shifts: moved } = await shifts();
    expect(cls, moved.join("; ")).toBeLessThan(0.05);
  });
}

test("the placeholder is hidden from assistive technology and still under reduced motion", async ({ page }) => {
  await stubApi(page, { ...listRoutes(), "/v1/markets": held(() => ({})).handler });
  await page.goto("./markets");
  const skeleton = page.getByTestId("skeleton");
  await expect(skeleton).toHaveAttribute("aria-hidden", "true");
  const animations = () => skeleton.locator("[class*=bone]").first().evaluate((el) => getComputedStyle(el).animationName);
  expect(await animations()).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await animations()).toBe("none");
});

test("on a phone every bar of the placeholders has a height and stays inside the page", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await stubApi(page, { "/v1/markets": held(() => ({})).handler, "/v1/markets/7": held(() => ({})).handler, "/v1/markets/7/freshness": held(() => ({})).handler, "/v1/markets/7/forecast-windows": held(() => ({})).handler });
  for (const path of ["./markets", "./markets/live/?id=7"]) {
    await page.goto(path);
    const bars = page.getByTestId("skeleton").locator("[class*=bone]:not([class*=bones])");
    await expect(bars.first()).toBeAttached();
    const boxes = await bars.evaluateAll((all) => all.map((el) => el.getBoundingClientRect()).map(({ right, height }) => ({ right, height })));
    for (const box of boxes) {
      expect(box.height, path).toBeGreaterThan(0);
      expect(box.right, path).toBeLessThanOrEqual(PHONE.width);
    }
  }
});

// ---- Coming back ----

/** Opens the whole list, scrolls so that a row in its middle is on screen, and gives that row and the position. */
async function scrollToRow(page: Page, title: string) {
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  const row = page.getByRole("link", { name: title, exact: true });
  await row.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const at = await page.evaluate(() => window.scrollY);
  expect(at).toBeGreaterThan(500);
  return { row, at };
}

test("on a phone, Back from a market returns to the same place in the list, drawn at once", async ({ page }) => {
  await page.setViewportSize(PHONE);
  const api = await stubApi(page, { ...listRoutes(), ...liveRoutes("20") });
  const { row, at } = await scrollToRow(page, "Testnet question 20");
  await row.click();
  // Everything the market page asks for has been answered before the requests are counted.
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const before = api.requests.length;
  // What the visitor sees in the first frame after the page has changed.
  await page.evaluate(() => {
    window.addEventListener("popstate", () => {
      const watch = () => {
        if (document.querySelector("[data-testid=live-consensus]") !== null) return requestAnimationFrame(watch);
        requestAnimationFrame(() => {
          Object.assign(window, { __first: { rows: document.querySelectorAll("[data-testid=live-market-row]").length, loading: document.querySelector("[data-testid=skeleton]") !== null } });
        });
      };
      watch();
    });
  });
  await page.goBack();
  await expect(row).toBeInViewport();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(at);
  expect(await page.evaluate(() => (window as unknown as { __first: unknown }).__first)).toEqual({ rows: 40, loading: false });
  // A list this young is not read again.
  expect(api.requests.slice(before)).toEqual([]);
});

test("a list older than 30 seconds is read again in the background, and stays when that fails", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.clock.install();
  let answer: () => StubResponse = () => ({ body: marketsPageBody(forty) });
  const api = await stubApi(page, { ...listRoutes(), ...liveRoutes("20"), "/v1/markets": () => answer() });
  const { row, at } = await scrollToRow(page, "Testnet question 20");
  await row.click();
  await expect(page.getByTestId("live-consensus")).toBeVisible();
  await page.clock.fastForward(31_000);

  answer = () => ({ abort: true });
  const failed = page.waitForEvent("requestfailed", (r) => r.url().includes("/v1/markets?"));
  await page.goBack();
  await failed;
  await expect(rows(page)).toHaveCount(40);
  await expect(page.getByTestId("live-markets-error")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(at);

  // The next visit tries again, and this time takes the new list without a jump.
  await page.goForward();
  await expect(page.getByTestId("live-consensus")).toBeVisible();
  answer = () => ({ body: marketsPageBody([...forty, listItem("41", { title: "Testnet question 41" })]) });
  const before = api.requests.length;
  await page.goBack();
  await expect(rows(page)).toHaveCount(41);
  await expect(row).toBeInViewport();
  expect(api.requests.slice(before).map((r) => r.path)).toEqual(["/v1/markets", "/v1/markets/freshness"]);
});

test("a market opened again is drawn at once with its reasoning, and survives a failing API", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.clock.install();
  let broken = false;
  const working: Parameters<typeof stubApi>[1] = { ...listRoutes(), ...liveRoutes("20") };
  const routes = Object.fromEntries(
    Object.entries(working).map(([path, handler]) => [path, (url: URL) => (broken ? { status: 503, body: {} } : typeof handler === "function" ? handler(url) : handler)]),
  );
  const api = await stubApi(page, routes);
  const { row } = await scrollToRow(page, "Testnet question 20");
  await row.click();
  const texts = page.getByTestId("reasoning-text");
  await expect(texts).toHaveText([...SUMMARIES.slice(0, 3)]);
  // Read down to the last section, below the reasoning.
  await page.getByRole("heading", { name: "How it resolves" }).evaluate((el) => el.scrollIntoView({ behavior: "instant" }));
  const at = await page.evaluate(() => window.scrollY);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);

  // Young: nothing is read at all.
  let before = api.requests.length;
  await page.goForward();
  await expect(texts).toHaveText([...SUMMARIES.slice(0, 3)]);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(at);
  expect(api.requests.slice(before)).toEqual([]);

  // Old, and the API fails: it is asked, and the page stays.
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  await page.clock.fastForward(31_000);
  broken = true;
  before = api.requests.length;
  await page.goForward();
  await expect(texts).toHaveText([...SUMMARIES.slice(0, 3)]);
  await expect.poll(() => api.requests.slice(before).map((r) => r.path)).toContain("/v1/markets/20");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await expect(page.getByTestId("live-error")).toHaveCount(0);
  await expect(page.getByTestId("live-freshness-error")).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(at);

  // A full reload has no memory.
  await page.reload();
  await expect(page.getByTestId("live-error")).toBeVisible();
});

test("an old market that has changed is drawn from memory first and then with the new answer", async ({ page }) => {
  await page.clock.install();
  const fresh = held(() => ({ body: { ...marketBody({ id: "20", state: "FINAL", finalOutcome: "NO" }) } }));
  let first = true;
  await stubApi(page, { ...listRoutes(), ...liveRoutes("20"), "/v1/markets/20": () => (first ? { body: marketBody({ id: "20" }) } : fresh.handler()) });
  await page.goto("./markets");
  await page.getByRole("link", { name: "Testnet question 20", exact: true }).click();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  await page.clock.fastForward(31_000);
  first = false;
  await page.goForward();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await expect(page.locator("main")).not.toContainText("Final · NO");
  fresh.release();
  await expect(page.locator("main")).toContainText("Final · NO");
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
});

test("Try again reads a market again, also when it has been read before", async ({ page }) => {
  let windows: StubResponse = { status: 503, body: {} };
  const api = await stubApi(page, { ...liveRoutes(), "/v1/markets/7/freshness": () => windows });
  await page.goto("./markets/live/?id=7");
  await expect(page.getByTestId("live-freshness-error")).toBeVisible();
  windows = { body: freshnessBody() };
  const before = api.requests.length;
  await page.getByTestId("live-retry").click();
  await expect(page.getByTestId("freshness-line")).toBeVisible();
  expect(api.requests.slice(before).map((r) => r.path)).toEqual(expect.arrayContaining(["/v1/markets/7", "/v1/markets/7/freshness"]));
});

// ---- Requests ----

test("the market, its freshness and its window list are asked for together, and the answers right after", async ({ page }) => {
  const market = held(() => ({ body: marketBody() }));
  const api = await stubApi(page, { ...liveRoutes(), "/v1/markets/7": market.handler });
  await page.goto("./markets/live/?id=7");
  // The market has not answered yet, and the two others have been asked for.
  const first = ["/v1/markets/7", "/v1/markets/7/forecast-windows", "/v1/markets/7/freshness"];
  await expect.poll(() => api.requests.map((r) => r.path).sort()).toEqual(first);
  market.release();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  expect(api.requests.slice(3).map((r) => r.path)).toEqual(["/v1/markets/7/forecasts", ...[1, 2, 3].map((n) => `/v1/content/${noteHash(n)}`)]);
});

test("the pages that read the API at once open its connection with the HTML", async ({ page, request }) => {
  await stubApi(page, { ...listRoutes(), ...liveRoutes() });
  for (const [path, count] of [["./markets/", 1], ["./markets/live/", 1], ["./", 0]] as const) {
    const html = await (await request.get(path)).text();
    const links = html.match(/<link rel="preconnect"[^>]*>/g) ?? [];
    expect(links.length, path).toBe(count);
    for (const link of links) {
      expect(link).toContain('href="https://api.blinkmarket.xyz"');
      expect(link).toMatch(/crossorigin(=""|="anonymous")?/i);
    }
  }
});

test("the rows of the list share one prefetch of the market page, and a click then needs no page request", async ({ page }) => {
  await stubApi(page, { ...listRoutes(), ...liveRoutes("20"), ...liveRoutes("12") });
  const live: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (/\/markets\/live/.test(url.pathname) && r.resourceType() !== "document") live.push(`${url.pathname}${url.search}`);
  });
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  await expect.poll(() => live.length).toBeGreaterThan(0);
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await page.waitForLoadState("networkidle");
  // The page's parts (its tree and its content), each once, and none for a single market.
  expect(new Set(live).size, live.join("\n")).toBe(live.length);
  expect(live.length, live.join("\n")).toBeLessThanOrEqual(3);
  expect(live.filter((url) => /[?&]id=/.test(url))).toEqual([]);
  const before = live.length;
  await page.getByRole("link", { name: "Testnet question 12", exact: true }).click();
  await expect(page).toHaveURL(/\/markets\/live\/?\?id=12$/);
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  expect(live.slice(before)).toEqual([]);
});

// ---- The groups ----

test("the groups show how many markets each has, and a choice stays on Back", async ({ page }) => {
  await stubApi(page, { ...listRoutes(), ...liveRoutes("20") });
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  await expect(page.getByTestId("live-markets-filter").getByRole("button")).toHaveText(["All 40", "Open 1", "Resolving 2", "Finished 37"]);
  await expect(group(page, /^All/)).toHaveAttribute("aria-pressed", "true");
  await group(page, /^Open/).click();
  await expect(rows(page).getByRole("link")).toHaveText(["Testnet question 40"]);
  await group(page, /^Resolving/).click();
  await expect(rows(page).getByRole("link")).toHaveText(["Testnet question 39", "Testnet question 37"]);
  await group(page, /^Finished/).click();
  await expect(rows(page)).toHaveCount(37);
  await expect(group(page, /^Finished/)).toHaveAttribute("aria-pressed", "true");
  await expect(group(page, /^All/)).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("link", { name: "Testnet question 20", exact: true }).click();
  await expect(page.getByTestId("live-consensus")).toBeVisible();
  await page.goBack();
  await expect(group(page, /^Finished/)).toHaveAttribute("aria-pressed", "true");
  await expect(rows(page)).toHaveCount(37);
});

test("a group with no market says so, and one between open and finished is offered only when it has a market", async ({ page }) => {
  await stubApi(page, {
    "/v1/markets": { body: marketsPageBody([listItem("1", { state: "FINAL", finalOutcome: "NO" }), listItem("2", { state: "PENDING" })]) },
    "/v1/markets/freshness": { body: batchBody([batchItem("2", { consensusBps: null, level: "NONE" }), batchItem("1")]) },
  });
  await page.goto("./markets");
  await expect(page.getByTestId("live-markets-filter").getByRole("button")).toHaveText(["All 2", "Not open yet 1", "Open 0", "Finished 1"]);
  await group(page, /^Open/).click();
  await expect(page.getByTestId("live-markets-none")).toHaveText("No market is open right now.");
  await expect(rows(page)).toHaveCount(0);
});

test("on a phone the group buttons are at least 44 px high and fit the screen, and the keyboard works them", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await stubApi(page, listRoutes());
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  for (const button of await page.getByTestId("live-markets-filter").getByRole("button").all()) {
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }
  await group(page, /^Open/).focus();
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(1);
});

test("finished markets show their last consensus and no freshness, for the 20 newest in one request", async ({ page }) => {
  const api = await stubApi(page, listRoutes());
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  const batches = api.requests.filter((r) => r.path === "/v1/markets/freshness");
  expect(batches).toHaveLength(1);
  expect(new URLSearchParams(batches[0]!.search).get("ids")!.split(",")).toEqual(Array.from({ length: 20 }, (_, i) => String(40 - i)));
  const final = rows(page).nth(5);
  await expect(final.getByTestId("live-row-state")).toHaveText("State: Final · YES");
  await expect(final.getByTestId("live-row-consensus")).toContainText("61.5%");
  await expect(final.getByTestId("live-row-freshness")).toContainText("Not shown");
  await expect(rows(page).nth(0).getByTestId("live-row-freshness")).toContainText("Current");
  // Beyond the 20 newest nothing is read.
  await expect(rows(page).nth(20).getByTestId("live-row-consensus")).toContainText("Not shown");
});

// ---- The chart ----

for (const width of [1440, 375]) {
  test(`at ${width} px a single window is drawn in the middle of the chart, with its label and tooltip`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const one = freshnessWindow({ scheduledAt: FIRST_DEADLINE, consensusBps: 6150 });
    await stubApi(page, { ...liveRoutes(), "/v1/markets/7/freshness": { body: freshnessBody([one]) } });
    await page.goto("./markets/live/?id=7");
    const chart = page.getByRole("img", { name: /Line chart/ });
    await chart.scrollIntoViewIfNeeded();
    const plot = (await chart.locator("line").first().boundingBox())!;
    const middle = plot.x + plot.width / 2;
    const point = (await chart.getByTestId("chart-point").boundingBox())!;
    expect(Math.abs(point.x + point.width / 2 - middle)).toBeLessThan(2);
    const label = (await chart.getByText("12-01").boundingBox())!;
    expect(Math.abs(label.x + label.width / 2 - middle)).toBeLessThan(2);
    const box = (await chart.boundingBox())!;
    await page.mouse.move(point.x + point.width / 2, box.y + box.height / 2);
    const tip = page.getByTestId("chart-tip");
    await expect(tip).toContainText("2026-12-01");
    const at = (await tip.boundingBox())!;
    expect(at.x).toBeGreaterThanOrEqual(box.x - 0.5);
    expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
    const covered = at.x < point.x + point.width && point.x < at.x + at.width && at.y < point.y + point.height && point.y < at.y + at.height;
    expect(covered, "the tooltip covers the point").toBe(false);
  });
}
