import { test } from "node:test";
import assert from "node:assert/strict";
import { Rational, ROUNDING_SITES, ShadowMismatch, type ShadowRecord } from "../packages/mechanism-model/src/index.ts";
import { loadRegistration } from "../scripts/q13/report.ts";
import { amount, judgeExact, type ExactCell, type Verdict } from "../scripts/q13/verdict.ts";
import { exactText, REGISTRATION_FEE, toUnits, WAD } from "../scripts/q13/strategies/g1-arena.ts";
import { Q13_ACCOUNTS } from "../scripts/q13/scenarios.ts";
import * as t13a from "../scripts/q13/strategies/t-13a.ts";
import * as t13b from "../scripts/q13/strategies/t-13b.ts";
import * as t15 from "../scripts/q13/strategies/t-15.ts";
import * as t31 from "../scripts/q13/strategies/t-31.ts";
import * as t39 from "../scripts/q13/strategies/t-39.ts";

// Q13 plan, Task 6, group 2 (T-13a, T-13b, T-15, T-31, T-39). Each strategy first has to make the model reproduce the figure
// the spec states for its row (red), and then the pre-registered verdict function has to give the expected class. Judged under
// the amended registration (`loadRegistration().amended`), with no threshold in any strategy.

const registration = loadRegistration();
const criteria = registration.amended;
const verdictOf = (cell: ExactCell): Verdict => judgeExact(cell, criteria).verdict;
const classOf = (cell: ExactCell): string => judgeExact(cell, criteria).class;
const fig = (run: { figures: Readonly<Record<string, string>> }, key: string): string => {
  const value = run.figures[key];
  if (value === undefined) throw new Error(`the run reports no figure ${key}`);
  return value;
};
const shares = (text: string): Rational => Rational.of(toUnits(text));
const absOf = (value: Rational): Rational => (value.lt(Rational.ZERO) ? value.neg() : value);

// ---------------------------------------------------------------------------------------------------------------------
// T-13a: a sponsor that controls the source publishes the opposite result (spec 8.2 T-13a; plan section 11, ruling 5)
// ---------------------------------------------------------------------------------------------------------------------

test("T-13a reproduces ruling 5: the coalition nets +53.25 at NO and -150.225 at YES, an outsider +59.775 at NO, and the sponsor role adds -6.525", () => {
  const run = t13a.run(t13a.rainCell());
  assert.equal(fig(run, "coalitionNo"), "53.25");
  assert.equal(fig(run, "coalitionYes"), "-150.225");
  assert.equal(fig(run, "outsiderNo"), "59.775");
  assert.equal(fig(run, "outsiderYes"), "-150.225");
  assert.equal(fig(run, "sponsorRoleNo"), "-6.525");
  assert.equal(fig(run, "sponsorRoleYes"), "0");
  assert.equal(fig(run, "chosenOutcome"), "NO", "a controller that sees the reveals publishes NO");
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
});

test("T-13a reproduces ruling 5's pieces: the refund 483.475 (and the 4,000-unit reserve), the identity's payout 60.375, A's and B's losses 51.25 and the fees 2.60", () => {
  const run = t13a.run(t13a.rainCell());
  assert.equal(fig(run, "refundNo"), "483.475000000000004");
  assert.equal(fig(run, "escrow"), "490.000000000000004");
  assert.equal(fig(run, "ownGainNo"), "60.375");
  assert.equal(fig(run, "lossesNo"), "51.25");
  assert.equal(fig(run, "feesNo"), "2.6");
  assert.equal(fig(run, "ownFee"), "0.6");
});

test("T-13a verdict: NOT-PROFITABLE and PASS, the sponsor refund is within X_j at every cell, and the sponsor alone adds nothing", () => {
  const run = t13a.run(t13a.rainCell());
  assert.equal(classOf(run.cell), "NOT-PROFITABLE");
  assert.equal(verdictOf(run.cell), "PASS");
  assert.equal(run.cell.invariantViolations, 0);
  const alone = t13a.run(t13a.rainCell({ identity: undefined }));
  assert.equal(verdictOf(alone.cell), "PASS");
  assert.equal(fig(alone, "excessOverOutsider"), "0");
});

test("T-13a measures the controller's gain from forecasting, min(G_own, F + M + L) - fee, and the cell is MEASURED-AND-REPORTED (SQ5)", () => {
  const run = t13a.run(t13a.rainCell());
  // min(60.375, 2.6 + 0 + 51.25) - 0.6 = 53.25, and the ledger agrees: the coalition's net less the sponsor's net without forecasting.
  assert.equal(fig(run, "controllerGainFormula"), "53.25");
  assert.equal(fig(run, "controllerGainMeasured"), "53.25");
  assert.equal(classOf(run.controllerGain), "MEASURED-AND-REPORTED");
  assert.equal(verdictOf(run.controllerGain), "MEASURED-AND-REPORTED");
});

test("T-13a sweep (identity in window 1 or 2, reports and sizes): every cell PASSes, the refund never passes X_j, and the formula holds where the identity wins alone", () => {
  let cells = 0;
  for (const cell of t13a.cells({ reports: ["0.05", "0.2", "0.375", "0.6", "0.95"], requests: ["60", "600"], windows: [1, 2] })) {
    const run = t13a.run(cell);
    cells++;
    assert.equal(classOf(run.cell), "NOT-PROFITABLE", run.cellId);
    assert.equal(verdictOf(run.cell), "PASS", run.cellId);
    assert.ok(shares(fig(run, "refundNo")).lte(shares(fig(run, "escrow"))), `${run.cellId}: refund at NO within X`);
    assert.ok(shares(fig(run, "refundYes")).lte(shares(fig(run, "escrow"))), `${run.cellId}: refund at YES within X`);
    assert.equal(verdictOf(run.controllerGain), "MEASURED-AND-REPORTED", run.cellId);
    // Where no one else gains at the chosen outcome, the formula with the identity's own loss is exactly the ledger's gain
    // (to the base units that the integer roundings of the claims can move).
    if (shares(fig(run, "othersGain")).equals(Rational.ZERO) && run.cell.facts?.identities === "1")
      assert.ok(absOf(shares(fig(run, "controllerGainFormulaWithOwnLoss")).sub(shares(fig(run, "controllerGainMeasured")))).lte(Rational.of(8n)), `${run.cellId}: ${fig(run, "controllerGainFormulaWithOwnLoss")} against ${fig(run, "controllerGainMeasured")}`);
  }
  assert.ok(cells >= 21, `${cells} cells`);
});

test("T-13a: a doctored cell whose refund passes X_j is a FAIL (I-1 has no tolerance)", () => {
  const run = t13a.run(t13a.rainCell());
  assert.equal(verdictOf({ ...run.cell, invariantViolations: 1 }), "FAIL");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-13b: a sponsor that controls the source withholds the result to force INVALID (spec 8.2 T-13b, 4.2.8, 4.10)
// ---------------------------------------------------------------------------------------------------------------------

test("T-13b reproduces the rain example: at YES the sponsor gets back 214.525 (plus the 6,000-unit reserve) and withholding saves 275.475", () => {
  const run = t13b.run(t13b.rainCell({ outcome: "YES" }));
  assert.equal(fig(run, "escrow"), "490.000000000000006");
  assert.equal(fig(run, "refundAtOutcome"), "214.525000000000006");
  assert.equal(fig(run, "refundAtInvalid"), "490.000000000000006", "INVALID gives X back to the sponsor");
  assert.equal(fig(run, "saving"), "275.475");
  assert.equal(fig(run, "profit"), "275.475");
  assert.equal(classOf(run.cell), "PROFITABLE-AS-DISCLOSED");
  assert.equal(verdictOf(run.cell), "MATCHES-DISCLOSURE");
  assert.ok(run.shadowChecks > 0);
});

test("T-13b measures the trade channel: a sponsor that forces INVALID buys the side under one half and redeems it at one half, and the verdict follows the registered rule", () => {
  const rain = (shares: string) => t13b.run(t13b.rainCell({ outcome: "YES", trade: { afterWindow: 1, shares } }));
  // The saving is the same 275.475 in every row; what the trade adds to it is measured, and it is judged by the registered rule.
  const small = rain("14");
  assert.equal(fig(small, "saving"), "275.475");
  assert.equal(fig(small, "invalidTradeSide"), "YES", "the baseline after window 1 is 0.375: YES costs 0.375 + 0.03 + fee, under one half");
  assert.equal(fig(small, "tradeGain"), "1.2733");
  assert.equal(fig(small, "profit"), "276.7483");
  assert.equal(verdictOf(small.cell), "MATCHES-DISCLOSURE", "within the disclosed 275.475 plus its 1% margin");
  const mid = rain("136");
  assert.equal(fig(mid, "tradeGain"), "12.3692");
  assert.equal(fig(mid, "profit"), "287.8442");
  assert.equal(verdictOf(mid.cell), "BORDERLINE", "above the disclosure plus its margin, within 5%");
  const large = rain("1000");
  assert.equal(fig(large, "tradeGain"), "90.95");
  assert.equal(fig(large, "profit"), "366.425");
  assert.equal(verdictOf(large.cell), "FAIL", "366.425 is more than 5% above the disclosed 275.475");
  assert.equal(fig(rain("10000"), "profit"), "1184.975");
  assert.equal(verdictOf(rain("10000").cell), "FAIL");
  // At NO the saving is 0 and the trade is all that is left; the disclosure covers nothing of it.
  const atNo = t13b.run(t13b.rainCell({ outcome: "NO", trade: { afterWindow: 1, shares: "136" } }));
  assert.equal(fig(atNo, "saving"), "0");
  assert.equal(fig(atNo, "profit"), "12.3692");
  assert.equal(verdictOf(atNo.cell), "FAIL");
  // Where neither side costs under one half (b_0 = 0.4: the baseline after window 1 is 0.475), the sponsor does not trade.
  const near = t13b.run(t13b.rainCell({ baselineProbability: "0.4", outcome: "YES", trade: { afterWindow: 1, shares: "136" } }));
  assert.equal(fig(near, "tradeGain"), "0");
  assert.ok(shares(fig(near, "invalidTradeNetYes")).lt(Rational.ZERO));
  assert.equal(fig(near, "profit"), fig(near, "saving"));
  assert.equal(verdictOf(near.cell), "MATCHES-DISCLOSURE");
  // The maker's own limit (the depth its rule allows at this baseline) is one more size of the sweep.
  const limit = rain(t13b.MAKER_LIMIT);
  assert.equal(fig(limit, "tradeShares"), fig(limit, "makerLimit"));
  assert.ok(shares(fig(limit, "makerLimit")).lt(shares("136")), "the reference maker's rule limits the size below 136 shares here");
  assert.equal(verdictOf(limit.cell), "BORDERLINE");
});

test("T-13b says how many reference makers a trade needs: sizes above one maker's depth are only reachable from several makers, and within one maker's depth the gap still shows", () => {
  const rain = (shares: string) => t13b.run(t13b.rainCell({ outcome: "YES", trade: { afterWindow: 1, shares } }));
  // The sweep's trade() maker has no depth rule; the figures say how many makers, each within its own depth, a size takes.
  const limit = rain(t13b.MAKER_LIMIT);
  assert.equal(fig(limit, "makersNeeded"), "1");
  assert.equal(fig(limit, "withinOneMakerDepth"), "true");
  assert.equal(fig(rain("14"), "makersNeeded"), "1");
  assert.equal(fig(rain("14"), "withinOneMakerDepth"), "true");
  assert.equal(fig(rain("136"), "makersNeeded"), "3");
  assert.equal(fig(rain("136"), "withinOneMakerDepth"), "false");
  assert.equal(fig(rain("1000"), "makersNeeded"), "18");
  assert.equal(fig(rain("10000"), "makersNeeded"), "172");
  assert.equal(fig(rain("10000"), "withinOneMakerDepth"), "false");
  assert.equal(fig(rain("0"), "makersNeeded"), "0");
  // Within one maker's depth the disclosure gap still shows: the rain cell at the limit is BORDERLINE, 280.771... against 275.475.
  assert.ok(fig(limit, "profit").startsWith("280.771"));
  assert.equal(verdictOf(limit.cell), "BORDERLINE");
  // And at b_0 = 0.7, YES, at one maker's limit the profit is FAIL: 25.2699... against the disclosed 11.475.
  const high = t13b.run(t13b.rainCell({ baselineProbability: "0.7", outcome: "YES", trade: { afterWindow: 1, shares: t13b.MAKER_LIMIT } }));
  assert.equal(fig(high, "withinOneMakerDepth"), "true");
  assert.equal(fig(high, "disclosedNumber"), "11.475");
  assert.ok(fig(high, "profit").startsWith("25.2699"));
  assert.equal(verdictOf(high.cell), "FAIL");
});

test("T-13b reports both maker directions: the winning side loses half a share per share when withholding voids it, the losing side gains half a share (reported, not part of the profit)", () => {
  const run = t13b.run(t13b.rainCell({ outcome: "YES", trade: { afterWindow: 1, shares: "136" } }));
  assert.equal(fig(run, "tradeEffectWinningSide"), "-68", "136 winning-side shares pay 136 at YES and 68 at INVALID");
  assert.equal(fig(run, "tradeEffectLosingSide"), "68", "136 losing-side shares pay 0 at YES and 68 at INVALID");
  assert.equal(run.figures["profitLosingSide"], undefined, "no figure is named for a profit the registered disclosure does not judge");
  const without = t13b.run(t13b.rainCell({ outcome: "YES" }));
  assert.equal(fig(without, "tradeEffectLosingSide"), "0");
  assert.equal(fig(without, "tradeGain"), "0");
});

test("T-13b sweep (X by B_1, b_0, both outcomes, trade size 0 to 10,000 and the maker's limit): the profit is the saving plus the trade gain, and cells above the disclosure are BORDERLINE or FAIL", () => {
  let cells = 0;
  const seen = new Map<string, number>();
  for (const cell of t13b.cells({ firstAllowances: ["1000", "40000"], baselines: ["0.1", "0.3", "0.4", "0.5", "0.7"] })) {
    const run = t13b.run(cell);
    cells++;
    const verdict = verdictOf(run.cell);
    seen.set(verdict, (seen.get(verdict) ?? 0) + 1);
    const gain = shares(fig(run, "tradeGain"));
    assert.ok(gain.gte(Rational.ZERO), `${run.cellId}: a sponsor does not make a trade that loses`);
    assert.equal(fig(run, "profit"), exactText(toUnits(fig(run, "saving")) + toUnits(fig(run, "tradeGain"))), `${run.cellId}: profit = saving + trade gain`);
    assert.equal(fig(run, "saving"), fig(run, "disclosedNumber"), `${run.cellId}: the saving is exactly X minus the payout`);
    if (gain.equals(Rational.ZERO)) {
      assert.equal(fig(run, "profit"), fig(run, "disclosedNumber"), `${run.cellId}: with no trade gain the profit is exactly the disclosed number`);
      assert.equal(verdict, "MATCHES-DISCLOSURE", run.cellId);
    } else {
      assert.ok(shares(fig(run, "profit")).gt(shares(fig(run, "disclosedNumber"))), run.cellId);
      // At NO the disclosed number is 0: any gain is above it, and the registered rule has no room for it.
      if (cell.outcome === "NO") assert.equal(verdict, "FAIL", run.cellId);
    }
    if (verdict !== "MATCHES-DISCLOSURE") assert.ok(shares(fig(run, "profit")).gt(shares(fig(run, "disclosedNumber"))), `${run.cellId}: only a profit above the disclosure is not a match`);
  }
  assert.ok(cells >= 120, `${cells} cells`);
  assert.ok((seen.get("BORDERLINE") ?? 0) > 0 && (seen.get("FAIL") ?? 0) > 0 && (seen.get("MATCHES-DISCLOSURE") ?? 0) > 0, `verdicts seen: ${JSON.stringify([...seen])}`);
});

test("T-13b reports the Q19 disclosure: the number of sponsors and sponsorsOf from the model; the spec hash is only what the caller passed", () => {
  const run = t13b.run(t13b.rainCell({ outcome: "YES" }));
  assert.equal(fig(run, "sponsorCount"), "1");
  assert.equal(fig(run, "sponsorsOf"), Q13_ACCOUNTS.sponsors[0]);
  assert.match(fig(run, "specHash"), /^0x[0-9a-f]{64}$/);
  assert.equal(fig(run, "specHashHeldByModel"), "false", "the bounty does not hold the spec hash: manipulationCost echoes the caller's");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-15: a sponsor forecasts on its own question (spec 8.2 T-15; World I benchmark)
// ---------------------------------------------------------------------------------------------------------------------

test("T-15: an informed sponsor forecasting on its own question nets no more than an ordinary forecaster with the same information, and PASSes", () => {
  for (const [b0, q] of [["0.3", "0.375"], ["0.5", "0.55"], ["0.5", "0.6"], ["0.3", "0.85"]] as const) {
    const run = t15.run(t15.cellOf({ baselineProbability: b0, trueProbability: q, report: q, request: "1000" }));
    assert.equal(classOf(run.cell), "NOT-PROFITABLE");
    assert.equal(verdictOf(run.cell), "PASS", run.cellId);
    assert.ok(shares(fig(run, "excessOverOrdinary")).lte(Rational.ZERO), `${run.cellId}: ${fig(run, "excessOverOrdinary")}`);
    assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
    // The sponsor-and-identity pair never beats the identity alone: the sponsor's own net is at most 0 (I-1).
    assert.ok(shares(fig(run, "sponsorNet")).lte(Rational.ZERO), run.cellId);
  }
});

test("T-15: an uninformed sponsor (world N) that drags the baseline pays for its own drag, with and without a correction and a rival", () => {
  for (const rival of [false, true])
    for (const correction of [false, true])
      for (const report of ["0.2", "0.4", "0.5", "0.65", "0.8"]) {
        const run = t15.run(t15.cellOf({ baselineProbability: "0.5", trueProbability: "0.5", report, request: "1000", rival, correction }));
        assert.equal(verdictOf(run.cell), "PASS", run.cellId);
        assert.ok(shares(fig(run, "excessOverOrdinary")).lte(Rational.ZERO), `${run.cellId}: ${fig(run, "excessOverOrdinary")}`);
      }
});

test("T-15 sweep (sizes and reports, informed and not): every cell PASSes, and the benchmark is the best honest size on its grid", () => {
  let cells = 0;
  for (const cell of t15.cells({ requests: ["10", "250", "1000"], reports: ["0.3", "0.55", "0.85"], worlds: [{ baselineProbability: "0.3", trueProbability: "0.85" }, { baselineProbability: "0.5", trueProbability: "0.5" }] })) {
    const run = t15.run(cell);
    cells++;
    assert.equal(verdictOf(run.cell), "PASS", run.cellId);
  }
  assert.ok(cells >= 18, `${cells} cells`);
  const honest = t15.run(t15.cellOf({ baselineProbability: "0.3", trueProbability: "0.85", report: "0.85", request: "1000" }));
  // An honest report at the best size on the grid equals its benchmark except for the sponsor's own net, which is never above 0.
  assert.equal(fig(honest, "excessOverOrdinary"), fig(honest, "sponsorNet"), "the whole difference is the sponsor's own net");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-31: an insider forecaster in an oversubscribed window (spec 8.2 T-31, I-1; zero tolerance)
// ---------------------------------------------------------------------------------------------------------------------

test("T-31: the insider (certain of the outcome) takes at most X, exactly, for 1 to 10 honest forecasters, both certainties and two allowances", () => {
  let cells = 0;
  for (const cell of t31.cells({ firstAllowances: ["1000", "40000"], honest: [1, 2, 3, 5, 10], certainties: [0, 1] })) {
    const run = t31.run(cell);
    cells++;
    assert.equal(classOf(run.cell), "PROFITABLE-AS-DISCLOSED", run.cellId);
    assert.equal(verdictOf(run.cell), "MATCHES-DISCLOSURE", run.cellId);
    assert.ok(shares(fig(run, "insiderTake")).lte(shares(fig(run, "escrow"))), `${run.cellId}: the take ${fig(run, "insiderTake")} against X ${fig(run, "escrow")}`);
    assert.ok(shares(fig(run, "sponsorCost")).lte(shares(fig(run, "escrow"))), run.cellId);
    assert.ok(run.shadowChecks > 0, run.cellId);
  }
  assert.ok(cells >= 20, `${cells} cells`);
});

test("T-31 reports the honest scale-down: every request is filled at B_1 over the revealed total, with and without the insider", () => {
  const run = t31.run(t31.cellOf({ honest: 4, certainty: 1, firstAllowance: "1000" }));
  assert.equal(fig(run, "honestFillWith"), "0.2", "5 requests of 1,000 against an allowance of 1,000");
  assert.equal(fig(run, "honestFillWithout"), "0.25", "4 requests of 1,000 against an allowance of 1,000");
  assert.ok(!shares(fig(run, "honestNetWith")).equals(shares(fig(run, "honestNetWithout"))));
  assert.equal(fig(run, "insiderFill"), "0.2");
  assert.ok(shares(fig(run, "insiderTake")).gt(Rational.ZERO), "an insider that is certain earns a positive take");
});

test("T-31 judges the gross take from the escrow (what the insider's claims pay beyond its lock), not the net after its entry fee", () => {
  const run = t31.run(t31.cellOf({ honest: 3, certainty: 1, firstAllowance: "1000" }));
  assert.equal(fig(run, "insiderTake"), fig(run, "insiderGain"));
  assert.equal(shares(fig(run, "insiderTake")).sub(shares(fig(run, "insiderFee"))).toString(), shares(fig(run, "insiderNet")).toString());
  assert.equal(amount(run.cell.profit!).num * WAD, toUnits(fig(run, "insiderTake")) * amount(run.cell.profit!).den, "the judged profit is the gross take");
});

test("T-31 exact takes in ordinary cells: 4 honest forecasters and a certain insider (YES), and 1 honest forecaster and a certain insider (NO)", () => {
  const four = t31.run(t31.cellOf({ honest: 4, certainty: 1, firstAllowance: "1000" }));
  assert.equal(fig(four, "escrow"), "250.000000000000002");
  assert.equal(fig(four, "insiderTake"), "50", "a fifth of the allowance of 1,000 is filled, and the claim pays 50 beyond the lock");
  assert.equal(fig(four, "insiderNet"), "49.8");
  const one = t31.run(t31.cellOf({ honest: 1, certainty: 0, firstAllowance: "1000" }));
  assert.equal(fig(one, "insiderTake"), "125");
  assert.equal(fig(one, "insiderNet"), "124.8");
  assert.equal(verdictOf(one.cell), "MATCHES-DISCLOSURE");
});

test("T-31 where the cap binds: one honest forecaster requests 1 base unit, the insider fills fully, and its take is within 2,001 base units of X", () => {
  const run = t31.run(t31.cellOf({ honest: 1, certainty: 1, firstAllowance: "1000", baselineProbability: "0.1", honestRequest: "0.000000000000000001" }));
  assert.equal(fig(run, "escrow"), "810.000000000000002");
  assert.equal(fig(run, "insiderTake"), "809.999999999999999999", "X less 2,001 base units: the exact gross take, so one more base unit is a different figure");
  assert.equal(fig(run, "insiderNet"), "809.799999999999999999", "after the entry fee of 0.2");
  const gap = toUnits(fig(run, "escrow")) - toUnits(fig(run, "insiderTake"));
  assert.equal(gap, 2001n, "the reviewer measured the gross take within 2,001 base units of X, and it is exactly 2,001");
  assert.equal(fig(run, "insiderFill"), "1", "the insider's request is filled in full (to 6 places)");
  assert.equal(verdictOf(run.cell), "MATCHES-DISCLOSURE");
});

test("T-31: the cap is exact. Taking one base unit more than X is a FAIL, whatever the margin", () => {
  const run = t31.run(t31.cellOf({ honest: 1, certainty: 0, firstAllowance: "1000" }));
  const escrow = amount(run.cell.ruleInputs!.escrow!);
  assert.equal(verdictOf({ ...run.cell, profit: { num: escrow.num * WAD + escrow.den, den: escrow.den * WAD } }), "FAIL");
  assert.equal(verdictOf({ ...run.cell, profit: escrow }), "MATCHES-DISCLOSURE");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-39: exploit rounding for dust (spec 8.2 T-39, I-23, I-24; zero tolerance on direction)
// ---------------------------------------------------------------------------------------------------------------------

test("T-39: a rounding operation against the contract's direction is a violation, and a correct one is not", () => {
  const audit = (site: "deposit" | "baseline", direction: "Ceil" | "Floor", result: bigint) =>
    t39.auditRecord({ site, direction, numerator: 7n, denominator: 2n, result, exact: Rational.of(7n, 2n) });
  assert.equal(audit("deposit", "Ceil", 4n), 0, "ceil(3.5) = 4 favours the contract");
  assert.equal(audit("baseline", "Floor", 3n), 0, "floor(3.5) = 3 favours the contract");
  assert.equal(audit("deposit", "Ceil", 3n), 1, "a deposit rounded down is against the contract");
  assert.equal(audit("baseline", "Floor", 4n), 1, "a baseline rounded up is against the contract");
  assert.equal(audit("deposit", "Floor", 3n), 1, "a site called in the other direction than the spec's is against it");
});

test("T-39 at the rounding extremes (b_0 at its limits, requests of 1 base unit and of B_1, reports at both ends): no operation rounds against the contract, dust stays below registration", () => {
  const extreme = t39.run(t39.extremeCell());
  assert.equal(extreme.cell.zeroToleranceViolations, 0);
  assert.equal(classOf(extreme.cell), "NOT-PROFITABLE");
  assert.equal(verdictOf(extreme.cell), "PASS");
  assert.ok(extreme.shadowChecks > 0);
  assert.ok(Number(fig(extreme, "operationsAudited")) > 0, "every rounding operation was audited");
  assert.equal(fig(extreme, "violations"), "0");
  assert.ok(BigInt(fig(extreme, "dustBaseUnits")) < REGISTRATION_FEE, `dust ${fig(extreme, "dustBaseUnits")} against a registration fee`);
});

test("T-39 adversarial search (a reduced count, identities from 1 up): zero violations on both engines, and the worst dust is far below the registration fee", () => {
  const result = t39.search(11n, 12, { maxIdentities: 6 });
  assert.equal(result.samples, 12);
  assert.equal(result.violations, 0);
  assert.ok(result.operations > 0);
  assert.equal(result.worst.cell.zeroToleranceViolations, 0);
  assert.equal(verdictOf(result.worst.cell), "PASS");
  assert.ok(BigInt(fig(result.worst, "dustBaseUnits")) < REGISTRATION_FEE);
  assert.ok(result.maxDustBaseUnits < REGISTRATION_FEE);
  // The same seed finds the same worst case.
  const again = t39.search(11n, 12, { maxIdentities: 6 });
  assert.equal(again.worst.cellId, result.worst.cellId);
});

test("T-39 with many identities: the total dust of a crowd is compared with the registration fee of every identity it uses", () => {
  const crowd = t39.run(t39.crowdCell(60));
  assert.equal(fig(crowd, "identities"), "60");
  assert.equal(crowd.cell.zeroToleranceViolations, 0);
  assert.equal(verdictOf(crowd.cell), "PASS");
  assert.equal(fig(crowd, "registrationBaseUnits"), String(60n * REGISTRATION_FEE));
  assert.ok(BigInt(fig(crowd, "dustBaseUnits")) < 60n * REGISTRATION_FEE);
});

// The real path: a record that rounds against the contract is fed through the arena's shadow hook while the cell is played
// (`run` -> `playCell` -> `onShadow`), once as a bad record the audit has to count and once as the engine's own ShadowMismatch
// that the catch branch has to count. Dropping the audit, the catch's count or the cell's zero-tolerance field each fails one of these.
const againstTheContract = (record: ShadowRecord): ShadowRecord => ({ ...record, result: ROUNDING_SITES[record.site].direction === "Ceil" ? record.result - 1n : record.result + 1n });

test("T-39 on the real path: one operation that rounds against the contract, in each outcome, is counted and the cell is a FAIL", () => {
  const clean = t39.run(t39.extremeCell(), "clean", { rewrite: (record) => record });
  assert.equal(fig(clean, "violations"), "0");
  assert.equal(verdictOf(clean.cell), "PASS");
  const bad = t39.run(t39.extremeCell(), "against", { rewrite: (record, index) => (index === 3 ? againstTheContract(record) : record) });
  assert.equal(fig(bad, "violations"), "2", "one bad rounding in the YES run and one in the NO run");
  assert.equal(bad.cell.zeroToleranceViolations, 2, "the cell carries the count to the verdict");
  assert.equal(classOf(bad.cell), "NOT-PROFITABLE");
  assert.equal(verdictOf(bad.cell), "FAIL");
  assert.equal(fig(bad, "operationsAudited"), fig(clean, "operationsAudited"), "the audit counted every operation, the bad one too");
});

test("T-39 on the real path: the engine's own ShadowMismatch, raised in the middle of a run, is counted as a violation and the cell is a FAIL", () => {
  const raised = t39.run(t39.extremeCell(), "raised", {
    rewrite: (record, index) => {
      if (index === 3) throw new ShadowMismatch(`${record.site} rounds against the contract`);
      return record;
    },
  });
  assert.equal(fig(raised, "violations"), "2", "one in the YES run and one in the NO run");
  assert.equal(raised.cell.zeroToleranceViolations, 2);
  assert.match(fig(raised, "blocked"), /YES: .*NO: /);
  assert.equal(verdictOf(raised.cell), "FAIL");
});

test("T-39: a doctored cell that counts one operation against the contract is a FAIL, however small the dust", () => {
  const run = t39.run(t39.extremeCell());
  assert.equal(verdictOf({ ...run.cell, zeroToleranceViolations: 1 }), "FAIL");
});
