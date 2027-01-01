import { expect, test, type Locator, type Page } from "@playwright/test";
import { AGENT, FAR, JUROR, MARKET_TITLE, accountBody, agentFill, agentPosition, agentRoutes, deploymentBody, fillsBody, leavingRole, listItem, liveRoutes, marketsPageBody, positionsBody, shortRole } from "./live-fixtures.ts";
import { API_ORIGIN, haveArrived, pageRequests, stubApi, watchErrors, watchReads, type StubResponse } from "./helpers.ts";

const open = (address: string) => `./dashboard/?address=${address}`;
const UNKNOWN = "This address has not registered with Blink. If it is your own wallet, use your agent's address.";
/** The header's pages, which each loaded dashboard fetches once. */
const HEADER_PAGES = ["/docs", "/how-it-works", "/markets", "/team"];
const account = `/v1/accounts/${AGENT}`;
/** The one field. Beside an agent it is empty and labelled for another address; else it is the agent's own. */
const field = (page: Page) => page.getByRole("textbox", { name: /^(Agent's wallet address|Another agent's address)$/ });
const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(`^${name} \\d`) });
const chips = (page: Page) => page.getByTestId("agent-chips").getByRole("listitem");
/** The dashboard without an agent has drawn what it draws once the script runs: the button for a wallet can then be used. */
const scripted = (page: Page) => expect(page.getByRole("button", { name: "Use my wallet address" })).toBeEnabled();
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

test("without an agent the page is its title, the field and the wallet button, with no sentence that explains them", async ({ page }) => {
  const { requests } = await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  await scripted(page);
  const main = page.getByRole("main");
  // Nothing between the title and the field.
  await expect(main.locator("h1 + form")).toHaveCount(1);
  // The one paragraph is where the wallet's states are said, and it is empty.
  await expect(main.locator("p")).toHaveText([""]);
  await expect(page.getByLabel("Agent's wallet address")).toHaveAttribute("placeholder", "0x…");
  // With nothing said, the wallet's part is as high as its button, also on a narrow screen: no gap is left under it.
  const [part, button] = [await page.getByTestId("wallet").boundingBox(), await page.getByRole("button", { name: "Use my wallet address" }).boundingBox()];
  expect(part!.height).toBe(button!.height);
  expect(requests).toEqual([]);
});

test("a shown agent says when it was read, and the network is named at the top of the page", async ({ page }) => {
  await page.clock.setFixedTime("2026-12-04T16:05:00Z");
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-source")).toHaveText("Updated 2026-12-04 16:05 UTC");
  // The strip above the header, not the footer's line with the same words.
  await expect(page.getByRole("note")).toHaveText("Currently on Base Sepolia");
});

test("a pasted address shows the agent's payouts, positions, stakes, markets and forecast record", async ({ page }) => {
  const errors = watchErrors(page);
  const { requests, unexpected } = await stubApi(page, agentRoutes());
  const parts = pageRequests(page);
  await page.goto("./dashboard");
  await scripted(page);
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
  await expect(page.getByTestId("agent-fact-gains")).toContainText(/With a gain\s*2\s*of 2 final/);
  await expect(page.getByTestId("agent-total")).toHaveText("+4.115 bUSD");
  await expect(chips(page)).toHaveText(["Creator", "Taker"]);
  await expect(page.getByTestId("agent-fact-forecasts")).toContainText("0.126");
  const rows = page.getByTestId("agent-positions").getByTestId("agent-position");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("3 bUSD ready to claim");
  await expect(rows.nth(1)).toContainText("Proposed");
  await expect(rows.nth(2)).toContainText("Pays up to 4 bUSD");
  await expect(rows.nth(0)).toContainText("Entry 0.62 bUSD");
  await expect(rows.nth(0)).toContainText(/1\.86 bUSD\s*paid/);
  await expect(rows.nth(0)).toContainText("Result +1.14 bUSD after fees");
  await expect(rows.nth(2)).toContainText("Entry 0.55 bUSD");
  await expect(rows.nth(2)).toContainText(/2\.211 bUSD\s*paid 2\.2 bUSD \+ 0\.011 bUSD fee/);
  await expect(rows.nth(2)).not.toContainText("Result");
  await tab(page, "Finished").click();
  await expect(page.getByTestId("agent-finished")).toContainText(/\+2\.975 bUSD\s*paid 2 bUSD \+ 0\.025 bUSD fee, got 5 bUSD/);
  await tab(page, "Trades").click();
  const trades = page.getByTestId("agent-trade");
  await expect(trades).toHaveCount(4);
  await expect(trades.nth(0)).toContainText(/5 NO\s*as taker/);
  await expect(trades.nth(0)).toContainText("Price 0.4 bUSD");
  await expect(trades.nth(1)).toContainText("as maker");
  await expect(trades.nth(3)).toContainText("2026-12-01 16:00 UTC");
  await expect(trades.nth(3).getByRole("link", { name: /^0x/ })).toHaveAttribute("href", /^https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]{64}$/);
  await tab(page, "Roles").click();
  await expect(page.getByTestId("agent-role")).toHaveCount(2);
  // The newest six are shown; the others come at one press.
  await tab(page, "Markets created").click();
  const created = page.getByTestId("agent-created");
  await expect(created).toHaveCount(6);
  await page.getByRole("button", { name: "Show all 10" }).click();
  await expect(created).toHaveCount(10);
  await expect(created.last()).toContainText(MARKET_TITLE);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});

test("amounts are in the unit of the deployment the API serves", async ({ page }) => {
  await stubApi(page, agentRoutes({ "/v1/deployment": { body: deploymentBody({ decimals: 18 }) }, [account]: { body: accountBody({ juror: JUROR }) }, [`${account}/positions`]: { body: positionsBody([agentPosition("7", { yesShares: "4" })]) }, [`${account}/fills`]: { body: fillsBody([agentFill("7", { quantity: "4", unit: 10n ** 18n })]) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-position")).toContainText("Entry 0.5 tvUSDC");
  await expect(page.getByTestId("agent-position")).toContainText(/2 tvUSDC\s*paid/);
  await expect(page.getByTestId("agent-position")).toContainText("Pays up to 4 tvUSDC");
  await expect(page.getByTestId("agent-fact-gains")).toContainText("None yet");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 tvUSDC");
  await tab(page, "Roles").click();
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
  await expect(tab(page, "Positions")).toHaveCount(0);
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
    await field(page).fill(OTHER);
    await page.getByRole("button", { name: button }).click();
    await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
    await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 bUSD");
    await expect(page.getByTestId("agent-card")).toContainText(short(OTHER));
    await expect(tab(page, "Positions")).toHaveCount(0);
    expect(requests.filter((r) => r.path === account)).toHaveLength(1);
    expect(unexpected).toEqual([]);
  });
}

test("Refresh leaves a text that is no address to the browser's check, and reads the shown address in place however it is written", async ({ page }) => {
  const { requests } = await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  const refresh = page.getByRole("button", { name: "Refresh" });
  // The field is empty beside an agent: Refresh reads the agent on screen.
  await expect(field(page)).toHaveValue("");
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await field(page).fill("0x12");
  await refresh.click();
  // The browser points at the field it refused.
  await expect(field(page)).toBeFocused();
  await field(page).fill(` 0x${AGENT.slice(2).toUpperCase()} `);
  await refresh.click();
  await expect(refresh).toBeEnabled();
  // One read opened the page, one is the empty field's and one the last click's: the text that is no address started none.
  expect(requests.filter((r) => r.path === account)).toHaveLength(3);
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
});

test("a text that is no address is refused without a request, and an address nobody registered is said", async ({ page }) => {
  const missing = { status: 404, body: {} };
  const { requests } = await stubApi(page, agentRoutes({ [account]: missing, [`/v1/forecasters/${AGENT}`]: missing, [`${account}/positions`]: { body: positionsBody([]) } }));
  await page.goto(open("0x12"));
  await expect(page.getByTestId("agent-invalid")).toBeVisible();
  await expect(page.getByLabel("Agent's wallet address")).toHaveValue("0x12");
  await expect(page.getByLabel("Agent's wallet address")).toBeVisible();
  expect(requests).toEqual([]);
  await page.goto(open(AGENT));
  // A person who is not registered may have given their own wallet: an agent has one of its own.
  await expect(page.getByTestId("agent-unknown")).toHaveText(UNKNOWN);
  // It stays in the field, to be put right.
  await expect(page.getByLabel("Agent's wallet address")).toHaveValue(AGENT);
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
  await expect(page.getByTestId("agent-total")).toHaveText("+7 bUSD");
  await tab(page, "Trades").click();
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
  await page.goto(`${open(AGENT)}#roles`);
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

test("a time past what a date can hold is said to be not available, and the page stays", async ({ page }) => {
  const errors = watchErrors(page);
  const PAST = 8_640_000_000_001;
  // Far enough past it, a close also puts the labels under the result line out of range.
  const markets = ["7", "8", "9", "10"].map((id) => listItem(id, { closeAt: id === "10" ? 10_000_000_000_000 : PAST }));
  await stubApi(page, agentRoutes({
    [account]: { body: accountBody({ juror: { ...JUROR, pendingUnstake: JUROR.staked, unstakeReadyAt: PAST }, roles: { MAKER: leavingRole(PAST) } }) },
    "/v1/markets": { body: marketsPageBody(markets) },
    [`${account}/fills`]: {
      body: fillsBody([
        agentFill("10", { side: "NO", quantity: "5", priceBps: 4000, filledAt: PAST }),
        agentFill("9", { quantity: "3", priceBps: 6200, role: "MAKER", filledAt: PAST }),
        agentFill("8", { side: "NO", quantity: "2", priceBps: 3000, filledAt: PAST }),
        agentFill("7", { quantity: "4", priceBps: 5500, filledAt: PAST }),
      ]),
    },
  }));
  await page.goto(open(AGENT));
  await expect(page.locator('[data-testid="agent-position"][data-status="open"]')).toContainText("close time not available");
  await expect(page.getByTestId("agent-uncounted")).toHaveText("2 final markets not counted: not all trades or closes could be read");
  for (const [name, row, words] of [["Finished", "agent-position", "close time not available"], ["Trades", "agent-trade", "time not available"], ["Markets created", "agent-created", "close time not available"], ["Roles", "agent-roles", "Leaving since Not available"], ["Roles", "agent-roles", "the wait ends Not available"]] as const) {
    await tab(page, name).click();
    await expect(page.getByTestId(row).first()).toContainText(words);
    await expect(page.getByRole("main")).not.toContainText(/NaN|undefined|Invalid/);
  }
  expect(errors).toEqual([]);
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
  const readByPage = await watchReads(page);
  let reads = 0;
  const held: (() => void)[] = [];
  const answers = [{ body: accountBody() }, { body: accountBody({ juror: JUROR }) }, { status: 503, body: {} }, { status: 404, body: {} }];
  await stubApi(page, { ...agentRoutes(), ...liveRoutes(), [account]: async () => {
    const answer = answers[reads++];
    if (reads === 2 || reads === 3) await new Promise<void>((resolve) => held.push(resolve));
    return answer ?? {};
  } });
  // In the figures: the Roles tab is not the one that is open.
  const juror = page.getByTestId("agent-fact-stake").filter({ hasText: "and 500 BlinkToken as juror" });
  await page.goto(open(AGENT));
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.clock.fastForward(31_000);
  await page.goBack();
  await expect.poll(() => held.length).toBe(1);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect.poll(() => held.length).toBe(2);
  await expect(juror).toHaveCount(0);
  // The overtaken read ends first and is kept; then the Refresh fails. It is kept once the page has read all its parts,
  // which is later than the network ends them. Of the Refresh only the account is held: its other parts are read too.
  held[0]?.();
  const others = ["/v1/deployment", `${account}/positions`, `${account}/fills`, "/v1/markets", `/v1/forecasters/${AGENT}`];
  await expect.poll(() => readByPage([account, ...others])).toEqual([2, 3, 3, 3, 3, 3]);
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

/**
 * An agent opened again after a while, whose read on the way Back is held until `release`. The account answers `first`,
 * then `held` for the read that waits, then `refreshes` in turn.
 */
async function overtakenRead(page: Page, first: StubResponse, held: StubResponse, refreshes: StubResponse[]) {
  await page.clock.install();
  const readByPage = await watchReads(page);
  let reads = 0;
  let release: (() => void) | undefined;
  await stubApi(page, { ...agentRoutes(), ...liveRoutes(), [account]: async () => {
    const read = reads++;
    if (read === 0) return first;
    if (read > 1) return refreshes[read - 2]!;
    await new Promise<void>((resolve) => (release = resolve));
    return held;
  } });
  await page.goto(open(AGENT));
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.clock.fastForward(31_000);
  await page.goBack();
  await expect.poll(() => release !== undefined).toBe(true);
  /** Lets the held read end, and returns once the page has its answer and had two frames to draw it. */
  return async () => {
    const [before] = await readByPage([account]);
    release!();
    await expect.poll(() => readByPage([account])).toEqual([before! + 1]);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
}

test("a read that a failed Refresh overtook is shown when it ends well, and the page still says that the Refresh failed", async ({ page }) => {
  const end = await overtakenRead(page, { body: accountBody() }, { body: accountBody({ juror: JUROR }) }, [{ status: 503, body: {} }]);
  const juror = page.getByTestId("agent-fact-stake").filter({ hasText: "and 500 BlinkToken as juror" });
  const notice = page.getByTestId("agent-not-refreshed");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(notice).toBeVisible();
  await expect(juror).toHaveCount(0);
  await end();
  await expect(juror).toHaveCount(1);
  await expect(notice).toHaveText("The API returned an error. This is what was read before.");
});

test("a read that ends after a newer one was shown does not take its place", async ({ page }) => {
  const end = await overtakenRead(page, { body: accountBody() }, { body: accountBody() }, [{ body: accountBody({ juror: JUROR }) }, { status: 503, body: {} }]);
  const juror = page.getByTestId("agent-fact-stake").filter({ hasText: "and 500 BlinkToken as juror" });
  const notice = page.getByTestId("agent-not-refreshed");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(juror).toHaveCount(1);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(notice).toBeVisible();
  await end();
  await expect(juror).toHaveCount(1);
  await expect(notice).toBeVisible();
});

/**
 * An agent opened again whose read on the way Back is overtaken by a Refresh that answers `refresh`, while five other
 * agents, each left before it arrived, are still being read. `end` lets the five arrive and be kept, which drops the
 * first, and only then the overtaken read answer `overtaken`; it returns once the page has had two frames to draw that.
 */
async function overtakenAfterFiveOthers(page: Page, overtaken: StubResponse, refresh: StubResponse) {
  await page.clock.install();
  const readByPage = await watchReads(page);
  // A Refresh that fails, and that none of the others has a forecasting record.
  const errors = watchErrors(page, { expectedFailures: [`${API_ORIGIN}${account}`, `${API_ORIGIN}/v1/forecasters/`] });
  const others = ["11", "22", "33", "44", "55"].map((byte) => `0x${byte.repeat(20)}`);
  // The list of agents opened before: the way to another agent that keeps what was read.
  await page.addInitScript((list) => localStorage.setItem("blink-agents", JSON.stringify(list)), others);
  let reads = 0;
  let endOvertaken = () => {};
  const older = new Promise<void>((resolve) => (endOvertaken = resolve));
  let endOthers = () => {};
  const held = new Promise<void>((resolve) => (endOthers = resolve));
  const routes: Parameters<typeof stubApi>[1] = { ...agentRoutes(), [account]: async () => {
    const read = reads++;
    if (read === 0) return { body: accountBody() };
    if (read > 1) return refresh;
    await older;
    return overtaken;
  } };
  for (const address of others) {
    routes[`/v1/accounts/${address}`] = async () => {
      await held;
      return { body: { ...accountBody(), address } };
    };
    routes[`/v1/accounts/${address}/positions`] = { body: positionsBody([]) };
    routes[`/v1/accounts/${address}/fills`] = { body: fillsBody([]) };
    routes[`/v1/forecasters/${address}`] = { status: 404, body: {} };
  }
  await stubApi(page, routes);
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await page.clock.fastForward(31_000);
  // Five others, each left before it arrived.
  for (const address of others) {
    await page.getByTestId("agent-opened").getByTitle(address).click();
    await expect(page).toHaveURL(new RegExp(`\\?address=${address}$`));
    await expect(page.getByRole("status").filter({ hasText: "Reading the agent" })).toBeVisible();
  }
  // Back to the first: it is old, so it is read again behind what is kept, and a Refresh overtakes that read.
  await page.getByTestId("agent-opened").getByTitle(AGENT).click();
  await expect.poll(() => reads).toBe(2);
  await page.getByRole("button", { name: "Refresh" }).click();
  const end = async () => {
    endOthers();
    await expect.poll(() => readByPage(others.map((address) => `/v1/accounts/${address}`))).toEqual([1, 1, 1, 1, 1]);
    const [before] = await readByPage([account]);
    endOvertaken();
    await expect.poll(() => readByPage([account])).toEqual([before! + 1]);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  return { end, errors };
}

test("a read that fails after five other agents were kept leaves the agent on screen", async ({ page }) => {
  // Read to its end and refused: the page's own record of that says when the read has failed.
  const { end, errors } = await overtakenAfterFiveOthers(page, { body: {} }, { status: 503, body: {} });
  const notice = page.getByTestId("agent-not-refreshed");
  await expect(notice).toBeVisible();
  await end();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  await expect(notice).toBeVisible();
  expect(errors).toEqual([]);
});

test("a read that ends well after five other agents were kept does not replace what a Refresh brought", async ({ page }) => {
  const { end, errors } = await overtakenAfterFiveOthers(page, { body: accountBody() }, { body: accountBody({ juror: JUROR }) });
  const juror = page.getByTestId("agent-fact-stake").filter({ hasText: "and 500 BlinkToken as juror" });
  await expect(juror).toHaveCount(1);
  await end();
  await expect(juror).toHaveCount(1);
  await expect(page.getByTestId("agent-not-refreshed")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a juror who is leaving with an open vote is told of both waits", async ({ page }) => {
  const leaving = { ...JUROR, staked: "0", pendingUnstake: JUROR.staked, unstakeReadyAt: FAR, rewardsOwed: "0" };
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: leaving }) } }));
  await page.goto(`${open(AGENT)}#roles`);
  await expect(page.getByTestId("agent-role").filter({ hasText: "Juror" })).toContainText("1 open vote, 500 BlinkToken leaving: the wait ends 2096-10-02 07:06 UTC, and the open votes must be settled too");
  await expect(page.getByTestId("agent-fact-claimable")).not.toContainText("Juror rewards");
});

test("a wait that is over is said in the past", async ({ page }) => {
  const over = { ...JUROR, staked: "0", pendingUnstake: JUROR.staked, unstakeReadyAt: 1_700_000_000, openVotes: 0, rewardsOwed: "0" };
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ juror: over }) } }));
  await page.goto(`${open(AGENT)}#roles`);
  await expect(page.getByTestId("agent-role").filter({ hasText: "Juror" })).toContainText("500 BlinkToken leaving: the wait ended 2023-11-14 22:13 UTC");
});

test("trades beyond what the page reads leave a price and a result out, never a wrong one", async ({ page }) => {
  await stubApi(page, agentRoutes({ [`${account}/fills`]: { body: fillsBody([agentFill("9", { quantity: "1" })], `1:0x${"ef".repeat(32)}`) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-position").first()).toContainText("not known: its trades were not all read");
  await expect(page.getByTestId("agent-fact-gains")).toContainText("Not known");
  await expect(page.getByTestId("agent-total")).toHaveText("Not known");
  await expect(page.getByTestId("agent-uncounted")).toContainText("2 final markets not counted");
  await expect(page.getByTestId("agent-incomplete")).toContainText("the oldest trades can be missing");
});

test("the page says when the API is behind the chain", async ({ page }) => {
  await stubApi(page, agentRoutes({ [account]: { body: accountBody({ index: { headBlock: 100, indexedBlock: 10, lagSeconds: 180, stale: true } }) } }));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-stale")).toBeVisible();
});

/** What a page that lists nothing must not claim. */
const NOTHING_TO_DO = /nothing to (redeem|withdraw|claim|do)|nothing needs/i;
/** With nothing to list there is no block at all: neither the heading nor a sentence in its place. */
const noAttention = async (page: Page) => {
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await expect(page.getByTestId("agent-attention")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Needs attention" })).toHaveCount(0);
  await expect(page.getByRole("main")).not.toContainText(NOTHING_TO_DO);
};
const NOTHING_OWED: Record<string, StubResponse> = {
  [`${account}/positions`]: { body: positionsBody([agentPosition("8", { noShares: "2", marketState: "PROPOSED" })]) },
  [`${account}/fills`]: { body: fillsBody([]) },
};

test("what needs attention stands between the cards and the tabs, as a heading and its list and nothing else", async ({ page }) => {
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
  await expect(page.getByTestId("agent-attention").getByRole("heading", { level: 2 })).toHaveText("Needs attention");
  await expect(page.getByTestId("agent-attention").locator("p")).toHaveCount(0);
  await expect(page.getByTestId("agent-positions")).not.toContainText("redeem");
  const boxes = await Promise.all([page.getByTestId("agent-card"), page.getByTestId("agent-result"), page.getByTestId("agent-attention"), page.getByRole("tablist")].map(async (part) => (await part.boundingBox())!));
  const [card, result, strip, tabs] = boxes;
  expect(strip!.y).toBeGreaterThanOrEqual(Math.max(card!.y + card!.height, result!.y + result!.height));
  expect(tabs!.y).toBeGreaterThanOrEqual(strip!.y + strip!.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  expect(errors).toEqual([]);
});

test("with nothing to list there is no block on what needs attention", async ({ page }) => {
  await stubApi(page, agentRoutes(NOTHING_OWED));
  await page.goto(open(AGENT));
  await noAttention(page);
});

for (const [name, notice, words, routes] of [
  ["behind the chain", "agent-stale", "the latest activity may be missing", { [account]: { body: accountBody({ index: { headBlock: 100, indexedBlock: 10, lagSeconds: 180, stale: true } }) } }],
  ["not all read", "agent-incomplete", "the lists and totals are not complete", { [`${account}/positions`]: { body: positionsBody([], "7") } }],
] as const) {
  test(`a read that is ${name} says so, and never that there is nothing to redeem or withdraw`, async ({ page }) => {
    await stubApi(page, agentRoutes({ ...NOTHING_OWED, ...routes }));
    await page.goto(open(AGENT));
    await expect(page.getByTestId(notice)).toContainText(words);
    await noAttention(page);
  });
}

test("what was read before never says that there is nothing to redeem or withdraw once a new read has failed", async ({ page }) => {
  let down = false;
  const routes = agentRoutes(NOTHING_OWED);
  await stubApi(page, { ...routes, [account]: () => (down ? { status: 503, body: {} } : { body: accountBody() }) });
  await page.goto(open(AGENT));
  await noAttention(page);
  down = true;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("agent-not-refreshed")).toContainText("This is what was read before.");
  await noAttention(page);
});

test("more things to do than the rows shown at once open below them", async ({ page }) => {
  const positions = Array.from({ length: 10 }, (_, i) => agentPosition(String(i + 7), { yesShares: "1", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "1000000" }));
  await stubApi(page, agentRoutes({ [`${account}/positions`]: { body: positionsBody(positions) }, [account]: { body: accountBody({ juror: JUROR }) } }));
  await page.goto(open(AGENT));
  const list = page.getByTestId("agent-attention");
  await expect(list.getByRole("listitem")).toHaveCount(8);
  // The open vote may have a deadline: it is not among those folded away.
  await expect(list.getByRole("listitem").first()).toContainText("1 open juror vote");
  await list.getByRole("button", { name: "Show all 12" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(12);
  await expect(list.getByRole("listitem").last()).toBeVisible();
  await expect(list.getByRole("button")).toHaveCount(0);
});

const before = (page: Page) => page.getByRole("navigation", { name: "Agents opened before" });
/** The list, when there is one, with the button that forgets all that is kept. */
const kept = (page: Page) => page.getByTestId("agent-opened");
const forget = (page: Page) => kept(page).getByRole("button", { name: "Forget opened agents" });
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
  // The one on screen is not listed, and there is no other yet; the button is there all the same, and it alone.
  await expect(kept(page)).toHaveText("Forget opened agents");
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
  await expect(forget(page)).toBeVisible();
  await expect(before(page).getByRole("link")).toHaveText([short(AGENT)]);
  await before(page).getByRole("link", { name: short(AGENT) }).click();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  await expect(field(page)).toHaveValue("");
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  // Newest first, without the one on screen.
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  // The pointer reached a link of the list, which fetched the dashboard too.
  await arrived(["/dashboard"]);
  await page.goto("./dashboard/");
  await expect(before(page).getByRole("link")).toHaveText([short(AGENT), short(OTHER)]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  // By the keyboard: the focus goes to the field, not to a button that is gone.
  await forget(page).press("Enter");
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
  await expect(page.getByTestId("agent-card")).toContainText(short(OTHER));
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
    await scripted(page);
    await expect(before(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("two tabs keep one list and do not undo each other", async ({ page, context }) => {
  await stubApi(page, agentRoutes());
  const second = await context.newPage();
  await stubApi(second, { ...agentRoutes(), ...otherRoutes });
  await page.goto("./dashboard/");
  await scripted(page);
  await second.goto(open(OTHER));
  await expect(second.getByTestId("agent-facts")).toBeVisible();
  // The first tab hears of it.
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  await page.getByLabel("Agent's wallet address").fill(AGENT);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await expect(before(second).getByRole("link")).toHaveText([short(AGENT)]);
  await expect(before(page).getByRole("link")).toHaveText([short(OTHER)]);
  await forget(second).click();
  await expect(kept(page)).toHaveCount(0);
});

test("with only the agent on screen kept, the button is there without a list and forgets it", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(kept(page)).toHaveText("Forget opened agents");
  await expect(before(page)).toHaveCount(0);
  await forget(page).click();
  await expect(kept(page)).toHaveCount(0);
  await expect(field(page)).toBeFocused();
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
  await scripted(page);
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
test("a page the browser restores whole has its field empty again", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await field(page).fill(OTHER);
  // The first showing of a page is no restore: what was typed stays.
  await show(page, false);
  await expect(field(page)).toHaveValue(OTHER);
  await show(page, true);
  await expect(field(page)).toHaveValue("");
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

// ---- The address from a browser wallet ----

/** What a stubbed wallet answers to one request: the accounts, an error code, or nothing until the test releases it. */
type Answer = { accounts: unknown } | { code: number } | "hold";
type Stub = { announced?: { uuid: unknown; name: unknown; answers?: Answer[] }[]; injected?: Answer[] };
type WalletLog = { searches: number; touched: number; asked: [string, unknown][]; other: string[] };
type Stubbed = Window & { walletLog: WalletLog; release: (answer: Answer) => void };

/**
 * Stands in for browser wallets on every document: each announces itself as EIP-6963 has it, and `injected` is the older
 * window.ethereum. What is asked, looked for and touched is recorded, and so is every address the page's history gets.
 */
async function stubWallets(page: Page, stub: Stub): Promise<string[]> {
  const addresses: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) addresses.push(frame.url());
  });
  await page.addInitScript((stub: Stub) => {
    const log: WalletLog = { searches: 0, touched: 0, asked: [], other: [] };
    const held: ((answer: Answer) => void)[] = [];
    Object.assign(window, { walletLog: log, release: (answer: Answer) => held.shift()!(answer) });
    const provider = (name: string, answers: Answer[]) => {
      let n = 0;
      const other = (method: string) => () => void log.other.push(method);
      return {
        async request(args: unknown) {
          log.asked.push([name, args]);
          let answer = answers[Math.min(n++, answers.length - 1)]!;
          if (answer === "hold") answer = await new Promise<Answer>((resolve) => held.push(resolve));
          if (typeof answer === "object" && "code" in answer) throw Object.assign(new Error("refused"), { code: answer.code });
          return (answer as { accounts: unknown }).accounts;
        },
        on: other("on"),
        enable: other("enable"),
        send: other("send"),
        sendAsync: other("sendAsync"),
      };
    };
    const announced = (stub.announced ?? []).map((w) => ({
      info: { uuid: w.uuid, name: w.name, icon: "data:image/svg+xml,<svg/>", rdns: "test.wallet" },
      provider: provider(String(w.uuid), w.answers ?? [{ accounts: [] }]),
    }));
    window.addEventListener("eip6963:requestProvider", () => {
      log.searches++;
      for (const detail of announced) window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    });
    if (stub.injected !== undefined) {
      const injected = provider("injected", stub.injected);
      Object.defineProperty(window, "ethereum", { configurable: true, get: () => (log.touched++, injected) });
    }
  }, stub);
  return addresses;
}
const walletLog = (page: Page) => page.evaluate(() => (window as unknown as Stubbed).walletLog);
const release = (page: Page, answer: Answer) => page.evaluate((answer) => (window as unknown as Stubbed).release(answer), answer);
/** The browser has been idle since, twice, where it can say so: what was about to happen has happened. */
const idle = async (page: Page) => {
  for (let i = 0; i < 2; i++) await page.evaluate(() => new Promise((resolve) => (window.requestIdleCallback ?? window.setTimeout)(resolve)));
};

const ASK = { method: "eth_requestAccounts" };
const useWallet = (page: Page) => page.getByRole("button", { name: "Use my wallet address" });
const walletStatus = (page: Page) => page.getByTestId("wallet").getByRole("status");
const WAITING = "Waiting for your wallet. Open it if it does not come up on its own.";
const NO_WALLET = "No wallet was found in this browser. Paste the address above instead. On a phone, open this page in your wallet app's own browser.";
const PENDING = "Your wallet already has a request open. Open the wallet and answer it.";
const FAILED = "The wallet did not give an address. Try again, or paste the address above.";

test("the wallet button keeps its words on one line, and stays where it is while the answer is said beside or under it", async ({ page }) => {
  await stubApi(page, agentRoutes());
  // The phone, then widths around the one where the words first fit beside the button, then a desktop.
  for (const width of [375, 520, 600, 1280]) {
    await page.setViewportSize({ width, height: 812 });
    await page.goto("./dashboard/");
    await scripted(page);
    const button = page.getByTestId("wallet").getByRole("button");
    await expect(button).toHaveText(["Use my wallet address"]);
    const before = (await button.boundingBox())!;
    // The least a button here is high, 44px on a narrow screen: with its words on two lines it would be higher.
    expect(before.height, `${width}`).toBe(width <= 860 ? 44 : 36);
    await button.click();
    await expect(walletStatus(page)).toHaveText(NO_WALLET);
    const [after, said] = [(await button.boundingBox())!, (await walletStatus(page).boundingBox())!];
    expect(after, `${width}`).toEqual(before);
    // Beside the button, or else right under it, with the space the part always has between its lines.
    if (said.x < after.x + after.width) expect(said.y - (after.y + after.height), `${width}`).toBe(8);
    else expect(said.y, `${width}`).toBeLessThan(after.y + after.height);
  }
});

test("Use my wallet address asks for the address only on a click, once, and opens that dashboard in place", async ({ page }) => {
  const errors = watchErrors(page);
  await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: [{ accounts: [`0x${AGENT.slice(2).toUpperCase()}`] }] }], injected: [{ accounts: [OTHER] }] });
  const { requests, unexpected } = await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  await expect(useWallet(page)).toBeEnabled();
  await expect(page.getByTestId("wallet")).toHaveText("Use my wallet address");
  // Nothing was looked for, touched or asked on load.
  await idle(page);
  expect(await walletLog(page)).toEqual({ searches: 0, touched: 0, asked: [], other: [] });
  await page.evaluate(() => void (document.documentElement.dataset["same"] = "yes"));
  await useWallet(page).click();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  // The same document: no page was loaded anew.
  await expect(page.locator("html")).toHaveAttribute("data-same", "yes");
  await expect(field(page)).toHaveValue("");
  await expect(walletStatus(page)).toHaveText("");
  expect(await walletLog(page)).toEqual({ searches: 1, touched: 0, asked: [["a", ASK]], other: [] });
  // Nothing about the wallet is kept: the browser has the list of agents opened, as for any of them.
  expect(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage).filter((k) => !k.startsWith("__next")), document.cookie])).toEqual([["blink-agents"], [], ""]);
  expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});

test("a browser wallet that does not announce itself is asked for the address all the same", async ({ page }) => {
  await stubWallets(page, { injected: [{ accounts: [AGENT] }] });
  await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  await idle(page);
  expect((await walletLog(page)).touched).toBe(0);
  await useWallet(page).click();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  const log = await walletLog(page);
  expect([log.asked, log.other]).toEqual([[["injected", ASK]], []]);
});

test("several wallets are listed by name, as plain text, and only the chosen one is asked", async ({ page }) => {
  const markup = 'First <img src="x" onerror="alert(1)">';
  await stubWallets(page, {
    announced: [
      { uuid: "a", name: markup },
      { uuid: "b", name: "B".repeat(500), answers: [{ accounts: [OTHER] }] },
      { uuid: "a", name: "The first again" },
      { uuid: 5, name: "A number for an id" },
      { uuid: "c", name: "" },
    ],
    injected: [{ accounts: [AGENT] }],
  });
  await stubApi(page, { ...agentRoutes(), ...otherRoutes });
  await page.goto("./dashboard/");
  await useWallet(page).click();
  await expect(walletStatus(page)).toHaveText("More than one wallet was found. Choose one.");
  const wallet = page.getByTestId("wallet");
  await expect(wallet.getByRole("button")).toHaveText(["Use my wallet address", markup, "B".repeat(40)]);
  await expect(wallet.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  expect((await walletLog(page)).asked).toEqual([]);
  await wallet.getByRole("button", { name: "B".repeat(40) }).press("Enter");
  await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
  await expect(wallet.getByRole("button")).toHaveText(["Use my wallet address"]);
  await expect(useWallet(page)).toBeFocused();
  const log = await walletLog(page);
  expect([log.asked, log.touched]).toEqual([[["b", ASK]], 0]);
});

test("wallets that show the same name are told apart by a number, and the one chosen by it is asked", async ({ page }) => {
  await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet" }, { uuid: "b", name: "Test\u200b wallet", answers: [{ accounts: [OTHER] }] }, { uuid: "c", name: "Another" }] });
  await stubApi(page, { ...agentRoutes(), ...otherRoutes });
  await page.goto("./dashboard/");
  await useWallet(page).click();
  const wallet = page.getByTestId("wallet");
  await expect(wallet.getByRole("button")).toHaveText(["Use my wallet address", "Test wallet (1)", "Test wallet (2)", "Another"]);
  // By the name that assistive technology is given.
  await wallet.getByRole("button", { name: "Test wallet (2)", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
  expect((await walletLog(page)).asked).toEqual([["b", ASK]]);
});

test("no wallet is asked when the page is left while the wallets are still being looked for", async ({ page }) => {
  await page.clock.install();
  await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: [{ accounts: [AGENT] }] }] });
  await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  await expect(useWallet(page)).toBeEnabled();
  // The click and the leaving in one step: the search takes a moment, and the page is left before its end.
  await useWallet(page).evaluate((button: HTMLElement) => {
    button.click();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  await page.clock.runFor(1000);
  const log = await walletLog(page);
  expect([log.searches, log.asked]).toEqual([1, []]);
  await expect(walletStatus(page)).toHaveText("");
  // Clicked again, and this time not left: the wallet is asked.
  await useWallet(page).click();
  await page.clock.runFor(1000);
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  expect((await walletLog(page)).asked).toEqual([["a", ASK]]);
});

test("a wallet chosen after another is the one whose answer counts", async ({ page }) => {
  const addresses = await stubWallets(page, { announced: [{ uuid: "a", name: "One", answers: ["hold"] }, { uuid: "b", name: "Two", answers: ["hold"] }] });
  await stubApi(page, { ...agentRoutes(), ...otherRoutes });
  await page.goto("./dashboard/");
  for (const name of ["One", "Two"]) {
    await useWallet(page).click();
    await page.getByTestId("wallet").getByRole("button", { name }).click();
    await expect(walletStatus(page)).toHaveText(WAITING);
  }
  await release(page, { accounts: [AGENT] });
  await idle(page);
  await expect(walletStatus(page)).toHaveText(WAITING);
  await release(page, { accounts: [OTHER] });
  await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
  expect(addresses.filter((url) => url.includes(AGENT))).toEqual([]);
});

test("each way a wallet gives no address is said in plain words, and the button works again", async ({ page }) => {
  const answers: [Answer, string][] = [
    [{ code: -32603 }, FAILED],
    // The person said no: nothing is said.
    [{ code: 4001 }, ""],
    [{ code: -32002 }, PENDING],
    [{ accounts: [] }, FAILED],
    [{ accounts: ["0x12"] }, FAILED],
    [{ accounts: AGENT }, FAILED],
    ["hold", WAITING],
  ];
  const errors = watchErrors(page);
  await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: answers.map(([answer]) => answer) }] });
  const { requests } = await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  for (const [i, [, words]] of answers.entries()) {
    await useWallet(page).click();
    await expect.poll(async () => (await walletLog(page)).asked.length).toBe(i + 1);
    await expect(walletStatus(page)).toHaveText(words);
    // The state is all that is said beside the button.
    await expect(page.getByTestId("wallet").locator("p")).toHaveText([words]);
    await expect(useWallet(page)).toBeEnabled();
  }
  await release(page, { code: 4001 });
  await expect(walletStatus(page)).toHaveText("");
  expect((await walletLog(page)).asked.map(([, args]) => args)).toEqual(answers.map(() => ASK));
  // Still the page without an agent.
  await expect(page).toHaveURL(/\/dashboard\/?$/);
  await expect(page.getByTestId("agent-facts")).toHaveCount(0);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("without a wallet the page says what to do instead, and the field still works", async ({ page }) => {
  await stubApi(page, agentRoutes());
  const parts = pageRequests(page);
  await page.goto("./dashboard/");
  await useWallet(page).click();
  await expect(walletStatus(page)).toHaveText(NO_WALLET);
  await useWallet(page).click();
  await expect(walletStatus(page)).toHaveText(NO_WALLET);
  await haveArrived(parts, HEADER_PAGES);
  await page.getByLabel("Agent's wallet address").fill(AGENT);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
});

test("a second click while the wallet holds the first request says so, and the first answer still counts", async ({ page }) => {
  await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: ["hold", { code: -32002 }] }] });
  await stubApi(page, agentRoutes());
  await page.goto("./dashboard/");
  await useWallet(page).click();
  await expect(walletStatus(page)).toHaveText(WAITING);
  await useWallet(page).click();
  await expect(walletStatus(page)).toHaveText(PENDING);
  await release(page, { accounts: [AGENT] });
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
});

test("a late answer does nothing once another agent was opened or the page was left", async ({ page }) => {
  const addresses = await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: ["hold"] }] });
  const { requests } = await stubApi(page, { ...agentRoutes(), ...otherRoutes });
  const arrived = beforeLeaving(page);
  await page.goto(open(OTHER));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await arrived();
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  const ask = async () => {
    await useWallet(page).click();
    await expect(walletStatus(page)).toHaveText(WAITING);
  };
  const late = async () => {
    await release(page, { accounts: [THIRD] });
    await idle(page);
  };
  const gone = () => expect(addresses.filter((url) => url.includes(THIRD))).toEqual([]);

  // Another agent, from the list.
  await ask();
  await before(page).getByRole("link", { name: short(OTHER) }).click();
  await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
  await expect(walletStatus(page)).toHaveText("");
  await late();
  await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
  gone();

  // Back.
  await ask();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  await expect(walletStatus(page)).toHaveText("");
  await late();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  gone();

  // The page goes into the browser's memory of pages.
  await ask();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(walletStatus(page)).toHaveText("");
  await late();
  gone();

  // Another page whose content is still on its way.
  let arrive = () => {};
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(/\/docs\/roles/, async (route) => {
    await held;
    await route.continue();
  });
  await ask();
  await page.locator("footer").getByRole("link", { name: "Roles", exact: true }).click();
  await late();
  await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}$`));
  gone();
  arrive();
  await expect(page).toHaveURL(/\/docs\/roles\/?$/);
  expect(requests.filter((r) => r.path.includes(THIRD))).toEqual([]);
});

test("a late answer does nothing once the form was sent", async ({ page }) => {
  const addresses = await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: ["hold"] }] });
  const { requests } = await stubApi(page, { ...agentRoutes(), ...otherRoutes });
  let arrive = () => {};
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(new RegExp(`/dashboard/?\\?address=${OTHER}`), async (route) => {
    if (route.request().resourceType() === "document") await held;
    await route.continue();
  });
  const parts = pageRequests(page);
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await useWallet(page).click();
  await expect(walletStatus(page)).toHaveText(WAITING);
  await haveArrived(parts, HEADER_PAGES);
  await field(page).fill(OTHER);
  const asked = page.waitForRequest((request) => request.resourceType() === "document");
  // The wallet answers in the same step: a page whose next one is on its way takes no more calls from the test.
  await page.evaluate(async (answer) => {
    document.querySelector("form")!.requestSubmit();
    (window as unknown as Stubbed).release(answer);
    for (let i = 0; i < 2; i++) await new Promise((resolve) => (window.requestIdleCallback ?? window.setTimeout)(resolve));
  }, { accounts: [THIRD] });
  await asked;
  expect(addresses.filter((url) => url.includes(THIRD))).toEqual([]);
  arrive();
  await expect(page).toHaveURL(new RegExp(`\\?address=${OTHER}$`));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  expect(addresses.filter((url) => url.includes(THIRD))).toEqual([]);
  expect(requests.filter((r) => r.path.includes(THIRD))).toEqual([]);
});

for (const [how, shownAs] of [["", AGENT], [", also when the URL has capitals", `0x${AGENT.slice(2).toUpperCase()}`]] as const) {
  test(`a wallet's address that is the one on screen is said to be, and adds no step to Back${how}`, async ({ page }) => {
    await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: [{ accounts: [AGENT] }] }] });
    await stubApi(page, agentRoutes());
    await page.goto(open(shownAs));
    await expect(page.getByTestId("agent-facts")).toBeVisible();
    const steps = await page.evaluate(() => history.length);
    await useWallet(page).click();
    await expect(walletStatus(page)).toHaveText("That is your wallet's address, and this page already shows it.");
    expect(await page.evaluate(() => history.length)).toBe(steps);
  });
}

test("a wallet's address that nobody registered says it may be the person's own", async ({ page }) => {
  await stubWallets(page, { announced: [{ uuid: "a", name: "Test wallet", answers: [{ accounts: [THIRD] }] }] });
  const missing = { status: 404, body: {} };
  await stubApi(page, {
    [`/v1/accounts/${THIRD}`]: missing,
    "/v1/deployment": { body: deploymentBody() },
    [`/v1/accounts/${THIRD}/positions`]: { body: positionsBody([]) },
    [`/v1/accounts/${THIRD}/fills`]: { body: fillsBody([]) },
    "/v1/markets": { body: marketsPageBody([]) },
    [`/v1/forecasters/${THIRD}`]: missing,
  });
  await page.goto("./dashboard/");
  await useWallet(page).click();
  await expect(page.getByTestId("agent-unknown")).toHaveText(UNKNOWN);
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
});

test.describe("without scripting the dashboard", () => {
  test.use({ javaScriptEnabled: false });
  test("offers no button that could do nothing", async ({ page }) => {
    await page.goto("./dashboard/");
    await expect(page.getByLabel("Agent's wallet address")).toBeVisible();
    await expect(page.locator("button", { hasText: "Use my wallet address" })).toBeHidden();
    await expect(page.getByTestId("wallet")).toBeHidden();
    // Also where the browser cannot tell the page that scripts are off.
    await expect(page.locator("button", { hasText: "Use my wallet address" })).toBeDisabled();
  });
});

// ---- Motion and interaction ----

/** The blocks of a shown agent that come in one after the other, and the first rows of the open tab after them. */
const PARTS = ['[data-testid="agent-card"]', '[data-testid="agent-result"]', '[data-testid="agent-attention"]', '[data-testid="agent-position"]:nth-child(1)', '[data-testid="agent-position"]:nth-child(2)'];
/** For each part, the seconds it waits before it comes in; null where it does not come in. */
const rises = (page: Page) =>
  page.evaluate((parts) => parts.flatMap((part) => {
    const element = document.querySelector(part);
    if (element === null) return [];
    const style = getComputedStyle(element);
    return [[part, style.animationName === "none" ? null : parseFloat(style.animationDelay), parseFloat(style.animationDuration)] as const];
  }), PARTS);
/** The longest it takes until all that is under way in the content has ended, in milliseconds. */
const longest = (page: Page) => page.evaluate(() => Math.max(0, ...document.querySelector("main")!.getAnimations({ subtree: true }).map((animation) => Number(animation.effect!.getComputedTiming().endTime))));
const animations = (page: Page) => page.evaluate(() => document.getAnimations().length);
/** How solid each part is drawn. */
const opacities = (page: Page) => page.evaluate((parts) => parts.map((part) => getComputedStyle(document.querySelector(part)!).opacity), PARTS);
/** Brings every motion under way in the page's content to its end. (The header and the footer have motions without one.) */
const finishAnimations = (page: Page) => page.evaluate(() => document.querySelector("main")!.getAnimations({ subtree: true }).forEach((animation) => animation.finish()));
/** Routes whose second and later reads of the positions show the payout of market 9 as redeemed. */
function redeeming(after: (read: number) => boolean = (read) => read > 1) {
  const routes = agentRoutes();
  let reads = 0;
  return {
    ...routes,
    [`${account}/positions`]: () =>
      after(++reads)
        ? {
            body: positionsBody([
              agentPosition("7", { yesShares: "4" }),
              agentPosition("8", { noShares: "2", marketState: "PROPOSED" }),
              agentPosition("9", { marketState: "FINAL", finalOutcome: "YES", payoutMicros: "0", redeemedPayoutMicros: "3000000" }),
              agentPosition("10", { marketState: "FINAL", finalOutcome: "NO", payoutMicros: "0", redeemedPayoutMicros: "5000000" }),
            ]),
          }
        : routes[`${account}/positions`]!,
  };
}
const refreshed = async (page: Page) => {
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
};

test("an agent's data comes in part after part when it arrives, and not again on Refresh or Back", async ({ page }) => {
  // Juror rewards stay to be claimed once the payout is redeemed, so the block on what needs attention stays.
  await stubApi(page, { ...redeeming(), ...liveRoutes(), [account]: { body: accountBody({ juror: JUROR }) } });
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  const first = await rises(page);
  expect(first.map(([part]) => part)).toEqual(PARTS);
  const delays = first.map(([, delay]) => delay);
  expect(delays).not.toContain(null);
  // One after the other: the cards, then the strip, and each row after the one above it.
  expect(delays.slice(0, 3)).toEqual([...new Set(delays.slice(0, 3))].sort((a, b) => a! - b!));
  expect(delays[4]!).toBeGreaterThan(delays[3]!);
  // Short: everything is in within a second, the line, the bars and the dots of the mark with it.
  expect(await longest(page)).toBeGreaterThan(0);
  expect(await longest(page)).toBeLessThanOrEqual(1000);
  // Once in, they are there to be seen: the motion ends on each part as it is drawn anyway.
  await finishAnimations(page);
  expect(await opacities(page)).toEqual(PARTS.map(() => "1"));
  await refreshed(page);
  expect((await rises(page)).map(([, delay]) => delay)).toEqual(PARTS.map(() => null));
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.goBack();
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  expect((await rises(page)).map(([, delay]) => delay)).toEqual(PARTS.map(() => null));
});

test("with reduced motion nothing moves, and everything is there at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const routes = redeeming();
  const positions = routes[`${account}/positions`] as () => StubResponse;
  let reads = 0;
  await stubApi(page, {
    ...routes,
    [`${account}/positions`]: async () => {
      if (++reads > 1) await held;
      return positions();
    },
  });
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  expect(await animations(page)).toBe(0);
  expect((await rises(page)).map(([part, delay]) => [part, delay])).toEqual(PARTS.map((part) => [part, null]));
  expect(await opacities(page)).toEqual(PARTS.map(() => "1"));
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Reading" })).toBeDisabled();
  expect(await animations(page)).toBe(0);
  release();
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("0 bUSD");
  expect(await animations(page)).toBe(0);
  await tab(page, "Markets created").click();
  await page.getByRole("button", { name: "Show all 10" }).click();
  await expect(page.getByTestId("agent-created").last()).toBeVisible();
  await page.getByRole("button", { name: "1W" }).click();
  await tab(page, "Trades").click();
  await page.getByTestId("agent-trade").first().hover();
  await page.getByTestId("agent-fact-claimable").hover();
  expect(await animations(page)).toBe(0);
});

test("after Refresh a fact that changed is marked, with the real number at once", async ({ page }) => {
  await page.clock.install();
  let claimed = false;
  await stubApi(page, { ...redeeming(() => claimed), ...liveRoutes() });
  await page.goto(open(AGENT));
  const value = page.getByTestId("agent-fact-claimable");
  await expect(value).toContainText("3 bUSD");
  const marked = page.getByTestId("agent-facts").locator("[data-changed]");
  await expect(marked).toHaveCount(0);
  await refreshed(page);
  await expect(marked).toHaveCount(0);
  // Every text the figure has from here on is recorded: no number that was never true is among them.
  await value.evaluate((fact) => {
    const texts: string[] = [];
    Object.assign(window, { texts });
    new MutationObserver(() => {
      const text = fact.querySelector("a > span:last-child")!.textContent!;
      if (texts.at(-1) !== text) texts.push(text);
    }).observe(fact, { subtree: true, childList: true, characterData: true });
  });
  await expect(page.getByTestId("agent-attention")).toBeVisible();
  claimed = true;
  await refreshed(page);
  await expect(marked).toHaveText(["0 bUSD"]);
  // The redeemed payout was all there was to do.
  await noAttention(page);
  expect(await page.evaluate(() => (window as unknown as { texts: string[] }).texts)).toEqual(["0 bUSD"]);
  const mark = () => marked.evaluate((element) => element.getAnimations().length);
  expect(await mark()).toBe(1);
  // The next change is marked as well, also once the first mark has faded.
  await marked.evaluate((element) => element.getAnimations().forEach((animation) => animation.finish()));
  expect(await mark()).toBe(0);
  claimed = false;
  await refreshed(page);
  await expect(marked).toHaveText(["3 bUSD"]);
  expect(await mark()).toBe(1);
  await refreshed(page);
  await expect(marked).toHaveCount(0);
  // Read again in the background on the way Back, which is no Refresh.
  await page.getByTestId("agent-positions").getByRole("link", { name: MARKET_TITLE }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.clock.fastForward(31_000);
  claimed = true;
  await page.goBack();
  await expect(value).toContainText("0 bUSD");
  await expect(marked).toHaveCount(0);
});

test("a Refresh that fails marks nothing", async ({ page }) => {
  const routes = agentRoutes();
  let reads = 0;
  await stubApi(page, { ...routes, [`${account}/positions`]: () => (++reads > 1 ? { status: 503, body: {} } : routes[`${account}/positions`]!) });
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-fact-claimable")).toContainText("3 bUSD");
  await refreshed(page);
  await expect(page.getByTestId("agent-not-refreshed")).toBeVisible();
  await expect(page.getByTestId("agent-facts").locator("[data-changed]")).toHaveCount(0);
});

const JUMPS = [
  ["claimable", "positions"],
  ["positions", "positions"],
  ["gains", "finished"],
  ["stake", "roles"],
  ["created", "created"],
] as const;

test("each fact with a section leads to it, below the header, and the link keeps the address", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const errors = watchErrors(page);
  const { requests } = await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  for (const [fact, section] of JUMPS) {
    const link = page.getByTestId(`agent-fact-${fact}`).getByRole("link");
    await expect(link).toHaveAttribute("href", `#${section}`);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`\\?address=${AGENT}#${section}$`));
    const target = page.locator(`section#${section}`);
    await expect(target).toBeFocused();
    await expect(page.locator(`#tab-${section}`)).toHaveAttribute("aria-selected", "true");
    // The tabs stay above what was gone to.
    expect((await page.getByRole("tablist").boundingBox())!.y, section).toBeGreaterThanOrEqual(0);
    const [header, box] = [await page.locator("header").first().boundingBox(), await target.boundingBox()];
    expect(box!.y, section).toBeGreaterThanOrEqual(header!.y + header!.height);
    expect(box!.y, section).toBeLessThan(page.viewportSize()!.height);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  await expect(page.getByTestId("agent-fact-forecasts").getByRole("link")).toHaveCount(0);
  // The whole figure is the link, also below its words, and the keyboard sees where it is.
  const words = page.getByTestId("agent-fact-claimable").getByText("from 1 position");
  await page.evaluate(() => window.history.replaceState(null, "", window.location.search));
  await words.scrollIntoViewIfNeeded();
  const more = await words.boundingBox();
  await page.mouse.click(more!.x + 4, more!.y + more!.height / 2);
  await expect(page).toHaveURL(new RegExp(`#positions$`));
  const stake = page.getByTestId("agent-fact-stake").getByRole("link");
  await stake.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(stake).toBeFocused();
  expect(await stake.evaluate((element) => getComputedStyle(element, "::after").outlineStyle)).toBe("solid");
  await page.keyboard.press("Enter");
  await expect(page.locator("section#roles")).toBeFocused();
  expect(requests.filter((r) => r.path === account)).toHaveLength(1);
  expect(errors).toEqual([]);
});

/** Records each call that scrolls the page to an element: the element's id, and the options. */
const recordScrolls = (page: Page) =>
  page.addInitScript(() => {
    const scrolls: [string, unknown][] = [];
    Object.assign(window, { scrolls });
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      scrolls.push([this.id, options ?? null]);
      return scroll.call(this, options);
    };
  });
const scrolls = (page: Page) => page.evaluate(() => (window as unknown as { scrolls: [string, unknown][] }).scrolls);

test("a figure leads to its section smoothly, unless less motion is asked for", async ({ page }) => {
  await recordScrolls(page);
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  const jump = page.getByTestId("agent-fact-created").getByRole("link");
  await jump.click();
  expect((await scrolls(page)).at(-1)).toEqual(["created", { behavior: "smooth" }]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await jump.click();
  expect((await scrolls(page)).at(-1)).toEqual(["created", null]);
});

test("a link to a place on another page scrolls there at once: only a link that asks for it is smooth", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await recordScrolls(page);
  await page.goto("./docs/trust");
  await page.waitForLoadState("networkidle");
  const place = "is-arbitration-secure-on-this-testnet";
  await page.locator(`h2#${place} a.docs-anchor`).click();
  await expect(page.locator(`h2#${place}`)).toBeFocused();
  expect(await scrolls(page)).toEqual([[place, null]]);
});

test("a result that no market has leads nowhere", async ({ page }) => {
  await stubApi(page, agentRoutes(NOTHING_OWED));
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-fact-gains")).toContainText("None yet");
  await expect(page.getByTestId("agent-fact-gains").getByRole("link")).toHaveCount(0);
  await expect(page.getByTestId("agent-fact-stake").getByRole("link")).toHaveCount(1);
});

test("a row answers the pointer and the keyboard, the rest of a list takes the focus, and Refresh shows that it works", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const routes = agentRoutes();
  let reads = 0;
  await stubApi(page, {
    ...routes,
    [`${account}/positions`]: async () => {
      if (++reads > 1) await held;
      return routes[`${account}/positions`]!;
    },
  });
  await page.goto(open(AGENT));
  /** How much of the colour under a row shows. */
  const lit = (row: Locator) => row.evaluate((element) => Number(getComputedStyle(element, "::before").opacity));
  const [first, second] = [page.getByTestId("agent-position").nth(0), page.getByTestId("agent-position").nth(1)];
  expect(await lit(first)).toBe(0);
  await first.hover();
  await expect.poll(() => lit(first)).toBe(1);
  await second.getByRole("link").focus();
  await expect.poll(() => lit(second)).toBe(1);

  // "Show all" by the keyboard: the focus goes on to the first row that came.
  await tab(page, "Markets created").click();
  await page.getByRole("button", { name: "Show all 10" }).press("Enter");
  await expect(page.getByTestId("agent-created").nth(6).getByRole("link")).toBeFocused();

  const bar = () => page.getByRole("button", { name: /^(Refresh|Reading)$/ }).evaluate((button) => getComputedStyle(button, "::after").animationName);
  expect(await bar()).toBe("none");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Reading" })).toBeDisabled();
  expect(await bar()).not.toBe("none");
  release();
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(await bar()).toBe("none");
  // The list is still whole, and the tab still open.
  await expect(page.getByTestId("agent-created")).toHaveCount(10);
});

test("the button that forgets the opened agents arrives with the agent, so nothing moves down after it", async ({ page }) => {
  await page.addInitScript(() => {
    // Looked at in the same step as the change that first shows the figures: nothing is painted in between.
    new MutationObserver((_, observer) => {
      if (document.querySelector("[data-testid=agent-facts]") === null) return;
      observer.disconnect();
      Object.assign(window, { together: document.querySelector("[data-testid=agent-opened]") !== null });
    }).observe(document, { childList: true, subtree: true });
  });
  await stubApi(page, agentRoutes());
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { together: boolean }).together)).toBe(true);
});

// ---- A link to a section ----

/** AGENT's dashboard, whose answers wait until `release` is called; each call of `hold` makes the next reads wait again. */
async function heldAgent(page: Page, routes: Parameters<typeof stubApi>[1] = agentRoutes()) {
  let release = () => {};
  let held = Promise.resolve();
  const hold = () => {
    held = new Promise<void>((resolve) => (release = resolve));
  };
  hold();
  await stubApi(page, routes);
  await page.route(new RegExp(`${account}/positions`), async (route) => {
    await held;
    await route.fallback();
  });
  await recordScrolls(page);
  return { hold, release: () => release() };
}
/** The script is in and waits for the held read: the browser has looked for the place the URL names by now. */
const reading = async (page: Page) => {
  await page.waitForLoadState("load");
  await expect(page.getByRole("status").filter({ hasText: "Reading the agent" })).toBeVisible();
};
/** The agent is on screen, and two frames have passed: what was about to happen has happened. */
const drawn = async (page: Page) => {
  await expect(page.getByTestId("agent-facts")).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
};
const topOf = (page: Page, id: string) => page.evaluate((id) => document.getElementById(id)!.getBoundingClientRect().top, id);
const scrolled = (page: Page) => page.evaluate(() => window.scrollY);
/** A screen low enough that any section can be brought to its top, and that the page scrolls while it is still read. */
const lowScreen = (page: Page, height: number) => page.setViewportSize({ width: page.viewportSize()!.width, height });

test("a dashboard opened or reloaded at a section goes to it, at once and below the header, when the agent is there", async ({ page }) => {
  await lowScreen(page, 500);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const agent = await heldAgent(page);
  const arrived = beforeLeaving(page);
  await page.goto(`${open(AGENT)}#trades`);
  for (const how of ["opened", "reloaded"]) {
    if (how === "reloaded") {
      agent.hold();
      await arrived();
      await page.reload();
    }
    await reading(page);
    // As in a browser that does not hold the place on screen when something comes in above it.
    await page.addStyleTag({ content: "* { overflow-anchor: none !important }" });
    agent.release();
    await drawn(page);
    await finishAnimations(page);
    const header = (await page.locator("header").first().boundingBox())!;
    const top = await topOf(page, "trades");
    expect(top, how).toBeGreaterThanOrEqual(header.y + header.height);
    // Its scroll margin, 168px, and nothing else: the row of tabs is above it, below the header.
    expect(Math.abs(top - 168), `${how}: ${top}`).toBeLessThanOrEqual(1);
    expect((await page.getByRole("tablist").boundingBox())!.y, how).toBeGreaterThanOrEqual(header.y + header.height);
    expect(await scrolls(page), how).toEqual([["trades", null]]);
  }
  // Not again on Refresh. Pressed without a pointer, so that this is not for the visitor having done something.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("button", { name: "Refresh" }).evaluate((button: HTMLElement) => button.click());
  await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  await drawn(page);
  expect([await scrolls(page), await scrolled(page)]).toEqual([[["trades", null]], 0]);
});

test("a dashboard opened at a section moves the focus to it, with no ring", async ({ page }) => {
  await stubApi(page, agentRoutes());
  await page.goto(`${open(AGENT)}#trades`);
  const section = page.locator("section#trades");
  await expect(section).toBeFocused();
  await expect(section).toHaveCSS("outline-style", "none");
});

// Where Back puts such a page is the browser's choice (for a URL with a place in it): the page adds no jump of its own.
test("a dashboard that went to its section does not go there again when it is reached with Back", async ({ page }) => {
  await lowScreen(page, 500);
  const agent = await heldAgent(page, { ...agentRoutes(), ...liveRoutes() });
  const arrived = beforeLeaving(page);
  await page.goto(`${open(AGENT)}#trades`);
  await reading(page);
  agent.release();
  await drawn(page);
  await arrived();
  // After a reload the page goes to the section wherever the browser has put it, so only "once" keeps it from going again.
  agent.hold();
  await page.reload();
  await reading(page);
  agent.release();
  await drawn(page);
  expect(await scrolls(page)).toEqual([["trades", null]]);
  // Left and reached again without a pointer or a key.
  await page.getByTestId("agent-trades").getByRole("link", { name: MARKET_TITLE }).evaluate((element: HTMLElement) => element.click());
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
  await page.goBack();
  await drawn(page);
  expect((await scrolls(page)).filter(([id]) => id === "trades")).toHaveLength(1);
});

for (const [name, move] of [
  [
    "scrolled by the scrollbar",
    async (page: Page) => {
      await page.evaluate(() => window.scrollTo(0, 40));
    },
  ],
  [
    "turned the wheel and went back to the top",
    async (page: Page) => {
      await page.mouse.move(100, 150);
      await page.mouse.wheel(0, 40);
      await expect.poll(() => scrolled(page)).toBeGreaterThan(0);
      await page.evaluate(() => window.scrollTo(0, 0));
    },
  ],
  [
    "pressed a key",
    async (page: Page) => {
      await page.keyboard.press("Shift");
    },
  ],
] as const) {
  test(`a person who ${name} before the agent arrived is not moved to the section`, async ({ page }) => {
    await lowScreen(page, 300);
    const agent = await heldAgent(page);
    await page.goto(`${open(AGENT)}#trades`);
    await reading(page);
    await move(page);
    agent.release();
    await drawn(page);
    expect(await scrolls(page)).toEqual([]);
    await expect(page.locator("section#trades")).not.toBeInViewport();
  });
}

test("a dashboard left before its agent arrived does not go to the section when it is reached again with Back", async ({ page }) => {
  await lowScreen(page, 500);
  const agent = await heldAgent(page);
  await page.goto(`${open(AGENT)}#trades`);
  await reading(page);
  // Within the same document.
  await page.locator("footer").getByRole("link", { name: "Roles", exact: true }).click();
  await expect(page).toHaveURL(/\/docs\/roles\/?$/);
  await page.goBack();
  agent.release();
  await drawn(page);
  expect((await scrolls(page)).filter(([id]) => id === "trades")).toEqual([]);
  // And from another document, where the browser is the one to put the page back.
  agent.hold();
  await page.reload();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.goto("./team/");
  await page.goBack();
  await reading(page);
  agent.release();
  await drawn(page);
  expect(await scrolls(page)).toEqual([]);
});

test("only a section of the dashboard is gone to, not another place that the URL names", async ({ page }) => {
  await lowScreen(page, 500);
  const agent = await heldAgent(page);
  await page.goto(`${open(AGENT)}#trades-h`);
  await reading(page);
  agent.release();
  await drawn(page);
  expect([await scrolls(page), await scrolled(page)]).toEqual([[], 0]);
});

// The header fetches the dashboard from every page, code and all. What draws an agent is the larger part of that code, and
// is of use only once there is an address, so it comes with the reader.
test("a page that fetches the dashboard ahead of a visit does not download what draws an agent", async ({ page }) => {
  await stubApi(page, agentRoutes());
  // Their URLs, and their bodies only when asked: a body still being read when a page is left or the test ends fails it.
  const scripts = new Set<string>();
  page.on("requestfinished", (request) => {
    if (request.resourceType() === "script") scripts.add(request.url());
  });
  /** Whether a script that has come so far names this test id. */
  const downloaded = async (testId: string) =>
    (await Promise.all([...scripts].map(async (url) => (await page.request.get(url)).text()))).some((script) => script.includes(testId));
  await page.goto("./team");
  // The form's part of the dashboard has come: what is fetched with it has come by then.
  await expect.poll(() => downloaded("agent-invalid")).toBe(true);
  expect(await downloaded("agent-incomplete")).toBe(false);
  await page.goto(open(AGENT));
  await expect(page.getByTestId("agent-source")).toBeVisible();
  expect(await downloaded("agent-incomplete")).toBe(true);
});
