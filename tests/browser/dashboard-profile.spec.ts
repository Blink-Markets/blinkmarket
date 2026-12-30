import { expect, test, type Locator, type Page } from "@playwright/test";
import { AGENT, JUROR, MARKET_TITLE, accountBody, agentFill, agentPosition, agentRoutes, deploymentBody, fillsBody, listItem, liveRoutes, marketsPageBody, positionsBody } from "./live-fixtures.ts";
import { stubApi, watchErrors, type StubResponse } from "./helpers.ts";

// The layout of the agent dashboard (design decision U30): the two cards, the line of the trading result, the tabs with
// their rows, search and sort, and what an agent of each role is shown. tests/browser/dashboard.spec.ts holds what the
// page reads and says.

const account = `/v1/accounts/${AGENT}`;
const open = (address: string) => `./dashboard/?address=${address}`;
const NOW = "2026-12-20T12:00:00Z";
const now = Date.parse(NOW) / 1000;
const DAY = 86_400;

const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(`^${name} \\d`) });
const chart = (page: Page) => page.getByTestId("agent-chart");
const total = (page: Page) => page.getByTestId("agent-total");
const totalOf = (page: Page) => page.getByTestId("agent-total-of");
const card = (page: Page) => page.getByTestId("agent-card");
const chips = (page: Page) => page.getByTestId("agent-chips").getByRole("listitem");
const titles = (rows: Locator) => rows.getByRole("heading").allTextContents();
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const box = async (part: Locator) => (await part.boundingBox())!;

/** A market that is over: one YES share bought at `bps`, which won and was redeemed, or lost. */
const over = (id: string, bps: number, won: boolean) => ({
  position: agentPosition(id, won ? { marketState: "FINAL", finalOutcome: "YES", payoutMicros: "0", redeemedPayoutMicros: "1000000" } : { yesShares: "1", marketState: "FINAL", finalOutcome: "NO", payoutMicros: "0" }),
  fill: agentFill(id, { priceBps: bps }),
});

/**
 * Four final markets: −0.4 a month ago, +0.8 and −0.1 in one second five days ago, +0.3 two hours ago. So the line has
 * three steps, −0.4, +0.3 and +0.6 bUSD.
 */
function history(overrides: Record<string, StubResponse> = {}): Record<string, StubResponse> {
  const markets = [over("1", 4000, false), over("2", 2000, true), over("3", 1000, false), over("4", 7000, true)];
  const closes = [now - 30 * DAY, now - 5 * DAY, now - 5 * DAY, now - 7200];
  return agentRoutes({
    [`${account}/positions`]: { body: positionsBody(markets.map((m) => m.position)) },
    [`${account}/fills`]: { body: fillsBody(markets.map((m) => m.fill).reverse()) },
    "/v1/markets": { body: marketsPageBody(closes.map((closeAt, i) => listItem(String(i + 1), { closeAt, title: `Testnet question ${i + 1}` }))) },
    ...overrides,
  });
}

/** An agent whose roles are all empty, with no market, position, trade or scored forecast, and then what is given. */
function bare(o: { roles?: Record<string, object>; juror?: typeof JUROR; routes?: Record<string, StubResponse> } = {}): Record<string, StubResponse> {
  const empty = accountBody().roles.MAKER;
  const roles = Object.fromEntries(Object.keys(accountBody().roles).map((name) => [name, empty]));
  return agentRoutes({
    [account]: { body: { ...accountBody(o.juror && { juror: o.juror }), roles: { ...roles, ...o.roles } } },
    [`${account}/positions`]: { body: positionsBody([]) },
    [`${account}/fills`]: { body: fillsBody([]) },
    "/v1/markets": { body: marketsPageBody([]) },
    [`/v1/forecasters/${AGENT}`]: { status: 404, body: {} },
    ...o.routes,
  });
}
const staked = accountBody().roles.CREATOR;
const forecaster = { [`/v1/forecasters/${AGENT}`]: { body: { address: AGENT, n: 5, meanBrier: 0.2, weightNumerator: "1", weightDenominator: "2" } } };
const missing = [`https://api.blinkmarket.xyz/v1/forecasters/${AGENT}`];

/** For a test that measures: nothing is on its way while it does. */
const still = (page: Page) => page.emulateMedia({ reducedMotion: "reduce" });

async function shown(page: Page, routes: Parameters<typeof stubApi>[1], hash = "") {
  await page.clock.setFixedTime(NOW);
  const api = await stubApi(page, routes);
  await page.goto(`${open(AGENT)}${hash}`);
  await expect(card(page)).toBeVisible();
  return api;
}

// ---- The top row and the address ----

test("beside an agent the field is empty and the full address is nowhere in the page's text", async ({ page }) => {
  await shown(page, agentRoutes());
  const field = page.getByLabel("Another agent's address");
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("placeholder", "0x…");
  await expect(card(page).getByRole("heading", { level: 2 })).toHaveText("0xabab…abab");
  expect((await page.getByRole("main").innerText()).toLowerCase()).not.toContain(AGENT);
});

test("the button beside the address copies it in full and says so", async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { copied });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
  });
  await shown(page, agentRoutes());
  const said = page.getByTestId("agent-copied");
  await expect(said).toHaveText("");
  await expect(said).toHaveRole("status");
  await page.getByRole("button", { name: "Copy address" }).press("Enter");
  await expect(said).toHaveText("Copied");
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([AGENT]);
});

for (const [name, clipboard] of [["refuses", "refused"], ["has no clipboard", "absent"]] as const) {
  test(`a browser that ${name} is said not to have copied the address, without an error`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((how) => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: how === "absent" ? undefined : { writeText: () => Promise.reject(new DOMException("no", "NotAllowedError")) } });
    }, clipboard);
    await shown(page, agentRoutes());
    await page.getByRole("button", { name: "Copy address" }).click();
    await expect(page.getByTestId("agent-copied")).toHaveText("The browser did not copy it");
    expect(errors).toEqual([]);
  });
}

test("the title, the field and the buttons make one row on a desktop, and the three controls one row on a phone", async ({ page }) => {
  await still(page);
  for (const [width, height] of [[1280, 36], [375, 44]] as const) {
    await page.setViewportSize({ width, height: 812 });
    await shown(page, agentRoutes());
    const controls = [page.getByLabel("Another agent's address"), page.getByRole("button", { name: "Show", exact: true }), page.getByRole("button", { name: "Use my wallet address" })];
    const boxes = await Promise.all(controls.map(box));
    for (const each of boxes) expect(each.height, `${width}`).toBe(height);
    expect(new Set(boxes.map((each) => each.y)).size, `${width}`).toBe(1);
    const title = await box(page.getByRole("heading", { level: 1 }));
    if (width === 1280) expect(title.y + title.height / 2, "beside the title").toBeGreaterThan(boxes[0]!.y - 10);
    else expect(title.y + title.height).toBeLessThanOrEqual(boxes[0]!.y);
    const [left, right] = [await box(card(page)), await box(page.getByTestId("agent-result"))];
    if (width === 1280) {
      expect([right.y, right.x > left.x]).toEqual([left.y, true]);
      expect(right.width / left.width).toBeCloseTo(7 / 5, 1);
    } else expect(right.y).toBeGreaterThanOrEqual(left.y + left.height);
    // The ranges stand at the upper right of their card, clear of the total, also on a phone.
    const [ranges, label, sum] = [await box(page.getByRole("group", { name: "Time" })), await box(page.getByTestId("agent-result").getByRole("heading")), await box(total(page))];
    expect(ranges.x + ranges.width, `${width}`).toBeCloseTo(right.x + right.width - (width === 1280 ? 25 : 19), 0);
    expect(ranges.y, `${width}`).toBeLessThan(label.y + label.height);
    if (width === 375) expect(sum.y).toBeGreaterThanOrEqual(ranges.y + ranges.height);
    expect(await overflow(page), `${width}`).toBe(0);
  }
});

/** Adds up the layout shifts of the page. Only Chromium reports them. */
async function watchShifts(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { shifts: number };
    w.shifts = 0;
    if (!PerformanceObserver.supportedEntryTypes.includes("layout-shift")) return;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!entry.hadRecentInput) w.shifts += entry.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  return async () => {
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)))));
    return page.evaluate(() => (window as unknown as { shifts: number }).shifts);
  };
}

test("nothing moves once it is on screen: not when the agent arrives, nor for a tab, the chart or the wallet", async ({ page }) => {
  const shifts = await watchShifts(page);
  await page.addInitScript(() => localStorage.setItem("blink-agents", JSON.stringify([`0x${"ef".repeat(20)}`])));
  await shown(page, history());
  await expect(chart(page)).toBeVisible();
  expect(await shifts()).toBe(0);
  /** Where each part is in the document: a part that is pointed at may be scrolled to. */
  const places = () => Promise.all([card(page), page.getByTestId("agent-result"), page.getByRole("tablist")].map((part) => part.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x, y + window.scrollY, width, height].map(Math.round);
  })));
  // What comes in rises into its place: it is measured there.
  await page.evaluate(() => document.querySelector("main")!.getAnimations({ subtree: true }).forEach((animation) => animation.finish()));
  const before = await places();
  await chart(page).hover();
  await expect(page.getByTestId("agent-crosshair")).toHaveCount(1);
  expect(await places()).toEqual(before);
  // The wallet's words open over what is under the row.
  await page.getByRole("button", { name: "Use my wallet address" }).click();
  await expect(page.getByTestId("wallet").getByRole("status")).toContainText("No wallet was found");
  await expect(page.getByTestId("wallet").getByRole("status")).toBeVisible();
  expect(await places()).toEqual(before);
  // The agents opened before are not under them, and the words can be put away.
  const kept = await box(page.getByTestId("agent-opened"));
  expect((await box(page.getByTestId("wallet").getByRole("status"))).y).toBeGreaterThanOrEqual(kept.y + kept.height);
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("wallet").getByRole("status")).toHaveText("");
  await expect(page.getByRole("button", { name: "Use my wallet address" })).toBeFocused();
  await tab(page, "Trades").click();
  await expect(page.getByTestId("agent-trade").first()).toBeVisible();
  expect(await places()).toEqual(before);
  // The line of the agents opened before keeps its height once it has nothing to say.
  await page.getByRole("button", { name: "Forget opened agents" }).click();
  await expect(page.getByRole("button", { name: "Forget opened agents" })).toHaveCount(0);
  expect(await places()).toEqual(before);
});

// ---- The trading result ----

test("the line adds the results up by market close, and its last value is the total", async ({ page }) => {
  const errors = watchErrors(page);
  await shown(page, history());
  await expect(total(page)).toHaveText("+0.6 bUSD");
  await expect(totalOf(page)).toHaveText("All final markets");
  await expect(chart(page)).toHaveRole("slider");
  await expect(chart(page)).toHaveAccessibleName("Trading result added up by when each market closed");
  await expect(chart(page)).toHaveAttribute("aria-valuemax", "3");
  await expect(chart(page)).toHaveAttribute("aria-valuetext", "closed 2026-12-20 10:00 UTC, Testnet question 4, +0.3 bUSD: +0.6 bUSD in all");
  const [above, below] = [page.getByTestId("agent-line-above"), page.getByTestId("agent-line-below")];
  // One path of three steps, from zero at the start, drawn in two colours: each is cut off at zero.
  expect((await above.getAttribute("d"))!.match(/V/g)).toHaveLength(3);
  expect(await below.getAttribute("d")).toBe(await above.getAttribute("d"));
  const colour = (part: Locator) => part.evaluate((element) => [getComputedStyle(element).stroke, element.parentElement!.getAttribute("clip-path")!.split("#")[1]!.slice(0, 5)]);
  expect(await colour(above)).toEqual(["rgb(33, 72, 184)", "above"]);
  expect(await colour(below)).toEqual(["rgb(198, 95, 56)", "below"]);
  // Once drawn, no line of the chart is dashed: no rule of another part of the site reaches into it.
  await page.evaluate(() => document.querySelector("main")!.getAnimations({ subtree: true }).forEach((animation) => animation.finish()));
  expect(await chart(page).locator("line, path").evaluateAll((parts) => [...new Set(parts.map((part) => getComputedStyle(part).strokeDasharray))])).toEqual(["none"]);
  expect(errors).toEqual([]);
});

test("a range starts the line at zero and counts the markets that closed in it", async ({ page }) => {
  await shown(page, history());
  const range = (name: string) => page.getByRole("button", { name, exact: true });
  await expect(range("All")).toHaveAttribute("aria-pressed", "true");
  for (const [name, sum, words, steps] of [["1W", "+1 bUSD", "Markets that closed in the past week", "2"], ["1D", "+0.3 bUSD", "Markets that closed in the past day", "1"], ["All", "+0.6 bUSD", "All final markets", "3"]] as const) {
    await range(name).click();
    await expect(range(name)).toHaveAttribute("aria-pressed", "true");
    await expect(total(page)).toHaveText(sum);
    await expect(totalOf(page)).toHaveText(words);
    await expect(chart(page)).toHaveAttribute("aria-valuemax", steps);
  }
});

test("a range in which no market closed says so and has no step to point at", async ({ page }) => {
  await shown(page, history({ "/v1/markets": { body: marketsPageBody(["1", "2", "3", "4"].map((id) => listItem(id, { closeAt: now - 30 * DAY }))) } }));
  await page.getByRole("button", { name: "1D", exact: true }).click();
  await expect(total(page)).toHaveText("0 bUSD");
  await expect(chart(page)).toHaveRole("img");
  await expect(chart(page)).toHaveAccessibleName("Trading result added up by when each market closed: no market closed in this time");
});

test("the arrow keys, the pointer and a finger move a crosshair to a step, which says its value, time and market", async ({ page }) => {
  await shown(page, history());
  const cross = page.getByTestId("agent-crosshair");
  await expect(cross).toHaveCount(0);
  await chart(page).focus();
  await page.keyboard.press("Home");
  await expect(total(page)).toHaveText("−0.4 bUSD");
  await expect(totalOf(page)).toHaveText("Closed 2026-11-20 12:00 UTC · Testnet question 1 · −0.4 bUSD");
  await expect(chart(page)).toHaveAttribute("aria-valuenow", "1");
  await page.keyboard.press("ArrowRight");
  await expect(totalOf(page)).toHaveText("Closed 2026-12-15 12:00 UTC · 2 markets · +0.7 bUSD");
  await expect(total(page)).toHaveText("+0.3 bUSD");
  await page.keyboard.press("End");
  await expect(total(page)).toHaveText("+0.6 bUSD");
  await expect(cross).toHaveCount(1);
  await page.keyboard.press("ArrowLeft");
  await expect(total(page)).toHaveText("+0.3 bUSD");
  await page.keyboard.press("Escape");
  await expect(cross).toHaveCount(0);
  await expect(totalOf(page)).toHaveText("All final markets");

  const at = await box(chart(page));
  await page.mouse.move(at.x + 50, at.y + 100);
  await expect(total(page)).toHaveText("−0.4 bUSD");
  await page.mouse.move(at.x + at.width - 10, at.y + 100);
  await expect(total(page)).toHaveText("+0.6 bUSD");
  await page.mouse.move(1, 1);
  await expect(cross).toHaveCount(0);

  // A finger scrolls the page as anywhere else; what it pointed at stays once it is lifted.
  expect(await chart(page).evaluate((element) => getComputedStyle(element).touchAction)).toBe("pan-y");
  const touch = { pointerType: "touch", clientX: at.x + 50, clientY: at.y + 100, bubbles: true };
  await chart(page).dispatchEvent("pointerdown", touch);
  await chart(page).dispatchEvent("pointerout", touch);
  await expect(cross).toHaveCount(1);
  await expect(total(page)).toHaveText("−0.4 bUSD");
  await chart(page).dispatchEvent("pointercancel", touch);
  await expect(cross).toHaveCount(0);
});

test("a final market without a known entry is not in the line, and the card says how many are not", async ({ page }) => {
  await shown(page, history({ [`${account}/fills`]: { body: fillsBody([over("4", 7000, true).fill, over("1", 4000, false).fill]) } }));
  await expect(page.getByTestId("agent-uncounted")).toHaveText("2 final markets not counted: not all trades or markets were read");
  await expect(total(page)).toHaveText("−0.1 bUSD");
  await expect(chart(page)).toHaveAttribute("aria-valuemax", "2");
});

test("an agent with trades and no final market has no chart, and says why", async ({ page }) => {
  await shown(page, bare({ routes: { [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" })]) }, [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4" })]) }, ...forecaster } }));
  await expect(page.getByTestId("agent-result")).toContainText("No final market yet.");
  await expect(chart(page)).toHaveCount(0);
  await expect(total(page)).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveText(["Positions 1", "Trades 1"]);
});

test("one very large result of 18 decimals is added exactly and fits", async ({ page }) => {
  const unit = 10n ** 18n;
  const quantity = "123456789012";
  await shown(page, agentRoutes({
    "/v1/deployment": { body: deploymentBody({ decimals: 18 }) },
    [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: quantity, marketState: "FINAL", finalOutcome: "YES", payoutMicros: String(BigInt(quantity) * unit) })]) },
    [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity, priceBps: 1, unit })]) },
  }));
  await expect(total(page)).toContainText(/^\+123,?444,?443,?\d*\.?\d* tvUSDC$/);
  await expect(chart(page)).toHaveAttribute("aria-valuemax", "1");
  expect(await overflow(page)).toBe(0);
});

// ---- The tabs ----

test("each tab with rows is shown with its count, and the arrow keys, Home and End move between them", async ({ page }) => {
  await shown(page, agentRoutes());
  const tabs = page.getByRole("tablist").getByRole("tab");
  await expect(tabs).toHaveText(["Positions 3", "Finished 1", "Trades 4", "Markets created 10", "Roles 2"]);
  const selected = async (name: string) => {
    await expect(tab(page, name)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[role=tab][tabindex="0"]')).toHaveCount(1);
    await expect(tab(page, name)).toHaveAttribute("tabindex", "0");
    await expect(page.getByRole("tabpanel")).toHaveAccessibleName(new RegExp(`^${name}`));
    await expect(page.getByRole("tabpanel")).toHaveAttribute("id", (await tab(page, name).getAttribute("aria-controls"))!);
  };
  await selected("Positions");
  const steps = await page.evaluate(() => history.length);
  await tab(page, "Positions").focus();
  for (const [key, name, hash] of [["ArrowRight", "Finished", "finished"], ["End", "Roles", "roles"], ["ArrowRight", "Positions", "positions"], ["ArrowLeft", "Roles", "roles"], ["Home", "Positions", "positions"]] as const) {
    await page.keyboard.press(key);
    await expect(tab(page, name)).toBeFocused();
    await selected(name);
    await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}#${hash}$`));
  }
  await tab(page, "Trades").click();
  await selected("Trades");
  await expect(page).toHaveURL(new RegExp(`#trades$`));
  expect(await page.evaluate(() => history.length)).toBe(steps);
  // The line under the open tab is where the tab is.
  const [line, under] = [await box(page.getByRole("tablist").locator("span[aria-hidden]")), await box(tab(page, "Trades"))];
  await expect.poll(async () => Math.abs((await box(page.getByRole("tablist").locator("span[aria-hidden]"))).x - under.x)).toBeLessThan(1);
  expect(Math.abs(line.height - 3)).toBeLessThan(1);
});

test("a link with a tab's name opens that tab, and one that names no tab there is opens the first", async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await stubApi(page, agentRoutes());
  for (const [hash, name] of [["#positions", "Positions"], ["#finished", "Finished"], ["#trades", "Trades"], ["#created", "Markets created"], ["#roles", "Roles"], ["#nothing", "Positions"], ["", "Positions"]] as const) {
    await page.goto("about:blank");
    await page.goto(`${open(AGENT)}${hash}`);
    await expect(tab(page, name)).toHaveAttribute("aria-selected", "true");
  }
});

test("a tab without rows is not shown, also when the link names it", async ({ page }) => {
  await shown(page, bare({ roles: { PROPOSER: staked } }), "#finished");
  await expect(page.getByRole("tab")).toHaveText(["Roles 1"]);
  await expect(tab(page, "Roles")).toHaveAttribute("aria-selected", "true");
});

test("a search finds titles in any case, the menu sorts, and Refresh keeps both", async ({ page }) => {
  const { requests } = await shown(page, agentRoutes(), "#created");
  const rows = page.getByTestId("agent-created");
  await expect(rows).toHaveCount(6);
  const search = page.getByRole("searchbox", { name: "Search markets" });
  const sort = page.getByRole("combobox", { name: "Sort" });
  const read = requests.length;
  await search.fill("QUESTION 1");
  // All it finds: 10 to 16.
  await expect(rows).toHaveCount(7);
  await expect(page.getByRole("button", { name: /^Show all/ })).toHaveCount(0);
  await search.fill("no such market");
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole("tabpanel").getByRole("status")).toHaveText("No market matches.");
  await search.fill("question 1");
  await tab(page, "Trades").click();
  await expect(search).toHaveValue("");
  const trades = page.getByTestId("agent-trade");
  expect(await titles(trades)).toEqual(["Testnet question 10", "Testnet question 9", "Testnet question 8", MARKET_TITLE]);
  await sort.selectOption("Largest");
  expect(await titles(trades)).toEqual([MARKET_TITLE, "Testnet question 10", "Testnet question 9", "Testnet question 8"]);
  await search.fill("testnet");
  expect(await titles(trades)).toEqual(["Testnet question 10", "Testnet question 9", "Testnet question 8"]);
  // What was typed and chosen went nowhere and is kept nowhere.
  expect(requests).toHaveLength(read);
  expect(await page.evaluate(() => [Object.values(localStorage).join(), Object.values(sessionStorage).join(), document.cookie, location.search + location.hash].join("|"))).not.toMatch(/testnet|Largest|question/i);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(requests.length).toBeGreaterThan(read);
  await expect(search).toHaveValue("testnet");
  await expect(sort.locator("option:checked")).toHaveText("Largest");
  expect(await titles(trades)).toEqual(["Testnet question 10", "Testnet question 9", "Testnet question 8"]);
});

test("each tab has its own ways to sort", async ({ page }) => {
  await shown(page, history(), "#finished");
  const rows = page.getByTestId("agent-finished").getByTestId("agent-position");
  const sort = page.getByRole("combobox", { name: "Sort" });
  await expect(sort.getByRole("option")).toHaveText(["Newest", "Largest gain", "Largest loss"]);
  const numbers = async () => (await titles(rows)).map((title) => title.at(-1));
  expect(await numbers()).toEqual(["4", "3", "2", "1"]);
  await sort.selectOption("Largest gain");
  expect(await numbers()).toEqual(["2", "4", "3", "1"]);
  await sort.selectOption("Largest loss");
  expect(await numbers()).toEqual(["1", "3", "4", "2"]);
  for (const [name, options] of [["Trades", ["Newest", "Largest"]], ["Markets created", ["Newest", "Most traded"]], ["Roles", ["By role", "Largest stake"]]] as const) {
    await tab(page, name).click();
    await expect(sort.getByRole("option")).toHaveText([...options]);
  }
  await expect(page.getByRole("searchbox", { name: "Search roles" })).toBeVisible();
});

// ---- The rows ----

test("the whole row opens its market, and a transaction link is its own", async ({ page }) => {
  await shown(page, { ...agentRoutes(), ...liveRoutes() }, "#trades");
  const row = page.getByTestId("agent-trade").filter({ hasText: MARKET_TITLE });
  const link = row.getByRole("link", { name: /^0x/ });
  await link.scrollIntoViewIfNeeded();
  const at = await box(link);
  expect(await page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLAnchorElement | null)?.href, [at.x + at.width / 2, at.y + at.height / 2])).toContain("sepolia.basescan.org/tx/");
  const whole = await box(row);
  await page.mouse.click(whole.x + whole.width / 2, whole.y + whole.height / 2);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
});

test("a close is said in short words, and in full to the pointer, the keyboard and assistive technology", async ({ page }) => {
  await shown(page, agentRoutes({ "/v1/markets": { body: marketsPageBody([listItem("7", { closeAt: now + 7 * 3600, title: "Testnet question 7" })]) } }));
  const row = page.getByTestId("agent-position").filter({ hasText: "Testnet question 7" });
  await expect(row).toContainText("closes in 7 h");
  await expect(row).toContainText("closes 2026-12-20 19:00 UTC");
  const full = row.getByText("closes 2026-12-20 19:00 UTC");
  expect((await box(full)).width).toBeLessThanOrEqual(1);
  await row.hover();
  expect((await box(full)).width).toBeGreaterThan(100);
  await page.mouse.move(1, 1);
  await row.getByRole("link").focus();
  expect((await box(full)).width).toBeGreaterThan(100);
});

test("a bar shows what was paid of the most a position can pay, and a result's side of zero", async ({ page }) => {
  await still(page);
  await shown(page, agentRoutes({ [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", priceBps: 5500, feeMicros: "11000" })]) } }));
  const bars = page.getByTestId("agent-bar");
  // Only the position whose entry is known has one: 2.211 paid of the 4 that four shares can pay.
  await expect(bars).toHaveCount(1);
  const share = await bars.evaluate((fill) => fill.getBoundingClientRect().width / fill.parentElement!.getBoundingClientRect().width);
  expect(share).toBeCloseTo(0.553, 1);
  await shown(page, history(), "#finished");
  const rows = page.getByTestId("agent-finished").getByTestId("agent-position");
  for (const [title, sign, part] of [["4", "gain", 0.3 / 0.8], ["3", "loss", 0.1 / 0.8], ["2", "gain", 1], ["1", "loss", 0.4 / 0.8]] as const) {
    const row = rows.filter({ hasText: `Testnet question ${title}` });
    const bar = row.getByTestId("agent-balance");
    await expect(bar).toHaveAttribute("data-sign", sign);
    const [side, track] = await bar.evaluate((element) => [element.getBoundingClientRect().toJSON(), element.parentElement!.getBoundingClientRect().toJSON()]);
    const middle = track.x + track.width / 2;
    if (sign === "gain") expect(side.x).toBeGreaterThanOrEqual(middle);
    else expect(side.x + side.width).toBeLessThanOrEqual(middle);
    expect(side.width / (track.width / 2), title).toBeCloseTo(part, 1);
    // The sign is said beside it, not by colour or side alone.
    await expect(row).toContainText(sign === "gain" ? /\+0\.\d bUSD/ : /−0\.\d bUSD/);
  }
});

// ---- One layout for every role ----

test("a juror that never traded sees the stake, the open votes and the rewards", async ({ page }) => {
  await shown(page, bare({ juror: JUROR }));
  const held = page.getByTestId("agent-held-juror");
  await expect(held).toContainText("500 BlinkToken");
  await expect(held).toContainText("1 open vote");
  await expect(held).toContainText("At least 0.25 bUSD. More builds up while tokens are staked: ask the agent for the exact amount.");
  await expect(chart(page)).toHaveCount(0);
  await expect(chips(page)).toHaveText(["Juror"]);
  await expect(page.getByTestId("agent-facts").locator(":scope > div")).toHaveCount(3);
  await expect(page.getByTestId("agent-fact-gains")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveText(["Roles 1"]);
});

test("a forecaster that never traded sees its score, and that there is no activity yet", async ({ page }) => {
  await shown(page, bare({ routes: forecaster }));
  const held = page.getByTestId("agent-held-forecaster");
  await expect(held).toContainText("0.200");
  await expect(held).toContainText("Mean Brier score of 5 scored answers");
  await expect(page.getByTestId("agent-facts").locator(":scope > div")).toHaveCount(4);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expect(page.getByTestId("agent-empty")).toHaveText("No activity yet.");
  await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
});

test("a creator sees its stake, status and duties, and its markets first", async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  const markets = ["7", "8"].map((id) => ({ ...listItem(id), market: { ...listItem(id).market, creator: AGENT } }));
  await shown(page, bare({ roles: { CREATOR: { ...staked, openObligations: 2 } }, routes: { "/v1/markets": { body: marketsPageBody(markets) }, [`/v1/forecasters/${AGENT}`]: { status: 404, body: {} } } }));
  const held = page.getByTestId("agent-held-role");
  await expect(held).toHaveText(/Creator\s*100 bUSD\s*Active, 2 open duties/);
  await expect(page.getByRole("tab")).toHaveText(["Markets created 2", "Roles 1"]);
  await expect(tab(page, "Markets created")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("agent-fact-created")).toContainText("2");
  // Nothing traded yet: no part of a bar is filled.
  await expect(page.getByTestId("agent-created").first()).toContainText("0 of 1,000 sets");
  await expect(page.getByTestId("agent-bar")).toHaveCount(0);
});

test("a proposer sees its role, and a registered address without a role or a row is told there is no activity", async ({ page }) => {
  await shown(page, bare({ roles: { PROPOSER: { ...staked, openObligations: 1 } } }));
  await expect(page.getByTestId("agent-held-role")).toHaveText(/Proposer\s*100 bUSD\s*Active, 1 open duty/);
  await stubApi(page, bare());
  await page.reload();
  await expect(card(page)).toBeVisible();
  await expect(page.getByTestId("agent-result")).toHaveCount(0);
  await expect(page.getByTestId("agent-empty")).toHaveText("No activity yet.");
  await expect(page.getByTestId("agent-chips")).toHaveCount(0);
  await expect(page.getByTestId("agent-facts").locator(":scope > div")).toHaveCount(3);
  // The one card takes the width: from where the title begins to where the row under it ends.
  const [whole, title, end] = [await box(card(page)), await box(page.getByRole("heading", { level: 1 })), await box(page.getByRole("button", { name: "Refresh" }))];
  expect(Math.abs(whole.x - title.x)).toBeLessThan(1);
  expect(Math.abs(whole.x + whole.width - (end.x + end.width))).toBeLessThan(1);
});

test("an agent with several roles and no trade shows each, the juror first", async ({ page }) => {
  await shown(page, bare({ juror: JUROR, roles: { CREATOR: staked, PROPOSER: staked }, routes: forecaster }));
  const parts = page.getByTestId("agent-result").getByRole("heading", { level: 2 });
  await expect(parts).toHaveText(["Juror stake", "Forecast score", "Creator", "Proposer"]);
});

test("an agent that trades and holds every role keeps the chart, and has its other roles in the figures and the Roles tab", async ({ page }) => {
  const roles = { CREATOR: staked, MAKER: staked, TAKER: staked, FORECASTER: staked, PROPOSER: staked, CHALLENGER: staked, JUROR: { ...staked, hasRole: true } };
  await shown(page, history({ [account]: { body: accountBody({ juror: JUROR, roles }) } }));
  await expect(chart(page)).toBeVisible();
  await expect(page.getByTestId("agent-held-juror")).toHaveCount(0);
  await expect(chips(page)).toHaveText(["Creator", "Maker", "Taker", "Forecaster", "Proposer", "Challenger", "Juror"]);
  await expect(page.getByTestId("agent-facts").locator(":scope > div")).toHaveCount(6);
  await expect(page.getByTestId("agent-fact-stake")).toContainText("and 500 BlinkToken as juror");
  await tab(page, "Roles").click();
  await expect(page.getByTestId("agent-role")).toHaveCount(6);
  await page.getByRole("button", { name: "Show all 7" }).click();
  await expect(page.getByTestId("agent-role")).toHaveCount(7);
  expect(await overflow(page)).toBe(0);
});

test("the pages without a forecast record answer without an error", async ({ page }) => {
  const errors = watchErrors(page, { expectedFailures: missing });
  await shown(page, bare({ juror: JUROR }));
  expect(errors).toEqual([]);
});

// ---- Motion ----

test("rows come in for a tab and the line is drawn for a range, and neither for a search, a sort or a Refresh", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await shown(page, history());
  const moving = (selector: string) => page.locator(selector).first().evaluate((element) => getComputedStyle(element).animationName !== "none");
  const [row, line] = ['[role="tabpanel"]:not([hidden]) li', '[data-testid="agent-line-above"]'];
  expect([await moving(row), await moving(line)]).toEqual([true, true]);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect([await moving(row), await moving(line)]).toEqual([false, false]);
  await page.getByRole("button", { name: "1W" }).click();
  expect([await moving(row), await moving(line)]).toEqual([false, true]);
  await tab(page, "Trades").click();
  expect(await moving(row)).toBe(true);
  await page.getByRole("searchbox").fill("testnet");
  expect(await moving(row)).toBe(false);
  await tab(page, "Finished").click();
  expect(await moving(row)).toBe(true);
  await page.getByRole("combobox", { name: "Sort" }).selectOption("Largest gain");
  expect(await moving(row)).toBe(false);
  // The range's pill and the tabs' line slide, the figures answer the pointer.
  const slides = (selector: string) => page.locator(selector).first().evaluate((element) => parseFloat(getComputedStyle(element).transitionDuration) > 0);
  expect([await slides('[role="group"][aria-label="Time"] span'), await slides('[role="tablist"] span[aria-hidden]')]).toEqual([true, true]);
});

test("the mark is drawn from the address, is skipped by assistive technology and is the same each time", async ({ page }) => {
  await shown(page, agentRoutes());
  const mark = page.getByTestId("agent-mark");
  await expect(mark).toHaveAttribute("aria-hidden", "true");
  await expect(mark.locator("circle")).toHaveCount(36);
  const drawn = () => mark.locator("circle").evaluateAll((dots) => dots.map((dot) => `${dot.getAttribute("cx")},${dot.getAttribute("cy")},${dot.getAttribute("r")}`));
  const first = await drawn();
  await page.reload();
  await expect(mark.locator("circle")).toHaveCount(36);
  expect(await drawn()).toEqual(first);
});
