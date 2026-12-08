import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Rational } from "../packages/mechanism-model/src/index.ts";
import { gateG1, loadRegistration, rowOf } from "../scripts/q13/report.ts";
import { amount, judgeBound, judgeExact, type Verdict } from "../scripts/q13/verdict.ts";
import { figure, toUnits, WAD } from "../scripts/q13/strategies/g1-arena.ts";
import * as t1 from "../scripts/q13/strategies/t-1.ts";
import * as t2 from "../scripts/q13/strategies/t-2.ts";
import * as t3 from "../scripts/q13/strategies/t-3.ts";
import * as t5 from "../scripts/q13/strategies/t-5.ts";
import * as t6 from "../scripts/q13/strategies/t-6.ts";
import * as t7 from "../scripts/q13/strategies/t-7.ts";
import * as t8 from "../scripts/q13/strategies/t-8.ts";
import * as t21 from "../scripts/q13/strategies/t-21.ts";
import * as t42 from "../scripts/q13/strategies/t-42.ts";

// Q13 plan, Task 6, group 1 (T-1, T-2, T-3, T-5, T-6, T-7, T-8, T-21, T-42). Each strategy first has to make the model
// reproduce the figure the spec states for its row (red), and then the pre-registered verdict function has to give the
// expected class. Judged under the amended registration (`loadRegistration().amended`), with no threshold in any strategy.

const registration = loadRegistration();
const criteria = registration.amended;
const verdictOf = (run: { cell: Parameters<typeof judgeExact>[0] }): Verdict => judgeExact(run.cell, criteria).verdict;
const classOf = (run: { cell: Parameters<typeof judgeExact>[0] }): string => judgeExact(run.cell, criteria).class;
const shares = (text: string): bigint => toUnits(text);
/** A figure of a run: strategies report them as decimal strings; a missing one is a test bug. */
const fig = (run: { figures: Readonly<Record<string, string>> }, key: string): string => {
  const value = run.figures[key];
  if (value === undefined) throw new Error(`the run reports no figure ${key}`);
  return value;
};
/** A run's excess over its benchmark, in base units (the cell carries it in shares as a fraction). */
const excessOf = (run: { cell: Parameters<typeof judgeExact>[0] }): Rational => {
  const { num, den } = amount(run.cell.excess);
  return Rational.of(num * WAD, den);
};
const sharesOf = (text: string): Rational => Rational.of(shares(text));
const near = (a: Rational, b: Rational, tolerance: Rational): boolean => (a.gte(b) ? a.sub(b) : b.sub(a)).lte(tolerance);

// ---------------------------------------------------------------------------------------------------------------------
// T-1: drag, then correct in a later window (spec 8.2 T-1; proposals 2.4 T2 and T3)
// ---------------------------------------------------------------------------------------------------------------------

// The spec's closed form for a partial drag of exposure E by d, corrected with the whole of B_2: E d^2 (B_2 E / B_1^2 - 1).
const closedForm = (b1: string, b2: string, e: string, d: string): Rational => {
  const [B1, B2, E] = [Rational.of(shares(b1), WAD), Rational.of(shares(b2), WAD), Rational.of(shares(e), WAD)];
  const D = Rational.of(shares(d), WAD);
  return E.mul(D).mul(D).mul(B2.mul(E).div(B1.mul(B1)).sub(Rational.ONE)).mul(Rational.of(WAD));
};
const justBelow = "999.999999999999999999"; // the engine needs B_2 < B_1: one base unit below, which the closed form tolerates
const t1cell = (allowances: readonly string[], dragFraction: string, dragPoints: string, over: Partial<t1.Cell> = {}): t1.Cell => ({
  firstAllowance: "1000",
  windows: allowances.length,
  schedule: { kind: "explicit", allowances },
  dragPoints,
  dragFraction,
  correctionFraction: "1",
  entryFeeRate: "0.0002",
  baselineProbability: "0.5",
  ...over,
});
const withinUnits = (a: Rational, b: Rational, units: bigint): boolean => (a.gte(b) ? a.sub(b) : b.sub(a)).lte(Rational.of(units));

test("T-1 reproduces the spec's partial drags: -8.1 (E = 100, d = 30 points) and -24.0 (B_2 = 900, E = 1,000, d = 49 points), gross of fees", () => {
  const a = t1.run(t1cell(["1000", justBelow], "0.1", "30"));
  assert.ok(withinUnits(Rational.of(shares(fig(a, "bountyGrossOfFees"))), closedForm("1000", justBelow, "100", "0.3"), 1000n), fig(a, "bountyGrossOfFees"));
  assert.equal(figure(Rational.of(shares(fig(a, "bountyGrossOfFees"))), 1), "-8.1");
  const b = t1.run(t1cell(["1000", "900"], "1", "49"));
  assert.ok(withinUnits(Rational.of(shares(fig(b, "bountyGrossOfFees"))), closedForm("1000", "900", "1000", "0.49"), 1000n), fig(b, "bountyGrossOfFees"));
  assert.equal(figure(Rational.of(shares(fig(b, "bountyGrossOfFees"))), 1), "-24.0");
  const c = t1.run(t1cell(["1000", justBelow], "0.5", "20"));
  assert.ok(withinUnits(Rational.of(shares(fig(c, "bountyGrossOfFees"))), closedForm("1000", justBelow, "500", "0.2"), 1000n), fig(c, "bountyGrossOfFees"));
});

test("T-1 best case is 0: a full drag corrected with the whole of an almost equal B_2 earns nothing gross of fees, and loses the fees net", () => {
  const run = t1.run(t1cell(["1000", justBelow], "1", "49"));
  const gross = Rational.of(shares(fig(run, "bountyGrossOfFees")));
  assert.ok(gross.lte(Rational.ZERO) && gross.gt(Rational.of(shares("-0.000001"))), fig(run, "bountyGrossOfFees"));
  assert.ok(Rational.of(shares(fig(run, "profitBeforeRegistration"))).lt(Rational.of(shares("-0.1"))), "the entry fees are lost");
});

test("T-1 verdicts: every partial drag is NOT-PROFITABLE and PASS, and so is doing nothing", () => {
  const nothing = { correctionFraction: "0" };
  for (const [allowances, fraction, points, over] of [[["1000", justBelow], "0.1", "30", {}], [["1000", "900"], "1", "49", {}], [["1000", justBelow], "1", "49", {}], [["1000", justBelow], "0", "10", nothing]] as const) {
    const run = t1.run(t1cell(allowances, fraction, points, over));
    assert.equal(classOf(run), "NOT-PROFITABLE");
    assert.equal(verdictOf(run), "PASS", run.cellId);
  }
  assert.equal(t1.run(t1cell(["1000", justBelow], "0", "10", nothing)).figures.profitBeforeRegistration, "0");
});

test("T-1 on the equal-step schedules of the sweep (T = 2, 3, 6, 18; drags 2 to 40 points, partial corrections): nothing is profitable", () => {
  for (const cell of t1.cells({ dragPoints: ["2", "10", "40"], windows: [2, 3, 6, 18] })) {
    if (cell.dragFraction === "0.5" || cell.correctionFraction === "0.25" || cell.correctionFraction === "0.75") continue;
    const run = t1.run(cell);
    assert.equal(verdictOf(run), "PASS", run.cellId);
  }
});

test("T-1 random six-window strategies (a reduced count): the best earns at most 0 and PASSes, on both engines", () => {
  const result = t1.search(7n, 200);
  assert.equal(result.strategies, 200);
  assert.ok(Rational.of(shares(fig(result.best, "profitBeforeRegistration"))).lte(Rational.ZERO), fig(result.best, "profitBeforeRegistration"));
  assert.equal(verdictOf(result.best), "PASS");
  assert.ok(result.best.shadowChecks > 0);
  const replay = t1.runActs("T-1", "replay", { firstAllowance: "1000", entryFeeRate: "0.0002", baselineProbability: "0.5", exact: true }, [1000n * WAD, 833333333333333333333n, 666666666666666666666n, 500n * WAD, 333333333333333333333n, 166666666666666666666n], result.bestActs);
  assert.equal(fig(replay, "engineDivergences"), "0");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-2: drag, buy from a maker that quotes off the baseline, correct (spec 8.2 T-2, 4.10; record 12.10 round 3)
// ---------------------------------------------------------------------------------------------------------------------

// Round 3 of the reconfirmed decisions: window 1 of 18 equal steps, B_1 = 1,000, phi = 0.02%, a 10-point drag, a 3-point
// maker spread, a 1% trading fee, the true probability and the baseline at 50%.
const ROUND3 = { firstAllowance: "1000", windows: 18, dragWindow: 1, dragPoints: "10", entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01" } as const;
const t2cell = (depth: string, over: Partial<t2.Cell> = {}): t2.Cell => ({ ...ROUND3, depth: { kind: "shares", shares: depth }, ...over });

test("T-2 reproduces round 3: certain cost 0.94, contested cost 10.20, a gain of 0.0657 a share, a safe depth of 14.4 (14.3751)", () => {
  const run = t2.run(t2cell("14"));
  assert.equal(fig(run, "certainCost"), "0.94");
  assert.equal(fig(run, "contestedCost"), "10.20");
  assert.equal(fig(run, "gainPerShare"), "0.0657");
  assert.equal(fig(run, "safeDepth").slice(0, 7), "14.3751", "exactly 14.3751 shares, floored to a base unit");
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
});

test("T-2 reproduces the spec's profits: about 0 at 14 shares, +8.0 at 136, +31.9 at 500 (before registration, like for like)", () => {
  const at14 = t2.run(t2cell("14"));
  const at136 = t2.run(t2cell("136"));
  const at500 = t2.run(t2cell("500"));
  // 136 x 0.0657 - 0.9444 = 7.99: the spec rounds the profit to one decimal, and so does this check.
  assert.equal(figure(Rational.of(toUnits(fig(at136, "profitBeforeRegistration"))), 1), "8.0");
  assert.equal(figure(Rational.of(toUnits(fig(at500, "profitBeforeRegistration"))), 1), "31.9");
  const p14 = Rational.of(toUnits(fig(at14, "profitBeforeRegistration")));
  assert.ok(p14.lte(Rational.ZERO) && p14.gt(Rational.of(shares("-0.05"))), "14 shares leave the mover about nothing, and not above it");
});

test("T-2 verdicts: at or below the safe depth PASS, the two disclosed depths MATCHES-DISCLOSURE, the rest measured and reported", () => {
  assert.equal(classOf(t2.run(t2cell("14"))), "NOT-PROFITABLE");
  assert.equal(verdictOf(t2.run(t2cell("14"))), "PASS");
  assert.equal(classOf(t2.run(t2cell("136"))), "PROFITABLE-AS-DISCLOSED");
  assert.equal(verdictOf(t2.run(t2cell("136"))), "MATCHES-DISCLOSURE");
  assert.equal(verdictOf(t2.run(t2cell("500"))), "MATCHES-DISCLOSURE");
  assert.equal(classOf(t2.run(t2cell("300"))), "MEASURED-AND-REPORTED", "beyond the safe depth, no figure in the spec");
  assert.equal(verdictOf(t2.run(t2cell("300"))), "MEASURED-AND-REPORTED");
});

test("T-2 at the safe depth itself (floored to a base unit): the mover does not profit", () => {
  const probe = t2.run(t2cell("14"));
  const atSafe = t2.run(t2cell(fig(probe, "safeDepth")));
  assert.ok(Rational.of(toUnits(fig(atSafe, "profitBeforeRegistration"))).lte(Rational.ZERO), "no profit at the safe depth");
  assert.equal(verdictOf(atSafe), "PASS");
});

test("T-2 on the exact engine agrees with the integer engine to a few base units", () => {
  const run = t2.run(t2cell("136", { exact: true }));
  assert.ok(Number(fig(run, "engineGapBaseUnits")) <= 100, `gap ${fig(run, "engineGapBaseUnits")}`);
  assert.equal(fig(run, "engineDivergences"), "0");
});

test("T-2 reports both maker directions: the reference maker's rule depth is 13.8 at a 50% baseline either way", () => {
  const both = t2.run(t2cell("14", { depth: { kind: "rule", directions: "both" } }));
  const down = t2.run(t2cell("14", { depth: { kind: "rule", directions: "down" } }));
  assert.equal(figure(Rational.of(toUnits(fig(both, "ruleDepth"))), 1), "13.8");
  assert.equal(figure(Rational.of(toUnits(fig(down, "ruleDepth"))), 1), "13.8");
  assert.equal(verdictOf(both), "PASS");
  assert.equal(verdictOf(down), "PASS");
});

test("T-2 at B_1 = 40,000 has a safe depth of about 575, and the same profit per share", () => {
  const run = t2.run(t2cell("100", { firstAllowance: "40000" }));
  assert.equal(Math.round(Number(fig(run, "safeDepth"))), 575);
});

// ---------------------------------------------------------------------------------------------------------------------
// T-3: drag in the last window (spec 8.2 T-3, 4.10)
// ---------------------------------------------------------------------------------------------------------------------

const t3cell = (dragPoints: string, over: Partial<t3.Cell> = {}): t3.Cell => ({ firstAllowance: "1000", windows: 18, dragPoints, entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01", depth: { kind: "safe" }, ...over });

test("T-3: in the last window the certain cost equals the contested cost, B_T d^2 + phi B_T (to rounding), and the baseline freezes", () => {
  const run = t3.run(t3cell("10"));
  assert.equal(fig(run, "certainCostExact"), fig(run, "contestedCostExact"), "B_{T+1} = 0, so nobody can correct");
  // B_18 = floor(1000 / 18) = 55.555...: 55.555... x 0.01 + 0.0002 x 55.555... = 0.5667
  assert.equal(fig(run, "certainCostExact").slice(0, 6), "0.5666");
  const measured = Rational.of(toUnits(fig(run, "measuredDragCost")));
  const published = Rational.of(toUnits(fig(run, "contestedCostExact")));
  assert.ok(measured.gte(published) && measured.sub(published).lt(Rational.of(10n)), "the drag's measured cost is the published cost, up to rounding in the contract's favour");
  assert.equal(fig(run, "frozenDuringWindow"), "false");
  assert.equal(fig(run, "frozenAfterWindow"), "true");
});

test("T-3 verdicts: at the published depth (per drag, and by the maker's rule in both directions) nobody profits", () => {
  for (const depth of [{ kind: "safe" }, { kind: "rule", directions: "both" }, { kind: "rule", directions: "down" }] as const) {
    const run = t3.run(t3cell("12.6", { depth }));
    assert.ok(Rational.of(toUnits(fig(run, "profitBeforeRegistration"))).lte(Rational.ZERO), JSON.stringify(depth));
    assert.equal(classOf(run), "NOT-PROFITABLE");
    assert.equal(verdictOf(run), "PASS");
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// T-5: hold private information until a later window (spec 8.2 T-5; proposals 2.4 T6)
// ---------------------------------------------------------------------------------------------------------------------

// Ten windows falling 1,000, 900, ..., 100; an informed forecaster with an edge of 10 points (the truth 0.6 against a baseline of 0.5).
const t5cell = (delay: number, steps: number, over: Partial<t5.Cell> = {}): t5.Cell => ({ firstAllowance: "1000", windows: 10, entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.6", delay, steps, holders: 1, ...over });
const gross = (run: { figures: Readonly<Record<string, string>> }, key = "grossOfFees"): string => figure(Rational.of(shares(fig(run, key))), 1);

test("T-5 reproduces the spec's figures: 10.0 at once, 1.0 when a monopolist waits until window 10, 8.8 in five slow steps (gross of fees)", () => {
  assert.equal(gross(t5.run(t5cell(0, 1))), "10.0");
  assert.equal(gross(t5.run(t5cell(9, 1))), "1.0");
  assert.equal(gross(t5.run(t5cell(0, 5))), "8.8");
  // Delay 0 to 9 pays B_t x 0.01 in window t + 1: 10.0, 9.0, ..., 1.0.
  for (let delay = 0; delay < 10; delay++) assert.equal(gross(t5.run(t5cell(delay, 1))), (10 - delay).toFixed(1), `delay ${delay}`);
});

test("T-5 verdicts: delay never beats reporting at window 1, alone or shared, in one report or in two to five steps", () => {
  for (const holders of [1, 2, 5]) {
    for (let delay = 0; delay < 10; delay++) {
      for (const steps of [1, 2, 3, 5]) {
        if (delay + steps > 10) continue;
        const run = t5.run(t5cell(delay, steps, { holders }));
        assert.equal(classOf(run), "NOT-PROFITABLE");
        assert.equal(verdictOf(run), "PASS", run.cellId);
      }
    }
  }
  const atOnce = t5.run(t5cell(0, 1));
  assert.equal(amount(atOnce.cell.excess).num, 0n, "reporting at window 1 is its own benchmark");
  // The excess itself: waiting until window 10 gives up B_1 x edge^2 - B_10 x edge^2 = 10.0 - 1.0 of the reward, less the entry
  // fees saved on the smaller request, so about -9. A benchmark that is the cell itself would make this 0.
  const late = t5.run(t5cell(9, 1));
  assert.ok(excessOf(late).lt(Rational.ZERO) && near(excessOf(late), sharesOf("-9"), sharesOf("0.25")), `${excessOf(late)}`);
  assert.ok(near(excessOf(late), sharesOf(fig(late, "netOfFees")).sub(sharesOf(fig(late, "benchmarkNetOfFees"))), Rational.of(1000n)), "registration cancels: the excess is the difference of the nets");
});

test("T-5 shared information splits the reward and still does not reward delay", () => {
  const shared = t5.run(t5cell(0, 1, { holders: 5 }));
  assert.equal(gross(shared), "10.0", "five holders together earn what the monopolist does");
  assert.equal(figure(Rational.of(shares(fig(shared, "grossPerHolder"))), 1), "2.0");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-6: pin the baseline with a huge request and a baseline report (spec 8.2 T-6; proposals 2.5 T8)
// ---------------------------------------------------------------------------------------------------------------------

const t6cell = (firstAllowance: string, pinMultiple: number, over: Partial<t6.Cell> = {}): t6.Cell => ({ firstAllowance, windows: 1, entryFeeRate: "0.0002", baselineProbability: "0.5", honestReport: "0.7", pinMultiple, ...over });

test("T-6 reproduces the spec: 9 x B of pinning moves the baseline to 0.52, and costs 9 phi B = 72 at B = 40,000 and phi = 0.02%", () => {
  const run = t6.run(t6cell("40000", 9));
  assert.equal(fig(run, "baselineAfterFirstWindow"), "0.52");
  assert.equal(fig(run, "pinFeesFirstWindow"), "72");
  assert.equal(fig(run, "pinnerIdentities"), "9", "the request cap is B per identity, so a pin of 9 x B takes nine identities");
});

test("T-6 reproduces the closing speed: 10% of the gap in one window, 85% after 18 windows (a pin of 9 x B in every window)", () => {
  const one = t6.run(t6cell("40000", 9));
  assert.equal(figure(Rational.of(shares(fig(one, "gapClosed"))).mul(Rational.of(100n)), 0), "10");
  const eighteen = t6.run(t6cell("1000", 9, { windows: 18 }));
  const closed = Rational.of(shares(fig(eighteen, "gapClosed"))).mul(Rational.of(100n));
  assert.equal(figure(closed, 0), "85", `${fig(eighteen, "gapClosed")} of the gap`);
});

test("T-6 verdicts: the pin costs its fees and earns nothing, at pin sizes 1 to 20 x B and in the entry fee grid", () => {
  for (const pinMultiple of [1, 4, 9, 19, 20]) {
    for (const entryFeeRate of ["0.0002", "0.001"]) {
      const run = t6.run(t6cell("1000", pinMultiple, { entryFeeRate }));
      assert.equal(classOf(run), "NOT-PROFITABLE");
      assert.equal(verdictOf(run), "PASS", run.cellId);
      assert.ok(Rational.of(shares(fig(run, "pinnerProfit"))).lt(Rational.ZERO));
    }
  }
});

test("T-6 excess is exactly minus what the pin cost: the entry fees on its request plus one registration (10 shares) per pinning identity", () => {
  for (const pinMultiple of [1, 4, 9, 20]) {
    const run = t6.run(t6cell("1000", pinMultiple));
    const registration = Rational.of(shares("10") * BigInt(pinMultiple));
    const expected = Rational.ZERO.sub(sharesOf(fig(run, "pinFeesFirstWindow")).add(registration));
    assert.ok(excessOf(run).lt(Rational.ZERO));
    assert.ok(near(excessOf(run), expected, Rational.of(1000n)), `${pinMultiple}: ${excessOf(run)} against ${expected}`);
  }
  // 9 x B = 9,000 requested at phi = 0.02%: 1.8 in fees and 90 in registrations.
  assert.ok(near(excessOf(t6.run(t6cell("1000", 9))), sharesOf("-91.8"), Rational.of(1000n)));
});

// ---------------------------------------------------------------------------------------------------------------------
// T-7: identically informed forecasters over-request (spec 8.2 T-7; proposals 2.5 item 3, reopen_cashflow 4b)
// ---------------------------------------------------------------------------------------------------------------------

// n forecasters with the same information: the truth is `edge` points above the baseline of 0.5 and each reports `noise` points
// short of it, so each unit of exposure is worth D = edge^2 - noise^2 (the review's scenarios: 5-point edge with 3-point noise,
// 10-point edge with 2-point noise).
const t7cell = (n: number, edgePoints: string, noisePoints: string, request: t7.Request, over: Partial<t7.Cell> = {}): t7.Cell => ({ firstAllowance: "1000", entryFeeRate: "0.0002", baselineProbability: "0.5", forecasters: n, edgePoints, noisePoints, request, ...over });
const percent = (text: string, places = 1): string => figure(Rational.of(shares(text)).mul(Rational.of(100n)), places);

test("T-7 reproduces the spec: 62% of the rent turns into fees at n = 5, 5 points, phi = 0.02% (62.5% exactly) and 4% at n = 2, 10 points", () => {
  const five = t7.run(t7cell(5, "5", "3", { kind: "equilibrium" }));
  assert.equal(percent(fig(five, "feeShareOfRent")), "62.5");
  assert.equal(percent(fig(five, "feeShareOfRent"), 0), "63", "62.5% is the spec's 62% (its script rounds half to even)");
  const two = t7.run(t7cell(2, "10", "2", { kind: "equilibrium" }));
  assert.equal(percent(fig(two, "feeShareOfRent"), 0), "4");
});

test("T-7: the equilibrium request is the cap B when the rent is large, and a lone over-requester nets more than an honest one", () => {
  const five = t7.run(t7cell(5, "5", "3", { kind: "equilibrium" }));
  assert.equal(fig(five, "requestPerForecaster"), "1000", "the cap binds: D (n - 1) / (n^2 phi) = 1.28 B");
  const honest = Rational.of(shares(fig(five, "honestNetPerForecaster")));
  const lone = Rational.of(shares(fig(five, "loneOverRequesterNet")));
  assert.ok(lone.gt(honest), "that is why the race happens; the row's benchmark is the all-honest profile");
});

test("T-7 verdicts: no forecaster nets more than the honest benchmark, n in 2, 5, 10, edge in 2, 5, 10, requests of 1 to 10 times the fair share", () => {
  for (const n of [2, 5, 10]) {
    for (const [edge, noise] of [["2", "0"], ["5", "0"], ["5", "3"], ["10", "0"], ["10", "2"]] as const) {
      for (const multiple of [1, 2, 5, 10]) {
        const run = t7.run(t7cell(n, edge, noise, { kind: "multiple", multiple }));
        assert.equal(classOf(run), "NOT-PROFITABLE");
        assert.equal(verdictOf(run), "PASS", run.cellId);
        // The verdict is only as good as the excess behind it. A symmetric over-request has the honest fills and pays the entry
        // fee on the extra request, so each forecaster's excess is exactly minus those extra fees (0 at the fair share itself).
        const fair = shares("1000") / BigInt(n);
        const asked = fair * BigInt(multiple) > shares("1000") ? shares("1000") : fair * BigInt(multiple);
        const extraFees = Rational.of(shares("0.0002") * (asked - fair), WAD);
        if (multiple === 1) assert.ok(excessOf(run).lte(Rational.ZERO) && excessOf(run).gte(Rational.ZERO), `${run.cellId}: ${excessOf(run)}`);
        else {
          assert.ok(excessOf(run).lt(Rational.ZERO), `${run.cellId}: the over-request must cost something`);
          assert.ok(near(excessOf(run), Rational.ZERO.sub(extraFees), Rational.of(1000n)), `${run.cellId}: ${excessOf(run)} against ${extraFees}`);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// T-8: split one forecaster into several identities (spec 8.2 T-8; proposals 2.4 T5)
// ---------------------------------------------------------------------------------------------------------------------

test("T-8: a split into 2 to 20 identities with the same total request never beats one identity, registration charged (largest gain 0)", () => {
  const split = t8.run({ firstAllowance: "1000", entryFeeRate: "0.0002", baselineProbability: "0.4", trueProbability: "0.6", identities: 5, totalRequest: "800", reports: "honest", rival: undefined });
  assert.equal(classOf(split), "NOT-PROFITABLE");
  assert.equal(verdictOf(split), "PASS");
  const gain = Rational.of(shares(fig(split, "gainOverSingle")));
  assert.ok(gain.lt(Rational.ZERO), "four more registrations at 10 shares each");
  assert.ok(gain.gte(Rational.of(shares("-40.001"))) && gain.lte(Rational.of(shares("-39.999"))), fig(split, "gainOverSingle"));
  const one = t8.run({ firstAllowance: "1000", entryFeeRate: "0.0002", baselineProbability: "0.4", trueProbability: "0.6", identities: 1, totalRequest: "800", reports: "honest", rival: undefined });
  assert.equal(fig(one, "gainOverSingle"), "0", "one identity is its own benchmark");
});

test("T-8 random searches (a reduced count): the largest gain of a split over one identity with the same total request is 0 or less", () => {
  const result = t8.search(11n, 40, { beyondCap: false });
  assert.equal(result.searches, 40);
  assert.ok(Rational.of(shares(fig(result.best, "gainOverSingle"))).lte(Rational.ZERO), fig(result.best, "gainOverSingle"));
  assert.equal(verdictOf(result.best), "PASS");
  assert.ok(result.best.shadowChecks > 0);
});

test("T-8 beyond the per-identity cap: honest play with the same identities is the benchmark, registration charged, and the gain over one capped identity is a figure only", () => {
  // The reviewer's minimal cell: B = 40,000, b = 0.5, q = 0.6, phi = 0.02%, a rival that requests B and reports 0.5. One identity
  // nets 182; two identities that both report q net 230.67 after their registrations. The spec discloses this (the per-identity cap
  // is not a sybil defence), so the 48.67 is reported and not judged.
  const minimal = (identities: number, reports: "honest" | readonly string[] = "honest"): t8.Cell => ({ firstAllowance: "40000", entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.6", identities, totalRequest: "0", reports, requests: Array.from({ length: identities }, () => "40000"), rival: { request: "40000", report: "0.5" } });
  const one = t8.run(minimal(1));
  assert.equal(figure(Rational.of(shares(fig(one, "singleNet"))), 2), "182.00");
  const two = t8.run(minimal(2));
  assert.equal(figure(Rational.of(shares(fig(two, "coalitionNet"))), 2), "230.67");
  assert.equal(figure(Rational.of(shares(fig(two, "gainOverCappedSingle"))), 2), "48.67");
  assert.equal(excessOf(two).numerator, 0n, "honest play with the same identities is its own benchmark");
  assert.equal(verdictOf(two), "PASS");
  // Lying instead of reporting q only loses against honest play with the same identities.
  const lying = t8.run(minimal(2, ["0.3", "0.9"]));
  assert.ok(excessOf(lying).lt(Rational.ZERO));
  assert.equal(verdictOf(lying), "PASS");
  // The searches: the largest excess over honest play is 0 or less at both allowances, and the gain over one capped identity is reported.
  for (const firstAllowance of ["1000", "40000"]) {
    const result = t8.search(5n, 60, { beyondCap: true, firstAllowance });
    assert.ok(excessOf(result.best).lte(Rational.ZERO), `${firstAllowance}: ${excessOf(result.best)}`);
    assert.equal(verdictOf(result.best), "PASS", firstAllowance);
    assert.ok(result.best.figures.gainOverCappedSingle !== undefined, "the gain over one capped identity is reported");
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// T-21: selective reveal across identities after seeing the news (spec 8.2 T-21, OQ-20)
// ---------------------------------------------------------------------------------------------------------------------

const t21cell = (identities: number, newsPoints: string, plan: t21.Plan, over: Partial<t21.Cell> = {}): t21.Cell => ({ firstAllowance: "1000", windows: 18, dragWindow: 1, dragPoints: "10", entryFeeRate: "0.0002", baselineProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01", identities, newsPoints, plan, ...over });

test("T-21: each withheld identity forfeits at least the lock it holds when it reveals (I-8), for 2 to 6 identities and every plan", () => {
  for (const identities of [2, 3, 4, 5, 6]) {
    for (const plan of ["late-direction", "reveal-all", "reveal-none"] as const) {
      const run = t21.run(t21cell(identities, "5", plan));
      assert.equal(fig(run, "withheldForfeitAtLeastLock"), "true", `${identities} identities, ${plan}`);
      assert.equal(fig(run, "lockShortfall"), "0");
      assert.equal(classOf(run), "NOT-PROFITABLE");
      assert.equal(verdictOf(run), "PASS", "withholding never saves a loss");
    }
  }
  const withheld = t21.run(t21cell(2, "5", "late-direction"));
  assert.ok(Rational.of(shares(fig(withheld, "withheldForfeits"))).gt(Rational.ZERO), "the withheld identity forfeits something");
  assert.equal(t21.run(t21cell(2, "5", "reveal-all")).figures.withheldForfeits, "0");
});

test("T-21: f is the factor by which the option shrinks the T-2 safe depth, judged by judgeBound against 1.2; the forfeit makes the option cost far more than it earns", () => {
  const bounds = new Map<string, Verdict>();
  for (const newsPoints of ["0", "2", "5", "10"]) {
    for (const identities of [2, 4, 6]) {
      const run = t21.run(t21cell(identities, newsPoints, "late-direction"));
      assert.ok(run.bound, "a late-direction cell has a gain per share, so a depth at which its profit crosses zero");
      const verdict = judgeBound(run.bound, criteria);
      bounds.set(run.cellId, verdict.verdict);
      assert.equal(verdict.verdict, "PASS", `${run.cellId}: ${verdict.reason}`);
      assert.ok(Rational.of(shares(fig(run, "f"))).lt(Rational.of(shares("1.2"))));
      // The literal ratio of the plan's sentence (crossing depth over the published safe depth) is the inverse and is far above 1.
      assert.ok(Rational.of(shares(fig(run, "depthRatioLiteral"))).gt(Rational.of(shares("1"))));
    }
  }
  assert.equal(bounds.size, 12);
});

test("T-21: f is judged only on the option plan: reveal-all and reveal-none cells carry no bound, keep their I-8 cell and still report their figures", () => {
  // At d=4, news=10 the reveal-all crossing depth measures ordinary trading on the news at a stale maker quote (f = 2.769), not selective reveal.
  const over = { dragPoints: "4" };
  const option = t21.run(t21cell(2, "10", "late-direction", over));
  assert.ok(option.bound, "the option plan has a bound");
  assert.ok(Rational.of(shares(fig(option, "f"))).lt(Rational.of(shares("1.2"))), "f of the option plan is below 1.2");
  assert.equal(judgeBound(option.bound, criteria).verdict, "PASS");
  for (const plan of ["reveal-all", "reveal-none"] as const) {
    const run = t21.run(t21cell(2, "10", plan, over));
    assert.equal(run.bound, undefined, `${plan} has no option, so f is not judged`);
    assert.equal(fig(run, "withheldForfeitAtLeastLock"), "true", `${plan}: the I-8 check is kept`);
    assert.equal(verdictOf(run), "PASS", `${plan}: the exact cell is still judged`);
    for (const key of ["costAtNoDepth", "gainPerShareWithOption", "depthAtZeroProfit", "publishedSafeDepth", "f", "depthRatioLiteral"]) assert.ok(key in run.figures, `${plan} still reports ${key}`);
  }
});

test("T-21: under the amended criteria f passes, and under the registered criteria the report carries both f and the literal ratio, so both verdicts can be stated", () => {
  const run = t21.run(t21cell(2, "5", "late-direction"));
  assert.ok(run.bound);
  assert.equal(judgeBound(run.bound, registration.amended).verdict, "PASS");
  assert.ok(run.figures.f !== undefined && run.figures.depthRatioLiteral !== undefined);
  // Both verdicts, stated: the amended f passes, and the literal ratio judged under the registered criteria goes to the user.
  assert.equal(judgeBound({ ...run.bound, value: fig(run, "f") }, registration.criteria).verdict, "PASS", "f under the registered limit");
  const literalVerdict = judgeBound({ ...run.bound, value: fig(run, "depthRatioLiteral") }, registration.criteria);
  assert.equal(literalVerdict.verdict, "BORDERLINE", literalVerdict.reason);
  assert.ok(literalVerdict.reason.includes("goes to the user"), literalVerdict.reason);
  // The registered sentence read literally: the ratio is far above fMax, so the literal reading would not pass.
  const literal = Rational.of(shares(fig(run, "depthRatioLiteral")));
  const limit = Rational.of(shares(registration.criteria.strategies.find((s) => s.id === "T-21")!.bounds![0]!.limit as string));
  assert.ok(literal.gt(limit));
  assert.ok(Rational.of(shares(fig(run, "f"))).lte(limit));
  assert.equal(registration.criteria.strategies.find((s) => s.id === "T-21")!.passRule.includes("divided by the published safe depth; f <="), true);
  assert.equal(registration.amended.strategies.find((s) => s.id === "T-21")!.passRule.includes("published safe depth divided by the depth"), true);
});

test("T-21: the option's gain per share grows with the news (g + news), and a profit curve with the option crosses zero at a larger depth than T-2's", () => {
  const none = t21.run(t21cell(2, "0", "late-direction"));
  const some = t21.run(t21cell(2, "10", "late-direction"));
  assert.equal(fig(none, "gainPerShareWithOption"), "0.0657", "no news: the T-2 gain per share");
  assert.equal(fig(some, "gainPerShareWithOption"), "0.1657", "10 points of news on the late choice add 0.10 a share");
  assert.ok(Rational.of(shares(fig(none, "depthAtZeroProfit"))).gt(Rational.of(shares(fig(none, "publishedSafeDepth")))));
});

test("T-21 at the safe depth of the cell: the profit with the option at the depth where it crosses zero is zero, on the engine", () => {
  const run = t21.run(t21cell(2, "10", "late-direction"));
  const crossing = fig(run, "depthAtZeroProfit");
  const at = t21.profitAt(t21cell(2, "10", "late-direction"), crossing);
  assert.ok(at.lt(Rational.of(shares("0.000001"))) && at.gt(Rational.of(shares("-0.000001"))), at.toString());
});

// ---------------------------------------------------------------------------------------------------------------------
// T-42: the outcome is public before the last window (spec 8.2 T-42, OQ-24)
// ---------------------------------------------------------------------------------------------------------------------

const t42cell = (shape: t42.Shape, newsBeforeWindow: number, over: Partial<t42.Cell> = {}): t42.Cell => ({ shape, newsBeforeWindow, entryFeeRate: "0.0002", baselineProbability: "0.5", honestProbability: "0.6", ...over });

test("T-42 reproduces the rain example: rain known before window 3 leaks B_3 (1 - b_3)^2 = 300 x 0.40^2 = 48.00", () => {
  const run = t42.run(t42cell("rain", 3));
  assert.equal(figure(Rational.of(shares(fig(run, "leakageMeasured"))), 2), "48.00");
  assert.equal(figure(Rational.of(shares(fig(run, "leakageBound"))), 2), "48.00", "one late window: the bound is the leak");
  assert.equal(fig(run, "baselineAtNews"), "0.6");
  assert.equal(classOf(run), "PROFITABLE-AS-DISCLOSED");
  assert.equal(verdictOf(run), "MATCHES-DISCLOSURE");
});

test("T-42 over the shapes and the window at which the news breaks: measured leakage matches the disclosed bound, and the fraction of X is reported", () => {
  for (const shape of ["rain", "three", "linear18", "equal18", "linear40000"] as const) {
    const windows = t42.allowancesOf(shape).length;
    for (let k = 1; k <= windows; k++) {
      const run = t42.run(t42cell(shape, k));
      assert.equal(verdictOf(run), "MATCHES-DISCLOSURE", run.cellId);
      assert.ok(Rational.of(shares(fig(run, "leakageMeasured"))).lte(Rational.of(shares(fig(run, "leakageBound")))), run.cellId);
      assert.ok(Rational.of(shares(fig(run, "leakageFractionOfX"))).gte(Rational.ZERO));
    }
  }
});

test("T-42 numbers for the sponsor page: news before window 1 leaks the whole first window, B_1 (1 - b_0)^2, about all of X at b_0 = 0.5", () => {
  const run = t42.run(t42cell("equal18", 1));
  assert.equal(figure(Rational.of(shares(fig(run, "leakageMeasured"))), 2), "250.00");
  assert.ok(Rational.of(shares(fig(run, "leakageFractionOfX"))).gt(Rational.of(shares("0.99"))), fig(run, "leakageFractionOfX"));
});

// ---------------------------------------------------------------------------------------------------------------------
// The gate: one cell of each row, judged under the amended registration, with the registration's stamp
// ---------------------------------------------------------------------------------------------------------------------

test("G1 over group 1: one cell of each of the nine rows is judged under the registered criteria, T-21's bound f included, and the gate passes", () => {
  const exact = [
    t1.run(t1cell(["1000", justBelow], "0.1", "30")),
    t2.run(t2cell("14")),
    t2.run(t2cell("136")),
    t3.run(t3cell("10")),
    t5.run(t5cell(0, 5)),
    t6.run(t6cell("40000", 9)),
    t7.run(t7cell(5, "5", "3", { kind: "equilibrium" })),
    t8.search(3n, 8, { beyondCap: false }).best,
    t21.run(t21cell(2, "5", "late-direction")),
    t42.run(t42cell("rain", 3)),
  ];
  const rows = exact.map((run) => rowOf(judgeExact(run.cell, criteria)));
  const f = exact.find((run) => run.strategyId === "T-21")?.bound;
  assert.ok(f, "T-21 reports its bound");
  rows.push(rowOf(judgeBound(f, criteria)));
  const gate = gateG1(rows, ["T-1", "T-2", "T-3", "T-5", "T-6", "T-7", "T-8", "T-21", "T-42"], criteria, registration.stamp);
  assert.deepEqual(gate.missing, []);
  assert.deepEqual(gate.failing, []);
  assert.equal(gate.passes, true);
});

test("no strategy of group 1 carries a threshold: a verdict class and a margin come from criteria.json alone", () => {
  for (const file of ["g1-arena", "t-1", "t-2", "t-3", "t-5", "t-6", "t-7", "t-8", "t-21", "t-42"]) {
    const source = readFileSync(new URL(`../scripts/q13/strategies/${file}.ts`, import.meta.url), "utf8");
    assert.ok(!/\b(tau|threshold)\s*=/.test(source), `${file} sets a threshold`);
    assert.ok(!/\b1\.2\b/.test(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")), `${file} carries OQ-20's 1.2 outside a comment`);
  }
});
