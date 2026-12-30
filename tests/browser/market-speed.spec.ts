import { expect, test, type Page } from "@playwright/test";
import { FIRST_DEADLINE, FORECASTERS, MARKET_TITLE, NO_CONTENT, SUMMARIES, agentNote, batchBody, batchItem, defaultWindows, forecastView, forecastWindowView, forecastsBody, forecastsByWindow, freshnessBody, freshnessWindow, listItem, liveRoutes, marketBody, marketsPageBody, noteHash, windowIdOfDay } from "./live-fixtures.ts";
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

type ReadEnds = { __readEnds: string[] };
/**
 * Records the path of every response whose body the page's own code has read to its end. The end of a response on the
 * network says nothing about that: the page gets the body later. What the page does with the body follows without a
 * pause, so a read of this record from the test already finds it done. The function it returns says how
 * often each path was read.
 */
async function watchReads(page: Page) {
  await page.addInitScript(() => {
    const ends: string[] = ((window as unknown as ReadEnds).__readEnds = []);
    const send = window.fetch.bind(window);
    window.fetch = async (...request) => {
      const response = await send(...request);
      const body = response.body;
      if (body === null) return response;
      const open = body.getReader.bind(body) as () => ReadableStreamDefaultReader<Uint8Array>;
      const getReader = () => {
        const reader = open();
        const read = reader.read.bind(reader);
        reader.read = async () => {
          const part = await read();
          if (part.done) ends.push(new URL(response.url).pathname);
          return part;
        };
        return reader;
      };
      Object.defineProperty(body, "getReader", { value: getReader });
      return response;
    };
  });
  return async (paths: readonly string[]) => {
    const ends = await page.evaluate(() => (window as unknown as ReadEnds).__readEnds);
    return paths.map((path) => ends.filter((end) => end === path).length);
  };
}

for (const [device, size] of [["a phone", PHONE], ["a desktop", DESKTOP]] as const) {
  const listCases: { name: string; response: StubResponse; shown: string }[] = [
    { name: "a list", response: { body: marketsPageBody(forty) }, shown: "live-market-row" },
    { name: "no market", response: { body: marketsPageBody([]) }, shown: "live-markets-empty" },
    { name: "an error", response: { status: 503, body: {} }, shown: "live-markets-error" },
  ];
  for (const { name, response, shown } of listCases) {
    test(`on ${device} the markets page does not jump when it is given ${name}`, { tag: "@own-size" }, async ({ page }) => {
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

  const longQuestion = `Will the value at https://example.com/investors/q3-release be at least 3 at close? ${"It is read as a number. ".repeat(60)}`;
  const long = marketBody({ spec: { ok: true, spec: { ...(marketBody().spec as { spec: object }).spec, question: longQuestion } } });
  const marketCases: { name: string; response: StubResponse; shown: string }[] = [
    { name: "the market", response: { body: marketBody() }, shown: "live-consensus" },
    { name: "a market with a long question", response: { body: long }, shown: "live-consensus" },
    { name: "no such market", response: { status: 404, body: {} }, shown: "live-not-found" },
    { name: "an error", response: { abort: true }, shown: "live-error" },
  ];
  for (const { name, response, shown } of marketCases) {
    test(`on ${device} the market page does not jump when it is given ${name}`, { tag: "@own-size" }, async ({ page }) => {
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
  test(`on ${device} the market page does not jump when the notes and then the trade reasoning arrive`, { tag: "@own-size" }, async ({ page }) => {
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

// The page does not wait for the API: its pre-built HTML has the heading, the room for the line that says when the
// list was read, and the placeholder of the list. The markets are open or finished, so the groups take one row on a
// phone too: how many groups there are is not known before the list is.
const openOrFinished = forty.map((item) => (item.market.marketId === "40" ? item : listItem(item.market.marketId, { title: `Testnet question ${item.market.marketId}`, state: "FINAL", finalOutcome: "YES" })));
for (const [device, size] of [["a phone", PHONE], ["a desktop", DESKTOP]] as const) {
  for (const [name, path] of [["the markets page", "./markets"], ["the home page", "./"]] as const) {
    test(`on ${device} ${name} draws what is above its list at once, and nothing moves when the list arrives`, { tag: "@own-size" }, async ({ page, request }) => {
      const html = await (await request.get(path)).text();
      for (const text of ["Testnet markets", 'data-room="Updated 0000-00-00 00:00 UTC"', "Reading the testnet markets from the public API."]) expect(html).toContain(text);
      await page.setViewportSize(size);
      const shifts = await watchShifts(page);
      const list = held(() => ({ body: marketsPageBody(openOrFinished) }));
      await stubApi(page, { ...listRoutes(), "/v1/markets": list.handler });
      await page.goto(path);
      const heading = page.getByRole("heading", { level: 2, name: "Testnet markets" });
      // The list is read once it is near the screen.
      await heading.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await expect(heading).toBeVisible();
      await expect(page.getByRole("status")).toHaveText("Reading the testnet markets from the public API.");
      await expect(page.getByTestId("skeleton").getByText("Reading the testnet markets from the public API.")).toBeVisible();
      /** Where the line about the data and the top of the table under it are on the page. */
      const places = () =>
        page.getByTestId("live-markets-source").evaluate((el) => {
          const table = el.parentElement!.querySelector('[class*="ledger"]')!;
          return [el.getBoundingClientRect().top, el.getBoundingClientRect().height, table.getBoundingClientRect().top].map((y) => Math.round(y + window.scrollY));
        });
      const before = await places();
      list.release();
      await expect(rows(page).first()).toBeVisible();
      await expect(page.getByRole("status")).toHaveCount(0);
      expect(await places()).toEqual(before);
      const { cls, shifts: moved } = await shifts();
      // On the home page more content follows the list, and it moves by what real rows differ from the placeholder's.
      if (path === "./markets") expect(cls, moved.join("; ")).toBe(0);
      else expect(cls, moved.join("; ")).toBeLessThan(0.05);
    });
  }
}

// The line about the data is drawn before the web font is there, so its height must be the same in the stand-in.
// Only it and what is under it are measured: on the home page, text above the section may break differently there.
for (const width of [375, 1440]) {
  for (const [name, path] of [["the markets page", "./markets"], ["the home page", "./"]] as const) {
    test(`at ${width} px on ${name} the web font arriving moves nothing from the line about the data to the table`, { tag: "@own-size" }, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      let arrive: () => void = () => undefined;
      const until = new Promise<void>((resolve) => (arrive = resolve));
      await page.route("**/*.woff2", async (route) => (await until, route.continue()));
      const list = held(() => ({ body: marketsPageBody(forty) }));
      await stubApi(page, { ...listRoutes(), "/v1/markets": list.handler });
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const line = page.getByTestId("live-markets-source");
      await line.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await expect(page.getByTestId("skeleton")).toBeAttached();
      const geist = () => page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/"/g, "") === "Geist" && f.status === "loaded"));
      expect(await geist(), "drawn in the stand-in").toBe(false);
      // The line's height, and how far under its top the table starts.
      const places = () =>
        line.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return [box.height, el.parentElement!.querySelector('[class*="ledger"]')!.getBoundingClientRect().top - box.top].map(Math.round);
        });
      const before = await places();
      arrive();
      await expect.poll(geist).toBe(true);
      await drawnFrames(page);
      expect(await places()).toEqual(before);
    });
  }
}

// Engines and fonts measure text a little differently, and a second line would move the whole list. So the line
// about the data has to stay one line with room to spare: in a font 8% wider it would still fit.
for (const [name, path] of [["the markets page", "./markets"], ["the home page", "./"]] as const) {
  test(`on ${name} the line about the data keeps to one line, also in a font 8% wider`, async ({ page }) => {
    await page.route("https://api.blinkmarket.xyz/**", () => {});
    await page.goto(path);
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 360, 375, 390, 412, 430, 640, 768, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const line = await page.getByTestId("live-markets-source").evaluate((el) => {
        const height = el.getBoundingClientRect().height;
        el.style.whiteSpace = "nowrap";
        const unbroken = el.getBoundingClientRect();
        el.style.whiteSpace = "";
        return { height, unbroken: unbroken.height, wider: unbroken.width * 1.08, room: el.parentElement!.clientWidth };
      });
      expect(line.height, `${width} px`).toBe(line.unbroken);
      expect(line.wider, `${width} px`).toBeLessThanOrEqual(line.room);
    }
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

test("on a phone every bar of the placeholders has a height and stays inside the page", { tag: "@own-size" }, async ({ page }) => {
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

/** Where the visitor is on the page, with what decides it: said in full when a test about it fails. */
async function placeOf(page: Page) {
  return page.evaluate(() => {
    const parts = [...document.querySelectorAll<HTMLElement>("main > *, main section, [data-testid=reasoning-room], main svg[role=img], main table, footer")];
    const sizes = parts.map((el) => {
      const { top, height } = el.getBoundingClientRect();
      return `${el.dataset["testid"] ?? el.getAttribute("aria-labelledby") ?? el.tagName.toLowerCase()} top ${(top + window.scrollY).toFixed(1)} height ${height.toFixed(1)}`;
    });
    const moves = (window as unknown as { __moves?: string[] }).__moves ?? [];
    return { y: window.scrollY, text: `scrollY ${window.scrollY}, page height ${document.documentElement.scrollHeight}\n  ${sizes.join("\n  ")}\n  moves: ${moves.slice(-12).join("; ")}` };
  });
}
type Place = Awaited<ReturnType<typeof placeOf>>;

/** Notes each change of page and each scroll with the position and the page's height, for the message of a failure. */
const noteMoves = (page: Page) =>
  page.addInitScript(() => {
    const moves: string[] = [];
    Object.assign(window, { __moves: moves });
    for (const type of ["popstate", "scroll"]) {
      window.addEventListener(type, () => moves.push(`${type} y ${window.scrollY.toFixed(1)} of ${document.documentElement.scrollHeight}`));
    }
  });

/** The page is where it was left. A browser may restore a fraction of a pixel, so one pixel is allowed and no more. */
async function expectPlace(page: Page, left: Place) {
  await expect(async () => {
    const now = await placeOf(page);
    expect(Math.abs(now.y - left.y), `the page was left at\n  ${left.text}\nand is at\n  ${now.text}`).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 5_000 });
}

/** Opens the whole list, scrolls so that a row in its middle is on screen, and gives that row and the position. */
async function scrollToRow(page: Page, title: string) {
  await noteMoves(page);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  const row = page.getByRole("link", { name: title, exact: true });
  await row.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const at = await placeOf(page);
  expect(at.y).toBeGreaterThan(500);
  return { row, at };
}

test("on a phone, Back from a market returns to the same place in the list, drawn at once", { tag: "@own-size" }, async ({ page }) => {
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
  await expectPlace(page, at);
  expect(await page.evaluate(() => (window as unknown as { __first: unknown }).__first)).toEqual({ rows: 40, loading: false });
  // A list this young is not read again.
  expect(api.requests.slice(before)).toEqual([]);
});

test("a list older than 30 seconds is read again in the background, and stays when that fails", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.clock.install();
  let answer: () => StubResponse = () => ({ body: marketsPageBody(forty) });
  const api = await stubApi(page, { ...listRoutes(), ...liveRoutes("20"), "/v1/markets": () => answer() });
  const { row, at } = await scrollToRow(page, "Testnet question 20");
  await row.click();
  // Read to the end: what is kept of this visit decides what the next one asks for.
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await page.clock.fastForward(31_000);

  answer = () => ({ abort: true });
  const failed = page.waitForEvent("requestfailed", (r) => r.url().includes("/v1/markets?"));
  await page.goBack();
  await failed;
  await expect(rows(page)).toHaveCount(40);
  await expect(page.getByTestId("live-markets-error")).toHaveCount(0);
  await expectPlace(page, at);

  // The next visit tries again, and this time takes the new list without a jump.
  const market = api.requests.length;
  await page.goForward();
  // The market is old too, and is read again behind its page: those requests are out before the list's are counted.
  const reread = ["/v1/markets/20", "/v1/markets/20/forecast-windows", "/v1/markets/20/forecasts", "/v1/markets/20/freshness"];
  await expect.poll(() => api.requests.slice(market).map((r) => r.path).sort()).toEqual(reread);
  answer = () => ({ body: marketsPageBody([...forty, listItem("41", { title: "Testnet question 41" })]) });
  const before = api.requests.length;
  await page.goBack();
  await expect(rows(page)).toHaveCount(41);
  await expect(row).toBeInViewport();
  expect(api.requests.slice(before).map((r) => r.path)).toEqual(["/v1/markets", "/v1/markets/freshness"]);
});

test("a market opened again is drawn at once with its reasoning, and survives a failing API", { tag: "@own-size" }, async ({ page }) => {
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
  const at = await placeOf(page);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);

  // Young: nothing is read at all.
  let before = api.requests.length;
  await page.goForward();
  await expect(texts).toHaveText([...SUMMARIES.slice(0, 3)]);
  await expectPlace(page, at);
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
  await expectPlace(page, at);

  // A full reload has no memory.
  await page.reload();
  await expect(page.getByTestId("live-error")).toBeVisible();
});

test("a market opened again has its full height from the first time the page is measured", { tag: "@own-size" }, async ({ page }) => {
  // A browser that keeps what is on screen in place (scroll anchoring) moves the page when its height changes between
  // two measurements, also when nothing was painted in between. So the first one must find the final height.
  await page.setViewportSize(PHONE);
  await stubApi(page, { ...listRoutes(), ...liveRoutes("20") });
  const { row } = await scrollToRow(page, "Testnet question 20");
  await row.click();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  await page.evaluate(() => {
    const heights: number[] = [];
    Object.assign(window, { __heights: heights });
    const measure = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      if (document.querySelector("[data-testid=live-consensus]") !== null) heights.push(document.documentElement.scrollHeight);
      return measure.call(this);
    };
  });
  await page.goForward();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  const { heights, final } = await page.evaluate(() => ({ heights: [...(window as unknown as { __heights: number[] }).__heights], final: document.documentElement.scrollHeight }));
  expect(heights.length).toBeGreaterThan(0);
  expect(heights.filter((height) => Math.abs(height - final) > 1), `the final height is ${final}`).toEqual([]);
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

// ---- The room kept for the answers ----

const DAY = 86_400;
const room = (page: Page) => page.getByTestId("reasoning-room");
/** The empty space between the last thing drawn in the answers' room and its end. */
const blank = (page: Page) =>
  room(page).evaluate((el) => {
    const ends = [...el.querySelectorAll("*")].map((child) => child.getBoundingClientRect().bottom);
    return Math.round(el.getBoundingClientRect().bottom - Math.max(...ends));
  });
/** A market whose latest window has this many answers; the API gives the first 20 of them. */
function answered(answers: number, note: (n: number) => string) {
  const windows = defaultWindows();
  windows[3] = freshnessWindow({ scheduledAt: FIRST_DEADLINE + 3 * DAY, consensusBps: 6150, answers });
  const items = Array.from({ length: Math.min(20, answers) }, (_, i) => forecastView({ n: i + 1, contentHash: note(i + 1) }));
  return {
    ...liveRoutes(),
    "/v1/markets/7/freshness": { body: freshnessBody(windows) },
    "/v1/markets/7/forecasts": forecastsByWindow({ [windowIdOfDay(3)]: forecastsBody(items, answers > 20 ? "next" : null) }),
  };
}

for (const [answers, kept] of [[3, 360], [60, 2060]] as const) {
  test(`room is kept for the answers of a window with ${answers}, for no more than are drawn, and given back when they are there`, async ({ page }) => {
    const list = held(() => liveRoutes()["/v1/markets/7/forecast-windows"] as StubResponse);
    await stubApi(page, { ...answered(answers, () => NO_CONTENT), "/v1/markets/7/forecast-windows": list.handler });
    await page.goto("./markets/live/?id=7");
    await expect(room(page).getByRole("status")).toBeVisible();
    expect(await room(page).evaluate((el) => el.getBoundingClientRect().height)).toBe(kept);
    list.release();
    await expect(page.getByTestId("reasoning-answer")).toHaveCount(Math.min(20, answers));
    await expect.poll(() => blank(page)).toBeLessThanOrEqual(1);
  });
}

test("no room is left empty when the window list or the answers do not load", async ({ page }) => {
  const working = answered(60, () => NO_CONTENT);
  for (const path of ["/v1/markets/7/forecast-windows", "/v1/markets/7/forecasts"]) {
    await page.unrouteAll();
    await stubApi(page, { ...working, [path]: { status: 503, body: {} } });
    await page.goto("./markets/live/?id=7");
    await expect(room(page).getByRole("button", { name: "Try again" })).toBeVisible();
    await expect.poll(() => blank(page), path).toBeLessThanOrEqual(1);
  }
});

test("the room stays until the last note has been read", async ({ page }) => {
  const last = held(() => ({ body: agentNote({ summary: SUMMARIES[2]!, forecaster: FORECASTERS[2]! }) }));
  await stubApi(page, { ...liveRoutes(), [`/v1/content/${noteHash(3)}`]: last.handler });
  await page.goto("./markets/live/?id=7");
  await expect(page.getByTestId("reasoning-text")).toHaveCount(2);
  const reserved = () => room(page).evaluate((el) => el.style.minHeight);
  expect(await reserved()).toBe("360px");
  last.release();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await expect.poll(reserved).toBe("");
});

test("a market opened again after a newer and shorter window has closed keeps no room of the old one", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.clock.install();
  let later = false;
  const long = "The readings have held for four reports, so YES is cheap at these quotes. ".repeat(20);
  const newer = [...defaultWindows(), freshnessWindow({ scheduledAt: FIRST_DEADLINE + 4 * DAY, consensusBps: 7000, answers: 1, analysed: 0, carried: 0, noNote: 1 })];
  const three = [1, 2, 3].map((n) => forecastView({ n, forecaster: FORECASTERS[n - 1]! }));
  await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("20"),
    "/v1/markets/20/freshness": () => ({ body: freshnessBody(later ? newer : defaultWindows()) }),
    "/v1/markets/20/forecast-windows": () => ({ body: { items: (later ? [0, 1, 2, 3, 4] : [0, 1, 2, 3]).map((day) => forecastWindowView(day)), nextCursor: null } }),
    "/v1/markets/20/forecasts": forecastsByWindow({
      [windowIdOfDay(3)]: forecastsBody(three),
      [windowIdOfDay(4)]: forecastsBody([forecastView({ n: 9, windowId: windowIdOfDay(4), contentHash: NO_CONTENT })]),
    }),
    ...Object.fromEntries([1, 2, 3].map((n) => [`/v1/content/${noteHash(n)}`, { body: agentNote({ summary: long, forecaster: FORECASTERS[n - 1]!, marketId: 20 }) }])),
  });
  await page.goto("./markets");
  await page.getByRole("link", { name: "Testnet question 20", exact: true }).click();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  const before = await room(page).evaluate((el) => el.getBoundingClientRect().height);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  later = true;
  await page.clock.fastForward(86_400_000);
  await page.goForward();
  await expect(page.getByTestId("reasoning-answer")).toHaveCount(1);
  await expect.poll(() => blank(page)).toBeLessThanOrEqual(1);
  expect(await room(page).evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(before / 2);

  // Opened once more, the short window's own height is what was kept.
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  await page.goForward();
  await expect(page.getByTestId("reasoning-answer")).toHaveCount(1);
  await expect.poll(() => blank(page)).toBeLessThanOrEqual(1);
});

test("a height kept for other answers is not used, and room for the new ones is guessed", async ({ page }) => {
  await page.clock.install();
  const reads = await watchReads(page);
  let later = false;
  const newer = [...defaultWindows(), freshnessWindow({ scheduledAt: FIRST_DEADLINE + 4 * DAY, consensusBps: 7000, answers: 1, analysed: 0, carried: 0, noNote: 1 })];
  const three = [1, 2, 3].map((n) => forecastView({ n, forecaster: FORECASTERS[n - 1]! }));
  const refreshed = held(() => ({ body: freshnessBody(newer) }));
  const latest = held(() => ({ body: forecastsBody([forecastView({ n: 9, windowId: windowIdOfDay(4), contentHash: NO_CONTENT })]) }));
  const api = await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("20"),
    "/v1/markets/20/freshness": () => (later ? refreshed.handler() : { body: freshnessBody() }),
    "/v1/markets/20/forecast-windows": () => ({ body: { items: (later ? [0, 1, 2, 3, 4] : [0, 1, 2, 3]).map((day) => forecastWindowView(day)), nextCursor: null } }),
    "/v1/markets/20/forecasts": (url) => (url.searchParams.get("windowId") === windowIdOfDay(4) ? latest.handler() : { body: forecastsBody(three) }),
  });
  await page.goto("./markets");
  await page.getByRole("link", { name: "Testnet question 20", exact: true }).click();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  later = true;
  await page.clock.fastForward(31_000);
  // The visitor leaves again before the refresh has ended, so its answer reaches the memory only.
  await page.goForward();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await expect.poll(() => api.requests.filter((r) => r.path === "/v1/markets/20/freshness").length).toBe(2);
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  refreshed.release();
  // The refresh is kept once the page has read all three of its answers, each for the second time.
  await expect.poll(() => reads(["/v1/markets/20", "/v1/markets/20/freshness", "/v1/markets/20/forecast-windows"])).toEqual([2, 2, 2]);
  await page.goForward();
  await expect(room(page).getByRole("status")).toBeVisible();
  expect(await room(page).evaluate((el) => el.style.minHeight)).toBe("160px");
  latest.release();
  await expect(page.getByTestId("reasoning-answer")).toHaveCount(1);
  await expect.poll(() => blank(page)).toBeLessThanOrEqual(1);
});

// A refresh can bring a newer window to the market on screen.
for (const [name, fails] of [["its answers are there", false], ["its answers fail to load", true]] as const) {
  test(`a newer window that arrives while the market is on screen keeps the section's height until ${name}`, async ({ page }) => {
    await page.clock.install();
    let later = false;
    const long = "The readings have held for four reports, so YES is cheap at these quotes. ".repeat(12);
    const newer = [...defaultWindows(), freshnessWindow({ scheduledAt: FIRST_DEADLINE + 4 * DAY, consensusBps: 7000 })];
    const answersOf = (first: number, day: number) => forecastsBody([0, 1, 2].map((i) => forecastView({ n: first + i, forecaster: FORECASTERS[i]!, windowId: windowIdOfDay(day) })));
    const refreshed = held(() => ({ body: freshnessBody(newer) }));
    const latest = held(() => (fails ? { status: 503, body: {} } : { body: answersOf(11, 4) }));
    const note = (n: number, day: number) => [`/v1/content/${noteHash(n)}`, { body: agentNote({ summary: long, forecaster: FORECASTERS[(n - 1) % 10]!, marketId: 20, day }) }] as const;
    await stubApi(page, {
      ...listRoutes(),
      ...liveRoutes("20"),
      "/v1/markets/20/freshness": () => (later ? refreshed.handler() : { body: freshnessBody() }),
      "/v1/markets/20/forecast-windows": () => ({ body: { items: (later ? [0, 1, 2, 3, 4] : [0, 1, 2, 3]).map((day) => forecastWindowView(day)), nextCursor: null } }),
      "/v1/markets/20/forecasts": (url) => (url.searchParams.get("windowId") === windowIdOfDay(4) ? latest.handler() : { body: answersOf(1, 3) }),
      ...Object.fromEntries([...[1, 2, 3].map((n) => note(n, 3)), ...[11, 12, 13].map((n) => note(n, 4))]),
    });
    await page.goto("./markets");
    await page.getByRole("link", { name: "Testnet question 20", exact: true }).click();
    await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
    await page.goBack();
    await expect(rows(page)).toHaveCount(40);
    later = true;
    await page.clock.fastForward(31_000);
    await page.goForward();
    await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
    const height = () => room(page).evaluate((el) => el.getBoundingClientRect().height);
    const before = await height();
    refreshed.release();
    await expect(room(page).getByRole("heading", { level: 3 })).toHaveText("Window of 2026-12-05 16:00 UTC");
    await expect(room(page).getByRole("status")).toBeVisible();
    expect(Math.abs((await height()) - before), "the section keeps its height").toBeLessThanOrEqual(1);
    latest.release();
    if (fails) await expect(room(page).getByRole("button", { name: "Try again" })).toBeVisible();
    else await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
    await expect.poll(() => room(page).evaluate((el) => el.style.minHeight)).toBe("");
    await expect.poll(() => blank(page)).toBeLessThanOrEqual(1);
  });
}

// ---- What the memory draws ----

/** Two frames, so that the page has drawn what it made of an answer. */
const drawnFrames = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));
const marketsLink = (page: Page) => page.getByRole("main").getByRole("link", { name: "Markets", exact: true });
const marketLink = (page: Page, id: number) => page.getByRole("link", { name: `Testnet question ${id}`, exact: true });
const crumbOf = (page: Page, id: number) => expect(page.getByRole("main")).toContainText(`Testnet market ${id}`);

for (const other of ["drawn from memory", "still being read"] as const) {
  test(`a window list that arrives while another market (${other}) is on screen is drawn on the way back`, async ({ page }) => {
    const list = held(() => windowList);
    const never = held(() => ({ body: marketBody({ id: "19" }) }));
    await stubApi(page, {
      ...listRoutes(),
      ...liveRoutes("20"),
      ...liveRoutes("19"),
      ...(other === "still being read" ? { "/v1/markets/19": never.handler } : {}),
      "/v1/markets/20/forecast-windows": list.handler,
    });
    await page.goto("./markets");
    await marketLink(page, 19).click();
    if (other === "drawn from memory") await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
    else await crumbOf(page, 19);
    await marketsLink(page).click();
    await marketLink(page, 20).click();
    await expect(room(page).getByRole("status")).toBeVisible();
    // Two entries back in the history is the other market: the page stays and is given its id.
    await page.evaluate(() => history.go(-2));
    await crumbOf(page, 19);
    const landed = page.waitForResponse((r) => r.url().includes("/v1/markets/20/forecast-windows"));
    list.release();
    await (await landed).finished();
    await drawnFrames(page);
    await page.evaluate(() => history.go(2));
    await crumbOf(page, 20);
    await expect(page.getByTestId("reasoning-answer")).toHaveCount(3);
    await expect(room(page).getByRole("status")).toHaveCount(0);
  });
}

test("of two reads without a window list, the one that began later is the one kept", async ({ page }) => {
  const first = held(() => ({ status: 503, body: {} }));
  const never = held(() => ({ body: marketBody({ id: "20" }) }));
  let visit = 1;
  await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("20"),
    "/v1/markets/20": () =>
      visit === 1 ? { body: marketBody({ id: "20" }) } : visit === 2 ? { body: marketBody({ id: "20", state: "FINAL", finalOutcome: "NO" }) } : never.handler(),
    "/v1/markets/20/forecast-windows": () => (visit === 1 ? first.handler() : { status: 503, body: {} }),
  });
  await page.goto("./markets");
  await marketLink(page, 20).click();
  await expect(page.getByTestId("live-state")).toHaveText("Open");
  await marketsLink(page).click();
  visit = 2;
  await marketLink(page, 20).click();
  await expect(page.getByTestId("live-state")).toHaveText("Final · NO");
  await expect(room(page).getByRole("button", { name: "Try again" })).toBeVisible();
  const late = page.waitForResponse((r) => r.url().includes("/v1/markets/20/forecast-windows"));
  first.release();
  // The reader cancels the body of an error, so the response is waited for and not its end.
  await late;
  await drawnFrames(page);
  await marketsLink(page).click();
  visit = 3;
  await marketLink(page, 20).click();
  await expect(page.getByTestId("live-state")).toHaveText("Final · NO");
});

test("a list with a market the batch could not compute is drawn, with no error, and read again on the next visit", async ({ page }) => {
  let calls = 0;
  await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("39"),
    "/v1/markets/freshness": () => ({ body: batchBody(++calls === 1 ? [{ marketId: "40", error: "UNAVAILABLE" }, ...twenty.slice(1)] : twenty) }),
  });
  await page.goto("./markets");
  const consensus = rows(page).first().getByTestId("live-row-consensus");
  await expect(rows(page)).toHaveCount(40);
  await expect(consensus).toContainText("Not shown");
  await expect(page.getByTestId("live-markets-freshness-error")).toHaveCount(0);
  await marketLink(page, 39).click();
  await expect(page.getByTestId("live-state")).toBeVisible();
  await page.goBack();
  await expect(consensus).toContainText("61.5%");
  expect(calls).toBe(2);
});

test("a list whose forecasts cannot be read again does not replace the one that had them", async ({ page }) => {
  await page.clock.install();
  let fails = false;
  await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("39"),
    "/v1/markets/freshness": () => (fails ? { status: 503, body: {} } : { body: batchBody(twenty) }),
  });
  await page.goto("./markets");
  const consensus = rows(page).first().getByTestId("live-row-consensus");
  await expect(consensus).toContainText("61.5%");
  await marketLink(page, 39).click();
  await expect(page.getByTestId("live-state")).toBeVisible();
  fails = true;
  await page.clock.fastForward(31_000);
  const again = page.waitForResponse((r) => r.url().includes("/v1/markets/freshness"));
  await page.goBack();
  await again;
  await drawnFrames(page);
  await marketLink(page, 39).click();
  await expect(page.getByTestId("live-state")).toBeVisible();
  await page.goBack();
  await expect(consensus).toContainText("61.5%");
  await expect(page.getByTestId("live-markets-freshness-error")).toHaveCount(0);
});

// ---- The window list read again during a refresh ----

/** Opens market 20 while its window list fails, leaves it, and comes back when it is old. */
async function backToFailedList(page: Page, before: () => void) {
  await page.goto("./markets");
  await page.getByRole("link", { name: "Testnet question 20", exact: true }).click();
  await expect(room(page).getByRole("button", { name: "Try again" })).toBeVisible();
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  before();
  await page.clock.fastForward(600_000);
  await page.goForward();
}
const windowList = liveRoutes("20")["/v1/markets/20/forecast-windows" as keyof ReturnType<typeof liveRoutes>] as StubResponse;

test("a refresh that ends after the window list was read again is kept", async ({ page }) => {
  await page.clock.install();
  let again = false;
  const fresh = held(() => ({ body: marketBody({ id: "20", state: "FINAL", finalOutcome: "NO" }) }));
  const api = await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("20"),
    "/v1/markets/20": () => (again ? fresh.handler() : { body: marketBody({ id: "20" }) }),
    "/v1/markets/20/forecast-windows": () => (again ? windowList : { status: 503, body: {} }),
  });
  await backToFailedList(page, () => (again = true));
  await expect.poll(() => api.requests.filter((r) => r.path === "/v1/markets/20").length).toBe(2);
  await page.clock.fastForward(1_000);
  await room(page).getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  fresh.release();
  await expect(page.locator("main")).toContainText("Final · NO");
  await page.goBack();
  await expect(rows(page)).toHaveCount(40);
  const before = api.requests.length;
  await page.goForward();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await expect(page.locator("main")).toContainText("Final · NO");
  expect(api.requests.slice(before).filter((r) => r.path.startsWith("/v1/markets/20"))).toEqual([]);
});

test("a window list that fails late does not replace the one a refresh has read", async ({ page }) => {
  await page.clock.install();
  let again = false;
  let calls = 0;
  const good = held(() => windowList);
  const bad = held(() => ({ status: 429, body: {} }));
  await stubApi(page, {
    ...listRoutes(),
    ...liveRoutes("20"),
    "/v1/markets/20/forecast-windows": () => (!again ? { status: 503, body: {} } : ++calls === 1 ? good.handler() : bad.handler()),
  });
  await backToFailedList(page, () => (again = true));
  await expect.poll(() => calls).toBe(1);
  await room(page).getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => calls).toBe(2);
  good.release();
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  const answeredLate = page.waitForResponse((r) => r.status() === 429);
  bad.release();
  await answeredLate;
  // Two frames, so that the page has drawn what it made of the answer.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await expect(room(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
});

// ---- When the list was read ----

for (const [name, path] of [["the markets page", "./markets"], ["the home page", "./"]] as const) {
  test(`${name} says when its list was read, and still says so when it could not be read again`, async ({ page }) => {
    await page.clock.install();
    let down = false;
    const routes: Parameters<typeof stubApi>[1] = { ...listRoutes(), ...liveRoutes("40") };
    await stubApi(page, Object.fromEntries(Object.entries(routes).map(([route, handler]) => [route, (url: URL) => (down ? { status: 503, body: {} } : typeof handler === "function" ? handler(url) : handler)])));
    await page.goto(path);
    const source = page.getByTestId("live-markets-source");
    await source.scrollIntoViewIfNeeded();
    // The API's own clock, as on the market page.
    const text = "Updated 2026-12-04 16:05 UTC";
    await expect(source).toHaveText(text);
    await expect(page.locator("main")).not.toContainText("Test assets have no value");
    await page.getByRole("link", { name: "Testnet question 40", exact: true }).click();
    await expect(page.getByTestId("live-consensus")).toBeVisible();
    down = true;
    await page.clock.fastForward(86_400_000);
    const failed = page.waitForResponse((r) => r.url().includes("/v1/markets?"));
    await page.goBack();
    await failed;
    // Two frames, so that the page has drawn what it made of the answer.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));
    await expect(rows(page).first()).toBeVisible();
    await expect(source).toHaveText(text);
  });
}

test("on a phone the line that says when the list was read has its height, and shows nothing, before the list is there", async ({ page }) => {
  for (const width of [390, 320]) {
    await page.unrouteAll();
    await page.setViewportSize({ width, height: 844 });
    const list = held(() => ({ body: marketsPageBody(forty) }));
    await stubApi(page, { ...listRoutes(), "/v1/markets": list.handler });
    await page.goto("./markets");
    await expect(page.getByTestId("skeleton")).toBeAttached();
    const line = page.getByTestId("live-markets-source");
    const height = () => line.evaluate((el) => el.getBoundingClientRect().height);
    // No time yet: no words and no stroke beside them.
    await expect(line).toHaveText("");
    await expect(line).toHaveCSS("border-left-color", "rgba(0, 0, 0, 0)");
    const reading = await height();
    list.release();
    await expect(rows(page)).toHaveCount(40);
    await expect(line).not.toHaveCSS("border-left-color", "rgba(0, 0, 0, 0)");
    expect(await height(), `${width} px`).toBe(reading);
  }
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

test("the rows of the list share one fetch of the market page, made when the page is idle, and a click then needs no page request", async ({ page }) => {
  await stubApi(page, { ...listRoutes(), ...liveRoutes("20"), ...liveRoutes("12") });
  const live: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (/\/markets\/live/.test(url.pathname) && r.resourceType() !== "document" && r.method() !== "HEAD") live.push(`${url.pathname}${url.search}`);
  });
  // The page's content is asked for last, together with the site's shared part.
  const content = page.waitForResponse((r) => new URL(r.url()).pathname.includes("/markets/live") && (r.request().headers()["next-router-segment-prefetch"] ?? "").endsWith("__PAGE__"));
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(40);
  await content;
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  for (const id of ["20", "12"]) await page.getByRole("link", { name: `Testnet question ${id}`, exact: true }).hover();
  await page.waitForLoadState("networkidle");
  // The page's parts (its tree, the site's shared part and its content), each once, and none for a single market. The
  // static export is asked for the page's headers before them, with HEAD.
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

test("a market whose close has passed is Closed and Resolving, on the list and on its page", async ({ page }) => {
  // The API's clock in the fixtures is five minutes after the last window.
  const asOf = FIRST_DEADLINE + 3 * DAY + 300;
  const one = (id: string, closeAt: number) => listItem(id, { title: `Testnet question ${id}`, closeAt });
  await stubApi(page, {
    "/v1/markets": { body: marketsPageBody([one("7", asOf), one("8", asOf + 1)]) },
    "/v1/markets/freshness": { body: batchBody([batchItem("8"), batchItem("7")]) },
    ...liveRoutes(),
    "/v1/markets/7": { body: marketBody({ closeAt: asOf }) },
  });
  await page.goto("./markets");
  await expect(page.getByTestId("live-markets-filter").getByRole("button")).toHaveText(["All 2", "Open 1", "Resolving 1", "Finished 0"]);
  const [open, closed] = [rows(page).nth(0), rows(page).nth(1)];
  await expect(open.getByTestId("live-row-state")).toHaveText("State: Open");
  await expect(open.getByTestId("live-row-freshness")).toContainText("Current");
  await expect(closed.getByTestId("live-row-state")).toHaveText("State: Closed");
  await expect(closed.getByTestId("live-row-consensus")).toContainText("61.5%");
  await expect(closed.getByTestId("live-row-freshness")).toContainText("Not shown");
  await group(page, /^Resolving/).click();
  await rows(page).getByRole("link", { name: "Testnet question 7", exact: true }).click();
  await expect(page.getByTestId("live-state")).toHaveText("Closed");
  await expect(page.getByTestId("freshness-line")).toContainText("Forecasting ended at close");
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

test("on a phone the group buttons are at least 44 px high and fit the screen, and the keyboard works them", { tag: "@own-size" }, async ({ page }) => {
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
  test(`at ${width} px a single window is drawn in the middle of the chart, with its label and tooltip`, { tag: "@own-size" }, async ({ page }) => {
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
    // Read in the page: Playwright's boundingBox of an SVG text leaves out its x and y in WebKit.
    const label = await chart.getByText("12-01").evaluate((el) => el.getBoundingClientRect().toJSON() as { x: number; width: number });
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
