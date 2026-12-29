import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { amountWords, costWords, entryPrice, formatUnits, holding, isAddress, money, signedMoney, tokens } from "../apps/web/content/agent-view.ts";
import { MAX_LIST_PAGES, ReaderError, getAccount, getAsset, getForecaster, listEveryMarket, listFills, listPositions } from "../apps/web/lib/api/reader.ts";
import { toAgentView } from "../apps/web/lib/api/to-agent.ts";
import { AccountFillsPage, AccountResponse, MarketsPage, PositionsPage, apiContracts } from "../packages/schemas/src/index.ts";
import { configResponse } from "../apps/api/src/config-response.ts";
import { corsPaths } from "../apps/api/src/cors.ts";
import { accountBody, agentFill, agentPosition, deploymentBody, fillsBody, listItem, marketsPageBody, positionsBody } from "./browser/live-fixtures.ts";

// The agent dashboard: the reads and the mapping, on bodies checked with the API's own schemas. The page itself is
// exercised in tests/browser/dashboard.spec.ts.

const BUSD = { symbol: "bUSD", decimals: 6 };
const VAULT_SHARE = { symbol: "tvUSDC", decimals: 18 };
const AGENT = `0x${"ab".repeat(20)}`;
const NOW = Date.UTC(2026, 11, 2) / 1000;
const LATER = NOW + 86_400;

type View = Parameters<typeof toAgentView>[0];
function viewOf(o: { asset?: typeof BUSD; account?: object; positions?: ReturnType<typeof agentPosition>[]; fills?: ReturnType<typeof agentFill>[]; moreFills?: boolean; markets?: ReturnType<typeof listItem>[]; forecaster?: View["forecaster"]; more?: boolean; stale?: "positions" | "fills" | "markets" } = {}, now = NOW) {
  return toAgentView(
    {
      asset: o.asset ?? BUSD,
      account: AccountResponse.parse({ ...accountBody(), ...o.account }),
      positions: { items: PositionsPage.parse(positionsBody(o.positions ?? [])).items, more: o.more ?? false, stale: o.stale === "positions" },
      fills: { items: AccountFillsPage.parse(fillsBody(o.fills ?? [])).items, more: o.moreFills ?? false, stale: o.stale === "fills" },
      markets: { items: MarketsPage.parse(marketsPageBody(o.markets ?? [])).items, more: false, stale: o.stale === "markets" },
      forecaster: o.forecaster ?? null,
    },
    now,
  );
}

test("a position is claimable, waiting, open or finished by its market's state, its close and its payout", () => {
  const view = viewOf({
    markets: ["1", "2", "3", "4", "5", "6", "7"].map((id) => listItem(id, { title: `Question ${id}`, closeAt: id === "2" ? NOW : LATER })),
    positions: [
      agentPosition("1", { yesShares: "4" }),
      // At its close a market no longer trades, though the contract still calls it OPEN.
      agentPosition("2", { yesShares: "4" }),
      agentPosition("3", { noShares: "2", marketState: "DISPUTED" }),
      agentPosition("4", { yesShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "3000000" }),
      agentPosition("5", { noShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "0" }),
      agentPosition("6", { marketState: "FINAL", finalOutcome: "INVALID", payoutMicros: "0", redeemedPayoutMicros: "1500000" }),
      agentPosition("7", { yesShares: "1", marketState: "FINAL", finalOutcome: "INVALID", payoutMicros: "500000" }),
    ],
  });
  assert.deepEqual(
    view.positions.map((p) => [p.marketId, p.status, p.state, holding(p), amountWords(p, view.asset)]),
    [
      ["7", "claim", "Final · INVALID", "1 YES", "0.5 bUSD ready to claim"],
      ["4", "claim", "Final · YES", "3 YES", "3 bUSD ready to claim"],
      ["3", "waiting", "Disputed", "2 NO", "Pays up to 2 bUSD"],
      ["2", "waiting", "Closed", "4 YES", "Pays up to 4 bUSD"],
      ["1", "open", "Open", "4 YES", "Pays up to 4 bUSD"],
      ["6", "finished", "Final · INVALID", "Redeemed", "Paid 1.5 bUSD"],
      ["5", "finished", "Final · YES", "3 NO", "Pays nothing"],
    ],
  );
  assert.equal(view.claimable, "3500000", "only what redeeming pays now is counted");
  assert.equal(view.positions[4]!.title, "Question 1");
  assert.equal(view.positions[4]!.href, "/markets/live/?id=1");
});

test("a position's entry is the average of its fills, and its result is what it pays less cost and fees", () => {
  const final = { marketState: "FINAL" };
  const view = viewOf({
    positions: [
      // Two buys of YES at 0.4 and 0.7, and one of NO.
      agentPosition("1", { yesShares: "4", noShares: "1" }),
      agentPosition("2", { ...final, yesShares: "3", finalOutcome: "YES", payoutMicros: "3000000" }),
      agentPosition("3", { ...final, noShares: "3", finalOutcome: "YES", payoutMicros: "0" }),
      // Redeemed: only the fills still say what it cost.
      agentPosition("4", { ...final, finalOutcome: "INVALID", payoutMicros: "0", redeemedPayoutMicros: "1000000" }),
      agentPosition("5", { marketState: "PROPOSED", yesShares: "1" }),
    ],
    fills: [
      agentFill("5"),
      agentFill("4", { quantity: "2", priceBps: 5000 }),
      agentFill("3", { side: "NO", quantity: "3", priceBps: 2000, role: "MAKER", feeMicros: "50" }),
      agentFill("2", { quantity: "3", priceBps: 6200, feeMicros: "9300" }),
      agentFill("1", { n: 11, quantity: "1", priceBps: 4000, feeMicros: "100" }),
      agentFill("1", { n: 12, quantity: "3", priceBps: 7000, feeMicros: "200" }),
      agentFill("1", { n: 13, side: "NO", priceBps: 3000 }),
    ],
  });
  const of = (id: string) => view.positions.find((p) => p.marketId === id)!;
  assert.deepEqual(of("1").entry, { cost: "2800000", fees: "300", yesPrice: "625000", noPrice: "300000" });
  assert.equal(entryPrice(of("1").entry!, BUSD), "YES 0.625 bUSD, NO 0.3 bUSD");
  assert.deepEqual([of("1").status, of("1").result, of("5").status, of("5").result], ["open", null, "waiting", null], "nothing is won or lost before the result");
  assert.equal(entryPrice(of("2").entry!, BUSD), "0.62 bUSD");
  assert.equal(entryPrice(of("3").entry!, BUSD), "0.2 bUSD");
  assert.deepEqual(["2", "3", "4"].map((id) => of(id).result), ["1130700", "-600050", "0"]);
  assert.deepEqual(view.result, { total: "530650", markets: 3, gains: 1, uncounted: 0 });
});

test("fills that do not add up to the position give no price and no result, and the total says so", () => {
  const final = { marketState: "FINAL", finalOutcome: "YES" };
  const positions = [
    agentPosition("1", { yesShares: "4" }),
    agentPosition("2", { ...final, yesShares: "3", payoutMicros: "3000000" }),
    agentPosition("3", { ...final, payoutMicros: "0", redeemedPayoutMicros: "2000000" }),
    agentPosition("4", { ...final, yesShares: "1", payoutMicros: "1000000" }),
  ];
  const fills = [agentFill("4", { priceBps: 9000 }), agentFill("3", { quantity: "2" }), agentFill("2", { quantity: "2" }), agentFill("1", { quantity: "4", side: "NO" })];
  const known = (view: ReturnType<typeof viewOf>) => view.positions.filter((p) => p.entry !== null).map((p) => p.marketId);
  const whole = viewOf({ positions, fills });
  assert.deepEqual(known(whole), ["4", "3"]);
  assert.deepEqual(whole.result, { total: "1100000", markets: 2, gains: 2, uncounted: 1 });
  // A list that goes on may lack older fills of a redeemed position, whose shares can no longer be compared.
  const part = viewOf({ positions, fills, moreFills: true });
  assert.deepEqual(known(part), ["4"]);
  assert.deepEqual(part.result, { total: "100000", markets: 1, gains: 1, uncounted: 2 });
  assert.deepEqual(viewOf({ positions: positions.slice(2, 3) }).result, { total: "0", markets: 0, gains: 0, uncounted: 1 });
  assert.equal(viewOf({ positions: positions.slice(0, 1), fills }).result, null);
});

test("the trades keep the API's order and read from the agent's side", () => {
  const view = viewOf({
    markets: [listItem("2", { title: "Question 2" })],
    fills: [agentFill("2", { quantity: "5", priceBps: 6200, feeMicros: "15500", filledAt: NOW }), agentFill("1", { role: "MAKER", side: "NO", quantity: "2", priceBps: 3801 })],
  });
  assert.deepEqual(
    view.trades.map((t) => [t.title, t.href, t.role, t.quantity, t.side, money(t.price, BUSD), costWords(t.cost, t.fee, BUSD)]),
    [
      ["Question 2", "/markets/live/?id=2", "Taker", "5", "YES", "0.62 bUSD", "3.1 bUSD + 0.0155 bUSD fee"],
      ["Market 1", "/markets/live/?id=1", "Maker", "2", "NO", "0.3801 bUSD", "0.7602 bUSD"],
    ],
  );
  assert.equal(view.trades[0]!.at, NOW);
  assert.match(view.trades[0]!.txHash, /^0x[0-9a-f]{64}$/);
});

test("a gain and a loss carry their sign, and nothing has none", () => {
  assert.deepEqual(["1130700", "-600000", "0"].map((v) => signedMoney(v, BUSD)), ["+1.1307 bUSD", "−0.6 bUSD", "0 bUSD"]);
  assert.equal(signedMoney("-1", VAULT_SHARE), "−<0.000001 tvUSDC");
});

test("a position on both sides pays the larger one, or its cost where the deployment refunds it", () => {
  const most = (extra: Parameters<typeof agentPosition>[1]) => viewOf({ positions: [agentPosition("1", { yesShares: "4", noShares: "1", ...extra })] }).positions[0]!;
  assert.equal(holding(most({})), "4 YES + 1 NO");
  assert.equal(most({}).amount, "4000000");
  assert.equal(most({ costMicros: "1000000" }).amount, "4000000");
  assert.equal(most({ costMicros: "4300000" }).amount, "4300000");
});

test("a position whose market was not in the list keeps its row", () => {
  const [row] = viewOf({ positions: [agentPosition("9", { yesShares: "1" })] }).positions;
  assert.deepEqual([row!.title, row!.state, row!.status, row!.closeAt], ["Market 9", "Open or closed: its close was not read", "open", null]);
});

test("the markets created are the address's own, newest first", () => {
  const other = listItem("2");
  other.market.creator = `0x${"cd".repeat(20)}`;
  const view = viewOf({ markets: [listItem("1", { state: "FINAL", finalOutcome: "NO" }), other, listItem("3", { closeAt: LATER })] });
  assert.deepEqual(view.created.map((m) => [m.marketId, m.state, m.open, m.traded, m.cap]), [
    ["3", "Open", true, "0", "1000"],
    ["1", "Final · NO", false, "0", "1000"],
  ]);
});

test("stakes count every role that still has one, and say who is leaving or short", () => {
  const roles = structuredClone(accountBody().roles) as Record<string, object>;
  roles["CREATOR"] = { hasRole: true, active: true, stakeMicros: "110000000", exitRequestedAt: null, openObligations: 2, credit: 7 };
  roles["MAKER"] = { hasRole: false, active: false, stakeMicros: "100000000", exitRequestedAt: NOW, openObligations: 0, credit: 0 };
  roles["TAKER"] = { hasRole: false, active: true, stakeMicros: "90000000", exitRequestedAt: null, openObligations: 0, credit: 0 };
  const view = viewOf({ account: { roles } });
  assert.deepEqual(view.roles.map((r) => [r.role, r.state, r.leavingSince, r.obligations, r.credit]), [
    ["Creator", "active", null, 2, 7],
    ["Maker", "leaving", NOW, 0, 0],
    ["Taker", "short", null, 0, 0],
  ]);
  assert.equal(view.stake, "300000000");
  assert.equal(view.juror, null, "a registered address holds the juror role without a stake");
});

test("a juror's tokens, leaving tokens and rewards each count, and a stale or longer answer is said", () => {
  const juror = { address: AGENT, staked: "0", pendingUnstake: "0", unstakeReadyAt: 0, openVotes: 0, rewardsOwed: "250000" };
  assert.equal(viewOf({ account: { juror } }).juror?.owed, "250000");
  assert.equal(viewOf({ account: { juror: { ...juror, rewardsOwed: "0" } } }).juror, null);
  assert.equal(viewOf({ account: { juror: { ...juror, rewardsOwed: "0", openVotes: 1 } } }).juror?.openVotes, 1, "slashed to nothing with a vote still open");
  const index = { headBlock: 10, indexedBlock: 1, lagSeconds: 90, stale: true };
  assert.equal(viewOf({ account: { index } }).stale, true);
  assert.equal(viewOf().stale, false);
  for (const list of ["positions", "fills", "markets"] as const) assert.equal(viewOf({ stale: list }).stale, true, list);
  assert.equal(viewOf({ more: true }).incomplete, true);
  assert.equal(viewOf({ moreFills: true }).incomplete, true);
});

test("the forecast record needs a scored forecast", () => {
  const forecaster = { address: AGENT, n: 18, meanBrier: 0.12555, weightNumerator: "1", weightDenominator: "8" };
  assert.deepEqual(viewOf({ forecaster }).forecasts, { scored: 18, meanBrier: 0.12555 });
  assert.equal(viewOf({ forecaster: { ...forecaster, n: 0, meanBrier: null } }).forecasts, null);
});

test("amounts are exact, cut and never rounded up, and dust is not nothing", () => {
  assert.equal(formatUnits("1234567890000", 6), "1,234,567.89");
  assert.equal(formatUnits("1", 6), "0.000001");
  assert.equal(formatUnits("0", 6), "0");
  assert.equal(formatUnits("1500", 0), "1,500");
  assert.equal(tokens("1999999999999999999999"), "1,999.99 BlinkToken");
  assert.equal(tokens("1"), "<0.01 BlinkToken");
  for (const value of ["0", "7", "999999", "1000000", "123456789012345678901234567890"]) {
    const [whole, part = ""] = formatUnits(value, 6).replaceAll(",", "").split(".");
    assert.equal(BigInt(whole! + part.padEnd(6, "0")), BigInt(value));
  }
});

test("every amount is counted and named in the unit of the deployment, 6 decimals or 18", () => {
  const share = 10n ** 18n;
  const roles = structuredClone(accountBody().roles) as Record<string, object>;
  roles["CREATOR"] = { hasRole: true, active: true, stakeMicros: String(5n * share), exitRequestedAt: null, openObligations: 0, credit: 0 };
  roles["TAKER"] = { hasRole: true, active: false, stakeMicros: "0", exitRequestedAt: null, openObligations: 0, credit: 0 };
  const view = viewOf({
    asset: VAULT_SHARE,
    account: { roles },
    positions: [agentPosition("1", { yesShares: "4" }), agentPosition("2", { yesShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: String(3n * share) })],
    fills: [agentFill("2", { quantity: "3", priceBps: 6200, unit: share })],
  });
  assert.deepEqual([money(view.trades[0]!.price, view.asset), signedMoney(view.result!.total, view.asset)], ["0.62 tvUSDC", "+1.14 tvUSDC"]);
  assert.deepEqual(view.positions.map((p) => amountWords(p, view.asset)), ["3 tvUSDC ready to claim", "Pays up to 4 tvUSDC"]);
  assert.deepEqual([money(view.stake, view.asset), money(view.claimable, view.asset)], ["5 tvUSDC", "3 tvUSDC"]);
  assert.equal(money(String(share / 3n), view.asset), "0.333333 tvUSDC");
  assert.equal(money("1", view.asset), "<0.000001 tvUSDC");
  assert.equal(money("1", BUSD), "0.000001 bUSD");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
function stub(answer: (url: URL) => { status?: number; body?: unknown }): URL[] {
  const calls: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    const { status = 200, body = {} } = answer(url);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
}
const kind = (expected: string) => (error: unknown) => error instanceof ReaderError && error.kind === expected;

test("an address is read in lower case, and a text that is none makes no request", async () => {
  assert.ok(isAddress(AGENT) && isAddress(`0x${"AB".repeat(20)}`));
  for (const text of ["", "0x12", `${AGENT}0`, `${AGENT}\n`, AGENT.slice(2), `0x${"zz".repeat(20)}`]) assert.equal(isAddress(text), false, text);
  const calls = stub(() => ({ body: accountBody() }));
  await getAccount(`0x${"AB".repeat(20)}`);
  assert.deepEqual(calls.map((u) => u.pathname), [`/v1/accounts/${AGENT}`]);
  await assert.rejects(getAccount("../markets"), kind("NOT_FOUND"));
  await assert.rejects(listPositions("0x12"), kind("NOT_FOUND"));
  assert.equal(calls.length, 1);
});

test("the asset is the one the API names for that manifest, and an unknown collateral is refused", async () => {
  for (const collateral of [undefined, { decimals: 18 }]) {
    const calls = stub(() => ({ body: deploymentBody(collateral) }));
    const { symbol, decimals } = configResponse("m2-markets", { decimals: collateral ? 18 : 6 }).asset;
    assert.deepEqual(await getAsset(), { symbol, decimals });
    assert.deepEqual(calls.map((u) => u.pathname), ["/v1/deployment"]);
  }
  for (const body of [null, {}, { deployment: null }, { deployment: { schema: "blink.deployment/3" } }, deploymentBody({ decimals: 6 })]) {
    stub(() => ({ body }));
    await assert.rejects(getAsset(), kind("INVALID"), JSON.stringify(body));
  }
});

test("a browser on the site's origin may read every route the dashboard reads", async () => {
  const calls = stub((url) => ({ body: url.pathname === "/v1/deployment" ? deploymentBody() : url.pathname === "/v1/markets" ? marketsPageBody([]) : url.pathname.endsWith("/positions") ? positionsBody([]) : accountBody() }));
  await Promise.allSettled([getAccount(AGENT), getAsset(), listPositions(AGENT), listFills(AGENT), listEveryMarket(), getForecaster(AGENT)]);
  assert.equal(calls.length, 6);
  const allowed = corsPaths(apiContracts);
  for (const { pathname } of calls) assert.ok(allowed.has(pathname.replace(AGENT, ":address")), pathname);
});

test("the lists follow every page and stop at the limit, saying there is more", async () => {
  const calls = stub((url) => {
    const after = Number(url.searchParams.get("after") ?? "0");
    return { body: url.pathname === "/v1/markets" ? marketsPageBody([listItem(String(after + 1))], after < 2 ? String(after + 1) : null) : positionsBody([agentPosition(String(after + 1))], String(after + 1)) };
  });
  const markets = await listEveryMarket();
  assert.deepEqual([markets.items.map((m) => m.market.marketId), markets.more], [["1", "2", "3"], false]);
  assert.deepEqual(calls.map((u) => u.search), ["?limit=100", "?limit=100&after=1", "?limit=100&after=2"]);
  const positions = await listPositions(AGENT);
  assert.deepEqual([positions.items.length, positions.more], [MAX_LIST_PAGES, true]);
});

test("the fills follow the API's cursor", async () => {
  const cursor = `7:0x${"ef".repeat(32)}`;
  const calls = stub((url) => ({ body: url.searchParams.has("after") ? fillsBody([agentFill("1")]) : fillsBody([agentFill("2")], cursor) }));
  const fills = await listFills(AGENT.toUpperCase().replace("0X", "0x"));
  assert.deepEqual([fills.items.map((f) => f.marketId), fills.more], [["2", "1"], false]);
  assert.deepEqual(calls.map((u) => [u.pathname, u.searchParams.get("after")]), [[`/v1/accounts/${AGENT}/fills`, null], [`/v1/accounts/${AGENT}/fills`, cursor]]);
});

test("a list is stale when the index was behind for any of its pages", async () => {
  for (const [behind, expected] of [[null, false], ["1", true], ["3", true]] as const) {
    stub((url) => {
      const id = Number(url.searchParams.get("after") ?? "0") + 1;
      const body = positionsBody([agentPosition(String(id))], id < 3 ? String(id) : null);
      return { body: { ...body, index: { ...body.index, stale: String(id) === behind } } };
    });
    assert.equal((await listPositions(AGENT)).stale, expected, String(behind));
  }
});

test("an address without a scored forecast has no record, and another failure is not taken for that", async () => {
  stub(() => ({ status: 404 }));
  assert.equal(await getForecaster(AGENT), null);
  stub(() => ({ status: 503 }));
  await assert.rejects(getForecaster(AGENT), kind("SERVER"));
});
