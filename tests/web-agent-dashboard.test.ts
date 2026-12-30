import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { amountWords, attentionWords, costWords, entryPrice, formatUnits, holding, isAddress, money, showsForecastScore, signedMoney, tokens } from "../apps/web/content/agent-view.ts";
import { MAX_LIST_PAGES, ReaderError, getAccount, getDeployment, getForecaster, listEveryMarket, listFills, listPositions } from "../apps/web/lib/api/reader.ts";
import { toAgentView } from "../apps/web/lib/api/to-agent.ts";
import { figuresOf } from "../apps/web/components/dashboard/figures.ts";
import { forgetAgents, openedAgents, rememberAgent, storedAgents } from "../apps/web/components/dashboard/opened-agents.ts";
import { readAgent } from "../apps/web/components/dashboard/read-agent.ts";
import { findWallets } from "../apps/web/lib/wallet-address.ts";
import { AccountFillsPage, AccountResponse, MarketsPage, PositionsPage, apiContracts } from "../packages/schemas/src/index.ts";
import { configResponse } from "../apps/api/src/config-response.ts";
import { corsPaths } from "../apps/api/src/cors.ts";
import { JUROR, accountBody, agentFill, agentPosition, deploymentBody, fillsBody, leavingRole, listItem, marketsPageBody, positionsBody, shortRole } from "./browser/live-fixtures.ts";

// The agent dashboard: the reads and the mapping, on bodies checked with the API's own schemas. The page itself is
// exercised in tests/browser/dashboard.spec.ts.

const BUSD = { symbol: "bUSD", decimals: 6 };
const VAULT_SHARE = { symbol: "tvUSDC", decimals: 18 };
const BLINK_TOKEN = { symbol: "BlinkToken", decimals: 18 };
const AGENT = `0x${"ab".repeat(20)}`;
const NOW = Date.UTC(2026, 11, 2) / 1000;
const LATER = NOW + 86_400;

type View = Parameters<typeof toAgentView>[0];
function viewOf(o: { asset?: typeof BUSD; account?: object; positions?: ReturnType<typeof agentPosition>[]; fills?: ReturnType<typeof agentFill>[]; moreFills?: boolean; minRoleStake?: string; markets?: ReturnType<typeof listItem>[]; forecaster?: View["forecaster"]; more?: boolean; stale?: "positions" | "fills" | "markets" } = {}, now = NOW) {
  return toAgentView(
    {
      asset: o.asset ?? BUSD,
      jurorAsset: o.asset ?? BLINK_TOKEN,
      roleExitCooldown: 86_400,
      minRoleStake: o.minRoleStake ?? "100000000",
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
    markets: ["1", "2", "3", "4", "5"].map((id) => listItem(id)),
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
  const markets = ["1", "2", "3", "4"].map((id) => listItem(id));
  const whole = viewOf({ markets, positions, fills });
  assert.deepEqual(known(whole), ["4", "3"]);
  assert.deepEqual(whole.result, { total: "1100000", markets: 2, gains: 2, uncounted: 1 });
  // A list that goes on may lack older fills of a redeemed position, whose shares can no longer be compared.
  const part = viewOf({ markets, positions, fills, moreFills: true });
  assert.deepEqual(known(part), ["4"]);
  assert.deepEqual(part.result, { total: "100000", markets: 1, gains: 1, uncounted: 2 });
  // A market that was not read has no close: it has its own result, and is in no total.
  const unlisted = viewOf({ markets: markets.slice(0, 3), positions, fills });
  assert.equal(unlisted.positions.find((p) => p.marketId === "4")!.result, "100000");
  assert.deepEqual(unlisted.result, { total: "1000000", markets: 1, gains: 1, uncounted: 2 });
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
  assert.equal(tokens("1999999999999999999999", BLINK_TOKEN), "1,999.99 BlinkToken");
  assert.equal(tokens("1", BLINK_TOKEN), "<0.01 BlinkToken");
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
    markets: [listItem("2")],
    account: { roles, juror: juror({ staked: String(10n * share), pendingUnstake: String(2n * share), unstakeReadyAt: NOW }) },
    positions: [agentPosition("1", { yesShares: "4" }), agentPosition("2", { yesShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: String(3n * share) })],
    fills: [agentFill("2", { quantity: "3", priceBps: 6200, unit: share })],
  });
  assert.deepEqual([money(view.trades[0]!.price, view.asset), signedMoney(view.result!.total, view.asset)], ["0.62 tvUSDC", "+1.14 tvUSDC"]);
  assert.deepEqual(view.positions.map((p) => amountWords(p, view.asset)), ["3 tvUSDC ready to claim", "Pays up to 4 tvUSDC"]);
  assert.deepEqual([money(view.stake, view.asset), money(view.claimable, view.asset)], ["5 tvUSDC", "3 tvUSDC"]);
  // A vault deployment stakes its jurors in the collateral, not in BlinkToken.
  assert.equal(tokens(view.juror!.staked, view.jurorAsset), "10 tvUSDC");
  assert.ok(lines(view).includes("2 tvUSDC of juror stake ready to withdraw"));
  assert.equal(money(String(share / 3n), view.asset), "0.333333 tvUSDC");
  assert.equal(money("1", view.asset), "<0.000001 tvUSDC");
  assert.equal(money("1", BUSD), "0.000001 bUSD");
});

const COOLDOWN = 86_400;
// A deployment lists only the roles it has: TAKER and FORECASTER on p2-alpha-1, one TRADER after it. The page takes the
// names from the answer. The answers here are built around the schema, which has one list of names at a time.
const answerWith = (roles: Record<string, object>): View["account"] => ({ ...AccountResponse.parse(accountBody()), roles: roles as View["account"]["roles"] });
const viewWith = (roles: Record<string, object>, forecaster: View["forecaster"] = null, traded = false) =>
  toAgentView(
    {
      asset: BUSD,
      jurorAsset: BLINK_TOKEN,
      roleExitCooldown: 86_400,
      minRoleStake: "100000000",
      account: answerWith(roles),
      positions: { items: traded ? PositionsPage.parse(positionsBody([agentPosition("7", { yesShares: "4" })])).items : [], more: false, stale: false },
      fills: { items: [], more: false, stale: false },
      markets: { items: [], more: false, stale: false },
      forecaster,
    },
    NOW,
  );
const none = { hasRole: false, active: false, stakeMicros: "0", exitRequestedAt: null, openObligations: 0, credit: 0 };
const held = { hasRole: true, active: true, stakeMicros: "100000000", exitRequestedAt: null, openObligations: 0, credit: 0 };
const scored = { address: AGENT, n: 3, meanBrier: 0.2, weightNumerator: "1", weightDenominator: "10" };
const scoreOf = (view: ReturnType<typeof viewWith>) => figuresOf(view, []).filter((f) => f.test === "forecasts").map((f) => [f.value, ...f.notes]);
const figuresShown = (view: ReturnType<typeof viewWith>) => figuresOf(view, []).map((f) => f.test);

test("each role is named as the answer names it, and a role the answer lacks is not there", () => {
  const view = viewWith({ MAKER: held, TRADER: { ...held, hasRole: false, stakeMicros: "90000000" } });
  assert.deepEqual(view.roles.map((r) => [r.role, r.state]), [["Maker", "active"], ["Trader", "short"]]);
  assert.match(view.attention.map((item) => attentionWords(item, view)).join(), /^Trader stake is 90 bUSD, below the minimum of 100 bUSD/);
  assert.equal(view.stake, "190000000");
  assert.doesNotMatch(JSON.stringify([view, figuresOf(view, ["roles"])]), /undefined|Taker|Forecaster/);
  // Two roles on p2-alpha-1, and two they stay: who only forecasts cannot trade.
  assert.deepEqual(viewWith({ TAKER: held, FORECASTER: held }).roles.map((r) => r.role), ["Taker", "Forecaster"]);
});

test("the forecast score is shown once, for a scored forecast or a role that forecasts, and for no other", () => {
  const note = { seen: "3 answers, lower is better", said: "Mean Brier score of 3 answers; 0 is perfect, lower is better" };
  for (const role of ["FORECASTER", "TRADER"]) {
    assert.deepEqual(scoreOf(viewWith({ [role]: held }, null, true)), [["None yet"]], role);
    assert.deepEqual(scoreOf(viewWith({ [role]: held }, scored, true)), [["0.200", note]], role);
    assert.equal(showsForecastScore(viewWith({ [role]: held })), true, role);
  }
  // A score stays when the role is gone.
  assert.equal(scoreOf(viewWith({ TRADER: none }, scored, true)).length, 1);
  assert.deepEqual(scoreOf(viewWith({ TAKER: held, MAKER: held }, null, true)), []);
  assert.equal(showsForecastScore(viewWith({ TRADER: none })), false);
});

test("for an agent that never traded the figures leave out what the card beside them shows", () => {
  const always = ["claimable", "positions"];
  // The card beside shows the score and each stake of these.
  assert.deepEqual(figuresShown(viewWith({ PROPOSER: held })), always);
  assert.deepEqual(figuresShown(viewWith({ TRADER: held }, scored)), always);
  // It lists no stake of a role that only forecasts, so the stakes stay; so does a 0 when it shows none.
  assert.deepEqual(figuresShown(viewWith({ FORECASTER: held }, scored)), [...always, "stake"]);
  assert.deepEqual(figuresShown(viewWith({ PROPOSER: held, FORECASTER: held })), [...always, "stake"]);
  assert.deepEqual(figuresShown(viewWith({}, scored)), [...always, "stake"]);
  assert.deepEqual(figuresShown(viewWith({})), [...always, "stake"]);
  // An agent that traded has a chart beside the figures, and keeps them all.
  assert.deepEqual(figuresShown(viewWith({ TRADER: held }, scored, true)), [...always, "gains", "stake", "forecasts"]);
});

/** The account's roles with some replaced. */
const rolesOf = (roles: Record<string, object>) => ({ ...accountBody().roles, ...roles });
const juror = (o: Partial<typeof JUROR>) => ({ ...JUROR, address: AGENT, openVotes: 0, rewardsOwed: "0", ...o });
const lines = (view: ReturnType<typeof viewOf>) => view.attention.map((item) => `${attentionWords(item, view)}${item.kind === "redeem" ? ` ${item.title}` : ""}`);

test("what needs attention lists what the reads show the agent can act on, the largest amount of collateral first", () => {
  const view = viewOf({
    markets: ["1", "2", "3"].map((id) => listItem(id, { title: `Question ${id}`, closeAt: LATER })),
    positions: [
      agentPosition("1", { yesShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "3000000" }),
      agentPosition("2", { yesShares: "500", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "500000000" }),
      // Nothing can be done about a position that waits, still trades or pays nothing.
      agentPosition("3", { noShares: "2", marketState: "PROPOSED" }),
      agentPosition("4", { yesShares: "1" }),
      agentPosition("5", { noShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "0" }),
    ],
    account: {
      roles: rolesOf({ MAKER: leavingRole(NOW - COOLDOWN, { stakeMicros: "200000000" }), TAKER: shortRole() }),
      juror: juror({ pendingUnstake: JUROR.staked, unstakeReadyAt: NOW, rewardsOwed: "250000" }),
    },
  });
  assert.deepEqual(lines(view), [
    "500 bUSD to redeem in Question 2",
    "200 bUSD of Maker stake ready to withdraw",
    "3 bUSD to redeem in Question 1",
    "At least 0.25 bUSD of juror rewards to claim",
    "500 BlinkToken of juror stake ready to withdraw",
    "Taker stake is 90 bUSD, below the minimum of 100 bUSD: the role cannot be used until the agent adds to it",
  ]);
  assert.equal(view.attention[0]!.kind === "redeem" && view.attention[0]!.href, "/markets/live/?id=2");
  assert.deepEqual(viewOf({ positions: [agentPosition("3", { noShares: "2", marketState: "PROPOSED" })] }).attention, []);
});

test("a stake is ready to withdraw from the second its wait ends, as the contracts have it, and not with an open duty", () => {
  const withdrawals = (o: { since?: number; openObligations?: number; now?: number }) =>
    viewOf({ account: { roles: rolesOf({ MAKER: leavingRole(o.since ?? NOW - COOLDOWN, { openObligations: o.openObligations ?? 0 }) }) } }, o.now ?? NOW).attention.map((i) => i.kind);
  // BlinkRegistry.withdrawRole refuses while block.timestamp < withdrawableAt, the request's time plus the cooldown.
  assert.deepEqual([withdrawals({ now: NOW - 1 }), withdrawals({}), withdrawals({ now: NOW + 1 })], [[], ["withdraw"], ["withdraw"]]);
  assert.deepEqual(withdrawals({ openObligations: 1 }), []);
  // BlinkJurors.withdrawUnstaked refuses while block.timestamp < unlockAt, and while a vote is open.
  const tokenLines = (o: { readyAt: number; openVotes?: number }) =>
    viewOf({ account: { juror: juror({ staked: "0", pendingUnstake: JUROR.staked, unstakeReadyAt: o.readyAt, openVotes: o.openVotes ?? 0 }) } }).attention.map((i) => i.kind);
  assert.deepEqual([tokenLines({ readyAt: NOW + 1 }), tokenLines({ readyAt: NOW }), tokenLines({ readyAt: NOW - 1 })], [[], ["tokens"], ["tokens"]]);
  assert.deepEqual(tokenLines({ readyAt: NOW - 1, openVotes: 1 }), ["votes"]);
});

const ONE_VOTE = "1 open juror vote: the agent should check it now. A vote may have to be revealed before a deadline, and one in a finished dispute can be settled";

test("open votes are to be checked now: one may have to be revealed before a deadline, one in a finished dispute can be settled", () => {
  assert.deepEqual(lines(viewOf({ account: { juror: juror({ openVotes: 1 }) } })), [ONE_VOTE]);
  assert.deepEqual(lines(viewOf({ account: { juror: juror({ openVotes: 3 }) } })), [
    "3 open juror votes: the agent should check them now. A vote may have to be revealed before a deadline, and one in a finished dispute can be settled",
  ]);
  assert.deepEqual(viewOf({ account: { juror: juror({}) } }).attention, []);
});

test("open votes come before every amount, as a missed reveal costs part of the stake", () => {
  const view = viewOf({
    positions: [agentPosition("2", { yesShares: "500", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "500000000" })],
    account: { roles: rolesOf({ MAKER: leavingRole(NOW - COOLDOWN), TAKER: shortRole() }), juror: juror({ openVotes: 1, rewardsOwed: "250000" }) },
  });
  assert.deepEqual(view.attention.map((item) => item.kind), ["votes", "redeem", "withdraw", "rewards", "short"]);
});

test("a short role is told the minimum of the deployment served", () => {
  const view = viewOf({ minRoleStake: "250000000", account: { roles: rolesOf({ TAKER: shortRole() }) } });
  assert.deepEqual(lines(view), ["Taker stake is 90 bUSD, below the minimum of 250 bUSD: the role cannot be used until the agent adds to it"]);
});

/** Puts a stand-in for the browser's storage in place for one test. */
function storage(t: { after: (done: () => void) => void }, o: { text?: string | null; full?: boolean; blocked?: boolean } = {}) {
  let text = o.text ?? null;
  const gone = () => {
    throw new Error("SecurityError");
  };
  const stand = {
    getItem: () => (o.blocked ? gone() : text),
    setItem: (_: string, value: string) => (o.blocked || o.full ? gone() : void (text = value)),
    removeItem: () => (o.blocked ? gone() : void (text = null)),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: stand });
  t.after(() => void Reflect.deleteProperty(globalThis, "localStorage"));
  return () => text;
}
const nth = (n: number) => `0x${String(n).repeat(40)}`;

test("the agents opened last are kept newest first, each once, one more than the five the page lists", (t) => {
  const text = storage(t);
  for (const n of [1, 2, 3, 4, 5, 6, 7, 3]) rememberAgent(nth(n));
  assert.deepEqual(openedAgents(storedAgents()), [3, 7, 6, 5, 4, 2].map(nth));
  assert.deepEqual(JSON.parse(text()!), [3, 7, 6, 5, 4, 2].map(nth));
  forgetAgents();
  assert.equal(text(), null);
  assert.deepEqual(openedAgents(storedAgents()), []);
});

test("only addresses are taken from what the browser has stored", (t) => {
  for (const text of ["", "not json", "{}", "null", "7", `"${nth(1)}"`]) assert.deepEqual(openedAgents(text), [], text);
  const mixed = JSON.stringify([`0x${"AB".repeat(20)}`, "<img src=x>", 7, null, { address: nth(1) }, [nth(1)], `${nth(2)} `, AGENT, nth(3)]);
  assert.deepEqual(openedAgents(mixed), [AGENT, nth(3)], "one address in two cases is one agent");
  // What is not an address is dropped from the storage with the next one kept.
  const text = storage(t, { text: mixed });
  rememberAgent(nth(4));
  assert.deepEqual(JSON.parse(text()!), [nth(4), AGENT, nth(3)]);
});

test("a storage that is full or blocked changes nothing and throws nothing", (t) => {
  const full = storage(t, { full: true, text: JSON.stringify([nth(1)]) });
  rememberAgent(nth(2));
  assert.equal(full(), JSON.stringify([nth(1)]));
  storage(t, { blocked: true });
  rememberAgent(nth(2));
  forgetAgents();
  assert.equal(storedAgents(), null);
  // No storage at all, as where the page is rendered.
  Reflect.deleteProperty(globalThis, "localStorage");
  rememberAgent(nth(2));
  assert.equal(storedAgents(), null);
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

test("the assets, the exit cooldown and the least role stake are the ones the API names for that manifest, and an unknown collateral is refused", async () => {
  for (const collateral of [undefined, { decimals: 18 }]) {
    const calls = stub(() => ({ body: deploymentBody(collateral) }));
    const { symbol, decimals } = configResponse("m2-markets", { decimals: collateral ? 18 : 6 }).asset;
    assert.deepEqual(await getDeployment(), { asset: { symbol, decimals }, jurorAsset: collateral ? VAULT_SHARE : BLINK_TOKEN, roleExitCooldown: 86_400, minRoleStake: String(100n * 10n ** BigInt(decimals)) });
    assert.deepEqual(calls.map((u) => u.pathname), ["/v1/deployment"]);
  }
  const without = (params: unknown) => ({ deployment: { ...deploymentBody().deployment, params } });
  const params = deploymentBody().deployment.params;
  const amounts = [undefined, 100000000, "", "-1", "1.5", "1e8", "0x10", "0100", " 1", (2n ** 256n).toString()].map((minRoleStake) => without({ ...params, minRoleStake }));
  for (const body of [null, {}, { deployment: null }, { deployment: { schema: "blink.deployment/3" } }, deploymentBody({ decimals: 6 }), without(undefined), without({ ...params, roleExitCooldown: "86400" }), without({ ...params, roleExitCooldown: -1 }), ...amounts]) {
    stub(() => ({ body }));
    await assert.rejects(getDeployment(), kind("INVALID"), JSON.stringify(body));
  }
});

test("a browser on the site's origin may read every route the dashboard reads", async () => {
  const calls = stub((url) => ({ body: url.pathname === "/v1/deployment" ? deploymentBody() : url.pathname === "/v1/markets" ? marketsPageBody([]) : url.pathname.endsWith("/positions") ? positionsBody([]) : accountBody() }));
  await Promise.allSettled([getAccount(AGENT), getDeployment(), listPositions(AGENT), listFills(AGENT), listEveryMarket(), getForecaster(AGENT)]);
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

/** Lets everything that can run without a further answer run. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate);
}

test("the trades are asked for only once every page of the positions is answered, whatever else is answered first", async () => {
  // Fills read earlier can lack a trade that the positions count, and a redeemed position then gets a wrong result.
  const asked: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(`/v1/accounts/${AGENT}`, "account");
    const second = url.searchParams.has("after");
    asked.push(second ? `${path} page 2` : path);
    // Every other read is answered at once; the last page of the positions waits.
    if (path === "account/positions" && second) await held;
    const body =
      path === "account" ? accountBody()
      : path === "account/positions" ? positionsBody([agentPosition(second ? "2" : "1", { yesShares: "1" })], second ? null : "1")
      : path === "account/fills" ? fillsBody([agentFill("2"), agentFill("1")])
      : path === "/v1/deployment" ? deploymentBody()
      : path === "/v1/markets" ? marketsPageBody([])
      : { address: AGENT, n: 0, meanBrier: null, weightNumerator: "1", weightDenominator: "8" };
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  const reading = readAgent(AGENT);
  await settled();
  assert.deepEqual([...asked].sort(), ["/v1/deployment", `/v1/forecasters/${AGENT}`, "/v1/markets", "account", "account/positions", "account/positions page 2"]);
  release();
  const view = await reading;
  assert.deepEqual(asked.slice(6), ["account/fills"]);
  assert.deepEqual(view?.positions.map((p) => [p.marketId, p.entry?.cost]), [["2", "500000"], ["1", "500000"]]);
});

/** A stand-in for the page's window, where the wallets answer a search as EIP-6963 has it. */
function browser(t: { after: (done: () => void) => void }, announced: unknown[], injected?: unknown) {
  const page = Object.assign(new EventTarget(), injected === undefined ? {} : { ethereum: injected });
  page.addEventListener("eip6963:requestProvider", () => {
    for (const detail of announced) page.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  t.after(() => void Reflect.deleteProperty(globalThis, "window"));
}
/** A wallet that gives `answer` to what it is asked, and remembers the asking. */
function provider(answer: () => unknown) {
  const asked: unknown[] = [];
  return {
    asked,
    async request(args: unknown) {
      asked.push([this === undefined, args]);
      return answer();
    },
  };
}
const announced = (uuid: unknown, name: unknown, of: unknown = provider(() => [])) => ({ info: { uuid, name, icon: "data:image/svg+xml,x", rdns: "test" }, provider: of });
const refused = (error: unknown) => () => {
  throw error;
};

test("a wallet is asked for its address alone, and the answer is one only when it is an address", async (t) => {
  const mixed = `0x${"AB".repeat(20)}`;
  const answers: [() => unknown, object][] = [
    [() => [mixed, `0x${"cd".repeat(20)}`], { kind: "address", address: AGENT }],
    [() => [], { kind: "failed" }],
    [() => ["0x12"], { kind: "failed" }],
    [() => [`${AGENT} `], { kind: "failed" }],
    [() => [7], { kind: "failed" }],
    [() => AGENT, { kind: "failed" }],
    [() => ({ 0: AGENT }), { kind: "failed" }],
    [() => null, { kind: "failed" }],
    [refused({ code: 4001 }), { kind: "declined" }],
    [refused({ code: -32002 }), { kind: "pending" }],
    [refused({ code: 4100 }), { kind: "failed" }],
    [refused(null), { kind: "failed" }],
    [refused(new Error("locked")), { kind: "failed" }],
    [
      refused({
        get code(): number {
          throw new Error("hostile");
        },
      }),
      { kind: "failed" },
    ],
  ];
  for (const [answer, expected] of answers) {
    const wallet = provider(answer);
    browser(t, [], wallet);
    const [found] = await findWallets();
    assert.deepEqual(await found!.ask(), expected, String(answer));
    // Asked once, as a method of the provider, and for this alone.
    assert.deepEqual(wallet.asked, [[false, { method: "eth_requestAccounts" }]]);
  }
});

test("what wallets announce is untrusted: what is malformed or twice over is left out, and a name is cut to plain text", async (t) => {
  const hostile = {
    get info(): never {
      throw new Error("hostile");
    },
  };
  const injected = provider(() => []);
  const long = "😀".repeat(1000);
  browser(
    t,
    [
      null,
      7,
      {},
      { info: null, provider: provider(() => []) },
      hostile,
      announced(7, "A number for an id"),
      announced("", "No id"),
      announced("x".repeat(101), "An id too long"),
      announced("number", 7),
      announced("blank", " \u202e\u0000 "),
      announced("none", "No provider", null),
      announced("mute", "Nothing to ask", {}),
      announced("first", "  Kept\u202e \n <b>wallet</b>  "),
      announced("first", "The same wallet again"),
      announced("second", long),
    ],
    injected,
  );
  assert.deepEqual((await findWallets()).map((w) => [w.id, w.name]), [["first", "Kept <b>wallet</b>"], ["second", "😀".repeat(40)]]);
  browser(t, Array.from({ length: 30 }, (_, i) => announced(String(i), `Wallet ${i}`)));
  assert.equal((await findWallets()).length, 10);
  assert.deepEqual(injected.asked, [], "finding wallets asks them nothing");
});

test("wallets that would show the same name are numbered, and no number makes two alike again", async (t) => {
  browser(t, [announced("a", "Same"), announced("b", "Other"), announced("c", " Same\u200b "), announced("d", "Same (1)"), announced("e", `${"x".repeat(40)}1`), announced("f", `${"x".repeat(40)}2`)]);
  const cut = "x".repeat(40);
  assert.deepEqual((await findWallets()).map((w) => w.name), ["Same (2)", "Other", "Same (3)", "Same (1)", `${cut} (1)`, `${cut} (2)`]);
});

test("the browser's own provider is taken only when no wallet announces itself", async (t) => {
  const injected = provider(() => [AGENT]);
  browser(t, [announced("one", "One")], injected);
  assert.deepEqual((await findWallets()).map((w) => w.id), ["one"]);
  browser(t, [announced("", "Malformed")], injected);
  const found = await findWallets();
  assert.equal(found.length, 1);
  assert.deepEqual(await found[0]!.ask(), { kind: "address", address: AGENT });
  for (const none of [undefined, null, {}, "provider"]) {
    browser(t, [], none);
    assert.deepEqual(await findWallets(), []);
  }
});
