import { expect, test, type Page } from "@playwright/test";
import { AGENT, JUROR, MARKET_TITLE, accountBody, agentFill, agentPosition, deploymentBody, fillsBody, leavingRole, listItem, liveRoutes, marketsPageBody, positionsBody, shortRole } from "./live-fixtures.ts";
import { API_ORIGIN, haveArrived, pageRequests, stubApi, watchErrors, type StubResponse } from "./helpers.ts";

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
/** The header's pages, which each loaded dashboard fetches once. */
const HEADER_PAGES = ["/docs", "/how-it-works", "/markets", "/team"];
/**
 * For a test that leaves loaded pages. Leaving drops what a page still fetches, which WebKit reports as an error of the
 * page: what is returned waits until the open page has the header's pages, and those of the links that were reached.
 */
function beforeLeaving(page: Page) {
  const parts = pageRequests(page);
  return async (reached: readonly string[] = []) => {
    await haveArrived(parts, [...HEADER_PAGES, ...reached]);
    parts.length = 0;
  };
}

test("a pasted address shows the agent's payouts, positions, stakes, markets and forecast record", async ({ page }) => {
  const errors = watchErrors(page);
  const { requests, unexpected } = await stubApi(page, agentRoutes());
  const parts = pageRequests(page);
  await page.goto("./dashboard");
  await expect(page.getByTestId("agent-hint")).toBeVisible();
  // "Show" loads a new page. WebKit logs each load this interrupts as an error, so the pages the header fetches come first.
  await haveArrived(parts, HEADER_PAGES);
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
  await stubApi(page, agentRoutes({ "/v1/deployment": { body: deploymentBody({ decimals: 18 }) }, [account]: { body: accountBody({ juror: JUROR }) }, [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" })]) }, [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", unit: 10n ** 18n })]) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-position")).toContainText(/0\.5 tvUSDC\s*Paid 2 tvUSDC/);
  await expect(page.getByTestId("agent-position")).toContainText("Pays up to 4 tvUSDC");
  await expect(page.getByTestId("agent-fact-result")).toContainText("None yet");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 tvUSDC");
  await expect(page.getByTestId("agent-role").filter({ hasText: "Juror" })).toContainText("500 tvUSDC");
  await expect(page.getByTestId("agent-fact-stake")).toContainText("and 500 tvUSDC as juror");
  await expect(page.getByRole("main")).not.toContainText(/bUSD|BlinkToken/);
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

const quiet = "Nothing to redeem or withdraw in what this page reads.";
/** Said with a list and without one: a deadline is nothing the page reads. */
const unseen = "This page does not show the deadlines of votes, proposals and disputes, so ask the agent about those.";
const NOTHING_OWED: Record<string, StubResponse> = {
  [`${account}/positions`]: { body: positionsBody([agentPosition("8", { noShares: "2", marketState: "PROPOSED" })]) },
  [`${account}/fills`]: { body: fillsBody([]) },
};

test("what needs attention comes first, and says once that the agent is to do it", async ({ page }) => {
  const errors = watchErrors(page);
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: JUROR, roles: { MAKER: leavingRole(1_700_000_000, { stakeMicros: "200000000" }), TAKER: shortRole() } }) } }));
  await page.goto(open(AGENT));
  const items = page.getByTestId("agent-attention").getByRole("listitem");
  await expect(items).toHaveText([
    "1 open juror vote: the agent should check it now. A vote may have to be revealed before a deadline, and one in a finished dispute can be settled",
    "200 bUSD of Maker stake ready to withdraw",
    "3 bUSD to redeem in Testnet question 9",
    "At least 0.25 bUSD of juror rewards to claim",
    "Taker stake is 90 bUSD, below the minimum of 100 bUSD: the role cannot be used until the agent adds to it",
  ]);
  await expect(items.getByRole("link", { name: "Testnet question 9" })).toHaveAttribute("href", /\/markets\/live\/?\?id=9$/);
  await expect(page.getByRole("heading", { level: 2 }).first()).toHaveText("Needs attention");
  await expect(page.getByRole("main").getByText(/ask it in the app where you talk to it/)).toHaveCount(1);
  await expect(page.getByTestId("agent-positions")).not.toContainText("redeem");
  await expect(page.getByTestId("agent-attention")).not.toContainText(quiet);
  await expect(page.getByTestId("agent-attention").getByText(unseen)).toHaveCount(1);
  // Above the facts.
  const [list, facts] = [await page.getByTestId("agent-attention").boundingBox(), await page.getByTestId("agent-facts").boundingBox()];
  expect(list!.y + list!.height).toBeLessThanOrEqual(facts!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  expect(errors).toEqual([]);
});

test("with nothing listed the page says only what it looked at, and that it shows no deadlines", async ({ page }) => {
  await stubApi(page, agentRoutes(NOTHING_OWED));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-attention").locator("p")).toHaveText([quiet, unseen]);
});

for (const [name, routes] of [
  ["behind the chain", { [account]: { body: accountBody({ index: { headBlock: 100, indexedBlock: 10, lagSeconds: 180, stale: true } }) } }],
  ["not all read", { [`${account}/positions`]: { body: positionsBody([], "7") } }],
] as const) {
  test(`a read that is ${name} never says that there is nothing to redeem or withdraw`, async ({ page }) => {
    await stubApi(page, agentRoutes({ ...NOTHING_OWED, ...routes }));
    await page.goto(open(AGENT));
    await expect(page.getByTestId("agent-attention")).toContainText("something that needs attention may be missing");
    await expect(page.getByTestId("agent-attention")).toContainText(unseen);
    await expect(page.getByRole("main")).not.toContainText(quiet);
  });
}

test("what was read before never says that there is nothing to redeem or withdraw once a new read has failed", async ({ page }) => {
  let down = false;
  const routes = agentRoutes(NOTHING_OWED);
  await stubApi(page, { ...routes, [account]: () => (down ? { status: 503, body: {} } : { body: accountBody() }) });
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-attention")).toContainText(quiet);
  down = true;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("agent-not-refreshed")).toBeVisible();
  await expect(page.getByTestId("agent-attention")).toContainText("something that needs attention may be missing");
  await expect(page.getByRole("main")).not.toContainText(quiet);
});

test("more things to do than the rows shown at once open below them", async ({ page }) => {
  const positions = Array.from({ length: 10 }, (_, i) => agentPosition(String(i + 7), { yesShares: "1", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "1000000" }));
  await stubApi(page, agentRoutes({ [`${account}/positions`]: { body: positionsBody(positions) }, [account]: { body: accountBody({ juror: JUROR }) } }));
  await page.goto(open(AGENT));
  const list = page.getByTestId("agent-attention");
  const last = list.locator("li").last();
  await expect(list.locator("li")).toHaveCount(12);
  // The open vote may have a deadline: it is not among those folded away.
  await expect(list.locator("li").first()).toContainText("1 open juror vote");
  await expect(list.locator("li").first()).toBeVisible();
  await expect(last).toBeHidden();
  await list.locator("summary").click();
  await expect(last).toBeVisible();
});

const before = (page: Page) => page.getByRole("navigation", { name: "Agents opened before" });
/** The list, when there is one, with the words on where it is kept and the button that forgets it. */
const kept = (page: Page) => page.getByTestId("agent-opened");
const notice = "Agents you open are kept in this browser only.";
const THIRD = `0x${"12".repeat(20)}`;
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const KEY = "blink-agents";

test("agents shown before are listed under the field, open again from there, and are forgotten by one button", async ({ page }) => {
  // The unregistered address is answered 404 on purpose, and so is the record of an agent without a scored forecast.
  const errors = watchErrors(page, { expectedFailures: [`${API_ORIGIN}/v1/accounts/${THIRD}`, `${API_ORIGIN}/v1/forecasters/${THIRD}`, `${API_ORIGIN}/v1/forecasters/${OTHER}`] });
  const missing = { status: 404, body: {} };
  const { requests } = await stubApi(page, {
    ...agentRoutes(),
    ...otherRoutes,
    [`/v1/accounts/${THIRD}`]: missing,
    [`/v1/accounts/${THIRD}/positions`]: { body: positionsBody([]) },
    [`/v1/accounts/${THIRD}/fills`]: { body: fillsBody([]) },
    [`/v1/forecasters/${THIRD}`]: missing,
  });
  const arrived = beforeLeaving(page);
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  // The one on screen is not listed, and there is no other yet; that it is kept is said all the same.
  await expect(kept(page)).toContainText(notice);
  await expect(before(page)).toHaveCount(0);
  // Neither an address nobody registered nor a text that is no address is kept.
  await arrived();
  await page.goto(open(THIRD));
  await expect(page.getByTestId("agent-unknown")).toBeVisible();
  await arrived();
  await page.goto(open("0x12"));
  await expect(page.getByTestId("agent-invalid")).toBeVisible();
  await expect(before(page).getByRole("link")).toHaveText([short(AGENT)]);
  await arrived();
  await page.goto(open(OTHER));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await expect(kept(page)).toContainText(notice);
  await expect(before(page).getByRole("link")).toHaveText([short(AGENT)]);
  await before(page).getByRole("link", { name: short(AGENT) }).click();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  await expect(page.getByLabel("Agent's wallet address")).toHaveValue(AGENT);
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  // Newest first, without the one on screen.
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  // The pointer reached a link of the list, which fetched the dashboard too.
  await arrived(["/dashboard"]);
  await page.goto("./dashboard/");
  await expect(before(page).getByRole("link")).toHaveText([short(AGENT), short(OTHER)]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  // By the keyboard: the focus goes to the field, not to a button that is gone.
  await kept(page).getByRole("button", { name: "Forget them" }).press("Enter");
  await expect(kept(page)).toHaveCount(0);
  await expect(page.getByLabel("Agent's wallet address")).toBeFocused();
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
  // Nothing of the list went anywhere: every request is a read of one address the page was opened with.
  expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
  expect(errors).toEqual([]);
});

test("an agent opened from the list is read as one opened by the field, and Refresh on one does not carry to the next", async ({ page }) => {
  const { requests } = await stubApi(page, { ...agentRoutes(), ...otherRoutes });
  await page.goto(open(OTHER));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await page.goto(open(AGENT));
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  const reads = (address: string) => requests.filter((r) => r.path === `/v1/accounts/${address}`).length;
  await before(page).getByRole("link", { name: short(OTHER) }).click();
  await expect(page.getByTestId("agent-positions")).toContainText("No open position.");
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  await before(page).getByRole("link", { name: short(AGENT) }).click();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  // Read just before, so both are drawn from memory: one read each for opening, and AGENT's Refresh.
  expect([reads(AGENT), reads(OTHER)]).toEqual([2, 2]);
});

test("what the browser has stored is taken only where it is an address", async ({ page }) => {
  const errors = watchErrors(page);
  await stubApi(page, agentRoutes());
  const arrived = beforeLeaving(page);
  await page.goto("./dashboard/");
  await page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [KEY, JSON.stringify(["<b>not an address</b>", 7, OTHER, "javascript:alert(1)"])]);
  await arrived();
  await page.reload();
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  await expect(page.getByRole("main")).not.toContainText("not an address");
  await page.evaluate((key) => localStorage.setItem(key, "{broken"), KEY);
  await arrived();
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await expect(before(page)).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(JSON.stringify([AGENT]));
  expect(errors).toEqual([]);
});

for (const [name, broken] of [["throws", ["getItem", "setItem", "removeItem"]], ["is full", ["setItem"]]] as const) {
  test(`a storage that ${name} never breaks the page`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((methods) => {
      for (const method of methods)
        Storage.prototype[method] = () => {
          throw new DOMException("refused", "QuotaExceededError");
        };
    }, broken);
    await stubApi(page, agentRoutes());
    const arrived = beforeLeaving(page);
    await page.goto(open(AGENT));
    await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
    await expect(kept(page)).toHaveCount(0);
    await arrived();
    await page.goto("./dashboard/");
    await expect(page.getByTestId("agent-hint")).toBeVisible();
    await expect(before(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("two tabs keep one list and do not undo each other", async ({ page, context }) => {
  await stubApi(page, agentRoutes());
  const second = await context.newPage();
  await stubApi(second, { ...agentRoutes(), ...otherRoutes });
  await page.goto("./dashboard/");
  await expect(page.getByTestId("agent-hint")).toBeVisible();
  await second.goto(open(OTHER));
  await expect(second.getByTestId("agent-facts")).toBeVisible();
  // The first tab hears of it.
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  await page.getByLabel("Agent's wallet address").fill(AGENT);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await expect(before(second).getByRole("link")).toHaveText([short(AGENT)]);
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  await kept(second).getByRole("button", { name: "Forget them" }).click();
  await expect(kept(page)).toHaveCount(0);
});

test("with only the agent on screen kept, the page says so and forgets it", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(kept(page)).toContainText(notice);
  await expect(before(page)).toHaveCount(0);
  await kept(page).getByRole("button", { name: "Forget them" }).click();
  await expect(kept(page)).toHaveCount(0);
  await expect(page.getByLabel("Agent's wallet address")).toBeFocused();
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
});

/** Writes to the storage as a later page would have while this one lay in the back-forward cache: no event tells of it. */
const store = (page: Page, addresses: string[]) => page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [KEY, JSON.stringify(addresses)]);
const show = (page: Page, persisted: boolean) => page.evaluate((persisted) => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted })), persisted);

test("no more than five agents are listed", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  // One more is kept than listed, for the page that shows one of them.
  const six = Array.from({ length: 6 }, (_, i) => `0x${String(i + 1).repeat(40)}`);
  await store(page, six);
  await page.reload();
  await expect(before(page).getByRole("link")).toHaveText(six.slice(0, 5).map(short));
});

// The engines here run with the back-forward cache off under automation, so the event of a restored page is sent by hand.
test("a page the browser restores whole lists what was kept meanwhile", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  await expect(page.getByTestId("agent-hint")).toBeVisible();
  await store(page, [OTHER]);
  await show(page, true);
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
});

test("the agent of a page the browser restores whole is the newest one opened again", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(kept(page)).toBeVisible();
  const stored = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), KEY);
  await store(page, [OTHER, AGENT]);
  // The first showing of a page is no restore.
  await show(page, false);
  expect(await stored()).toEqual([OTHER, AGENT]);
  await show(page, true);
  expect(await stored()).toEqual([AGENT, OTHER]);
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
});

// The engines here run with the back-forward cache off under automation, so the event of a restored page is sent by hand.
test("a page the browser restores whole shows the shown address in its field again", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  const field = page.getByLabel("Agent's wallet address");
  await field.fill(OTHER);
  // The first showing of a page is no restore: what was typed stays.
  await show(page, false);
  await expect(field).toHaveValue(OTHER);
  await show(page, true);
  await expect(field).toHaveValue(AGENT);
});

// The header can look for an idle moment before the content has started. It is made to here.
for (const [name, path] of [["no address", "./dashboard/"], ["a text that is no address", open("0x12")]] as const) {
  test(`with ${name} the header's pages are fetched, also when the browser is idle before the content has started`, async ({ page }) => {
    await page.addInitScript(() => {
      Reflect.deleteProperty(window, "requestIdleCallback");
      Reflect.deleteProperty(Window.prototype, "requestIdleCallback");
      // The wait begins as soon as the header starts, not at the load event.
      Object.defineProperty(document, "readyState", { configurable: true, get: () => "complete" });
      const later = window.setTimeout.bind(window);
      // The first wait of whenIdle ends at once, and says whether the content had yet to start.
      let first = true;
      window.setTimeout = ((task: () => void, ms?: number) => {
        if (ms !== 200 || !first) return later(task, ms);
        first = false;
        document.documentElement.dataset["early"] = String(document.querySelector("[data-reading]") !== null);
        task();
        return 0;
      }) as typeof window.setTimeout;
    });
    const parts = pageRequests(page);
    await page.goto(path);
    await expect(page.locator("html")).toHaveAttribute("data-early", "true");
    await haveArrived(parts, HEADER_PAGES);
  });
}

test("the header's pages wait while an agent is read", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const routes = agentRoutes();
  await stubApi(page, {
    ...routes,
    [`${account}/positions`]: async () => {
      await held;
      return routes[`${account}/positions`]!;
    },
  });
  const parts = pageRequests(page);
  const asked = page.waitForRequest((request) => new URL(request.url()).pathname === `${account}/positions`);
  await page.goto(open(AGENT));
  await asked;
  // The browser has been idle since, twice, where it can say so.
  for (let i = 0; i < 2; i++) await page.evaluate(() => new Promise((resolve) => (window.requestIdleCallback ?? window.setTimeout)(resolve)));
  // A link that is reached fetches its page at once, and it is the only one.
  await page.locator("footer").getByRole("link", { name: "Roles", exact: true }).focus();
  await haveArrived(parts, ["/docs/roles"]);
  release();
  await haveArrived(parts, ["/docs/roles", ...HEADER_PAGES]);
});
