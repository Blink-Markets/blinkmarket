import { expect, test, type Page } from "@playwright/test";
import { FIRST_DEADLINE, MARKET_TITLE, liveRoutes, marketBody } from "./live-fixtures.ts";
import { stubApi } from "./helpers.ts";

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
    test(`at ${width} px the link, used by ${by}, lands on How it resolves below the header and moves the focus there`, async ({ page }) => {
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
    test("a 2,000-character question and a long unbroken address stay inside the page", async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page, { question: HUGE, sources: [UNBROKEN, ADDRESS, "https://example.org/c"] });
      await expect(full(page)).toHaveText(HUGE);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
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

test.describe("on a narrow phone", () => {
  test.use({ timezoneId: "Asia/Taipei" });
  test("an ordinary host keeps to one line", async ({ page }) => {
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
