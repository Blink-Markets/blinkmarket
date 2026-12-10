import { expect, test, type Page } from "@playwright/test";
import { sampleMarkets } from "../../apps/web/content/sample-markets.ts";
import {
  FIRST_DEADLINE,
  MARKET_TITLE,
  batchBody,
  batchItem,
  freshnessBody,
  freshnessWindow,
  listItem,
  liveRoutes,
  marketBody,
  marketsPageBody,
} from "./live-fixtures.ts";
import { API_ORIGIN, BASE_PATH, stubApi, watchErrors, type StubResponse } from "./helpers.ts";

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
  // The page is waiting for market 7. Wait for hydration (the pre-built fallback has no status line; Next
  // patches history.pushState only once the app has mounted), then move to market 8 as a client navigation.
  await expect(page.getByRole("status")).toContainText("Reading the market");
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

// ---- The testnet markets section of /markets ----

const LIST = "/v1/markets";
const BATCH = "/v1/markets/freshness";
const MARKETS = "./markets";

type RowSpec = { id: number; state?: string; replay?: boolean; title?: string };

function items(rows: RowSpec[]) {
  return rows.map((r) => listItem(String(r.id), { state: r.state ?? "OPEN", replay: r.replay ?? false, title: r.title ?? `Testnet question ${r.id}` }));
}

/** `count` markets with ids 1 to count; the ids in `closed` are FINAL, the rest OPEN. */
function ids(count: number, closed: number[] = []): RowSpec[] {
  return Array.from({ length: count }, (_, i) => ({ id: i + 1, state: closed.includes(i + 1) ? "FINAL" : "OPEN" }));
}

const testnet = (page: Page) => page.getByTestId("live-markets");
const rows = (page: Page) => page.getByTestId("live-market-row");

test("/markets lists stubbed markets newest first, each linking to /markets/live/?id=N, with the mode tag and the state", async ({ page }) => {
  const specs = ids(6, [1]);
  specs[1]!.replay = true;
  await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(specs)) },
    [BATCH]: { body: batchBody([2, 3, 4, 5, 6].map((id) => batchItem(String(id)))) },
  });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(6);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Markets");
  await expect(page.getByRole("heading", { level: 2, name: "Testnet markets" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Sample markets" })).toBeVisible();
  await expect(rows(page).getByRole("link")).toHaveText([6, 5, 4, 3, 2, 1].map((id) => `Testnet question ${id}`));
  for (const id of [6, 5, 4, 3, 2, 1]) {
    await expect(page.getByRole("link", { name: `Testnet question ${id}` })).toHaveAttribute("href", new RegExp(`^${BASE_PATH}/markets/live/?\\?id=${id}$`));
  }
  // Row 2 is a replay market, row 1 is final, the others are open and live.
  await expect(rows(page).nth(4)).toContainText("REPLAY");
  await expect(rows(page).nth(0)).toContainText("LIVE");
  await expect(rows(page).nth(5)).toContainText("Final");
  await expect(rows(page).nth(0)).toContainText("Open");
  // An open market shows its latest consensus and a freshness word; a final one shows neither.
  await expect(rows(page).nth(0).getByTestId("live-row-consensus")).toContainText("61.5%");
  await expect(rows(page).nth(0).getByTestId("live-row-freshness")).toContainText("Current");
  await expect(rows(page).nth(5)).not.toContainText("Current");
  await expect(rows(page).nth(5)).not.toContainText("%");
  // The head row is hidden from assistive technology and below 1024 px, so every value carries its own label.
  for (let i = 0; i < 6; i++) {
    const row = rows(page).nth(i);
    await expect(row.getByTestId("live-row-consensus")).toHaveText(/^Consensus, YES: /);
    await expect(row.getByTestId("live-row-freshness")).toHaveText(/^Freshness: /);
    await expect(row.getByTestId("live-row-mode")).toHaveText(/^Mode: (LIVE|REPLAY)$/i);
    await expect(row.getByTestId("live-row-state")).toHaveText(/^State: /);
  }
  await expect(rows(page).nth(0).getByTestId("live-row-consensus")).toHaveText("Consensus, YES: 61.5%");
  await expect(rows(page).nth(0).getByTestId("live-row-freshness")).toHaveText(/^Freshness: Current/);
  await expect(rows(page).nth(5).getByTestId("live-row-freshness")).toHaveText("Freshness: –Not shown");
  // The label is read, not drawn.
  await expect(rows(page).nth(0).getByTestId("live-row-consensus").locator(".visually-hidden")).toHaveCount(1);
  // The sample ledger is still there.
  await expect(page.getByRole("link", { name: /Ostrander Kiln Works/ })).toBeVisible();
});

test("freshness comes from one batch request for the open markets among the 20 newest, and no other freshness request is made", async ({ page }) => {
  const specs = ids(25, [3, 22]);
  // The 20 newest are 6 to 25; 22 is final, so 19 markets are asked about.
  const asked = Array.from({ length: 20 }, (_, i) => 25 - i).filter((id) => id !== 22);
  const api = await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(specs)) },
    [BATCH]: { body: batchBody(asked.map((id) => batchItem(String(id)))) },
  });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(25);
  await expect(rows(page).first().getByTestId("live-row-freshness")).toContainText("Current");
  expect(api.unexpected).toEqual([]);
  expect(api.requests.map((r) => `${r.method} ${r.path}`).sort()).toEqual([`GET ${LIST}`, `GET ${BATCH}`]);
  const list = api.requests.find((r) => r.path === LIST)!;
  expect(new URLSearchParams(list.search).get("limit")).toBe("100");
  const batch = api.requests.find((r) => r.path === BATCH)!;
  const params = new URLSearchParams(batch.search);
  expect(params.get("ids")!.split(",").map(Number).sort((a, b) => a - b)).toEqual([...asked].sort((a, b) => a - b));
  expect(params.get("windows")).toBe("4");
  for (const r of api.requests) {
    expect(r.headers["authorization"]).toBeUndefined();
    expect(r.headers["cookie"]).toBeUndefined();
  }
  // A market beyond the 20 newest shows its row without freshness.
  await expect(rows(page).nth(24)).toContainText("Testnet question 1");
  await expect(rows(page).nth(24)).not.toContainText("Current");
});

test("with no open market among the newest, no batch request is made", async ({ page }) => {
  const api = await stubApi(page, { [LIST]: { body: marketsPageBody(items(ids(3, [1, 2, 3]))) } });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(3);
  expect(api.unexpected).toEqual([]);
  expect(api.requests.map((r) => r.path)).toEqual([LIST]);
});

test("a batch item with an error shows its row without freshness", async ({ page }) => {
  await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(ids(3))) },
    [BATCH]: { body: batchBody([batchItem("3"), { marketId: "2", error: "UNAVAILABLE" }, { marketId: "1", error: "NOT_FOUND" }]) },
  });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).nth(0).getByTestId("live-row-freshness")).toContainText("Current");
  for (const n of [1, 2]) {
    const row = rows(page).nth(n);
    await expect(row.getByRole("link")).toBeVisible();
    await expect(row).not.toContainText("Current");
    await expect(row).not.toContainText("%");
  }
  // One bad item is not an error of the section.
  await expect(page.getByTestId("live-markets-error")).toHaveCount(0);
});

test("a failed batch call keeps the rows, says freshness could not be read, and Try again reads both again", async ({ page }) => {
  let broken = true;
  await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(ids(2))) },
    [BATCH]: () => (broken ? { status: 503, body: {} } : { body: batchBody([batchItem("2"), batchItem("1")]) }),
  });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId("live-markets-freshness-error")).toContainText("could not read the forecast freshness");
  await expect(rows(page).first()).not.toContainText("Current");
  broken = false;
  await page.getByTestId("live-markets-retry").click();
  await expect(rows(page).first().getByTestId("live-row-freshness")).toContainText("Current");
  await expect(page.getByTestId("live-markets-freshness-error")).toHaveCount(0);
});

test("an empty market list says No testnet markets yet. and the sample ledger still renders", async ({ page }) => {
  const api = await stubApi(page, { [LIST]: { body: marketsPageBody([]) } });
  await page.goto(MARKETS);
  await expect(testnet(page)).toContainText("No testnet markets yet.");
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Ostrander Kiln Works/ })).toBeVisible();
  expect(api.requests.map((r) => r.path)).toEqual([LIST]);
});

test("when the list has a next page, the section says it shows the first 100", async ({ page }) => {
  await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(ids(3)), "3") },
    [BATCH]: { body: batchBody([3, 2, 1].map((id) => batchItem(String(id)))) },
  });
  await page.goto(MARKETS);
  await expect(page.getByTestId("live-markets-more")).toContainText("first 100");
});

const listFailures: { name: string; response: StubResponse; message: string }[] = [
  { name: "an unreachable API", response: { abort: true }, message: "The API could not be reached." },
  { name: "a 429 with Retry-After 12", response: { status: 429, headers: { "retry-after": "12" }, body: {} }, message: "The API is busy; try again in 12 seconds." },
  { name: "an invalid body", response: { body: { unexpected: true } }, message: "The API returned a response this page could not read." },
];

for (const failure of listFailures) {
  test(`${failure.name} shows the error line, leaves the sample ledger unchanged and Try again reads the list once more`, async ({ page }) => {
    const errors = watchErrors(page, { expectedFailures: [API_ORIGIN] });
    let broken = true;
    const api = await stubApi(page, {
      [LIST]: () => (broken ? failure.response : { body: marketsPageBody(items(ids(2))) }),
      [BATCH]: { body: batchBody([batchItem("2"), batchItem("1")]) },
    });
    await page.goto(MARKETS);
    await expect(page.getByTestId("live-markets-error")).toContainText(failure.message);
    await expect(rows(page)).toHaveCount(0);
    // The samples are the same six rows with the same links.
    await expect(page.getByRole("link", { name: /Ostrander Kiln Works/ })).toHaveAttribute("href", new RegExp(`^${BASE_PATH}/markets/sample-01/?$`));
    await expect(page.getByTestId("sample-markets").locator("li")).toHaveCount(sampleMarkets.length);
    const before = api.requests.length;
    broken = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(rows(page)).toHaveCount(2);
    expect(api.requests.length - before).toBe(2);
    expect(errors).toEqual([]);
  });
}

test("the sample links open the sample pages", async ({ page }) => {
  await stubApi(page, { [LIST]: { body: marketsPageBody([]) } });
  await page.goto(MARKETS);
  for (const m of sampleMarkets) {
    await expect(page.locator(`a[href="${BASE_PATH}/markets/${m.id}/"], a[href="${BASE_PATH}/markets/${m.id}"]`)).toHaveCount(1);
  }
});

test("/markets has no horizontal overflow at 375 px with six live rows, one with a long unbroken title", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const specs = ids(6);
  specs[5]!.title = `A${"b".repeat(180)}`;
  await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(specs)) },
    [BATCH]: { body: batchBody([1, 2, 3, 4, 5, 6].map((id) => batchItem(String(id), { level: id % 2 === 0 ? "STALE" : "NONE", analysed: 1, answers: 3 }))) },
  });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(6);
  const overflow = await page.evaluate(() => {
    const limit = window.innerWidth + 1;
    const wide: string[] = [];
    for (const el of Array.from(document.body.querySelectorAll("*"))) {
      if (el.closest("svg")) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.right > limit) wide.push(`${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "")} right=${r.right.toFixed(1)}`);
    }
    return { wide: wide.slice(0, 10), scroll: document.documentElement.scrollWidth, width: window.innerWidth };
  });
  expect(overflow.wide).toEqual([]);
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.width);
});

test("the section's copy has no status words and every note-derived figure says reported", async ({ page }) => {
  await stubApi(page, {
    [LIST]: { body: marketsPageBody(items(ids(3))) },
    [BATCH]: { body: batchBody([batchItem("3"), batchItem("2", { level: "NONE", consensusBps: null, answers: 0, analysed: 0, windowsBehind: 4 }), batchItem("1", { level: "AGING", windowsBehind: 1 })]) },
  });
  await page.goto(MARKETS);
  await expect(rows(page)).toHaveCount(3);
  const text = (await page.locator("main").innerText()).toLowerCase();
  for (const word of ["deployed", "implemented", "under construction", "coming soon", "sign in", "connect wallet", "start trading"]) expect(text).not.toContain(word);
  await expect(rows(page).nth(0).getByTestId("live-row-freshness")).toContainText("2 of 3 answers analysed (reported)");
  await expect(rows(page).nth(2).getByTestId("live-row-freshness")).toContainText("Aging");
  await expect(rows(page).nth(1).getByTestId("live-row-freshness")).toContainText("No answers in the latest windows");
  await expect(rows(page).nth(1).getByTestId("live-row-consensus")).toContainText("No answers yet");
  // No row links anywhere but to a live market page.
  for (const href of await rows(page).locator("a").evaluateAll((els) => els.map((el) => el.getAttribute("href")))) expect(href).toMatch(/\/markets\/live\/?\?id=[1-9][0-9]*$/);
  // The page no longer says that the whole page is static sample data.
  await expect(page.locator("main")).not.toContainText("these pages use static samples");
});

test("a list that arrives after the visitor left the page is ignored", async ({ page }) => {
  const errors = watchErrors(page);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await stubApi(page, {
    [LIST]: async () => {
      await held;
      return { body: marketsPageBody(items(ids(2))) };
    },
    [BATCH]: { body: batchBody([batchItem("2"), batchItem("1")]) },
  });
  await page.goto(MARKETS);
  await expect(testnet(page)).toBeVisible();
  // On a phone the nav sits behind the Menu button.
  const menu = page.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Docs" }).click();
  await expect(page).toHaveURL(/\/docs\/?$/);
  release();
  await page.waitForTimeout(300);
  await expect(page.getByTestId("live-markets")).toHaveCount(0);
  expect(errors).toEqual([]);
});
