import { test } from "node:test";
import assert from "node:assert/strict";
import { Rational } from "../packages/mechanism-model/src/index.ts";
import { loadRegistration } from "../scripts/q13/report.ts";
import { exactText, figure, pointsToWad, toUnits, WAD } from "../scripts/q13/strategies/g1-arena.ts";
import type { Settled } from "../scripts/q13/strategies/g2-arena.ts";
import {
  SCENARIOS,
  costOf,
  costTable,
  earlierRuleScript,
  evaluateWorld,
  martingalePaths,
  outcomeCost,
  rainExample,
  registeredSponsorCost,
  renderCostTable,
  renderScenarioTable,
  revelationPaths,
  runScenario,
  type Scenario,
} from "../scripts/q13/sponsor-cost.ts";

// Q13 plan, Task 7 part A (section 6, OQ-18, C-11): what the sponsor pays when the net loss is burned. The model has to
// reproduce the rain example first (275.475 at YES, 0 at NO, 234.15 expected at q = 85%, worst case X = 490.00), and then the
// six scenarios of `reopen_cashflow.py` section 1 are recomputed, with that script's own expected cost as the comparison
// column (608 for A, 3,648 for D). Every figure below is read from the model's settlement events or from the registered
// criteria, never typed in as a result.

const registration = loadRegistration();
const criteria = registration.amended;
const registered = registeredSponsorCost(criteria);
const shares = (text: string): Rational => Rational.of(toUnits(text));
const scenario = (id: string): Scenario => {
  const found = SCENARIOS.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no scenario ${id}`);
  return found;
};

// ---------------------------------------------------------------------------------------------------------------------
// The formula
// ---------------------------------------------------------------------------------------------------------------------

test("the cost formula is max(0, G - L - F - M): fees and forfeits reduce it, a net loss costs the sponsor nothing", () => {
  const w = (n: number) => BigInt(n) * WAD;
  assert.equal(costOf({ gains: w(100), losses: w(30), fees: w(5), forfeits: 0n }), w(65));
  assert.equal(costOf({ gains: w(100), losses: w(30), fees: w(5), forfeits: w(2) }), w(63), "forfeits M reduce the cost like fees");
  assert.equal(costOf({ gains: w(100), losses: w(30), fees: 0n, forfeits: 0n }), w(70), "fees F matter");
  assert.equal(costOf({ gains: w(30), losses: w(100), fees: w(5), forfeits: 0n }), 0n, "a net loss is burned, never returned to the sponsor");
  assert.equal(costOf({ gains: w(100), losses: w(98), fees: w(5), forfeits: 0n }), 0n, "fees can cover the whole net gain");
  assert.equal(costOf({ gains: w(100), losses: w(100), fees: 0n, forfeits: 0n }), 0n);
});

test("outcomeCost reads the engine's settlement and refuses a settlement the formula does not reproduce", () => {
  const w = (n: number) => BigInt(n) * WAD;
  const settled: Settled = { outcome: "YES", gains: w(278), losses: 0n, fees: w(3), forfeits: 0n, sponsorRefund: w(215), burned: 0n };
  const ok = outcomeCost(w(490), settled);
  assert.equal(ok.cost, w(275));
  assert.equal(ok.refund, w(215));
  assert.equal(ok.burned, 0n);
  assert.equal(ok.forecastersNet, w(275));
  assert.throws(() => outcomeCost(w(490), { ...settled, sponsorRefund: w(214) }), /refund/);
  assert.throws(() => outcomeCost(w(490), { ...settled, burned: 1n }), /burn/);
  assert.throws(() => outcomeCost(w(490), { ...settled, outcome: "INVALID" }), /INVALID/);
  assert.throws(() => outcomeCost(w(100), { ...settled, sponsorRefund: 0n }), /escrow/, "a cost above X would be a solvency-guard case (I-1)");
});

// ---------------------------------------------------------------------------------------------------------------------
// The rain example (spec 4.2.8, plan section 6)
// ---------------------------------------------------------------------------------------------------------------------

test("the rain example: the model costs the sponsor 275.475 at YES and 0 at NO, 234.15 expected at q = 85%, with a worst case of X = 490.00", () => {
  const rain = rainExample(Rational.of(85n, 100n));
  const example = registered.workedExample;
  assert.equal(figure(rain.escrow, 2), example.X);
  assert.equal(exactText(rain.escrow), "490.000000000000006", "X = X_min: 490.00 plus the 6,000-base-unit reserve");
  assert.equal(exactText(rain.yes.gains), example.G_yes);
  assert.equal(exactText(rain.yes.losses), "0");
  assert.equal(exactText(rain.yes.fees), "2.9");
  assert.equal(exactText(rain.yes.cost), "275.475");
  assert.equal(exactText(rain.yes.cost), example.cost_yes);
  assert.equal(exactText(rain.yes.refund), "214.525000000000006", "back to the sponsor: 214.525 plus the 6,000 base units");
  assert.equal(exactText(rain.no.cost), "0");
  assert.equal(exactText(rain.no.cost), example.cost_no);
  assert.equal(exactText(rain.no.losses), "291.625");
  assert.equal(exactText(rain.no.burned), "294.525", "at NO the whole net loss, 291.625 plus the 2.90 of fees, is burned");
  assert.equal(rain.expected.cost.toString(), Rational.of(toUnits("275.475") * 85n, 100n).toString());
  assert.equal(figure(rain.expected.cost, 2), example.expectedCost, "234.15375 is 234.15 in the spec's cents");
  assert.equal(rain.worstCase, rain.escrow);
  assert.ok(rain.yes.cost <= rain.escrow && rain.no.cost <= rain.escrow, "I-1: the sponsor never pays more than X");
});

test("the rain example, the other columns: what reaches the forecasters, the burn, and the earlier rule", () => {
  const rain = rainExample(Rational.of(85n, 100n));
  assert.equal(exactText(rain.yes.forecastersNet), "275.475");
  assert.equal(exactText(rain.no.forecastersNet), "-294.525");
  const expectedNet = shares("275.475").mul(Rational.of(85n, 100n)).add(shares("-294.525").mul(Rational.of(15n, 100n)));
  assert.equal(rain.expected.net.toString(), expectedNet.toString());
  assert.equal(figure(rain.expected.net, 3), "189.975");
  assert.equal(figure(rain.expected.burn, 4), "44.1788", "0.15 x 294.525");
  assert.equal(rain.expected.cost.sub(rain.expected.net).toString(), rain.expected.burn.toString(), "cost = net to forecasters + burn, outcome by outcome");
  assert.equal(rain.expected.share?.toString(), expectedNet.div(rain.expected.cost).toString());
  assert.equal(figure(rain.expected.share!.mul(Rational.of(WAD)), 4), "0.8113");
  // The earlier rule returned the losses: the sponsor's cost was the expected net itself (189.975), not the cost that burning leaves.
  assert.equal(figure(rain.earlierRuleModel, 3), "189.975");
});

test("the rain example at another q: the expected cost is q x 275.475, and q = 0 costs nothing", () => {
  assert.equal(rainExample(Rational.ZERO).expected.cost.toString(), "0");
  assert.equal(rainExample(Rational.ONE).expected.cost.toString(), shares("275.475").toString());
  assert.equal(figure(rainExample(Rational.of(1n, 2n)).expected.cost, 4), "137.7375");
});

// ---------------------------------------------------------------------------------------------------------------------
// The earlier rule's figures from the script (the comparison column)
// ---------------------------------------------------------------------------------------------------------------------

test("the script's earlier-rule expected cost: 608 for A and 3,648 for D (the registered figures), and its four other scenarios", () => {
  const cost = (id: string) => earlierRuleScript(scenario(id));
  assert.equal(figure(cost("A"), 1), String(registered.earlierRuleExpectedCost["A"]) + ".0");
  assert.equal(figure(cost("D"), 1), String(registered.earlierRuleExpectedCost["D"]) + ".0");
  assert.equal(exactText(cost("A")), "608");
  assert.equal(exactText(cost("B")), "608", "the yield changes the forecasters' carry, not the sponsor's cost");
  assert.equal(exactText(cost("C")), "-1254", "a noise above the edge: the forecasters lose, the earlier rule paid the sponsor");
  assert.equal(exactText(cost("D")), "3648");
  assert.equal(exactText(cost("E")), "36480");
  assert.equal(figure(cost("F"), 2), "4.56");
  // The formula depends on the number of windows: 17 would not give 608.
  assert.notEqual(exactText(earlierRuleScript(scenario("A"), 17)), "608");
});

test("the six scenarios are the script's, in the script's order, and the registered list names them", () => {
  assert.deepEqual(SCENARIOS.map((s) => s.id), [...registered.scenarios]);
  assert.deepEqual(SCENARIOS.map((s) => s.forecasters), [5, 5, 5, 2, 1, 1]);
  assert.deepEqual(SCENARIOS.map((s) => s.escrowShares), ["10000", "10000", "10000", "10000", "100000", "12.5"]);
  assert.deepEqual(SCENARIOS.map((s) => s.edgePoints), ["5", "5", "4", "10", "10", "10"]);
  assert.deepEqual(SCENARIOS.map((s) => s.noisePoints), ["3", "3", "7", "2", "2", "2"]);
  assert.deepEqual(SCENARIOS.map((s) => s.yieldBearing), [true, false, true, true, true, true]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The worlds
// ---------------------------------------------------------------------------------------------------------------------

test("revelation world: the model's expected gross edge equals the closed form, and nothing else is typed in", () => {
  // Six windows, three forecasters, edge 5 and noise 3 points. All forecasters know q = b0 + d from the first window and report it
  // with a fixed sign of noise. Window 1 earns B_1 (d^2 - sigma^2); the baseline then follows the mean report (the whole allowance
  // is filled), so window t >= 2 earns B_t ((m)^2 - sigma^2) with m the mean noise, whose mean square is sigma^2 / n.
  const s: Scenario = { ...scenario("A"), forecasters: 3 };
  const windows = 6;
  const result = evaluateWorld(s, revelationPaths(s, windows), { windows, entryFeeRate: "0.0002" });
  const d2 = Rational.of(pointsToWad("5") * pointsToWad("5"), WAD * WAD);
  const s2 = Rational.of(pointsToWad("3") * pointsToWad("3"), WAD * WAD);
  const first = shares("40000");
  const rest = Array.from({ length: windows - 1 }, (_, i) => shares("40000").mul(Rational.of(BigInt(windows - 1 - i), BigInt(windows)))).reduce((a, b) => a.add(b), Rational.ZERO);
  const closed = first.mul(d2.sub(s2)).add(rest.mul(s2.mul(Rational.of(1n, 3n)).sub(s2)));
  const drift = result.expected.gross.sub(closed);
  const bound = Rational.of(1_000_000n); // 10^-12 shares: rounding of the engine's gains and locks, over 6 windows and 3 forecasters
  assert.ok((drift.lt(Rational.ZERO) ? drift.neg() : drift).lt(bound), `model ${figure(result.expected.gross, 12)} against closed form ${figure(closed, 12)}`);
  assert.ok(result.shadowChecks > 0, "the I-23 shadow check ran");
  assert.equal(result.paths, 4, "three forecasters give four sign counts (0 to 3 up), weighted by the binomial");
});

test("revelation world: the weights are the binomial and add up to one", () => {
  const s = scenario("A");
  const paths = revelationPaths(s, 3);
  assert.equal(paths.length, 6);
  assert.equal(paths.map((p) => p.weight.toString()).join(" "), "1/32 5/32 5/16 5/16 5/32 1/32");
  assert.equal(paths.reduce((sum, p) => sum.add(p.weight), Rational.ZERO).toString(), "1");
});

test("martingale world: the same seed gives the same paths, a pair is a path and its mirror, and truths stay inside the report limits", () => {
  const s = scenario("C");
  const a = martingalePaths(s, 6, 8, 7n);
  const b = martingalePaths(s, 6, 8, 7n);
  assert.deepEqual(a, b);
  assert.notDeepEqual(martingalePaths(s, 6, 8, 8n), a);
  assert.equal(a.length, 8);
  for (let i = 0; i < a.length; i += 2) {
    const one = a[i]!.path;
    const two = a[i + 1]!.path;
    assert.equal(a[i]!.group, a[i + 1]!.group, "a path and its mirror are one sampling unit");
    assert.deepEqual(two.truths, one.truths.map((q) => WAD - q), "the mirror is 1 - q");
    assert.deepEqual(two.noiseUp, one.noiseUp, "and carries the same noise");
  }
  for (const { path } of a) {
    assert.equal(path.truths.length, 6);
    for (const q of path.truths) assert.ok(q >= toUnits("0.01") && q <= toUnits("0.99"));
  }
  assert.equal(a[0]!.path.truths[0] === toUnits("0.5") + pointsToWad("4") || a[0]!.path.truths[0] === toUnits("0.5") - pointsToWad("4"), true, "the first step is plus or minus d from b0");
});

test("martingale world: the expected gross edge matches the closed form within the sampling error, and cost + share + burn are consistent", () => {
  // Four windows: from 50% at 10 points a step is never shortened (the walk reaches 10% to 90% at the earliest), so d is the step.
  const s = scenario("D");
  const windows = 4;
  const result = evaluateWorld(s, martingalePaths(s, windows, 40, 11n), { windows, entryFeeRate: "0.0002" });
  assert.equal(result.paths, 40);
  // Window 1 earns B_1 (d^2 - sigma^2); window t >= 2 earns B_t (d^2 + sigma^2 / n - sigma^2) (the baseline follows the last mean report).
  const d2 = 0.01;
  const s2 = 0.0004;
  const first = 40000;
  let closed = first * (d2 - s2);
  for (let t = 2; t <= windows; t++) closed += ((first * (windows + 1 - t)) / windows) * (d2 + s2 / 2 - s2);
  const gross = Number(result.expected.gross.numerator) / Number(result.expected.gross.denominator) / 1e18;
  assert.ok(result.standardError.gross > 0);
  assert.ok(Math.abs(gross - closed) < 4 * result.standardError.gross, `gross ${gross} against closed form ${closed} (se ${result.standardError.gross})`);
  assert.equal(result.expected.cost.sub(result.expected.net).toString(), result.expected.burn.toString());
  assert.ok(result.expected.cost.lte(Rational.of(result.escrow)), "the expected cost never exceeds X");
  assert.ok(result.maxCost <= result.escrow, "no path costs more than X (I-1)");
});

// ---------------------------------------------------------------------------------------------------------------------
// The six scenarios, in the model
// ---------------------------------------------------------------------------------------------------------------------

test("the six scenarios run at a small window and path count: the report has every column, and B repeats A", () => {
  const rows = SCENARIOS.map((s) => runScenario(s, { world: "martingale", windows: 4, paths: 4, seed: 3n, entryFeeRate: "0.0002" }));
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.ok(row.worstCase > 0n);
    assert.equal(row.worstCase, row.escrow);
    assert.ok(row.expected.cost.gte(Rational.ZERO));
    assert.ok(row.earlierRuleScript !== undefined);
  }
  assert.equal(rows[1]!.expected.cost.toString(), rows[0]!.expected.cost.toString(), "the yield is not an input of the sponsor's side");
  assert.equal(rows[5]!.belowWorkingFloor, true, "F's first allowance is 50 shares, below the 100-share working floor of SQ3");
  assert.equal(rows[0]!.belowWorkingFloor, false);
  const text = renderScenarioTable(rows);
  for (const column of ["expected cost", "worst case", "net to forecasters", "burn", "reaches forecasters", "earlier rule"]) assert.ok(text.includes(column), column);
  for (const s of SCENARIOS) assert.ok(text.includes(`| ${s.id} |`), s.id);
  // The flags are shown: F's row carries the working-floor flag, no other row does; the shortened-step share has a column.
  const row = (id: string) => text.split("\n").find((line) => line.startsWith(`| ${id} |`))!;
  assert.ok(row("F").includes("below working floor"), "F's first allowance (50 shares) is below the 100-share floor and the row says so");
  for (const id of ["A", "B", "C", "D", "E"]) assert.ok(!row(id).includes("below working floor"), id);
  assert.ok(text.includes("paths with a shortened step"));
  assert.equal(row("A").split("|")[11]!.trim(), "0.0%", "no step of A at 4 windows is shortened");
  // The notes: B equals A by construction, and the two earlier-rule columns are not on the same footing.
  assert.ok(/B equals A by construction/.test(text) && /yield[^\n]*is not an input/.test(text));
  assert.ok(/608 and 3,648[^\n]*exclude fees/.test(text) && /same plays[^\n]*net of F/.test(text));
});

test("a scenario run is deterministic and the entry fee lowers the cost", () => {
  const s = scenario("A");
  const run = (entryFeeRate: string) => runScenario(s, { world: "martingale", windows: 4, paths: 6, seed: 5n, entryFeeRate });
  assert.equal(run("0.0002").expected.cost.toString(), run("0.0002").expected.cost.toString());
  assert.ok(run("0.005").expected.cost.lt(run("0.0002").expected.cost), "more fees F, less cost max(0, G - L - F - M)");
  assert.ok(run("0.005").expected.net.lt(run("0.0002").expected.net), "and less for the forecasters");
});

test("the cost table runs over forecasters, edge and the entry fee, one factor at a time, and keeps the common paths", () => {
  const table = costTable({ windows: 3, paths: 4, seed: 9n, base: scenario("A"), forecasters: [1, 2], edges: ["3", "5"], entryFees: ["0.0002", "0.005"], entryFeeRate: "0.0002" });
  assert.deepEqual(table.map((row) => `${row.factor}=${row.value}`), ["forecasters=1", "forecasters=2", "edge=3", "edge=5", "entryFee=0.0002", "entryFee=0.005"]);
  const text = renderCostTable(table);
  assert.ok(text.includes("forecasters") && text.includes("edge") && text.includes("entry fee"));
  const fee = table.filter((row) => row.factor === "entryFee");
  assert.ok(fee[1]!.result.expected.cost.lt(fee[0]!.result.expected.cost));
  const baseRow = table.find((row) => row.factor === "edge" && row.value === "5");
  const feeBase = table.find((row) => row.factor === "entryFee" && row.value === "0.0002");
  assert.equal(baseRow!.result.expected.cost.toString(), feeBase!.result.expected.cost.toString(), "the base cell is the same cell in every factor");
});

// ---------------------------------------------------------------------------------------------------------------------
// The revelation world at the script's own 18 windows: figures recomputed independently, with exact fractions, from the
// scenario inputs alone (truth q = 0.5 + d, a fixed sign of noise per forecaster, the baseline moving to the mean report after
// each window, the declining schedule B_t = 4 X (19 - t) / 18, entry fee 0.02%), and pinned here to six places.
// ---------------------------------------------------------------------------------------------------------------------

test("revelation world, the six scenarios at 18 windows: expected cost, net to forecasters and burn equal the independent calculation", () => {
  const expected: Record<string, { x: string; cost: string; net: string; burn: string; gross: string }> = {
    A: { x: "10000.00", cost: "848.760000", net: "-256.800000", burn: "1105.560000", gross: "-180.800000" },
    B: { x: "10000.00", cost: "848.760000", net: "-256.800000", burn: "1105.560000", gross: "-180.800000" },
    C: { x: "10000.00", cost: "257.884000", net: "-1540.800000", burn: "1798.684000", gross: "-1464.800000" },
    D: { x: "10000.00", cost: "2064.000000", net: "240.000000", burn: "1824.000000", gross: "316.000000" },
    E: { x: "100000.00", cost: "21048.000000", net: "3080.000000", burn: "17968.000000", gross: "3840.000000" },
    F: { x: "12.50", cost: "2.631000", net: "0.385000", burn: "2.246000", gross: "0.480000" },
  };
  for (const s of SCENARIOS) {
    const row = runScenario(s, { world: "revelation" });
    const want = expected[s.id]!;
    assert.equal(figure(row.worstCase, 2), want.x, `${s.id} X`);
    assert.equal(figure(row.expected.cost, 6), want.cost, `${s.id} expected cost`);
    assert.equal(figure(row.expected.net, 6), want.net, `${s.id} expected net to forecasters`);
    assert.equal(figure(row.expected.burn, 6), want.burn, `${s.id} expected burn`);
    assert.equal(figure(row.expected.gross, 6), want.gross, `${s.id} expected gross edge`);
    assert.equal(row.expected.cost.sub(row.expected.net).toString(), row.expected.burn.toString(), `${s.id}: cost = net + burn`);
    assert.equal(row.standardError.cost, 0, "an exactly enumerated world has no sampling error");
    assert.ok(row.shadowChecks > 0);
  }
});

test("revelation world: burning costs the sponsor more than the earlier rule on the same plays, by exactly the expected burn", () => {
  const a = runScenario(scenario("A"), { world: "revelation" });
  const d = runScenario(scenario("D"), { world: "revelation" });
  assert.ok(a.expected.cost.gt(a.earlierRuleModel), "A: 848.76 against -256.80");
  assert.equal(d.expected.cost.sub(d.earlierRuleModel).toString(), d.expected.burn.toString());
  assert.equal(figure(d.expected.share!.mul(Rational.of(WAD)), 4), "0.1163", "240 of the 2,064 reaches the forecasters");
});

test("martingale world: a recorded small run (windows 4, 4 paths, seed 3) reproduces", () => {
  const row = runScenario(scenario("D"), { world: "martingale", windows: 4, paths: 4, seed: 3n });
  assert.equal(figure(row.expected.cost, 6), "1310.200000");
  assert.equal(figure(row.expected.net, 6), "-250.000000");
  assert.equal(figure(row.expected.burn, 6), "1560.200000");
  assert.equal(figure(row.earlierRuleScript, 2), figure(earlierRuleScript(scenario("D"), 4), 2));
  assert.ok(row.standardError.cost > 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// The step clamp keeps the truth a martingale; the report clamp keeps a report inside the limits
// ---------------------------------------------------------------------------------------------------------------------

const MIN_Q = toUnits("0.01");
const MAX_Q = toUnits("0.99");
/** The symmetric step, recomputed here from the rule: min(d, q - 1%, 99% - q). */
const symmetricStep = (q: bigint, d: bigint): bigint => {
  const room = [q - MIN_Q, MAX_Q - q, d].reduce((a, b) => (a < b ? a : b));
  return room < 0n ? 0n : room;
};

test("martingale world: every step is plus or minus the same size, min(d, q - 1%, 99% - q), so the truth stays a martingale and inside 1% to 99%", () => {
  const s = scenario("D");
  const d = pointsToWad(s.edgePoints);
  const paths = martingalePaths(s, 18, 200, 11n);
  let shortened = 0;
  for (const { path } of paths) {
    let q = toUnits("0.5");
    for (const next of path.truths) {
      assert.ok(next >= MIN_Q && next <= MAX_Q, `truth ${next} outside 1% to 99%`);
      const step = symmetricStep(q, d);
      assert.ok(next === q + step || next === q - step, `from ${q} the step to ${next} is not +/- ${step}`);
      if (step < d) shortened++;
      q = next;
    }
  }
  assert.ok(shortened > 0, "at d = 10 points the walk does reach the limits within 18 windows");
});

test("martingale world: the share of paths with a shortened step is reported, and it is 0 where no step can be shortened", () => {
  const d = runScenario(scenario("D"), { world: "martingale", windows: 18, paths: 40, seed: 11n, entryFeeRate: "0.0002" });
  const paths = martingalePaths(scenario("D"), 18, 40, 11n);
  const want = paths.filter(({ path }) => {
    let q = toUnits("0.5");
    return path.truths.some((next) => {
      const short = symmetricStep(q, pointsToWad("10")) < pointsToWad("10");
      q = next;
      return short;
    });
  }).length;
  assert.ok(want > 0 && want < 40, "D at 18 windows: some paths, not all");
  assert.equal(d.shortenedShare.toString(), Rational.of(BigInt(want), 40n).toString());
  const none = runScenario(scenario("A"), { world: "martingale", windows: 3, paths: 4, seed: 3n, entryFeeRate: "0.0002" });
  assert.equal(none.shortenedShare.toString(), "0", "A at 3 windows: 50% to 35% at the furthest");
  assert.equal(runScenario(scenario("D"), { world: "revelation", windows: 3, entryFeeRate: "0.0002" }).shortenedShare.toString(), "0", "the revelation world has no walk");
});

test("martingale world, D at 18 windows: the sampled gross edge matches the closed form with the shortened steps within four standard errors", () => {
  // Window 1 earns B_1 (E[s_1^2] - sigma^2); window t >= 2 earns B_t (E[s_t^2] + sigma^2 / n - sigma^2), with s_t the step of the truth into
  // window t. E[s_t^2] is computed here by dynamic programming over the walk's own distribution (not sampled). With a step of d everywhere
  // (an unshortened walk) the sum would be 3,716; the shortened steps near the limits lower it.
  const s = scenario("D");
  const windows = 18;
  const d = pointsToWad(s.edgePoints);
  const n = s.forecasters;
  let law = new Map<bigint, number>([[toUnits("0.5"), 1]]);
  let closed = 0;
  let unshortened = 0;
  for (let t = 1; t <= windows; t++) {
    const next = new Map<bigint, number>();
    let meanSquare = 0;
    for (const [q, p] of law) {
      const step = symmetricStep(q, d);
      meanSquare += p * (Number(step) / 1e18) ** 2;
      for (const to of step === 0n ? [q] : [q - step, q + step]) next.set(to, (next.get(to) ?? 0) + (step === 0n ? p : p / 2));
    }
    law = next;
    const allowance = (40000 * (windows + 1 - t)) / windows;
    const noise = 0.0004 * (t === 1 ? -1 : 1 / n - 1);
    closed += allowance * (meanSquare + noise);
    unshortened += allowance * (0.01 + noise);
  }
  assert.ok(Math.abs(unshortened - 3716) < 1, `the d-everywhere sum is the header's 3,716, got ${unshortened}`);
  const result = evaluateWorld(s, martingalePaths(s, windows, 160, 21n), { windows, entryFeeRate: "0.0002" });
  const gross = Number(result.expected.gross.numerator) / Number(result.expected.gross.denominator) / 1e18;
  assert.ok(result.standardError.gross > 0);
  assert.ok(Math.abs(gross - closed) < 4 * result.standardError.gross, `gross ${gross} against closed form ${closed} (se ${result.standardError.gross})`);
  assert.ok(closed < unshortened - 100, "the shortened steps matter at d = 10 points");
});

test("the report clamp: a report is kept inside 1% to 99%, and a clamped report is the limit itself", () => {
  // One window of D (two forecasters, B_1 = 40,000 shares, baseline 50%) with the truth at the limit: a noise of 2 points would put a
  // report at -1% or 101%, which the model refuses; clamped, a report is 1% (99%). The gross edge is then exact:
  // B_1 [(b - q)^2 - mean((r - q)^2)] with q = 1%: both reports at 1% gives 0.2401, one at 3% gives 0.2401 - 0.0002.
  const s = scenario("D");
  const options = { windows: 1, entryFeeRate: "0.0002" };
  const at = (q: string, noiseUp: boolean[]) => evaluateWorld(s, [{ path: { truths: [toUnits(q)], noiseUp: [noiseUp], shortenedSteps: 0 }, weight: Rational.ONE, group: 0, sampled: false }], options);
  const gross = (r: ReturnType<typeof at>) => figure(r.expected.gross, 6);
  assert.equal(gross(at("0.01", [false, false])), "9604.000000", "both reports clamp up to 1%");
  assert.equal(gross(at("0.01", [false, true])), "9596.000000", "one clamps to 1%, the other is 3%");
  assert.equal(gross(at("0.99", [true, true])), "9604.000000", "both reports clamp down to 99%");
  assert.equal(gross(at("0.99", [true, false])), "9596.000000", "one clamps to 99%, the other is 97%");
});
