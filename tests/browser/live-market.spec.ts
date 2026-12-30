import { expect, test, type Page } from "@playwright/test";
import {
  FIRST_DEADLINE,
  FORECASTERS,
  MARKET_TITLE,
  NO_CONTENT,
  SUMMARIES,
  agentNote,
  forecastView,
  forecastWindowView,
  forecastsBody,
  forecastsByWindow,
  freshnessBody,
  freshnessWindow,
  liveRoutes,
  marketBody,
  noteHash,
  uuid,
  windowIdOfDay,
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
  await expect(page.getByTestId("live-source")).toHaveText("Updated 2026-12-04 16:05 UTC");
  // The list of changes and the list of rules follow their headings, with no sentence in between.
  await expect(page.locator('#changes-h + [data-testid="changes"]')).toHaveCount(1);
  await expect(page.locator("#res-h + dl")).toHaveCount(1);
  await expect(page.locator("#why-h + p")).toHaveText("The reasoning is in the agent's own words and is not checked by Blink.");
  await expect(page.locator("main")).not.toContainText("Test assets have no value");
  await expect(page.locator("#fc-h + p")).toContainText("each closed forecast window");
  const table = await showTable(page);
  await expect(table.locator("tbody tr")).toHaveCount(4);
});

test("a change shows its source host and path as text, with no link and no snapshot line", async ({ page }) => {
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
  // The two changes the API left out are counted, not shown.
  await expect(page.getByTestId("changes-omitted")).toContainText("2 more changed sources (reported)");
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
  // There is no time to give, so there is no line about one.
  await expect(page.getByTestId("live-source")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("Updated");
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
    const api = await stubApi(page, { ...liveRoutes(), "/v1/markets/7": market });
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
    const reloaded = api.requests.slice(before).map((r) => r.path);
    for (const path of ["/v1/markets/7", "/v1/markets/7/freshness"]) expect(reloaded.filter((p) => p === path), path).toHaveLength(1);
  });
}

test("the page has noindex", async ({ page }) => {
  await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  await expect(page.getByTestId("change")).toHaveCount(1);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
});

test("on load the page makes exactly these API requests, all GET with no Authorization header", async ({ page }) => {
  const api = await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  await expect(page.getByTestId("change")).toHaveCount(1);
  await expect(page.getByTestId("reasoning-text")).toHaveCount(3);
  expect(api.unexpected).toEqual([]);
  // The market, its freshness, the window list, the answers of the newest answered window and their three notes.
  expect(api.requests.map((r) => `${r.method} ${r.path}${r.search}`).sort()).toEqual(
    [
      "GET /v1/markets/7",
      "GET /v1/markets/7/freshness",
      "GET /v1/markets/7/forecast-windows?limit=100",
      `GET /v1/markets/7/forecasts?limit=20&windowId=${windowIdOfDay(3)}`,
      `GET /v1/content/${noteHash(1)}`,
      `GET /v1/content/${noteHash(2)}`,
      `GET /v1/content/${noteHash(3)}`,
    ].sort(),
  );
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
    "/v1/markets/7": { body: marketBody({ state: "FINAL", finalOutcome: "INVALID" }) },
    "/v1/markets/7/freshness": { body: freshnessBody() },
  });
  await page.goto(live("7"));
  await expect(page.getByTestId("freshness-line")).toContainText("Forecasting ended at close; last window 2026-12-04");
  await expect(page.getByTestId("freshness-level")).toHaveCount(0);
  await expect(page.locator("main")).toContainText("Final · INVALID");
});

test("a market still OPEN after its close time shows that forecasting ended, with no level, and the state Closed", async ({ page }) => {
  // The freshness response is read at asOf = last window + 300 s; the market closed before that.
  const closeAt = FIRST_DEADLINE + 3 * DAY - 60;
  await stubApi(page, {
    "/v1/markets/7": { body: marketBody({ state: "OPEN", closeAt }) },
    "/v1/markets/7/freshness": { body: freshnessBody() },
  });
  await page.goto(live("7"));
  await expect(page.getByTestId("freshness-line")).toContainText("Forecasting ended at close; last window 2026-12-04");
  await expect(page.getByTestId("freshness-level")).toHaveCount(0);
  // The API says OPEN until a proposal arrives; for a visitor the market is closed.
  await expect(page.getByTestId("live-state")).toHaveText("Closed");
});

// ---- Forecasts and reasoning ----

const reasoning = (page: Page) => page.locator('section[aria-labelledby="why-h"]');
const answers = (page: Page) => reasoning(page).getByTestId("reasoning-answer");
const contentRequests = (requests: { path: string }[]) => requests.filter((r) => r.path.startsWith("/v1/content/")).map((r) => r.path);

/** The latest window holds `items`; the other routes answer normally. */
const withAnswers = (items: unknown[], nextCursor: string | null = null) => ({
  ...liveRoutes(),
  "/v1/markets/7/forecasts": forecastsByWindow({ [windowIdOfDay(3)]: forecastsBody(items, nextCursor) }),
});

test("each answer of the newest answered window shows its probability, forecaster, time and reasoning", async ({ page }) => {
  await stubApi(page, liveRoutes());
  await page.goto(live("7"));
  await expect(reasoning(page).getByRole("heading", { level: 2 })).toHaveText("Forecasts and reasoning");
  await expect(reasoning(page)).toContainText("not checked by Blink");
  await expect(reasoning(page)).not.toContainText("Each agent's signed probability");
  await expect(reasoning(page).getByRole("heading", { level: 3 })).toHaveText("Window of 2026-12-04 16:00 UTC");
  await expect(answers(page)).toHaveCount(3);
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([...SUMMARIES.slice(0, 3)]);
  const first = answers(page).first();
  await expect(first).toContainText("93.0% YES");
  await expect(first).toContainText("0xa729…ab24");
  await expect(first.getByTitle(FORECASTERS[0])).toBeVisible();
  await expect(first).toContainText("Received 2026-12-04 15:50 UTC");
  await expect(answers(page).nth(2)).toContainText("8.0% YES");
  // A key the page does not know is not shown.
  await expect(page.locator("main")).not.toContainText("A KEY THE PAGE DOES NOT SHOW");
});

test("HTML, markdown and an address in a reasoning stay plain text", async ({ page }) => {
  const text = '<img src=x onerror="window.pwned=1"> <a href="https://evil.example/a">click</a> [link](https://evil.example/b)\nhttps://evil.example/c';
  await stubApi(page, { ...withAnswers([forecastView({ n: 1 })]), [`/v1/content/${noteHash(1)}`]: { body: agentNote({ summary: text }) } });
  await page.goto(live("7"));
  const shown = reasoning(page).getByTestId("reasoning-text");
  await expect(shown).toHaveText(text, { useInnerText: true });
  await expect(shown.locator("*")).toHaveCount(0);
  await expect(reasoning(page).locator("a, img")).toHaveCount(0);
  await expect(page.locator('a[href*="evil.example"]')).toHaveCount(0);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
});

test("an answer without reasoning, or whose note cannot be read, says which and keeps its probability", async ({ page }) => {
  const items = [
    forecastView({ n: 1, contentHash: NO_CONTENT }),
    forecastView({ n: 2 }),
    forecastView({ n: 3 }),
    forecastView({ n: 4 }),
    forecastView({ n: 5 }),
    forecastView({ n: 6 }),
  ];
  const api = await stubApi(page, {
    ...withAnswers(items),
    [`/v1/content/${noteHash(2)}`]: { body: agentNote({ summary: "  " }) },
    [`/v1/content/${noteHash(3)}`]: { status: 404, body: { error: "NOT_FOUND" } },
    [`/v1/content/${noteHash(4)}`]: { raw: "not a note" },
    [`/v1/content/${noteHash(5)}`]: { body: agentNote({ summary: "Signed for another window.", day: 2 }) },
    [`/v1/content/${noteHash(6)}`]: { body: agentNote({ summary: SUMMARIES[0] }) },
  });
  await page.goto(live("7"));
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([SUMMARIES[0]]);
  await expect(answers(page)).toHaveCount(6);
  for (const [i, state] of [["0", "none"], ["1", "none"], ["2", "unreadable"], ["3", "unreadable"], ["4", "unreadable"]] as const) {
    const answer = answers(page).nth(Number(i));
    await expect(answer).toHaveAttribute("data-note", state);
    await expect(answer).toContainText("93.0% YES");
    await expect(answer).toContainText(state === "none" ? "No reasoning was published with this answer." : "The note published with this answer could not be read.");
  }
  await expect(page.locator("main")).not.toContainText("Signed for another window.");
  // Nothing to retry, and no request for the hash that names no content.
  await expect(reasoning(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
  expect(contentRequests(api.requests).sort()).toEqual([2, 3, 4, 5, 6].map((n) => `/v1/content/${noteHash(n)}`));
});

test("a note that failed to load says why, and one Try again reads the failed notes once more", async ({ page }) => {
  let broken = true;
  const note = (n: number, response: StubResponse) => (): StubResponse => (broken ? response : { body: agentNote({ summary: SUMMARIES[n - 1]!, forecaster: FORECASTERS[n - 1]! }) });
  const api = await stubApi(page, {
    ...liveRoutes(),
    [`/v1/content/${noteHash(1)}`]: note(1, { status: 429, headers: { "retry-after": "12" }, body: {} }),
    [`/v1/content/${noteHash(2)}`]: note(2, { status: 503, body: {} }),
  });
  await page.goto(live("7"));
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([SUMMARIES[2]]);
  await expect(answers(page).nth(0)).toContainText("The API is busy; try again in 12 seconds.");
  await expect(answers(page).nth(0)).toContainText("93.0% YES");
  await expect(answers(page).nth(1)).toContainText("The API returned an error.");
  await expect(answers(page).nth(1)).toContainText("61.5% YES");
  const retry = reasoning(page).getByRole("button", { name: "Try again" });
  await expect(retry).toHaveCount(1);
  const before = api.requests.length;
  broken = false;
  await retry.click();
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([...SUMMARIES.slice(0, 3)]);
  await expect(retry).toHaveCount(0);
  expect(api.requests.slice(before).map((r) => r.path).sort()).toEqual([1, 2].map((n) => `/v1/content/${noteHash(n)}`));
});

test("an earlier window is read only when asked for", async ({ page }) => {
  // Two answered windows: the two oldest have no answers.
  const windows = [0, 1, 2, 3].map((day) => freshnessWindow({ scheduledAt: FIRST_DEADLINE + day * DAY, consensusBps: day < 2 ? null : 6000 }));
  const api = await stubApi(page, { ...liveRoutes(), "/v1/markets/7/freshness": { body: freshnessBody(windows) } });
  await page.goto(live("7"));
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveCount(3);
  const earlier = reasoning(page).getByRole("button", { name: "Show an earlier window" });
  expect(api.requests.filter((r) => r.search.includes(windowIdOfDay(2)))).toEqual([]);
  expect(contentRequests(api.requests)).not.toContain(`/v1/content/${noteHash(4)}`);
  await earlier.click();
  await expect(reasoning(page).getByRole("heading", { level: 3 })).toHaveText(["Window of 2026-12-04 16:00 UTC", "Window of 2026-12-03 16:00 UTC"]);
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([...SUMMARIES]);
  // No answered window is older than these two.
  await expect(earlier).toHaveCount(0);
  expect(api.requests.filter((r) => r.path === "/v1/markets/7/forecast-windows")).toHaveLength(1);
});

test("two windows that share a deadline are both shown, each answer naming its horizon", async ({ page }) => {
  const at = FIRST_DEADLINE + 3 * DAY;
  const preClose = uuid(200);
  await stubApi(page, {
    ...liveRoutes(),
    "/v1/markets/7/forecast-windows": {
      body: { items: [forecastWindowView(3), forecastWindowView(3, { id: preClose, horizon: 1 }), forecastWindowView(4, { scheduledAt: at, id: uuid(201), status: "OPEN" })], nextCursor: null },
    },
    "/v1/markets/7/forecasts": forecastsByWindow({
      [windowIdOfDay(3)]: forecastsBody([forecastView({ n: 1 })]),
      [preClose]: forecastsBody([forecastView({ n: 2, windowId: preClose })]),
    }),
    [`/v1/content/${noteHash(1)}`]: { body: agentNote({ summary: "The daily view." }) },
    [`/v1/content/${noteHash(2)}`]: { body: agentNote({ summary: "The view before close.", horizon: 1 }) },
  });
  await page.goto(live("7"));
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText(["The daily view.", "The view before close."]);
  await expect(answers(page).nth(0)).toContainText("Daily window");
  await expect(answers(page).nth(1)).toContainText("Pre-close window");
});

test("a withdrawn answer is left out, and more than one page of answers is said", async ({ page }) => {
  const api = await stubApi(page, withAnswers([forecastView({ n: 1 }), forecastView({ n: 2, withdrawnAt: FIRST_DEADLINE })], uuid(2)));
  await page.goto(live("7"));
  await expect(answers(page)).toHaveCount(1);
  await expect(reasoning(page)).toContainText("More answers were submitted in this window than are shown here.");
  expect(contentRequests(api.requests)).toEqual([`/v1/content/${noteHash(1)}`]);
});

test("a window list that cannot be read says so and can be read again", async ({ page }) => {
  let broken = true;
  const list = liveRoutes()["/v1/markets/7/forecast-windows"]!;
  await stubApi(page, { ...liveRoutes(), "/v1/markets/7/forecast-windows": () => (broken ? { status: 404, body: {} } : (list as StubResponse)) });
  await page.goto(live("7"));
  await expect(reasoning(page)).toContainText("The API did not return the answers.");
  await expect(page.getByTestId("change")).toHaveCount(1);
  broken = false;
  await reasoning(page).getByRole("button", { name: "Try again" }).click();
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveCount(3);
});

test("a market with no answer in a closed window asks for no answers", async ({ page }) => {
  for (const windows of [[], [freshnessWindow({ scheduledAt: FIRST_DEADLINE, consensusBps: null })]]) {
    await page.unrouteAll();
    const api = await stubApi(page, { "/v1/markets/7": { body: marketBody() }, "/v1/markets/7/freshness": { body: freshnessBody(windows) }, "/v1/markets/7/forecast-windows": liveRoutes()["/v1/markets/7/forecast-windows"]! });
    await page.goto(live("7"));
    await expect(reasoning(page)).toContainText("No closed forecast window has an answer yet.");
    await expect(reasoning(page).getByRole("button")).toHaveCount(0);
    // The window list is read together with the market, before it is known whether any window has an answer.
    expect(api.requests.map((r) => r.path).sort()).toEqual(["/v1/markets/7", "/v1/markets/7/forecast-windows", "/v1/markets/7/freshness"]);
  }
});

// The next market's section mounts after the loading state, so this holds without the component's stale
// guards too. It fails if the two markets' sections share what was read.
test("a note that arrives after the id changed is not shown on the next market", async ({ page }) => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const other = marketBody({ spec: { ok: false, error: "INVALID_JSON" } });
  other.market.marketId = "8";
  // Market 8 answered in a window of its own with the same deadline as market 7's latest, as daily windows do.
  const window8 = uuid(300);
  const at = FIRST_DEADLINE + 3 * DAY;
  await stubApi(page, {
    ...liveRoutes(),
    [`/v1/content/${noteHash(1)}`]: async () => {
      await held;
      return { body: agentNote({ summary: SUMMARIES[0] }) };
    },
    "/v1/markets/8": { body: other },
    "/v1/markets/8/freshness": { body: { ...freshnessBody([freshnessWindow({ scheduledAt: at, consensusBps: 4000, answers: 2 })]), marketId: "8" } },
    "/v1/markets/8/forecast-windows": { body: { items: [forecastWindowView(3, { id: window8 })], nextCursor: null } },
    "/v1/markets/8/forecasts": forecastsByWindow({
      [window8]: forecastsBody([
        forecastView({ n: 11, windowId: window8, probabilityBps: 4200 }),
        forecastView({ n: 12, windowId: window8, probabilityBps: 3800, forecaster: FORECASTERS[1] }),
      ]),
    }),
    [`/v1/content/${noteHash(11)}`]: { body: agentNote({ summary: "Market eight, first.", marketId: 8 }) },
    [`/v1/content/${noteHash(12)}`]: { body: agentNote({ summary: "Market eight, second.", marketId: 8, forecaster: FORECASTERS[1] }) },
  });
  await page.goto(live("7"));
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveCount(2);
  await page.evaluate(() => window.history.pushState(null, "", `${window.location.pathname}?id=8`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Market 8");
  const eight = ["Market eight, first.", "Market eight, second."];
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText(eight);
  // Market 7's held note answers now; wait for that response, then for the page to have drawn after it.
  const late = page.waitForResponse((r) => r.url().endsWith(`/v1/content/${noteHash(1)}`));
  release();
  await (await late).finished();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText(eight);
  await expect(answers(page)).toHaveCount(2);
  await expect(answers(page).nth(0)).toContainText("42.0% YES");
  await expect(answers(page).nth(1)).toContainText("38.0% YES");
  await expect(page.locator("main")).not.toContainText(SUMMARIES[0]);
});

// Item 1: an agent's text cannot make its answer as tall as it likes.
for (const size of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
  test(`at ${size.width} px a reasoning of line breaks scrolls inside its box, and normal ones are not cut`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize(size);
    await stubApi(page, liveRoutes());
    await page.goto(live("7"));
    const texts = reasoning(page).getByTestId("reasoning-text");
    await expect(texts).toHaveText([...SUMMARIES.slice(0, 3)]);
    const cut = await texts.evaluateAll((els) => els.map((el) => el.scrollHeight - el.clientHeight));
    expect(cut).toEqual([0, 0, 0]);

    const summary = `a${"\n".repeat(1998)}b`;
    await page.unrouteAll();
    await stubApi(page, { ...withAnswers([forecastView({ n: 1 })]), [`/v1/content/${noteHash(1)}`]: { body: agentNote({ summary }) } });
    await page.reload();
    await expect(texts).toHaveCount(1);
    expect((await answers(page).first().boundingBox())!.height).toBeLessThan(800);
    const box = reasoning(page).getByRole("group", { name: "Reasoning from 0xa729…ab24" });
    expect(await box.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(10_000);
    // The keyboard reaches the box, shows where it is and scrolls it.
    await expect(box).toHaveAttribute("tabindex", "0");
    await box.focus();
    await expect(box).toBeFocused();
    await expect(box).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("End");
    await expect.poll(() => box.evaluate((el) => el.scrollTop)).toBeGreaterThan(10_000);
  });
}

test.describe("without scripting", () => {
  test.use({ javaScriptEnabled: false });
  test("the pre-built page shows its heading and says the data needs scripting", async ({ page }) => {
    await page.goto(live("7"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Testnet market");
    await expect(page.getByText("needs JavaScript")).toBeVisible();
  });
});
