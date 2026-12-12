import { expect, test, type Page } from "@playwright/test";
import {
  FIRST_DEADLINE,
  MARKET_TITLE,
  freshnessBody,
  freshnessWindow,
  liveRoutes,
  marketBody,
} from "./live-fixtures.ts";
import { BASE_PATH, stubApi, type StubResponse } from "./helpers.ts";

const DAY = 86_400;
const live = (id: string) => `./markets/live/?id=${id}`;

async function showTable(page: Page) {
  await page.getByRole("button", { name: "Show table" }).click();
  return page.getByRole("table");
}

test("the page draws the title, the consensus, the freshness line, the chart and What changed from the stubbed API", async ({ page }) => {
  await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  // The latest window's consensus.
  await expect(page.getByTestId("live-consensus")).toHaveText("61.5%");
  const line = page.getByTestId("freshness-line");
  await expect(line).toBeVisible();
  await expect(page.getByTestId("freshness-level")).toHaveText("Current");
  await expect(line).toContainText("Latest window 2026-12-04");
  await expect(line).toContainText("0 windows behind");
  await expect(line).toContainText("2 of 3 answers reported a new analysis");
  await expect(page.getByRole("img", { name: /Line chart of the probability of YES/ })).toBeVisible();
  await expect(page.getByTestId("chart-point")).toHaveCount(4);
  await expect(page.getByRole("heading", { name: "What changed" })).toBeVisible();
  await expect(page.getByTestId("change")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "How it resolves" })).toBeVisible();
  await expect(page.getByTestId("live-source")).toContainText("Read from the public API at 2026-12-04 16:05 UTC");
  await expect(page.getByTestId("live-source")).toContainText("Base Sepolia testnet");
  await expect(page.getByTestId("live-source")).toContainText("Test assets have no value");
  // The chart reads "closed window", never the sample's "daily forecast window", and has no last-fill series.
  await expect(page.locator("#fc-h + p")).toContainText("each closed forecast window");
  await expect(page.locator("#fc-h + p")).not.toContainText("daily forecast window");
  await expect(page.getByText("Last fill")).toHaveCount(0);
  const table = await showTable(page);
  await expect(table.locator("tbody tr")).toHaveCount(4);
  await expect(table.getByRole("columnheader", { name: "Last fill" })).toHaveCount(0);
});

test("a change shows its source host and path as text, with no link, no summary and no snapshot line", async ({ page }) => {
  await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  const change = page.getByTestId("change");
  await expect(change).toContainText("example.com");
  await expect(change).toContainText("/investors/q3-release");
  await expect(change).toContainText("(reported)");
  await expect(change.locator("a")).toHaveCount(0);
  // No link anywhere on the page points at a source the market or a forecaster named.
  await expect(page.locator('a[href*="example.com"]')).toHaveCount(0);
  const body = (await page.locator("main").innerText()).toLowerCase();
  // The query string and the fragment of the reported url are not shown.
  expect(body).not.toContain("secret-value");
  expect(body).not.toContain("snapshot");
  await expect(change.locator('[class*="summary"], [class*="moves"], [class*="hash"]')).toHaveCount(0);
  // The two changes the API left out are counted, not shown.
  await expect(page.getByTestId("changes-omitted")).toContainText("2 more changed sources (reported)");
  await expect(page.getByText("Reported by the forecasters; an archived snapshot can be checked against its hash.")).toHaveCount(0);
});

test("a window with a null consensus leaves a gap and its table row says No answers", async ({ page }) => {
  const w = (day: number) => FIRST_DEADLINE + day * DAY;
  const windows = [
    freshnessWindow({ scheduledAt: w(0), consensusBps: 5500 }),
    freshnessWindow({ scheduledAt: w(1), consensusBps: 5800 }),
    freshnessWindow({ scheduledAt: w(2), consensusBps: null }),
    freshnessWindow({ scheduledAt: w(3), consensusBps: 6100 }),
    // A pre-close window on the date of the last daily one: both are listed.
    freshnessWindow({ scheduledAt: w(3) + 3600, consensusBps: 6200 }),
  ];
  await stubApi(page, {
    "/v1/markets/7": { body: marketBody() },
    "/v1/markets/7/freshness": { body: freshnessBody(windows) },
  });
  await page.goto(live("7"));
  await expect(page.getByTestId("chart-point")).toHaveCount(4);
  const consensus = page.getByRole("img", { name: /Line chart/ }).locator('path[stroke="#2148B8"]');
  expect((await consensus.getAttribute("d"))?.match(/M/g)).toHaveLength(2);
  const table = await showTable(page);
  await expect(table.locator("tbody tr")).toHaveCount(5);
  await expect(table.locator("tbody tr").nth(2)).toContainText("No answers");
});

test("a 404 from the market route shows No testnet market with this id and a link to /markets/", async ({ page }) => {
  await stubApi(page, { "/v1/markets/9": { status: 404, body: { error: "NOT_FOUND" } }, "/v1/markets/9/freshness": { status: 404, body: {} } });
  await page.goto(live("9"));
  await expect(page.getByText("No testnet market with this id")).toBeVisible();
  await expect(page.getByTestId("live-not-found").getByRole("link", { name: /Markets/ })).toHaveAttribute("href", new RegExp(`^${BASE_PATH}/markets/?$`));
  await expect(page.getByTestId("live-retry")).toHaveCount(0);
});

test("an id that is not a market id shows the same message and makes no request", async ({ page }) => {
  const api = await stubApi(page, liveRoutes());
  for (const id of ["abc", "0", "-1", "07", ""]) {
    await page.goto(live(id));
    await expect(page.getByText("No testnet market with this id")).toBeVisible();
  }
  await page.goto("./markets/live/");
  await expect(page.getByText("No testnet market with this id")).toBeVisible();
  expect(api.requests).toEqual([]);
});

test("a freshness 404 with a market that exists shows the market and a freshness error, not no such market", async ({ page }) => {
  await stubApi(page, { "/v1/markets/7": { body: marketBody() }, "/v1/markets/7/freshness": { status: 404, body: {} } });
  await page.goto(live("7"));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await expect(page.getByTestId("live-freshness-error")).toBeVisible();
  await expect(page.getByTestId("live-freshness-error")).toContainText("could not read the forecast windows");
  await expect(page.getByText("No testnet market with this id")).toHaveCount(0);
  await expect(page.getByTestId("freshness-line")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "How it resolves" })).toBeVisible();
});

const failures: { name: string; response: StubResponse; message: string }[] = [
  { name: "a network failure", response: { abort: true }, message: "The API could not be reached." },
  { name: "a 429 with Retry-After 12", response: { status: 429, headers: { "retry-after": "12" }, body: {} }, message: "The API is busy; try again in 12 seconds." },
  { name: "a 503", response: { status: 503, body: {} }, message: "The API returned an error." },
  { name: "an invalid body", response: { body: { unexpected: true } }, message: "The API returned a response this page could not read." },
];

for (const failure of failures) {
  test(`${failure.name} shows its own message and a Try again button that reloads once`, async ({ page }) => {
    let broken = true;
    const market = (): StubResponse => (broken ? failure.response : { body: marketBody() });
    const api = await stubApi(page, { "/v1/markets/7": market, "/v1/markets/7/freshness": { body: freshnessBody() } });
    await page.goto(live("7"));
    await expect(page.getByTestId("live-error")).toContainText(failure.message);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    // The rest of the site still renders.
    await expect(page.getByRole("link", { name: "Markets" }).first()).toBeVisible();
    const before = api.requests.length;
    broken = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
    await expect(page.getByTestId("live-error")).toHaveCount(0);
    expect(api.requests.length - before).toBe(2);
  });
}

test("the page has noindex and no Sample data text", async ({ page }) => {
  await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  await expect(page.getByTestId("change")).toHaveCount(1);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expect(page.locator("main")).not.toContainText("Sample data");
  await expect(page.locator("main")).not.toContainText("sample");
});

test("the page makes exactly two API requests, both GET with no Authorization header", async ({ page }) => {
  const api = await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  await expect(page.getByTestId("change")).toHaveCount(1);
  expect(api.unexpected).toEqual([]);
  expect(api.requests.map((r) => `${r.method} ${r.path}`).sort()).toEqual(["GET /v1/markets/7", "GET /v1/markets/7/freshness"]);
  for (const r of api.requests) {
    expect(r.headers["authorization"]).toBeUndefined();
    expect(r.headers["cookie"]).toBeUndefined();
  }
});

test("a response for an earlier id is ignored when the id changes", async ({ page }) => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const slow = async (): Promise<StubResponse> => {
    await held;
    return { body: marketBody() };
  };
  const other = marketBody({ spec: { ok: false, error: "INVALID_JSON" } });
  other.market.marketId = "8";
  await stubApi(page, {
    "/v1/markets/7": slow,
    "/v1/markets/7/freshness": { body: freshnessBody() },
    "/v1/markets/8": { body: other },
    "/v1/markets/8/freshness": { body: { ...freshnessBody(), marketId: "8" } },
  });
  await page.goto(live("7"));
  // The page is waiting for market 7. The loading heading names the id only after the client has hydrated.
  // Next's router listens for history.pushState only once its effect has run, which happens before that
  // render; a pushState made earlier changes the address but never reaches useSearchParams.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Testnet market 7");
  // Move to market 8 as a client navigation.
  await page.evaluate(() => window.history.pushState(null, "", `${window.location.pathname}?id=8`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Market 8");
  release();
  await page.waitForTimeout(300);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Market 8");
  await expect(page.getByText(MARKET_TITLE)).toHaveCount(0);
});

test("a market whose spec cannot be read is shown as Market N with the reason code", async ({ page }) => {
  await stubApi(page, {
    "/v1/markets/7": { body: marketBody({ spec: { ok: false, error: "INVALID_SPEC: title: Too small" } }) },
    "/v1/markets/7/freshness": { body: freshnessBody() },
  });
  await page.goto(live("7"));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Market 7");
  await expect(page.getByTestId("live-spec-error")).toContainText("INVALID_SPEC");
  await expect(page.getByTestId("live-spec-error")).not.toContainText("Too small");
});

test("a market that is not open shows that forecasting ended, with no level", async ({ page }) => {
  await stubApi(page, {
    "/v1/markets/7": { body: marketBody({ state: "FINAL" }) },
    "/v1/markets/7/freshness": { body: freshnessBody() },
  });
  await page.goto(live("7"));
  await expect(page.getByTestId("freshness-line")).toContainText("Forecasting ended at close; last window 2026-12-04");
  await expect(page.getByTestId("freshness-level")).toHaveCount(0);
});

test("a market still OPEN after its close time shows that forecasting ended, with no level, and keeps the API state", async ({ page }) => {
  // The freshness response is read at asOf = last window + 300 s; the market closed before that.
  const closeAt = FIRST_DEADLINE + 3 * DAY - 60;
  await stubApi(page, {
    "/v1/markets/7": { body: marketBody({ state: "OPEN", closeAt }) },
    "/v1/markets/7/freshness": { body: freshnessBody() },
  });
  await page.goto(live("7"));
  await expect(page.getByTestId("freshness-line")).toContainText("Forecasting ended at close; last window 2026-12-04");
  await expect(page.getByTestId("freshness-level")).toHaveCount(0);
  // The state label is the API's: the market is still OPEN until a proposal arrives.
  await expect(page.locator("main")).toContainText("Open");
});

test.describe("without scripting", () => {
  test.use({ javaScriptEnabled: false });
  test("the pre-built page shows its heading and says the data needs scripting", async ({ page }) => {
    await page.goto(live("7"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Testnet market");
    await expect(page.getByText("needs JavaScript")).toBeVisible();
  });
});
