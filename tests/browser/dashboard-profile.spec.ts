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
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const box = async (part: Locator) => (await part.boundingBox())!;

/** A market that is over: one YES share bought at `bps`, which won and was redeemed, or lost. */
const over = (id: string, bps: number, won: boolean) => ({
  position: agentPosition(id, won ? { marketState: "FINAL", finalOutcome: "YES", payoutMicros: "0", redeemedPayoutMicros: "1000000" } : { yesShares: "1", marketState: "FINAL", finalOutcome: "NO", payoutMicros: "0" }),
  fill: agentFill(id, { priceBps: bps }),
});

/** One YES share of a final market, as `over`, and when the market closed. */
type Closed = readonly [id: string, bps: number, won: boolean, closeAt: number];
const FOUR: readonly Closed[] = [["1", 4000, false, now - 30 * DAY], ["2", 2000, true, now - 5 * DAY], ["3", 1000, false, now - 5 * DAY], ["4", 7000, true, now - 7200]];

/**
 * Final markets, by default four: −0.4 a month ago, +0.8 and −0.1 in one second five days ago, +0.3 two hours ago. So the
 * line has three steps, −0.4, +0.3 and +0.6 bUSD.
 */
function history(overrides: Record<string, StubResponse> = {}, closed: readonly Closed[] = FOUR): Record<string, StubResponse> {
  const markets = closed.map(([id, bps, won]) => over(id, bps, won));
  return agentRoutes({
    [`${account}/positions`]: { body: positionsBody(markets.map((m) => m.position)) },
    [`${account}/fills`]: { body: fillsBody(markets.map((m) => m.fill).reverse()) },
    "/v1/markets": { body: marketsPageBody(closed.map(([id, , , closeAt]) => listItem(id, { closeAt, title: `Testnet question ${id}` }))) },
    ...overrides,
  });
}

/**
 * More than six rows in every tab: eight finished markets (results −0.4, +0.8, −0.1, +0.3, −0.5, +0.6, −0.2 and +0.1 bUSD,
 * closed a day apart, the last one newest), seven open ones of one share each, their trades, all fifteen markets created
 * by the agent, and every role.
 */
function crowd(overrides: Record<string, StubResponse> = {}): Record<string, StubResponse> {
  const done = [[4000, false], [2000, true], [1000, false], [7000, true], [5000, false], [4000, true], [2000, false], [9000, true]].map(([bps, won], i) => over(String(i + 1), bps as number, won as boolean));
  const live = Array.from({ length: 7 }, (_, i) => String(i + 11)).map((id, i) => ({ position: agentPosition(id, { yesShares: "1" }), fill: agentFill(id, { priceBps: 9700 - 100 * i }) }));
  const all = [...done, ...live];
  const markets = all.map(({ position }) => {
    const id = Number(position.marketId);
    const item = listItem(String(id), { title: `Testnet question ${id}`, closeAt: id > 8 ? now + id * DAY : now - (9 - id) * DAY });
    return { ...item, market: { ...item.market, creator: AGENT } };
  });
  const roles = Object.fromEntries(Object.keys(accountBody().roles).map((name) => [name, staked]));
  return agentRoutes({
    [account]: { body: accountBody({ juror: JUROR, roles }) },
    [`${account}/positions`]: { body: positionsBody(all.map((m) => m.position)) },
    [`${account}/fills`]: { body: fillsBody(all.map((m) => m.fill).reverse()) },
    "/v1/markets": { body: marketsPageBody(markets) },
    ...overrides,
  });
}
/** What an element shows: its words without those that are only for assistive technology. */
const seen = (part: Locator) => part.evaluate((element) => {
  const copy = element.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".visually-hidden").forEach((hidden) => hidden.remove());
  return copy.textContent!.replace(/\s+/g, " ").trim();
});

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
  // A new document also when only the hash differs from what is open: that alone would keep what was read before.
  await page.goto("about:blank");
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
  await page.clock.install();
  await shown(page, agentRoutes());
  const said = page.getByTestId("agent-copied");
  await expect(said).toHaveText("");
  await expect(said).toHaveRole("status");
  await page.getByRole("button", { name: "Copy address" }).press("Enter");
  await expect(said).toHaveText("Copied");
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([AGENT]);
  // The words go again after six seconds.
  await page.clock.runFor(6_000);
  await expect(said).toHaveText("");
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

test("the times under a line that spans two days carry the date", async ({ page }) => {
  await shown(page, history());
  await page.getByRole("button", { name: "1D", exact: true }).click();
  const times = chart(page).locator("text").filter({ hasText: ":" });
  await expect.poll(() => times.count()).toBeGreaterThan(1);
  for (const words of await times.allTextContents()) expect(words).toMatch(/^(19|20) Dec \d\d:\d\d$/);
});

test("every range picked draws its line again, also when the last drawing has ended", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await shown(page, history());
  const line = page.getByTestId("agent-line-above");
  for (const range of ["1D", "1W"]) {
    // The drawing that came before is over.
    await line.evaluate((path) => Promise.all(path.getAnimations().map((animation) => animation.finished)));
    const running = await page.getByRole("button", { name: range, exact: true }).evaluate(async (button: HTMLElement) => {
      button.click();
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return document.querySelector('[data-testid="agent-line-above"]')!.getAnimations().length;
    });
    expect(running, range).toBe(1);
  }
});

test("a range just picked has its line in the first frame", async ({ page }) => {
  await shown(page, history());
  await expect(page.getByTestId("agent-line-above")).toBeAttached();
  // Looked at once React has drawn the click, before the browser lays anything out: a ResizeObserver cannot have answered.
  const drawn = await page.getByRole("button", { name: "1D", exact: true }).evaluate((button: HTMLElement) => new Promise((resolve) => {
    button.click();
    queueMicrotask(() => resolve([document.querySelector('[data-testid="agent-chart"]')?.getAttribute("aria-valuemax") ?? null, document.querySelector('[data-testid="agent-line-above"]') !== null]));
  }));
  expect(drawn).toEqual(["1", true]);
});

test("the crosshair stays with its close through a Refresh, and goes when the close is no longer in the line", async ({ page }) => {
  let current = history();
  await shown(page, Object.fromEntries(Object.keys(current).map((path) => [path, () => current[path]!])));
  const cross = page.getByTestId("agent-crosshair");
  const chosen = "Closed 2026-12-15 12:00 UTC · 2 markets · +0.7 bUSD";
  await chart(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await expect(totalOf(page)).toHaveText(chosen);
  // Pressed without taking the focus, as a tap does on some phones, so the chart keeps what it pointed at.
  const refresh = async (closed: readonly Closed[], steps: string) => {
    current = history({}, closed);
    await page.getByRole("button", { name: "Refresh" }).dispatchEvent("click");
    await expect(chart(page)).toHaveAttribute("aria-valuemax", steps);
  };
  // A market that closed before the chosen one came with this read.
  await refresh([["5", 9000, true, now - 40 * DAY], ...FOUR], "4");
  await expect(totalOf(page)).toHaveText(chosen);
  await expect(total(page)).toHaveText("+0.4 bUSD");
  await expect(chart(page)).toHaveAttribute("aria-valuenow", "3");
  await refresh([FOUR[0]!, FOUR[3]!], "2");
  await expect(cross).toHaveCount(0);
  await expect(totalOf(page)).toHaveText("All final markets");
  // Once gone it does not come back by itself.
  await refresh(FOUR, "3");
  await expect(cross).toHaveCount(0);
  await expect(totalOf(page)).toHaveText("All final markets");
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
  await expect(chart(page)).toHaveAttribute("aria-valuenow", "2");
  await page.keyboard.press("End");
  await expect(total(page)).toHaveText("+0.6 bUSD");
  await expect(chart(page)).toHaveAttribute("aria-valuenow", "3");
  await expect(cross).toHaveCount(1);
  await page.keyboard.press("ArrowLeft");
  await expect(total(page)).toHaveText("+0.3 bUSD");
  await expect(chart(page)).toHaveAttribute("aria-valuenow", "2");
  // Once the chart is left, the headline is the whole result again.
  await chart(page).blur();
  await expect(cross).toHaveCount(0);
  await expect(totalOf(page)).toHaveText("All final markets");
  await expect(total(page)).toHaveText("+0.6 bUSD");
  await chart(page).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(cross).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(cross).toHaveCount(0);
  await expect(totalOf(page)).toHaveText("All final markets");

  // By hover, which scrolls to the chart: a focus need not have (Firefox leaves a chart that is partly in view).
  const { width } = await box(chart(page));
  await chart(page).hover({ position: { x: 50, y: 100 } });
  await expect(total(page)).toHaveText("−0.4 bUSD");
  await chart(page).hover({ position: { x: width - 10, y: 100 } });
  await expect(total(page)).toHaveText("+0.6 bUSD");
  await page.mouse.move(1, 1);
  await expect(cross).toHaveCount(0);

  // A finger scrolls the page as anywhere else; what it pointed at stays once it is lifted.
  expect(await chart(page).evaluate((element) => getComputedStyle(element).touchAction)).toBe("pan-y");
  const at = await box(chart(page));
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
  await expect(page.getByTestId("agent-uncounted")).toHaveText("2 final markets not counted: not all trades or closes could be read");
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
  // Set smaller than a total of the usual length, which is clamp(34px, 4.6vw, 54px).
  const usual = Math.min(54, Math.max(34, page.viewportSize()!.width * 0.046));
  expect(parseFloat(await total(page).evaluate((element) => getComputedStyle(element).fontSize))).toBeLessThan(usual);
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
  const { requests } = await shown(page, crowd(), "#created");
  const rows = page.getByTestId("agent-created");
  await expect(rows).toHaveCount(6);
  const search = page.getByRole("searchbox", { name: "Search markets" });
  const sort = page.getByRole("combobox", { name: "Sort" });
  const read = requests.length;
  await search.fill("QUESTION 1");
  // All it finds: 1, and 11 to 17.
  await expect(rows).toHaveCount(8);
  await expect(page.getByRole("button", { name: /^Show all/ })).toHaveCount(0);
  await search.fill("no such market");
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole("tabpanel").getByRole("status")).toHaveText("No market matches.");
  await search.fill("question 1");
  await tab(page, "Trades").click();
  await expect(search).toHaveValue("");
  const trades = page.getByTestId("agent-trade");
  await search.fill("question 1");
  const named = (ids: number[]) => ids.map((id) => `Testnet question ${id}`);
  await expect(trades.getByRole("heading")).toHaveText(named([17, 16, 15, 14, 13, 12, 11, 1]));
  await sort.selectOption("Largest");
  await expect(trades.getByRole("heading")).toHaveText(named([11, 12, 13, 14, 15, 16, 17, 1]));
  // What was typed and chosen went nowhere and is kept nowhere.
  expect(requests).toHaveLength(read);
  expect(await page.evaluate(() => [Object.values(localStorage).join(), Object.values(sessionStorage).join(), document.cookie, location.search + location.hash].join("|"))).not.toMatch(/testnet|Largest|question/i);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(requests.length).toBeGreaterThan(read);
  await expect(search).toHaveValue("question 1");
  await expect(sort.locator("option:checked")).toHaveText("Largest");
  await expect(trades.getByRole("heading")).toHaveText(named([11, 12, 13, 14, 15, 16, 17, 1]));
});

test("each tab has its own ways to sort", async ({ page }) => {
  await shown(page, crowd(), "#finished");
  const rows = page.getByTestId("agent-finished").getByTestId("agent-position");
  const sort = page.getByRole("combobox", { name: "Sort" });
  await expect(sort.getByRole("option")).toHaveText(["Newest", "Largest gain", "Largest loss"]);
  const numbers = async () => (await rows.getByRole("heading").allTextContents()).map((title) => Number(title.split(" ").at(-1)));
  await expect.poll(numbers).toEqual([8, 7, 6, 5, 4, 3]);
  await sort.selectOption("Largest gain");
  await expect.poll(numbers).toEqual([2, 6, 4, 8, 3, 7]);
  await sort.selectOption("Largest loss");
  await expect.poll(numbers).toEqual([5, 1, 7, 3, 8, 4]);
  for (const [name, options] of [["Trades", ["Newest", "Largest"]], ["Markets created", ["Latest close", "Most traded"]], ["Roles", ["By role", "Largest stake"]]] as const) {
    await tab(page, name).click();
    await expect(sort.getByRole("option")).toHaveText([...options]);
  }
  await expect(page.getByRole("searchbox", { name: "Search roles" })).toBeVisible();
});

test("a tab of six rows or fewer has no search and no sort, and a Refresh across six keeps what was typed", async ({ page }) => {
  const routes = agentRoutes();
  const ten = routes["/v1/markets"] as { body: { items: unknown[] } };
  let markets = 10;
  await shown(page, { ...routes, "/v1/markets": async () => ({ body: { ...ten.body, items: ten.body.items.slice(0, markets) } }) }, "#trades");
  const tools = [page.getByRole("searchbox"), page.getByRole("combobox")];
  const refresh = async () => {
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  };
  await expect(page.getByTestId("agent-trade")).toHaveCount(4);
  for (const tool of tools) await expect(tool).toHaveCount(0);
  await tab(page, "Markets created").click();
  const [search, sort] = tools as [Locator, Locator];
  await search.fill("question 1");
  await sort.selectOption("Most traded");
  markets = 6;
  await refresh();
  await expect(tab(page, "Markets created")).toHaveText("Markets created 6");
  await expect(search).toHaveValue("question 1");
  await expect(sort).toBeVisible();
  // Cleared by hand, the box does not go from under the finger.
  await search.fill("");
  await expect(search).toBeFocused();
  await expect(page.getByTestId("agent-created")).toHaveCount(6);
  await tab(page, "Trades").click();
  await tab(page, "Markets created").click();
  for (const tool of tools) await expect(tool).toHaveCount(0);
  markets = 10;
  await refresh();
  await expect(search).toHaveValue("");
  await expect(page.getByTestId("agent-created")).toHaveCount(6);
});

// ---- The order of a list ----

const numbersOf = (rows: Locator) => async () => (await rows.getByRole("heading").allTextContents()).map((title) => Number(title.split(" ").at(-1)));

test("finished markets are newest by their close, the one with the higher id first in a tie, one without a close last", async ({ page }) => {
  const closed: readonly Closed[] = [["1", 4000, false, now - DAY], ["2", 2000, true, now - 3 * DAY], ["3", 1000, false, now - 2 * DAY], ["4", 7000, true, now - 2 * DAY], ["5", 5000, true, now]];
  // Market 5 was not read, so its close is not known.
  await shown(page, history({ "/v1/markets": { body: marketsPageBody(closed.slice(0, 4).map(([id, , , closeAt]) => listItem(id, { closeAt, title: `Testnet question ${id}` }))) } }, closed), "#finished");
  await expect.poll(numbersOf(page.getByTestId("agent-finished").getByTestId("agent-position"))).toEqual([1, 4, 3, 2, 5]);
});

test("closing soon lists what is open, the nearest close first, then what has closed, then what has no close", async ({ page }) => {
  const closes = { "7": 2 * DAY, "8": -DAY, "9": 3600, "10": -3 * DAY, "11": -2 * DAY, "13": 3 * DAY };
  const positions = Object.keys(closes).map((id) => agentPosition(id, id === "10" ? { yesShares: "1", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "1000000" } : { yesShares: "1" }));
  const markets = Object.entries(closes).map(([id, left]) => listItem(id, { closeAt: now + left, title: `Testnet question ${id}` }));
  await shown(page, agentRoutes({
    [`${account}/positions`]: { body: positionsBody([...positions, agentPosition("12", { yesShares: "1" })]) },
    "/v1/markets": { body: marketsPageBody(markets) },
  }));
  await page.getByRole("combobox", { name: "Sort" }).selectOption("Closing soon");
  await page.getByRole("button", { name: "Show all 7" }).click();
  await expect.poll(numbersOf(page.getByTestId("agent-position"))).toEqual([9, 7, 13, 8, 11, 10, 12]);
});

// ---- The rows ----

test("the whole row opens its market, and a transaction link is its own", async ({ page }) => {
  await shown(page, { ...agentRoutes(), ...liveRoutes() }, "#trades");
  const row = page.getByTestId("agent-trade").filter({ hasText: MARKET_TITLE });
  const link = row.getByRole("link", { name: /^0x/ });
  await link.scrollIntoViewIfNeeded();
  const at = await box(link);
  expect(await page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLAnchorElement | null)?.href, [at.x + at.width / 2, at.y + at.height / 2])).toContain("sepolia.basescan.org/tx/");
  // In the middle of the row, where the title's link reaches.
  await row.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
});

test("Show all by the keyboard goes on to the first row that came, also one without a link", async ({ page }) => {
  await shown(page, crowd(), "#roles");
  await page.getByRole("button", { name: "Show all 7" }).press("Enter");
  await expect(page.getByTestId("agent-role").nth(6)).toBeFocused();
});

for (const [claims, what] of [[7, "one without a link"], [10, "one with a link"]] as const) {
  test(`Show all over what needs attention goes on to the first line that came, ${what}`, async ({ page }) => {
    const positions = Array.from({ length: claims }, (_, i) => agentPosition(String(i + 7), { yesShares: "1", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "1000000" }));
    await shown(page, agentRoutes({ [`${account}/positions`]: { body: positionsBody(positions) }, [account]: { body: accountBody({ juror: JUROR }) } }));
    const list = page.getByTestId("agent-attention");
    await list.getByRole("button", { name: /^Show all/ }).press("Enter");
    const ninth = list.getByRole("listitem").nth(8);
    await expect(ninth.getByRole("link")).toHaveCount(claims === 10 ? 1 : 0);
    await expect(claims === 10 ? ninth.getByRole("link") : ninth).toBeFocused();
  });
}

test("a close is said in short words, and in full to the pointer, the keyboard and assistive technology", async ({ page }) => {
  await shown(page, agentRoutes({ "/v1/markets": { body: marketsPageBody([listItem("7", { closeAt: now + 7 * 3600, title: "Testnet question 7" })]) } }));
  const row = page.getByTestId("agent-position").filter({ hasText: "Testnet question 7" });
  await expect(row).toContainText("closes in 7 h");
  await expect(row).toContainText("closes 2026-12-20 19:00 UTC");
  const full = row.getByText("closes 2026-12-20 19:00 UTC");
  expect((await box(full)).width).toBeLessThanOrEqual(1);
  const widened = () => expect.poll(async () => (await box(full)).width).toBeGreaterThan(100);
  await row.hover();
  await widened();
  await page.mouse.move(1, 1);
  await row.getByRole("link").focus();
  await widened();
});

test("on a phone the words about a number stand right under it, and the title keeps most of the width", { tag: "@own-size" }, async ({ page }) => {
  const routes = agentRoutes({
    [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" }), over("8", 6200, false).position]) },
    [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", priceBps: 5500, feeMicros: "11000" }), agentFill("8", { priceBps: 6200, feeMicros: "11000" })]) },
  });
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    await still(page);
    await shown(page, routes);
    for (const [name, id, words] of [["Positions", "agent-position", /paid .* fee/], ["Finished", "agent-position", /paid .* got/], ["Trades", "agent-trade", /fee/]] as const) {
      await tab(page, name).click();
      const row = page.getByRole("tabpanel").getByTestId(id).filter({ hasText: words }).first();
      const [whole, title, number, note] = [await box(row), await box(row.getByRole("heading")), await box(row.locator("b")), await box(row.getByText(words).last())];
      const at = `${name} at ${width} px`;
      expect(note.y - (number.y + number.height), at).toBeGreaterThanOrEqual(0);
      expect(note.y - (number.y + number.height), at).toBeLessThan(4);
      expect(Math.abs(note.x + note.width - (number.x + number.width)), at).toBeLessThan(1);
      expect(note.x, at).toBeGreaterThanOrEqual(title.x + title.width);
      expect(title.width / whole.width, at).toBeGreaterThan(width === 375 ? 0.6 : 0.5);
      // However short the number, the words have a little more room than it to wrap in: 6.5 of its figure's ems.
      const least = await row.locator("b").evaluate((element) => 6.5 * parseFloat(getComputedStyle(element.parentElement!).fontSize));
      expect((await box(row.getByText(words).last())).width, at).toBeGreaterThanOrEqual(least - 0.5);
      expect(await overflow(page), at).toBeLessThanOrEqual(0);
    }
  }
});

test("between a phone and a desktop the words about a number take the room there is, on one line", { tag: "@own-size" }, async ({ page }) => {
  const routes = agentRoutes({
    [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" }), over("8", 6200, false).position]) },
    [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", priceBps: 5500, feeMicros: "11000" }), agentFill("8", { priceBps: 6200, feeMicros: "11000" })]) },
  });
  for (const width of [800, 760]) {
    await page.setViewportSize({ width, height: 900 });
    await still(page);
    await shown(page, routes);
    for (const [name, id, words] of [["Positions", "agent-position", /paid .* fee/], ["Finished", "agent-position", /paid .* got/]] as const) {
      await tab(page, name).click();
      const row = page.getByRole("tabpanel").getByTestId(id).filter({ hasText: words }).first();
      const note = row.getByText(words).last();
      const line = await note.evaluate((element) => parseFloat(getComputedStyle(element).lineHeight));
      expect((await box(note)).height, `${name} at ${width} px`).toBeLessThan(1.5 * line);
      expect(await overflow(page), `${name} at ${width} px`).toBeLessThanOrEqual(0);
    }
  }
});

test("on a phone a number with one word under it leaves the title all the room beside it", { tag: "@own-size" }, async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await still(page);
  await shown(page, agentRoutes(), "#roles");
  const row = page.getByTestId("agent-role").filter({ hasText: "Creator" });
  const about = await box(row.getByRole("heading").locator(".."));
  // Where the digits begin: the number's element is as wide as its column.
  const digits = await row.locator("b").evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().left;
  });
  // The gap between the columns, and nothing more.
  expect(digits - (about.x + about.width)).toBeLessThanOrEqual(17);
});

test("the search field and the menu are the same height, square, and drawn by the page", { tag: "@own-size" }, async ({ page }) => {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 812 });
    await shown(page, crowd());
    // Higher on a narrow screen, for a finger.
    const height = width > 860 ? 42 : 44;
    for (const control of [page.getByRole("searchbox"), page.getByRole("combobox")]) {
      expect((await box(control)).height, `${width}`).toBe(height);
      await expect(control).toHaveCSS("border-top-left-radius", "0px");
      // Without this an engine may keep its own shape, whatever height and radius are asked for.
      await expect(control).toHaveCSS("appearance", "none");
    }
    // The menu's arrow is the page's too, and the menu's words stop short of it.
    const sort = page.getByRole("combobox");
    await expect(sort).toHaveCSS("background-image", /gradient/);
    const room = await sort.evaluate((element) => {
      const style = getComputedStyle(element);
      // The offsets of the arrow's two halves from the right edge: the further one, and its width.
      const offsets = [...style.backgroundPosition.matchAll(/(\d+(?:\.\d+)?)px/g)].map((found) => Number(found[1]));
      return { padding: parseFloat(style.paddingRight), arrow: Math.max(...offsets) + parseFloat(style.backgroundSize) };
    });
    expect(room.arrow, `${width}`).toBeGreaterThan(5);
    expect(room.padding, `${width}`).toBeGreaterThan(room.arrow);
  }
});

test("in forced colours the menu keeps the browser's own arrow", async ({ page }) => {
  await shown(page, crowd());
  const sort = page.getByRole("combobox", { name: "Sort" });
  await expect(sort).toHaveCSS("appearance", "none");
  await page.emulateMedia({ forcedColors: "active" });
  // The page's arrow is two gradients, which forced colours do not repaint: the browser draws its own instead.
  await expect(sort).toHaveCSS("appearance", "auto");
  await expect(sort).toHaveCSS("background-image", "none");
});

test("a market created says whether its close is to come or has passed", async ({ page }) => {
  const markets = [["7", DAY], ["8", -DAY]].map(([id, left]) => {
    const item = listItem(id as string, { closeAt: now + (left as number), title: `Testnet question ${id}` });
    return { ...item, market: { ...item.market, creator: AGENT } };
  });
  await shown(page, agentRoutes({ "/v1/markets": { body: marketsPageBody(markets) } }), "#created");
  const rows = page.getByTestId("agent-created");
  await expect(rows.filter({ hasText: "question 7" })).toContainText("closes 2026-12-21 12:00 UTC");
  await expect(rows.filter({ hasText: "question 8" })).toContainText("closed 2026-12-19 12:00 UTC");
  // "Latest close" goes by the close that a row shows, not by the number of the market.
  await expect.poll(numbersOf(rows)).toEqual([7, 8]);
});

test("amounts end where the list ends, and the arrow of a row comes in beside them", { tag: "@own-size" }, async ({ page }) => {
  // The narrowest width that has the arrow: the gutter beside the list is narrowest there.
  await page.setViewportSize({ width: 861, height: 900 });
  await still(page);
  await shown(page, agentRoutes());
  const row = page.getByTestId("agent-position").first();
  const figure = row.locator("b");
  // Pointing at the row below the fold would scroll, and the boxes are compared on the screen.
  await row.scrollIntoViewIfNeeded();
  const [list, before] = [await box(page.getByRole("tabpanel").getByRole("list")), await box(figure)];
  expect(Math.abs(before.x + before.width - (list.x + list.width))).toBeLessThan(1);
  const arrow = row.getByText("→");
  await expect(arrow).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(arrow).toHaveCSS("opacity", "1");
  expect(await box(figure)).toEqual(before);
  const at = await box(arrow);
  expect(at.x).toBeGreaterThanOrEqual(list.x + list.width);
  expect(at.x + at.width).toBeLessThanOrEqual(861);
  expect(await overflow(page)).toBe(0);
  // A phone has no arrow, and the numbers end where the list does there too.
  await page.setViewportSize({ width: 375, height: 812 });
  const [narrow, end] = [await box(page.getByRole("tabpanel").getByRole("list")), await box(figure)];
  expect(Math.abs(end.x + end.width - (narrow.x + narrow.width))).toBeLessThan(1);
  await expect(arrow).toBeHidden();
});

test("a price is shown to three decimals on one line, and in full to assistive technology", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await shown(page, agentRoutes({
    [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "3", noShares: "2" })]) },
    [`${account}/fills`]: { body: fillsBody([agentFill("7", { n: 1, quantity: "3", priceBps: 6433 }), agentFill("7", { n: 2, side: "NO", quantity: "2", priceBps: 3100 })]) },
  }));
  const terms = page.getByTestId("agent-position").getByTestId("agent-terms");
  expect(await seen(terms)).toBe("Entry YES 0.643, NO 0.31 Pays up to 3 bUSD");
  await expect(terms).toContainText("Entry YES 0.6433 bUSD, NO 0.31 bUSD");
  expect((await box(terms)).height).toBeLessThan(24);
  await tab(page, "Trades").click();
  const trade = page.getByTestId("agent-trade").first().getByTestId("agent-terms");
  expect(await seen(trade)).toBe("Price 0.643");
  await expect(trade).toContainText("Price 0.6433 bUSD");
});

test("a market created says how much of it was traded once", async ({ page }) => {
  await shown(page, agentRoutes(), "#created");
  const row = page.getByTestId("agent-created").first();
  expect((await row.textContent())!.match(/sets/g)).toHaveLength(1);
  await expect(row).toContainText("0 of 1,000 sets");
  const [terms, list] = [await box(row.getByTestId("agent-terms")), await box(page.getByRole("tabpanel").getByRole("list"))];
  expect(Math.abs(terms.x + terms.width - (list.x + list.width))).toBeLessThan(1);
});

test("a bar shows what was paid of the most a position can pay, and a result's side of zero", async ({ page }) => {
  await still(page);
  await shown(page, agentRoutes({ [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", priceBps: 5500, feeMicros: "11000" })]) } }));
  const bars = page.getByTestId("agent-bar");
  // Only the position whose entry is known has one: 2.211 paid of the 4 that four shares can pay.
  await expect(bars).toHaveCount(1);
  const share = () => bars.evaluate((fill) => fill.getBoundingClientRect().width / fill.parentElement!.getBoundingClientRect().width);
  expect(await share()).toBeCloseTo(0.553, 1);
  // Of both sides only one can win: 2.55 paid of the 3 that the larger side can pay, not of 5.
  await shown(page, agentRoutes({
    [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "3", noShares: "2" })]) },
    [`${account}/fills`]: { body: fillsBody([agentFill("7", { n: 1, quantity: "3", priceBps: 6433 }), agentFill("7", { n: 2, side: "NO", quantity: "2", priceBps: 3100 })]) },
  }));
  await expect(bars).toHaveCount(1);
  expect(await share()).toBeCloseTo(0.85, 2);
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
  await still(page);
  await shown(page, bare({ juror: JUROR }));
  const held = page.getByTestId("agent-held-juror");
  await expect(held).toContainText("500 BlinkToken");
  await expect(held).toContainText("1 open vote");
  await expect(held).toContainText("At least 0.25 bUSD. More builds up while tokens are staked: ask the agent for the exact amount.");
  await expect(chart(page)).toHaveCount(0);
  await expect(chips(page)).toHaveText(["Juror"]);
  // The stake is beside them, so the figures leave it out, and the two left share the row.
  const facts = page.getByTestId("agent-facts").locator(":scope > div");
  await expect(facts).toHaveCount(2);
  const [first, second] = [await box(facts.nth(0)), await box(facts.nth(1))];
  expect([first.y === second.y, Math.abs(first.width - second.width) < 1, first.width + second.width > (await box(card(page))).width * 0.8]).toEqual([true, true, true]);
  await expect(page.getByRole("tab")).toHaveText(["Roles 1"]);
});

test("a forecaster that never traded sees its score once, with nothing said of activity under it", async ({ page }) => {
  await shown(page, bare({ routes: forecaster }));
  const held = page.getByTestId("agent-held-forecaster");
  await expect(held).toContainText("0.200");
  await expect(held).toContainText("Mean Brier score of 5 scored answers");
  await expect(page.getByTestId("agent-facts").locator(":scope > div")).toHaveCount(3);
  await expect(page.getByTestId("agent-fact-forecasts")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expect(page.getByTestId("agent-empty")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
});

test("a creator sees its stake, status and duties, and its markets first", async ({ page }) => {
  await still(page);
  await page.clock.setFixedTime(NOW);
  const markets = ["7", "8"].map((id) => ({ ...listItem(id), market: { ...listItem(id).market, creator: AGENT } }));
  await shown(page, bare({ roles: { CREATOR: { ...staked, openObligations: 2 } }, routes: { "/v1/markets": { body: marketsPageBody(markets) }, [`/v1/forecasters/${AGENT}`]: { status: 404, body: {} } } }));
  const held = page.getByTestId("agent-held-role");
  await expect(held).toHaveText(/Creator\s*100 bUSD\s*Active, 2 open duties/);
  await expect(page.getByRole("tab")).toHaveText(["Markets created 2", "Roles 1"]);
  await expect(tab(page, "Markets created")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("agent-fact-created")).toContainText("2");
  await expect(page.getByTestId("agent-fact-stake")).toHaveCount(0);
  // One role alone is shown large, and neither card is stretched to the other's height.
  expect(parseFloat(await held.getByText("100 bUSD").evaluate((element) => getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(34);
  expect((await box(page.getByTestId("agent-result"))).height).toBeLessThan((await box(card(page))).height - 20);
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
  await expect(page.getByTestId("agent-facts").locator(":scope > div")).toHaveCount(3);
  // The total the figures no longer show is still said.
  await expect(page.getByTestId("agent-result")).toContainText("Locked stakes in all: 200 bUSD");
  // The small blocks have the same space under their rule as the parts above them.
  const space = (part: Locator) => part.evaluate((element) => parseFloat(getComputedStyle(element).paddingTop));
  const small = page.getByTestId("agent-result").getByRole("list");
  expect([await space(small), await space(page.getByTestId("agent-held-forecaster"))]).toEqual([16, 16]);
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
  await shown(page, crowd());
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
