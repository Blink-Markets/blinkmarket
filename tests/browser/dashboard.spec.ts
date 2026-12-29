import { expect, test } from "@playwright/test";
import { AGENT, JUROR, MARKET_TITLE, accountBody, agentFill, agentPosition, deploymentBody, fillsBody, listItem, liveRoutes, marketsPageBody, positionsBody } from "./live-fixtures.ts";
import { haveArrived, pageRequests, stubApi, watchErrors, type StubResponse } from "./helpers.ts";

const FAR = 4_000_000_000;
const account = `/v1/accounts/${AGENT}`;
/** An agent that created markets 7 to 16, can claim one payout, waits for one result and holds one open position. */
function agentRoutes(overrides: Record<string, StubResponse> = {}): Record<string, StubResponse> {
  const markets = Array.from({ length: 10 }, (_, i) => listItem(String(i + 7), { closeAt: FAR, ...(i === 0 ? {} : { title: `Testnet question ${i + 7}` }) }));
  return {
    [account]: { body: accountBody() },
    "/v1/deployment": { body: deploymentBody() },
    [`${account}/positions`]: {
      body: positionsBody([
        agentPosition("7", { yesShares: "4" }),
        agentPosition("8", { noShares: "2", marketState: "PROPOSED" }),
        agentPosition("9", { yesShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "3000000" }),
        agentPosition("10", { marketState: "FINAL", finalOutcome: "NO", payoutMicros: "0", redeemedPayoutMicros: "5000000" }),
      ]),
    },
    [`${account}/fills`]: {
      body: fillsBody([
        agentFill("10", { side: "NO", quantity: "5", priceBps: 4000, feeMicros: "25000" }),
        agentFill("9", { quantity: "3", priceBps: 6200, role: "MAKER" }),
        agentFill("8", { side: "NO", quantity: "2", priceBps: 3000 }),
        agentFill("7", { quantity: "4", priceBps: 5500, feeMicros: "11000" }),
      ]),
    },
    "/v1/markets": { body: marketsPageBody(markets) },
    [`/v1/forecasters/${AGENT}`]: { body: { address: AGENT, n: 18, meanBrier: 0.12555, weightNumerator: "2489", weightDenominator: "20000" } },
    ...overrides,
  };
}
const open = (address: string) => `./dashboard/?address=${address}`;

test("a pasted address shows the agent's payouts, positions, stakes, markets and forecast record", async ({ page }) => {
  const errors = watchErrors(page);
  const { requests, unexpected } = await stubApi(page, agentRoutes());
  const parts = pageRequests(page);
  await page.goto("./dashboard");
  await expect(page.getByTestId("agent-hint")).toBeVisible();
  // "Show" loads a new page. WebKit logs each load this interrupts as an error, so the pages the header fetches come first.
  await haveArrived(parts, ["/docs", "/how-it-works", "/markets", "/team"]);
  expect(requests).toEqual([]);
  // As copied from a wallet: with capitals and a space around it.
  await page.getByLabel("Agent's wallet address").fill(` 0x${AGENT.slice(2).toUpperCase()} `);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page).toHaveURL(/\/dashboard\/?\?address=/);

  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("from 1 position");
  // One still trades and one waits; the payout is counted under "Ready to claim".
  await expect(page.getByTestId("agent-fact-positions")).toContainText("2");
  await expect(page.getByTestId("agent-fact-positions")).toContainText("1 waiting for a result");
  await expect(page.getByTestId("agent-fact-stake")).toContainText("200 bUSD");
  await expect(page.getByTestId("agent-fact-created")).toContainText("10");
  await expect(page.getByTestId("agent-fact-forecasts")).toContainText("0.126");
  const rows = page.getByTestId("agent-positions").getByTestId("agent-position");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("3 bUSD ready to claim");
  await expect(rows.nth(1)).toContainText("Proposed");
  await expect(rows.nth(2)).toContainText("Pays up to 4 bUSD");
  await expect(rows.nth(0)).toContainText(/0\.62 bUSD\s*Paid 1\.86 bUSD/);
  await expect(rows.nth(0)).toContainText("Result +1.14 bUSD after fees");
  await expect(rows.nth(2)).toContainText(/0\.55 bUSD\s*Paid 2\.2 bUSD \+ 0\.011 bUSD fee/);
  await expect(rows.nth(2)).not.toContainText("Result");
  await expect(page.getByTestId("agent-finished")).toContainText(/Paid 5 bUSD\s*Result \+2\.975 bUSD after fees/);
  await expect(page.getByTestId("agent-fact-result")).toContainText("+4.115 bUSD");
  await expect(page.getByTestId("agent-fact-result")).toContainText("over 2 final markets: 2 with a gain");
  const trades = page.getByTestId("agent-trade");
  await expect(trades).toHaveCount(4);
  await expect(trades.nth(0)).toContainText("5 NO at 0.4 bUSD");
  await expect(trades.nth(1)).toContainText("Paid as maker");
  await expect(trades.nth(3)).toContainText("2026-12-01 16:00 UTC");
  await expect(trades.nth(3).getByRole("link", { name: /^0x/ })).toHaveAttribute("href", /^https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]{64}$/);
  await expect(page.getByTestId("agent-role")).toHaveCount(2);
  // The newest eight are shown; the others open below them.
  const last = page.getByTestId("agent-created").last();
  await expect(last).toBeHidden();
  await page.getByTestId("agent-created-list").locator("summary").click();
  await expect(last).toContainText(MARKET_TITLE);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});

test("amounts are in the unit of the deployment the API serves", async ({ page }) => {
  await stubApi(page, agentRoutes({ "/v1/deployment": { body: deploymentBody({ decimals: 18 }) }, [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" })]) }, [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", unit: 10n ** 18n })]) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-position")).toContainText(/0\.5 tvUSDC\s*Paid 2 tvUSDC/);
  await expect(page.getByTestId("agent-position")).toContainText("Pays up to 4 tvUSDC");
  await expect(page.getByTestId("agent-fact-result")).toContainText("None yet");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 tvUSDC");
  await expect(page.getByRole("main")).not.toContainText("bUSD");
});

test("a market opens from the dashboard, and Back finds the agent as it was, without reading again", async ({ page }) => {
  const { requests } = await stubApi(page, { ...agentRoutes(), ...liveRoutes() });
  await page.goto(open(AGENT));
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.goBack();
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  expect(requests.filter((r) => r.path === account)).toHaveLength(1);
});

test("Refresh reads again and keeps the page meanwhile", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const routes = agentRoutes();
  let reads = 0;
  await stubApi(page, {
    ...routes,
    [`${account}/positions`]: async () => {
      if (++reads === 1) return routes[`${account}/positions`]!;
      await held;
      return { body: positionsBody([]) };
    },
  });
  await page.goto(open(AGENT));
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Reading" })).toBeDisabled();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  release();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 bUSD");
  await expect(page.getByTestId("agent-positions")).toContainText("No open position.");
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
});

const OTHER = `0x${"ef".repeat(20)}`;
/** A second agent, registered and with nothing yet. */
const otherRoutes: Record<string, StubResponse> = {
  [`/v1/accounts/${OTHER}`]: { body: { ...accountBody(), address: OTHER } },
  [`/v1/accounts/${OTHER}/positions`]: { body: positionsBody([]) },
  [`/v1/accounts/${OTHER}/fills`]: { body: fillsBody([]) },
  [`/v1/forecasters/${OTHER}`]: { status: 404, body: {} },
};

for (const [button, shown, positions] of [
  ["Refresh", "agent-facts", undefined],
  ["Try again", "agent-error", { status: 503, body: {} }],
] as const) {
  test(`${button} with another address in the field opens that one`, async ({ page }) => {
    const { requests, unexpected } = await stubApi(page, { ...agentRoutes(positions && { [`${account}/positions`]: positions }), ...otherRoutes });
    await page.goto(open(AGENT));
    await expect(page.getByTestId(shown)).toBeVisible();
    await page.getByLabel("Agent's wallet address").fill(OTHER);
    await page.getByRole("button", { name: button }).click();
    await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
    await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 bUSD");
    await expect(page.getByTestId("agent-positions")).toContainText("No open position.");
    expect(requests.filter((r) => r.path === account)).toHaveLength(1);
    expect(unexpected).toEqual([]);
  });
}

test("Refresh leaves a text that is no address to the browser's check, and reads the shown address in place however it is written", async ({ page }) => {
  const { requests } = await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  const field = page.getByLabel("Agent's wallet address");
  const refresh = page.getByRole("button", { name: "Refresh" });
  await field.fill("0x12");
  await refresh.click();
  // The browser points at the field it refused.
  await expect(field).toBeFocused();
  await field.fill(` 0x${AGENT.slice(2).toUpperCase()} `);
  await refresh.click();
  await expect(refresh).toBeEnabled();
  // One read opened the page and one is the second click's: the text that is no address started none.
  expect(requests.filter((r) => r.path === account)).toHaveLength(2);
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
});

test("a text that is no address is refused without a request, and an address nobody registered is said", async ({ page }) => {
  const missing = { status: 404, body: {} };
  const { requests } = await stubApi(page, agentRoutes({ [account]: missing, [`/v1/forecasters/${AGENT}`]: missing, [`${account}/positions`]: { body: positionsBody([]) } }));
  await page.goto(open("0x12"));
  await expect(page.getByTestId("agent-invalid")).toBeVisible();
  await expect(page.getByLabel("Agent's wallet address")).toHaveValue("0x12");
  expect(requests).toEqual([]);
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-unknown")).toContainText("has not registered");
});

test("a part that cannot be read is an error, never an empty list, and Try again reads anew", async ({ page }) => {
  const routes = agentRoutes();
  let down = true;
  await stubApi(page, { ...routes, [`${account}/positions`]: () => (down ? { status: 503, body: {} } : routes[`${account}/positions`]!) });
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-error")).toHaveText(/The API returned an error\./);
  await expect(page.getByTestId("agent-facts")).toHaveCount(0);
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
});

test("the trades are read after the positions, so a result never lacks a trade the positions already count", async ({ page }) => {
  // The index catches up while the page reads: it then has a second trade in market 9 and its redemption.
  let caughtUp = false;
  let others = 0;
  let release = () => {};
  const allAsked = new Promise<void>((resolve) => (release = resolve));
  const routes = agentRoutes();
  const asked = (path: string) => () => {
    if (++others === 2) release();
    return routes[path]!;
  };
  const first = agentFill("9", { n: 1, quantity: "10", priceBps: 6000 });
  const second = agentFill("9", { n: 2, quantity: "30", priceBps: 9000 });
  await stubApi(page, {
    ...routes,
    "/v1/markets": asked("/v1/markets"),
    [`/v1/forecasters/${AGENT}`]: asked(`/v1/forecasters/${AGENT}`),
    [`${account}/positions`]: async () => {
      await allAsked;
      caughtUp = true;
      return { body: positionsBody([agentPosition("9", { marketState: "FINAL", finalOutcome: "YES", payoutMicros: "0", redeemedPayoutMicros: "40000000" })]) };
    },
    [`${account}/fills`]: () => ({ body: fillsBody(caughtUp ? [second, first] : [first]) }),
  });
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-fact-result")).toContainText("+7 bUSD");
  await expect(page.getByTestId("agent-trade")).toHaveCount(2);
});

test("trades that cannot be read are an error, never an agent that has not traded", async ({ page }) => {
  await stubApi(page, agentRoutes({ [`${account}/fills`]: { status: 404, body: {} } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-error")).toHaveText(/The API returned an error\./);
  await expect(page.getByTestId("agent-trades")).toHaveCount(0);
});

test("a juror's rewards are a lower bound, never an amount to claim", async ({ page }) => {
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: JUROR }) } }));
  await page.goto(open(AGENT));
  const juror = page.getByTestId("agent-role").filter({ hasText: "Juror" });
  await expect(juror).toContainText("500 BlinkToken");
  await expect(juror).toContainText("1 open vote");
  await expect(juror).toContainText("At least 0.25 bUSD. More builds up");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("Juror rewards come on top");
  await expect(page.getByTestId("agent-fact-stake")).toContainText("and 500 BlinkToken as juror");
});

test("rewards of a juror with no stake left come on top too", async ({ page }) => {
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: { ...JUROR, staked: "0", openVotes: 0 } }) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("Juror rewards come on top");
});

test("a list longer than the page reads is said to be incomplete", async ({ page }) => {
  await stubApi(page, agentRoutes({ [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" })], "7") } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-incomplete")).toContainText("the newest markets or the oldest trades can be missing");
});

test("an agent opened again after a while stays when it cannot be read anew, and the page says so", async ({ page }) => {
  await page.clock.install();
  let down = false;
  const { requests } = await stubApi(page, { ...agentRoutes(), ...liveRoutes(), [account]: () => (down ? { status: 503, body: {} } : { body: accountBody() }) });
  await page.goto(open(AGENT));
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.clock.fastForward(31_000);
  down = true;
  await page.goBack();
  const notice = page.getByTestId("agent-not-refreshed");
  await expect(notice).toHaveText("The API returned an error. This is what was read before.");
  expect(requests.filter((r) => r.path === account)).toHaveLength(2);
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  await expect(page.getByTestId("agent-error")).toHaveCount(0);
  down = false;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect.poll(() => requests.filter((r) => r.path === account).length).toBe(3);
  // The button has its name back once the read has ended.
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  await expect(notice).toHaveCount(0);
  // The same for a Refresh that fails.
  down = true;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(notice).toBeVisible();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
});

test("a Refresh that fails falls back to the newest read, and an agent the API forgot stays", async ({ page }) => {
  await page.clock.install();
  let reads = 0;
  const held: (() => void)[] = [];
  const answers = [{ body: accountBody() }, { body: accountBody({ juror: JUROR }) }, { status: 503, body: {} }, { status: 404, body: {} }];
  await stubApi(page, { ...agentRoutes(), ...liveRoutes(), [account]: async () => {
    const answer = answers[reads++];
    if (reads === 2 || reads === 3) await new Promise<void>((resolve) => held.push(resolve));
    return answer ?? {};
  } });
  const juror = page.getByTestId("agent-role").filter({ hasText: "Juror" }).filter({ hasText: "500 BlinkToken" });
  await page.goto(open(AGENT));
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.clock.fastForward(31_000);
  await page.goBack();
  await expect.poll(() => held.length).toBe(1);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect.poll(() => held.length).toBe(2);
  await expect(juror).toHaveCount(0);
  // The overtaken read ends first and is kept; then the Refresh fails.
  const overtaken = page.waitForResponse((r) => r.url().endsWith(account) && r.ok());
  held[0]?.();
  await (await overtaken).finished();
  held[1]?.();
  const notice = page.getByTestId("agent-not-refreshed");
  await expect(notice).toBeVisible();
  await expect(juror).toHaveCount(1);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect.poll(() => reads).toBe(4);
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  await expect(notice).toBeVisible();
  await expect(juror).toHaveCount(1);
  await expect(page.getByTestId("agent-unknown")).toHaveCount(0);
});

test("a juror who is leaving with an open vote is told of both waits", async ({ page }) => {
  const leaving = { ...JUROR, staked: "0", pendingUnstake: JUROR.staked, unstakeReadyAt: FAR, rewardsOwed: "0" };
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: leaving }) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-role").filter({ hasText: "Juror" })).toContainText("1 open vote, 500 BlinkToken leaving: the wait ends 2096-10-02 07:06 UTC, and the open votes must be settled too");
  await expect(page.getByTestId("agent-fact-claimable")).not.toContainText("Juror rewards");
});

test("a wait that is over is said in the past", async ({ page }) => {
  const over = { ...JUROR, staked: "0", pendingUnstake: JUROR.staked, unstakeReadyAt: 1_700_000_000, openVotes: 0, rewardsOwed: "0" };
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: over }) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-role").filter({ hasText: "Juror" })).toContainText("500 BlinkToken leaving: the wait ended 2023-11-14 22:13 UTC");
});

test("trades beyond what the page reads leave a price and a result out, never a wrong one", async ({ page }) => {
  await stubApi(page, agentRoutes({ [`${account}/fills`]: { body: fillsBody([agentFill("9", { quantity: "1" })], `1:0x${"ef".repeat(32)}`) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-position").first()).toContainText("Not known: its trades were not all read");
  await expect(page.getByTestId("agent-fact-result")).toContainText("Not known");
  await expect(page.getByTestId("agent-fact-result")).toContainText("2 final markets not counted");
  await expect(page.getByTestId("agent-incomplete")).toContainText("the oldest trades can be missing");
});

test("the page says when the API is behind the chain", async ({ page }) => {
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ index: { headBlock: 100, indexedBlock: 10, lagSeconds: 180, stale: true } }) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-stale")).toBeVisible();
});
