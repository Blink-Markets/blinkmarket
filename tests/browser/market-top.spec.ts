import { expect, test, type Page } from "@playwright/test";
import { FIRST_DEADLINE, FORECASTERS, MARKET_TITLE, agentNote, batchBody, batchItem, defaultWindows, freshnessBody, listItem, liveRoutes, marketBody, marketsRoute, noteHash } from "./live-fixtures.ts";
import { stubApi, watchErrors } from "./helpers.ts";

// The top of a market's page: what stands under the title, the four facts, and the whole question and the
// exact times under "How it resolves". Against a stubbed API.

const ADDRESS = "https://www.ndbc.noaa.gov/data/realtime2/51001.txt";
const SHORT = "Does the FY2026 Q3 release show a GAAP gross margin below 41.00%?";
const LONG = `Will the significant wave height WVHT (meters) of NOAA NDBC station 51001 reported in the realtime2 file (${ADDRESS}) be greater than or equal to 3.3 at this market's closeAt (2026-12-15 16:00:49 UTC)? The value is the WVHT column of the newest data row whose WVHT is not MM, read as a number.`;
/** As long as a spec allows, ending in one unbroken run. */
const HUGE = `${"Read the value named by the source, as published. ".repeat(20)}${"unbroken".repeat(125)}`.slice(0, 2000);
const UNBROKEN = `https://${"averylonghostname".repeat(3)}.example.com/${"segment".repeat(60)}`;
const CLOSE = Date.UTC(2026, 11, 14, 16, 0, 49) / 1000;

type Options = { question?: string; sources?: string[]; closeAt?: number };
function body({ question = LONG, sources = [ADDRESS], closeAt = CLOSE }: Options = {}) {
  const resolution = { yes: "The value is at least 3.3.", no: "The value is below 3.3." };
  return marketBody({ closeAt, spec: { ok: true, spec: { schema: "blink.market-spec/0.2", title: MARKET_TITLE, question, class: "B", resolution, sources } } });
}

async function open(page: Page, options: Options = {}) {
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body(options) } });
  await page.goto("./markets/live/?id=7");
  await expect(page.getByTestId("live-state")).toBeVisible();
}

const main = (page: Page) => page.locator("main");
const jump = (page: Page) => main(page).getByRole("link", { name: "Full question and rules" });
const rules = (page: Page) => page.getByRole("heading", { name: "How it resolves" });
const fact = (page: Page, name: string) => page.getByTestId(`live-fact-${name}`);
const factLabels = (page: Page) => page.getByTestId("live-facts").locator("> div > span:first-child").allTextContents();
const full = (page: Page) => page.getByTestId("live-full-question");
/** The value of the row of "How it resolves" with this name. */
const row = (page: Page, name: string) => page.locator(`section[aria-labelledby="res-h"] dt:text-is("${name}") + dd`);
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
/** What reaches past the window or spills out of its box, widest first: what a failed overflow check says. */
const widest = (page: Page) =>
  page.evaluate(() => {
    const scrolls = (el: Element | null): boolean => el !== null && el !== document.body && (getComputedStyle(el).overflowX !== "visible" || scrolls(el.parentElement));
    return [...document.querySelectorAll("body *")]
      .filter((el) => !scrolls(el.parentElement))
      .map((el) => {
        const past = el.getBoundingClientRect().right - window.innerWidth;
        const spill = getComputedStyle(el).overflowX === "visible" && el.clientWidth > 1 ? el.scrollWidth - el.clientWidth : 0;
        return { el, by: Math.round(Math.max(past, spill)) };
      })
      .filter(({ by }) => by > 1)
      .sort((a, b) => b.by - a.by)
      .slice(0, 8)
      .map(({ el, by }) => `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""} ${by}px too wide: ${el.textContent?.slice(0, 40)}`)
      .join("\n");
  });

test("a short question with no address stands under the title, and whole under How it resolves", async ({ page }) => {
  await open(page, { question: SHORT });
  await expect(page.getByTestId("live-question")).toHaveText(SHORT);
  await expect(jump(page)).toHaveCount(0);
  await expect(full(page)).toHaveText(SHORT);
  await expect(page.locator('section[aria-labelledby="res-h"] dt').first()).toHaveText("Full question");
});

for (const [name, question] of [
  ["a long question", `${"Will the value be at least three? ".repeat(8)}`.trim()],
  ["a question with an address", `Is ${ADDRESS} up at close?`],
] as const) {
  test(`${name} is not under the title: a link to the whole text is`, async ({ page }) => {
    await open(page, { question });
    await expect(jump(page)).toBeVisible();
    await expect(page.getByTestId("live-question")).toHaveCount(0);
    await expect(main(page).getByText(question, { exact: true })).toHaveCount(1);
    await expect(full(page)).toHaveText(question);
  });
}

for (const width of [1440, 768, 320]) {
  for (const by of ["pointer", "keyboard"] as const) {
    test(`at ${width} px the link, used by ${by}, lands on How it resolves below the header and moves the focus there`, { tag: "@own-size" }, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      await open(page, { question: HUGE });
      await expect(rules(page)).not.toBeInViewport();
      if (by === "keyboard") {
        await jump(page).focus();
        await page.keyboard.press("Enter");
      } else await jump(page).click();
      await expect(rules(page)).toBeFocused();
      await expect(rules(page)).toBeInViewport({ ratio: 1 });
      const header = (await page.locator("header").first().boundingBox())!;
      const heading = (await rules(page).boundingBox())!;
      expect(header.y, "the header stays at the top").toBe(0);
      expect(heading.y, "the heading is below the header").toBeGreaterThanOrEqual(header.height);
      expect(heading.y, "and near the top").toBeLessThan(header.height + 100);
      // Tab goes on from there, not from the link.
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.textContent)).not.toBe("Full question and rules");
    });
  }
}

// Back from another page to the place the link went to: the page shown must be the market again.
for (const [way, away, heading] of [
  ["the crumb", (page: Page) => main(page).getByRole("link", { name: "Markets", exact: true }), "Markets"],
  ["the header", (page: Page) => page.locator("header").getByRole("link", { name: "Team" }), "The people behind Blink"],
] as const) {
  test(`after the link, a visitor who leaves by ${way} gets the market with Back and that page with Forward`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await open(page, { question: HUGE });
    await jump(page).click();
    await expect(rules(page)).toBeFocused();
    await away(page).click();
    await expect(page.locator("main h1")).toHaveText(heading);
    await page.goBack();
    await expect(page).toHaveURL(/id=7#res-h$/);
    await expect(page.locator("main h1")).toHaveText(MARKET_TITLE);
    await page.goForward();
    await expect(page.locator("main h1")).toHaveText(heading);
  });
}

test("a second click on the link goes there again and adds no entry: one Back leaves the hash", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await open(page, { question: HUGE });
  await jump(page).click();
  await expect(rules(page)).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, 0));
  await jump(page).click();
  await expect(rules(page)).toBeFocused();
  await expect(rules(page)).toBeInViewport({ ratio: 1 });
  await page.goBack();
  await expect(page).toHaveURL(/id=7$/);
  await expect(page.locator("main h1")).toHaveText(MARKET_TITLE);
});

test("a click that asks for a new tab or window is left to the browser", async ({ page }) => {
  await open(page, { question: HUGE });
  // Says whether the page took the click for itself, then stops the tab from opening.
  await page.evaluate(() => window.addEventListener("click", (e) => { document.body.dataset.taken = String(e.defaultPrevented); e.preventDefault(); }));
  for (const key of ["ControlOrMeta", "Shift"] as const) {
    await page.evaluate(() => delete document.body.dataset.taken);
    await jump(page).click({ modifiers: [key] });
    await expect(page.locator("body")).toHaveAttribute("data-taken", "false");
  }
  await expect(page).toHaveURL(/id=7$/);
});

// The section the hash names is there only once the API has answered, after the browser has looked for it.
test("a market opened or reloaded at #res-h lands on How it resolves below the header", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
  await page.goto("./markets/live/?id=7#res-h");
  for (const how of ["opened", "reloaded"]) {
    if (how === "reloaded") await page.reload();
    await expect(rules(page), how).toBeInViewport({ ratio: 1 });
    const header = (await page.locator("header").first().boundingBox())!;
    await expect.poll(async () => (await rules(page).boundingBox())!.y, { message: how }).toBeGreaterThanOrEqual(header.height);
    expect((await rules(page).boundingBox())!.y, how).toBeLessThan(header.height + 100);
  }
});

// A browser draws a ring around what a script focuses on a page nobody has touched; a mouse visitor gets none here.
test("a market opened at #res-h moves the focus there with no ring, and the link draws one for the keyboard as before", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
  await page.goto("./markets/live/?id=7#res-h");
  await expect(rules(page)).toBeFocused();
  await expect(rules(page)).toHaveCSS("outline-style", "none");
  // What a browser sends when the window loses the focus: the heading still has it, and still no ring.
  await rules(page).dispatchEvent("blur");
  await expect(rules(page)).toHaveCSS("outline-style", "none");
  await jump(page).focus();
  await page.keyboard.press("Enter");
  await expect(rules(page)).toBeFocused();
  await expect(rules(page)).toHaveCSS("outline-style", "solid");
});

/** Market 7 whose answer waits until `release` is called; each call of `hold` makes the next reads wait again. */
async function heldMarket(page: Page) {
  let release = () => {};
  let held = Promise.resolve();
  const hold = () => {
    held = new Promise<void>((resolve) => (release = resolve));
  };
  hold();
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
  await page.route("**/v1/markets/7", async (route) => {
    await held;
    await route.fallback();
  });
  return { hold, release: () => release() };
}

test("a visitor who scrolls before the market arrives is not moved to #res-h, opened or reloaded", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 300 });
  const market = await heldMarket(page);
  await page.goto("./markets/live/?id=7#res-h");
  for (const how of ["opened", "reloaded"]) {
    if (how === "reloaded") {
      market.hold();
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.reload();
    }
    await expect(page.getByTestId("live-state"), how).toHaveCount(0);
    // Scripts are in: the held read is what the page waits for.
    await page.waitForLoadState("load");
    await expect(page.locator("main h1"), how).toBeVisible();
    await page.mouse.move(700, 150);
    await page.mouse.wheel(0, 40);
    await expect.poll(() => page.evaluate(() => window.scrollY), { message: how }).toBeGreaterThan(0);
    market.release();
    await expect(page.getByTestId("live-state"), how).toBeVisible();
    await expect(rules(page), how).not.toBeInViewport();
  }
});

test("a market left before it arrived and reached again with Back does not jump to #res-h", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  const market = await heldMarket(page);
  await page.goto("./markets/live/?id=7#res-h");
  await page.locator("header").getByRole("link", { name: "Team" }).click();
  await expect(page.locator("main h1")).toHaveText("The people behind Blink");
  await page.goBack();
  await expect(page).toHaveURL(/id=7#res-h$/);
  market.release();
  await expect(page.getByTestId("live-state")).toBeVisible();
  await expect(rules(page)).not.toBeInViewport();
});

// A click that comes before the page has come to life does that first and is then followed in the page, before the
// market's own part of it has run: what the visitor did then counts too.
test("a market left before the page had come to life and reached again with Back does not jump to #res-h", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  const market = await heldMarket(page);
  // React takes its turns through a MessagePort. Held, the page has its scripts and has not come to life, as on a slow
  // processor.
  await page.addInitScript(() => {
    const post = MessagePort.prototype.postMessage as (this: MessagePort, message: unknown) => void;
    const turns: (() => void)[] = [];
    let held = true;
    MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown) {
      if (held) turns.push(() => post.call(this, message));
      else post.call(this, message);
    };
    Object.assign(window, { takeTurns: () => ((held = false), turns.splice(0).forEach((turn) => turn())) });
  });
  await page.goto("./markets/live/?id=7#res-h");
  // Nothing of the app has written to the history yet: the page has not come to life.
  expect(await page.evaluate(() => window.history.state)).toBeNull();
  await page.locator("header").getByRole("link", { name: "Team" }).click();
  await page.evaluate(() => (window as unknown as { takeTurns: () => void }).takeTurns());
  await expect(page.locator("main h1")).toHaveText("The people behind Blink");
  await page.goBack();
  await expect(page).toHaveURL(/id=7#res-h$/);
  market.release();
  await expect(page.getByTestId("live-state")).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => "takeTurns" in window), "it was not loaded anew").toBe(true);
  await expect(rules(page)).not.toBeInViewport();
});

// A reload keeps the place the visitor left, not the one the address names, when they had scrolled away from it.
// A browser rounds where scrollIntoView lands: in some it is a pixel off the place's own spot.
for (const [off, browser] of [[0, ""], [1, ", in a browser that lands a pixel past it"], [-1, ", in a browser that lands a pixel short of it"]] as const) {
  test(`a market reloaded after the visitor scrolled away from #res-h stays where they were${browser}`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    if (off !== 0) {
      await page.addInitScript((off) => {
        const go = Element.prototype.scrollIntoView;
        Element.prototype.scrollIntoView = function (this: Element, ...how) {
          go.apply(this, how);
          window.scrollBy({ top: off, behavior: "instant" });
        };
      }, off);
    }
    await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
    await page.goto("./markets/live/?id=7#res-h");
    await expect(rules(page)).toBeFocused();
    // A visitor who stayed there is where a fresh load would put them, focus and all.
    await page.reload();
    await expect(rules(page)).toBeFocused();
    await expect(rules(page)).toBeInViewport({ ratio: 1 });
    const there = await page.evaluate(() => window.scrollY);
    // Above the rules and past them: the page is shorter while it loads than either of the last two.
    for (const top of [0, 600, there + 100]) {
      await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), top);
      await page.reload();
      await expect(page.getByTestId("live-state")).toBeVisible();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect.poll(() => page.evaluate(() => window.scrollY), { message: `left at ${top}` }).toBe(top);
    }
  });
}

// Too near the end of the page to reach the top of the window, the place is where the page ends.
test("in a window too tall for #res-h to reach the top, a reload keeps the focus of a visitor who stayed, and the place of one who scrolled up", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 2200 });
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
  await page.goto("./markets/live/?id=7#res-h");
  await expect(rules(page)).toBeFocused();
  const atEnd = () => page.evaluate(() => window.scrollY > 0 && window.scrollY >= document.documentElement.scrollHeight - window.innerHeight - 1);
  expect(await atEnd(), "the page ends before the place reaches the top").toBe(true);
  const header = (await page.locator("header").first().boundingBox())!;
  expect((await rules(page).boundingBox())!.y).toBeGreaterThan(header.height + 100);
  await page.reload();
  await expect(rules(page)).toBeFocused();
  await expect(rules(page)).toBeInViewport({ ratio: 1 });
  expect(await atEnd()).toBe(true);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.reload();
  await expect(page.getByTestId("live-state")).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(rules(page)).not.toBeFocused();
});

// What the tab keeps of a reload is for the address it was on, not for whatever page the document shows next.
test("a reload of a docs page that was scrolled does not move a market reached from it with Back off #res-h", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
  await page.goto("./markets/live/?id=7#res-h");
  await expect(rules(page)).toBeFocused();
  await page.locator("header").getByRole("link", { name: "Docs", exact: true }).click();
  await expect(page).toHaveURL(/\/docs\/?$/);
  await page.locator('main a[href^="#"]').first().click();
  await expect(page).toHaveURL(/\/docs\/?#/);
  await page.evaluate(() => window.scrollBy({ top: 250, behavior: "instant" }));
  await page.reload();
  await page.goBack();
  await expect(page).toHaveURL(/\/docs\/?$/);
  await page.goBack();
  await expect(page).toHaveURL(/id=7#res-h$/);
  await expect(rules(page)).toBeFocused();
  await expect(rules(page)).toBeInViewport({ ratio: 1 });
  const header = (await page.locator("header").first().boundingBox())!;
  expect((await rules(page).boundingBox())!.y).toBeLessThan(header.height + 100);
});

// A browser set to keep no data for a site throws when a page so much as reads its storage.
test("where the browser refuses its storage, a market opened or reloaded at #res-h lands there with the focus and no error", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  const errors = watchErrors(page);
  await page.addInitScript(() => {
    for (const name of ["sessionStorage", "localStorage"]) {
      Object.defineProperty(window, name, { get: () => { throw new DOMException("The operation is insecure.", "SecurityError"); } });
    }
  });
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": { body: body({ question: HUGE }) } });
  await page.goto("./markets/live/?id=7#res-h");
  await expect(rules(page)).toBeFocused();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  // An error thrown while a page unloads is not reported, so the same event is also sent to the page that stays.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await page.reload();
  await expect(rules(page)).toBeFocused();
  await expect(rules(page)).toBeInViewport({ ratio: 1 });
  expect(errors).toEqual([]);
});

test("the facts are consensus, state, close and source; the deadlines are under How it resolves, to the second", async ({ page }) => {
  await open(page);
  expect(await factLabels(page)).toEqual(["Agent consensus · YES", "State", "Close", "Source"]);
  await expect(fact(page, "close").locator("> span").nth(1)).toHaveText("2026-12-14 16:00 UTC");
  await expect(row(page, "Close")).toContainText("2026-12-14 16:00:49 UTC");
  await expect(row(page, "Proposal deadline")).toHaveText("2026-12-22 16:00:00 UTC");
  await expect(row(page, "Hard deadline")).toHaveText("2026-12-25 16:00:00 UTC");
});

test("a market with no source has three facts", async ({ page }) => {
  await open(page, { sources: [] });
  expect(await factLabels(page)).toEqual(["Agent consensus · YES", "State", "Close"]);
  await expect(fact(page, "source")).toHaveCount(0);
});

test("one source is shown host first, as text", async ({ page }) => {
  await open(page, { sources: [`${ADDRESS}?key=SECRET-VALUE#frag`] });
  await expect(fact(page, "source").getByTestId("live-source-host")).toHaveText(["www.ndbc.noaa.gov"]);
  await expect(fact(page, "source").getByTestId("live-source-path")).toHaveText(["/data/realtime2/51001.txt"]);
  await expect(fact(page, "source")).not.toContainText("SECRET-VALUE");
  await expect(fact(page, "source")).not.toContainText("more");
});

test("of three sources two are shown and the rest counted, and no address becomes a link", async ({ page }) => {
  await open(page, { sources: ["https://one.example.org/a", "https://two.example.org/b", "https://three.example.org/c"] });
  await expect(fact(page, "source").getByTestId("live-source-host")).toHaveText(["one.example.org", "two.example.org"]);
  await expect(fact(page, "source")).toContainText("and 1 more");
  await expect(fact(page, "source")).not.toContainText("three.example.org");
  await expect(row(page, "Sources named").getByRole("listitem")).toHaveCount(3);
  const targets = await main(page).locator("a[href]").evaluateAll((els) => els.map((el) => el.getAttribute("href")!));
  expect(targets.filter((href) => !href.startsWith("#") && !/\/markets\/?$/.test(href))).toEqual([]);
});

// The visitor's own time: the browser's time zone decides it.
for (const { zone, closeAt, facts, rows } of [
  { zone: "Asia/Taipei", closeAt: CLOSE, facts: "2026-12-15 00:00 your time (UTC+8)", rows: "2026-12-15 00:00:49 your time (UTC+8)" },
  { zone: "Asia/Kolkata", closeAt: CLOSE, facts: "2026-12-14 21:30 your time (UTC+5:30)", rows: "2026-12-14 21:30:49 your time (UTC+5:30)" },
  { zone: "America/St_Johns", closeAt: CLOSE, facts: "2026-12-14 12:30 your time (UTC-3:30)", rows: "2026-12-14 12:30:49 your time (UTC-3:30)" },
  // In July the same zone is an hour ahead of its winter time.
  { zone: "America/St_Johns", closeAt: Date.UTC(2026, 6, 1, 12) / 1000, facts: "2026-07-01 09:30 your time (UTC-2:30)", rows: "2026-07-01 09:30:00 your time (UTC-2:30)" },
  { zone: "UTC", closeAt: CLOSE, facts: null, rows: null },
]) {
  test.describe(`in ${zone}`, () => {
    test.use({ timezoneId: zone });
    test(`a close on ${new Date(closeAt * 1000).toISOString().slice(0, 10)} ${facts === null ? "has no second time" : `is also ${facts}`}`, async ({ page }) => {
      await open(page, { closeAt });
      const local = page.getByTestId("live-close-local");
      if (facts === null) {
        await expect(local).toHaveCount(0);
        await expect(main(page)).not.toContainText("your time");
      } else {
        await expect(local).toHaveText([facts, rows!]);
        await expect(fact(page, "close").getByTestId("live-close-local")).toHaveText(facts);
        await expect(row(page, "Close").getByTestId("live-close-local")).toHaveText(rows!);
      }
    });
  });
}

for (const width of [1440, 1024, 768, 375, 320]) {
  test.describe(`at ${width} px`, () => {
    test.use({ timezoneId: "America/St_Johns" });
    test("a 2,000-character question and a long unbroken address stay inside the page", { tag: "@own-size" }, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page, { question: HUGE, sources: [UNBROKEN, ADDRESS, "https://example.org/c"] });
      await expect(full(page)).toHaveText(HUGE);
      expect(await overflow(page), await widest(page)).toBeLessThanOrEqual(0);
      const outside = await page.getByTestId("live-facts").locator("*").evaluateAll((els) =>
        els.filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline").map((el) => el.outerHTML.slice(0, 80)),
      );
      expect(outside).toEqual([]);
      // A path that must be broken starts right under its host, not after an empty line.
      const gap = await page.getByTestId("live-source-path").first().evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const first = [...range.getClientRects()].find((rect) => rect.width > 0)!;
        return first.top - el.getBoundingClientRect().top;
      });
      expect(gap).toBeLessThan(10);
    });
  });
}

// `overflow-wrap: anywhere` also lets a box be narrower than its longest word, and WebKit does not do that
// everywhere. So the layout must not depend on it: with `break-word`, which only breaks the lines, nothing may
// reach past the window either, whatever text of the API it holds.
const WORD = "unbroken".repeat(40);
const breakLinesOnly = (page: Page) => page.addStyleTag({ content: "*, *::before, *::after { overflow-wrap: break-word !important; word-break: normal !important; }" });

for (const width of [1440, 768, 375, 320]) {
  test(`at ${width} px no box of a market page needs a long word to break for its own width`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const resolution = { yes: `yes ${WORD}`, no: `no ${WORD}`, invalid: `invalid ${WORD}` };
    const spec = { schema: "blink.market-spec/0.2", title: WORD.slice(0, 160), question: HUGE, class: "B", resolution, sources: [UNBROKEN, ADDRESS, UNBROKEN] };
    const theses = { makerThesis: `maker ${WORD}`, takerThesis: `taker ${WORD}`, takerSide: "YES", fills: [{ n: 1, priceBps: 7800, txHash: `0x${"1".repeat(64)}` }] };
    const windows = defaultWindows().map((w) => ({ ...w, evidence: w.evidence.map((e) => ({ ...e, url: UNBROKEN })) }));
    await stubApi(page, {
      ...liveRoutes(),
      "/v1/markets/7": { body: marketBody({ spec: { ok: true, spec } }) },
      "/v1/markets/7/freshness": { body: freshnessBody(windows) },
      ...Object.fromEntries(FORECASTERS.map((forecaster, i) => [`/v1/content/${noteHash(i + 1)}`, { body: agentNote({ summary: WORD, forecaster, tradeTheses: theses }) }])),
    });
    await page.goto("./markets/live/?id=7");
    await expect(page.getByTestId("thesis-text").first()).toBeVisible();
    await expect(page.getByTestId("change").first()).toContainText("segmentsegment");
    await breakLinesOnly(page);
    expect(await overflow(page), await widest(page)).toBeLessThanOrEqual(0);
    expect(await widest(page)).toBe("");
  });

  test(`at ${width} px no box of the list of markets needs a long word to break for its own width`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await stubApi(page, {
      "/v1/markets": marketsRoute([listItem("1", { title: WORD.slice(0, 160) }), listItem("2", { title: WORD.slice(0, 160), state: "FINAL", finalOutcome: "YES" })]),
      "/v1/markets/freshness": { body: batchBody([batchItem("2"), batchItem("1")]) },
    });
    for (const path of ["./markets", "./"]) {
      await page.goto(path);
      await page.getByTestId("live-markets-source").scrollIntoViewIfNeeded();
      await expect(page.getByTestId("live-market-row").first()).toBeVisible();
      await breakLinesOnly(page);
      const list = page.getByTestId("live-markets-source").locator("..");
      expect(await list.evaluate((el) => [...el.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).length), await widest(page)).toBe(0);
    }
  });
}

test.describe("on a narrow phone", () => {
  test.use({ timezoneId: "Asia/Taipei" });
  test("an ordinary host keeps to one line", { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await open(page);
    const lines = await fact(page, "source").getByTestId("live-source-host").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    });
    expect(lines).toBe(1);
  });
});

test("the placeholder names the same facts as the page", async ({ page }) => {
  let release: () => void = () => undefined;
  const until = new Promise<void>((resolve) => (release = resolve));
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7": async () => (await until, { body: body() }) });
  await page.goto("./markets/live/?id=7");
  const labels = page.getByTestId("skeleton").locator('[class*="facts"] > div > span:first-child');
  await expect(labels).toHaveText(["Agent consensus · YES", "State", "Close", "Source"]);
  release();
  await expect(page.getByTestId("live-state")).toBeVisible();
  expect(await factLabels(page)).toEqual(["Agent consensus · YES", "State", "Close", "Source"]);
});
