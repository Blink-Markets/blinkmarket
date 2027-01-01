import { expect, test, type Page } from "@playwright/test";
import { batchBody, batchItem, listItem, liveRoutes, marketsRoute } from "./live-fixtures.ts";
import { expectPlace, noteMoves, placeOf, stubApi, watchErrors, type StubResponse } from "./helpers.ts";

// The markets page lists the newest 100 markets and adds older ones on request, against a stubbed API that orders and
// pages the list as the route does.

/** Markets 1 to `count`, oldest first; only the ids in `open` are open. */
const markets = (count: number, open: readonly number[] = []) =>
  Array.from({ length: count }, (_, i) =>
    listItem(String(i + 1), { title: `Testnet question ${i + 1}`, ...(open.includes(i + 1) ? {} : { state: "FINAL", finalOutcome: "YES" }) }),
  );
/** The ids from `newest` down to `oldest`. */
const down = (newest: number, oldest: number) => Array.from({ length: newest - oldest + 1 }, (_, i) => newest - i);

const rows = (page: Page) => page.getByTestId("live-market-row");
const listed = async (page: Page) => (await rows(page).getByRole("link").allTextContents()).map((title) => Number(title.split(" ").at(-1)));
const button = (page: Page) => page.getByTestId("live-markets-older");
const line = (page: Page) => page.getByTestId("live-markets-more");
const announced = (page: Page) => page.getByTestId("live-markets-said");
const filter = (page: Page) => page.getByTestId("live-markets-filter").getByRole("button");
const link = (page: Page, id: number) => page.getByRole("link", { name: `Testnet question ${id}`, exact: true });
/** Where a row's link is in the document. */
const place = async (page: Page, id: number) => Math.round(await link(page, id).evaluate((el) => el.getBoundingClientRect().top + window.scrollY));
/** The searches of the list requests made so far. */
const reads = (api: { requests: { path: string; search: string }[] }) => api.requests.filter((r) => r.path === "/v1/markets").map((r) => r.search);
/** Two frames, so that the page has drawn what it made of an answer. */
const drawn = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));

/** The routes of the list over the markets of `state.items`, which a test may change. */
function routes(initial: ReturnType<typeof markets>) {
  const state = {
    items: initial,
    /** What the list route does before it answers: nothing, unless a test sets it. */
    answer: async (_url: URL): Promise<StubResponse | undefined> => undefined,
  };
  return {
    state,
    routes: {
      "/v1/markets": async (url: URL) => (await state.answer(url)) ?? marketsRoute(state.items)(url),
      "/v1/markets/freshness": (url: URL) => ({ body: batchBody((url.searchParams.get("ids") ?? "").split(",").map((id) => batchItem(id))) }),
      ...liveRoutes("120"),
      ...liveRoutes("200"),
      ...liveRoutes("250"),
    },
  };
}

/** An answer that waits until `release` is called, for the list requests that `which` names. */
function hold(which: (url: URL) => boolean, response?: () => StubResponse) {
  let release: () => void = () => undefined;
  const until = new Promise<void>((resolve) => (release = resolve));
  return { answer: async (url: URL) => (which(url) ? (await until, response?.()) : undefined), release: () => release() };
}
/** The market page itself: the list's page has a level-1 heading too, so that heading says nothing. */
const onMarket = (page: Page) => expect(page.getByTestId("live-consensus")).toBeVisible();
const older = (url: URL) => url.searchParams.has("after");
const top = (url: URL) => !url.searchParams.has("after");

test("with more than 100 markets the list shows the newest 100 and says so, with a button for older ones", async ({ page }) => {
  const api = await stubApi(page, routes(markets(250, [250])).routes);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(100);
  expect(await listed(page)).toEqual(down(250, 151));
  expect(reads(api)).toEqual(["?order=desc&limit=100"]);
  await expect(line(page)).toHaveText("The newest 100 testnet markets are shown.");
  await expect(button(page)).toHaveText("Load older");
  await expect(filter(page)).toHaveText(["All 100", "Open 1", "Finished 99"]);
  await expect(page.locator("main")).not.toContainText("first 100");
  // Nothing is announced before the visitor asks for more.
  await expect(announced(page)).toHaveText("");
  await expect(announced(page)).toHaveAttribute("aria-live", "polite");
});

test("Load older adds the next page below until nothing older is left, and lists every market once", async ({ page }) => {
  const api = await stubApi(page, routes(markets(250, [250, 30])).routes);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(100);
  const before = [await place(page, 250), await place(page, 151)];

  // WebKit scrolls to what is focused only later: with the button already in view there is nothing to scroll to.
  await button(page).evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await expect(button(page)).toBeInViewport({ ratio: 1 });
  await button(page).focus();
  const scrolled = await page.evaluate(() => window.scrollY);
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(200);
  expect([await place(page, 250), await place(page, 151)], "the rows above do not move").toEqual(before);
  await expect(line(page)).toHaveText("The newest 200 testnet markets are shown.");
  await expect(announced(page)).toHaveText("The newest 200 testnet markets are shown.");
  // The button's focus goes on to the first row that came, without a scroll, and Tab goes on from there.
  await expect(link(page, 150)).toBeFocused();
  expect(await page.evaluate(() => window.scrollY), "no scroll").toBe(scrolled);
  await page.keyboard.press("Tab");
  await expect(link(page, 149)).toBeFocused();
  await expect(button(page)).toHaveText("Load older");

  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(250);
  expect(await listed(page)).toEqual(down(250, 1));
  await expect(button(page)).toHaveCount(0);
  await expect(line(page)).toHaveCount(0);
  await expect(announced(page)).toHaveText("All 250 testnet markets are shown.");
  // The button that had the focus is gone: the first row that came has it.
  await expect(link(page, 50)).toBeFocused();
  await expect(filter(page)).toHaveText(["All 250", "Open 2", "Finished 248"]);
  expect(reads(api)).toEqual(["?order=desc&limit=100", "?order=desc&limit=100&after=151", "?order=desc&limit=100&after=51"]);
  // One batch for the newest 20; the older rows say nothing of freshness.
  const batches = api.requests.filter((r) => r.path === "/v1/markets/freshness");
  expect(batches.map((r) => new URLSearchParams(r.search).get("ids"))).toEqual([down(250, 231).join(",")]);
  await expect(rows(page).last().getByTestId("live-row-consensus")).toContainText("Not shown");
});

test("the filter works on every loaded row, and the button stays when the chosen group has none", async ({ page }) => {
  await stubApi(page, routes(markets(250, [5])).routes);
  await page.goto("./markets");
  await filter(page).filter({ hasText: "Open" }).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId("live-markets-none")).toHaveText("None of the newest 100 markets is in this group.");
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("live-markets-none")).toHaveText("None of the newest 200 markets is in this group.");
  await expect(button(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(1);
  await expect(button(page)).toHaveCount(0);
  await expect(link(page, 5)).toBeFocused();
  await expect(filter(page)).toHaveText(["All 250", "Open 1", "Finished 249"]);
});

test("a page that brings no row of the chosen group hands the focus to the last row shown, from where Tab reaches the button", async ({ page }) => {
  await stubApi(page, routes(markets(250, [250, 249])).routes);
  await page.goto("./markets");
  await filter(page).filter({ hasText: "Open" }).click();
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(line(page)).toHaveText("The newest 200 testnet markets are shown.");
  await expect(link(page, 249)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(button(page)).toBeFocused();
});

test("focus that the visitor moved elsewhere while the older markets were read stays there", async ({ page }) => {
  const list = routes(markets(250));
  await stubApi(page, list.routes);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(100);
  const next = hold(older);
  list.state.answer = next.answer;
  await button(page).focus();
  await page.keyboard.press("Enter");
  await filter(page).filter({ hasText: "All" }).focus();
  next.release();
  await expect(rows(page)).toHaveCount(200);
  await expect(filter(page).filter({ hasText: "All" })).toBeFocused();
});

test("when no market at all is in the chosen group, the words that say so take the focus once the button has gone", async ({ page }) => {
  await stubApi(page, routes(markets(150)).routes);
  await page.goto("./markets");
  await filter(page).filter({ hasText: "Open" }).click();
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(button(page)).toHaveCount(0);
  await expect(page.getByTestId("live-markets-none")).toBeFocused();
});

test("a click beside the titles leaves no part of the list focused, and draws no ring around it", async ({ page }) => {
  await stubApi(page, routes(markets(250)).routes);
  for (const path of ["./markets", "./"]) {
    await page.goto(path);
    // The home page reads the list when its section comes near.
    await page.getByTestId("live-markets-source").scrollIntoViewIfNeeded();
    await rows(page).first().getByTestId("live-row-state").click();
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.activeElement?.tagName), path).toBe("BODY");
  }
});

test("when the last page brings no row of the chosen group, the focus goes to the last row shown", async ({ page }) => {
  await stubApi(page, routes(markets(150, [150, 149])).routes);
  await page.goto("./markets");
  await filter(page).filter({ hasText: "Open" }).click();
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(button(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(2);
  await expect(link(page, 149)).toBeFocused();
});

test("while older markets are read the button says so and a second press does nothing; a failure keeps the rows", async ({ page }) => {
  const errors = watchErrors(page, { expectedFailures: ["https://api.blinkmarket.xyz/v1/markets?"] });
  const list = routes(markets(250));
  const api = await stubApi(page, list.routes);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(100);

  const failing = hold(older, () => ({ status: 503, body: {} }));
  list.state.answer = failing.answer;
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(button(page)).toHaveText("Reading older markets…");
  await expect(button(page)).toHaveAttribute("aria-disabled", "true");
  await expect(button(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await button(page).click({ force: true });
  await drawn(page);
  failing.release();
  await expect(page.getByTestId("live-markets-older-error")).toHaveText("This page could not read older markets. The API returned an error.");
  await expect(page.getByTestId("live-markets-older-error")).toHaveAttribute("aria-live", "polite");
  await expect(rows(page)).toHaveCount(100);
  await expect(button(page)).toHaveText("Try again");
  await expect(button(page)).not.toHaveAttribute("aria-disabled", "true");
  await expect(button(page)).toBeFocused();
  expect(reads(api), "one request for two more presses").toEqual(["?order=desc&limit=100", "?order=desc&limit=100&after=151"]);

  list.state.answer = async () => undefined;
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(200);
  await expect(page.getByTestId("live-markets-older-error")).toHaveText("");
  await expect(button(page)).toHaveText("Load older");
  expect(reads(api).slice(2)).toEqual(["?order=desc&limit=100&after=151"]);
  expect(errors).toEqual([]);
});

test("a page that overlaps the rows already shown adds no market twice", async ({ page }) => {
  const items = markets(250);
  const list = routes(items);
  list.state.answer = async (url) => (older(url) ? marketsRoute(items)(new URL(`${url.origin}${url.pathname}?order=desc&limit=100&after=161`)) : undefined);
  await stubApi(page, list.routes);
  await page.goto("./markets");
  await button(page).click();
  await expect(rows(page)).toHaveCount(190);
  expect(await listed(page)).toEqual(down(250, 61));
});

/** Loads the list and one older page, scrolls down it and opens market 120; gives the place that was left. */
async function loadAndOpen(page: Page) {
  await noteMoves(page);
  await page.goto("./markets");
  await button(page).click();
  await expect(rows(page)).toHaveCount(200);
  await link(page, 120).evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const at = await placeOf(page);
  await link(page, 120).click();
  await onMarket(page);
  return at;
}

test("loaded rows survive a visit to a market and Back, at the same place, with no request", async ({ page }) => {
  const api = await stubApi(page, routes(markets(250)).routes);
  const at = await loadAndOpen(page);
  const before = reads(api).length;
  await page.goBack();
  await expect(rows(page)).toHaveCount(200);
  await expectPlace(page, at);
  await expect(button(page)).toHaveText("Load older");
  await expect(line(page)).toHaveText("The newest 200 testnet markets are shown.");
  expect(reads(api)).toHaveLength(before);
});

test("an old list is read again as far as it was loaded, so that no market goes and none is missing", async ({ page }) => {
  await page.clock.install();
  const list = routes(markets(250));
  const api = await stubApi(page, list.routes);
  await loadAndOpen(page);
  await page.clock.fastForward(31_000);
  // Three markets are new, which moves three of the loaded ones past the second page.
  list.state.items = markets(253);
  const before = reads(api).length;
  await page.goBack();
  await expect(rows(page)).toHaveCount(203);
  expect(await listed(page)).toEqual(down(253, 51));
  expect(reads(api).slice(before)).toEqual(["?order=desc&limit=100", "?order=desc&limit=100&after=154", "?order=desc&limit=100&after=54"]);
  await button(page).click();
  await expect(rows(page)).toHaveCount(253);
  expect(await listed(page)).toEqual(down(253, 1));
});

test("a list that cannot be read again as far as it was loaded stays as it is", async ({ page }) => {
  await page.clock.install();
  const list = routes(markets(250));
  const api = await stubApi(page, list.routes);
  const at = await loadAndOpen(page);
  await page.clock.fastForward(31_000);
  list.state.items = markets(253);
  list.state.answer = async (url) => (older(url) ? { status: 503, body: {} } : undefined);
  const before = reads(api).length;
  const failed = page.waitForResponse((r) => r.status() === 503);
  await page.goBack();
  await failed;
  await drawn(page);
  expect(reads(api).slice(before)).toEqual(["?order=desc&limit=100", "?order=desc&limit=100&after=154"]);
  await expect(rows(page)).toHaveCount(200);
  expect(await listed(page)).toEqual(down(250, 51));
  await expect(page.getByTestId("live-markets-error")).toHaveCount(0);
  await expectPlace(page, at);
});

test("Forward from a short list returns to the same place far down a market", async ({ page }) => {
  await noteMoves(page);
  await stubApi(page, routes(markets(250, [250])).routes);
  await page.goto("./markets");
  // The list of one group is one row long: a place far down the market page is far below the end of it.
  await filter(page).filter({ hasText: "Open" }).click();
  await link(page, 250).click();
  await onMarket(page);
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  await page.evaluate(() => window.scrollTo({ top: (document.documentElement.scrollHeight - window.innerHeight) * 0.9, behavior: "instant" }));
  const at = await placeOf(page);
  await page.goBack();
  await expect(rows(page)).toHaveCount(1);
  await page.goForward();
  await onMarket(page);
  await expectPlace(page, at);
});

for (const first of ["the older page", "the list read anew"] as const) {
  test(`Load older while the list is read again keeps every row when ${first} arrives first`, async ({ page }) => {
    await page.clock.install();
    const list = routes(markets(250));
    await stubApi(page, list.routes);
    await page.goto("./markets");
    await expect(rows(page)).toHaveCount(100);
    await link(page, 200).click();
    await onMarket(page);
    await page.clock.fastForward(31_000);
    list.state.items = markets(253);
    const anew = hold(top);
    const next = hold(older);
    // The second page of the list read anew is not held: it asks after 154, the visitor's press after 151.
    list.state.answer = async (url) => (await anew.answer(url)) ?? (url.searchParams.get("after") === "151" ? await next.answer(url) : undefined);
    await page.goBack();
    await expect(rows(page)).toHaveCount(100);
    await button(page).click();
    await expect(button(page)).toHaveText("Reading older markets…");
    if (first === "the older page") {
      next.release();
      await expect(rows(page)).toHaveCount(200);
      anew.release();
      await expect(link(page, 253)).toBeAttached();
      await expect(rows(page)).toHaveCount(203);
      expect(await listed(page)).toEqual(down(253, 51));
    } else {
      anew.release();
      await expect(link(page, 253)).toBeAttached();
      await expect(rows(page)).toHaveCount(103);
      next.release();
      await expect(rows(page)).toHaveCount(203);
      expect(await listed(page)).toEqual(down(253, 51));
    }
    await expect(button(page)).toHaveText("Load older");
    await button(page).click();
    await expect(rows(page)).toHaveCount(253);
    expect(await listed(page)).toEqual(down(253, 1));
  });
}

test("an older page that arrives after the visitor left does no harm", async ({ page }) => {
  const errors = watchErrors(page);
  const list = routes(markets(250));
  await stubApi(page, list.routes);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(100);
  const next = hold(older);
  list.state.answer = next.answer;
  await button(page).click();
  await link(page, 200).click();
  await onMarket(page);
  const arrived = page.waitForResponse((r) => r.url().includes("after=151"));
  next.release();
  await (await arrived).finished();
  await drawn(page);
  await page.goBack();
  await expect(rows(page)).toHaveCount(100);
  await expect(button(page)).toHaveText("Load older");
  list.state.answer = async () => undefined;
  await button(page).click();
  await expect(rows(page)).toHaveCount(200);
  expect(await listed(page)).toEqual(down(250, 51));
  expect(errors).toEqual([]);
});

test("Try again for the forecasts keeps the older markets that were loaded", async ({ page }) => {
  const list = routes(markets(250));
  let broken = true;
  const api = await stubApi(page, { ...list.routes, "/v1/markets/freshness": () => (broken ? { status: 503, body: {} } : { body: batchBody([]) }) });
  await page.goto("./markets");
  await button(page).click();
  await expect(rows(page)).toHaveCount(200);
  const before = reads(api).length;
  broken = false;
  await page.getByTestId("live-markets-retry").click();
  await expect(page.getByTestId("live-markets-freshness-error")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(200);
  // As many pages as were loaded are read again.
  expect(reads(api).slice(before)).toEqual(["?order=desc&limit=100", "?order=desc&limit=100&after=151"]);
});

test("Try again for the forecasts keeps every loaded row while it reads, and when the list cannot be read again", async ({ page }) => {
  const list = routes(markets(250));
  const api = await stubApi(page, { ...list.routes, "/v1/markets/freshness": { status: 503, body: {} } });
  await page.goto("./markets");
  await button(page).click();
  await expect(rows(page)).toHaveCount(200);
  const failing = hold(older, () => ({ abort: true }));
  list.state.answer = failing.answer;
  const retry = page.getByTestId("live-markets-retry");
  await retry.click();
  await expect(retry).toHaveText("Reading the forecasts…");
  await expect(retry).toHaveAttribute("aria-disabled", "true");
  await expect(rows(page)).toHaveCount(200);
  // A second press starts no second reading. Both pages of the first press's reading are asked for before it.
  await expect.poll(() => reads(api)).toHaveLength(4);
  await retry.click({ force: true });
  await drawn(page);
  expect(reads(api)).toHaveLength(4);
  failing.release();
  await expect(retry).toHaveText("Try again");
  await expect(page.getByTestId("live-markets-freshness-error")).toContainText("The API could not be reached.");
  await expect(rows(page)).toHaveCount(200);
  await expect(page.getByTestId("live-markets-error")).toHaveCount(0);
  await expect(button(page)).toHaveText("Load older");
});

for (const [first, second, pageFirst] of [
  ["Load older", "Try again", false],
  ["Try again", "Load older", false],
  ["Try again", "Load older", true],
] as const) {
  test(`${first}, then ${second}, and the older page ${pageFirst ? "before" : "after"} the retry's answer: both buttons end ready`, async ({ page }) => {
    const list = routes(markets(250));
    let broken = true;
    await stubApi(page, { ...list.routes, "/v1/markets/freshness": (url) => (broken ? { status: 503, body: {} } : list.routes["/v1/markets/freshness"](url)) });
    await page.goto("./markets");
    await expect(rows(page)).toHaveCount(100);
    const retry = page.getByTestId("live-markets-retry");
    await expect(retry).toHaveText("Try again");
    const anew = hold(top);
    const next = hold(older);
    list.state.answer = async (url) => (await anew.answer(url)) ?? (await next.answer(url));
    for (const press of [first, second]) await (press === "Try again" ? retry : button(page)).click();
    await expect(retry).toHaveText("Reading the forecasts…");
    await expect(button(page)).toHaveText("Reading older markets…");
    if (pageFirst) {
      next.release();
      await expect(rows(page)).toHaveCount(200);
      await expect(retry).toHaveText("Reading the forecasts…");
      anew.release();
    } else {
      anew.release();
      await expect(retry).toHaveText("Try again");
      next.release();
    }
    await expect(rows(page)).toHaveCount(200);
    await expect(button(page)).toHaveText("Load older");
    await expect(retry).toHaveText("Try again");
    await expect(retry).not.toHaveAttribute("aria-disabled", "true");
    broken = false;
    await retry.click();
    await expect(page.getByTestId("live-markets-freshness-error")).toHaveCount(0);
    await expect(rows(page)).toHaveCount(200);
    await expect(rows(page).first().getByTestId("live-row-consensus")).not.toContainText("Not shown");
  });
}

test("a first read that fails after the visitor left says nothing over the list that a later visit read", async ({ page }) => {
  const list = routes(markets(250));
  const first = hold(() => true, () => ({ status: 503, body: {} }));
  list.state.answer = first.answer;
  const api = await stubApi(page, list.routes);
  await page.goto("./markets");
  await expect.poll(() => reads(api)).toHaveLength(1);
  // Only that first read is held.
  list.state.answer = async () => undefined;
  const team = page.getByRole("heading", { level: 1, name: "The people behind Blink" });
  await page.getByRole("contentinfo").getByRole("link", { name: "Team" }).click();
  await expect(team).toBeVisible();
  await page.goBack();
  await expect(rows(page)).toHaveCount(100);
  const failed = page.waitForResponse((r) => r.status() === 503);
  first.release();
  await failed;
  await drawn(page);
  // The next visit draws what is in the memory.
  await page.goForward();
  await expect(team).toBeVisible();
  await page.goBack();
  await expect(rows(page)).toHaveCount(100);
  await expect(page.getByTestId("live-markets-freshness-error")).toHaveCount(0);
});

test("an old list with nothing new is read again with as many pages as before, and no more", async ({ page }) => {
  await page.clock.install();
  const api = await stubApi(page, routes(markets(250)).routes);
  await loadAndOpen(page);
  await page.clock.fastForward(31_000);
  const before = reads(api).length;
  const second = page.waitForResponse((r) => r.url().includes("after=151"));
  await page.goBack();
  await (await second).finished();
  await drawn(page);
  expect(reads(api).slice(before)).toEqual(["?order=desc&limit=100", "?order=desc&limit=100&after=151"]);
  await expect(rows(page)).toHaveCount(200);
});

test("on a 320 px phone the line and the button fit, and the button is high enough for a finger", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const list = routes(markets(250));
  await stubApi(page, list.routes);
  await page.goto("./markets");
  await expect(rows(page)).toHaveCount(100);
  const fits = async () => {
    for (const part of [line(page), button(page)]) {
      const box = (await part.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    }
    expect((await button(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  };
  await fits();
  list.state.answer = async (url) => (older(url) ? { abort: true } : undefined);
  await button(page).click();
  await expect(button(page)).toHaveText("Try again");
  await fits();
});

test("an old list on the home page is read again and still holds only the newest three", async ({ page }) => {
  await page.clock.install();
  const list = routes(markets(250));
  await stubApi(page, list.routes);
  await page.goto("./");
  const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Testnet markets" }) });
  await section.scrollIntoViewIfNeeded();
  await expect(rows(page)).toHaveCount(3);
  await link(page, 250).click();
  await onMarket(page);
  await page.clock.fastForward(31_000);
  list.state.items = markets(253);
  await page.goBack();
  await section.scrollIntoViewIfNeeded();
  await expect(link(page, 253)).toBeAttached();
  expect(await listed(page)).toEqual([253, 252, 251]);
});
