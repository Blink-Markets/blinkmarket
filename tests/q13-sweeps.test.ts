import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Rational } from "../packages/mechanism-model/src/index.ts";
import { loadRegistration } from "../scripts/q13/report.ts";
import { exactText, toUnits } from "../scripts/q13/strategies/g1-arena.ts";
import * as t2 from "../scripts/q13/strategies/t-2.ts";
import * as t26 from "../scripts/q13/strategies/t-26.ts";
import * as t49 from "../scripts/q13/strategies/t-49.ts";
import * as t6 from "../scripts/q13/strategies/t-6.ts";
import { QUICK_OPTIONS, renderSweepReport, runSweeps, allowanceSweep, creditCurves, depositSweep, escrowAddSweep, chooseMaxWindows, chooseStep, chooseCommitHours, chooseEntryFee, commitConstants, stepConstants, stepRows, windowsRows, type StepRow, type WindowsRow, commitRows, entryFeeConstants, entryFeeRows, mergeRevealCurves, readReferencePolling, revealSweep, type CommitRow, type EntryFeeRow } from "../scripts/q13/sweeps.ts";

// Q13 plan, Task 7 part B (section 5): the parameter sweeps. Every picking rule is tested on a small synthetic curve first, and
// then the real curves of the Task 6 strategies run at small counts. Judged under the amended registration.

// ---------------------------------------------------------------------------------------------------------------------
// The arena takes every fee of the grid
// ---------------------------------------------------------------------------------------------------------------------

test("the T-6 arena runs at every entry fee of the grid, not only those inside the example generation's bounds", () => {
  for (const entryFeeRate of ["0.00005", "0.0001", "0.0002", "0.001", "0.002", "0.005"]) {
    const run = t6.run({ firstAllowance: "1000", windows: 1, entryFeeRate, baselineProbability: "0.5", honestReport: "0.7", pinMultiple: 9 });
    assert.equal(run.figures["pinnerIdentities"], "9", entryFeeRate);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// T-2 and T-3 on a schedule that falls by a step of `minAllowanceStepBps` (plan section 5: the worked example)
// ---------------------------------------------------------------------------------------------------------------------

const registration = loadRegistration();
const criteria = registration.amended;
const rational = (text: string): Rational => Rational.of(toUnits(text), 10n ** 18n);

const T2_ROUND3 = { firstAllowance: "1000", windows: 18, dragWindow: 1, dragPoints: "10", entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01", depth: { kind: "safe" } } as const satisfies t2.Cell;

test("a T-2 cell with a 2% step (200 bps) has the certain cost 0.596 and the safe depth 9 shares of plan section 5", () => {
  const stepped = t2.run({ ...T2_ROUND3, stepBps: 200 });
  assert.equal(stepped.figures["certainCost"], "0.60", "0.596 to two places");
  assert.equal(stepped.figures["certainCostExact"]!.slice(0, 5), "0.596");
  assert.equal(stepped.figures["safeDepth"]!.slice(0, 4), "9.07", "9 shares, below the rule's 1% of B_1 = 10");
  assert.notEqual(stepped.cellId, t2.run(T2_ROUND3).cellId, "a step is part of the cell's identity");
  const equal = t2.run(T2_ROUND3);
  assert.equal(equal.figures["certainCostExact"]!.slice(0, 4), "0.94", "the 18 equal steps of the worked example are unchanged");
  assert.equal(equal.figures["safeDepth"]!.slice(0, 7), "14.3751");
});

test("the step of 0 bps is one base unit, as written, and the engine takes a step it enforces", () => {
  const zero = t2.run({ ...T2_ROUND3, stepBps: 0 });
  assert.ok(toUnits(zero.figures["safeDepth"]!) < toUnits("7"), "a one-base-unit step is the smallest certain cost: a safe depth near 2 x phi x B_1 / g = 6");
  assert.notEqual(zero.cellId, t2.run(T2_ROUND3).cellId);
});

// ---------------------------------------------------------------------------------------------------------------------
// entryFeeRate (phi_min, phi_max; OQ-2)
// ---------------------------------------------------------------------------------------------------------------------

const clean = { cells: 1, notPassing: [] } as const;
const failing = { cells: 1, notPassing: [{ cellId: "x", verdict: "FAIL", reason: "r" }] } as const;
const feeRow = (phi: string, over: Partial<EntryFeeRow> = {}): EntryFeeRow => ({ phi, t6: clean, t7: clean, pinCostFractionOfB: rational("0.009"), honestKeep: rational("0.9"), sqrtPhiPoints: "1.0", sqrtPhiWithinMax: true, ...over });
const FEE_CONSTANTS = { minPinCostFractionOfB: "0.0005", honestShareOfGrossMin: "0.5" } as const;
// A synthetic curve: a pin of 9 x B costs 9 phi of B, two honest forecasters keep 1 - 400 phi, sqrt(phi) is within 5 points up to 0.25%.
const CURVE: readonly (readonly [string, string, string, boolean])[] = [
  ["0.00005", "0.00045", "0.98", true],
  ["0.0001", "0.0009", "0.96", true],
  ["0.0002", "0.0018", "0.92", true],
  ["0.0005", "0.0045", "0.8", true],
  ["0.001", "0.009", "0.6", true],
  ["0.002", "0.018", "0.2", true],
  ["0.005", "0.045", "-1", false],
];
const curveRows = (over: (phi: string) => Partial<EntryFeeRow> = () => ({})): EntryFeeRow[] =>
  CURVE.map(([phi, pin, keep, sqrtOk]) => feeRow(phi, { pinCostFractionOfB: rational(pin), honestKeep: rational(keep), sqrtPhiWithinMax: sqrtOk, ...over(phi) }));

test("phi_min is the smallest value at which T-6 passes and a pin costs at least 0.05% of B; phi_max the largest that keeps the honest share and sqrt(phi) within 5 points", () => {
  const picked = chooseEntryFee(curveRows(), FEE_CONSTANTS);
  assert.equal(picked.phiMin, "0.0001", "9 phi is 0.045% at 0.005%, below the 0.05% line, and 0.09% at 0.01%");
  assert.equal(picked.phiMax, "0.001", "the honest forecasters keep 60% at 0.1% and 20% at 0.2%");
});

test("the entry-fee rule is inclusive at both lines: a pin of exactly 0.05% of B and an honest share of exactly 50% qualify", () => {
  const rows = [feeRow("0.0001", { pinCostFractionOfB: rational("0.0005"), honestKeep: rational("0.5") })];
  assert.deepEqual(chooseEntryFee(rows, FEE_CONSTANTS), { phiMin: "0.0001", phiMax: "0.0001" });
  assert.deepEqual(chooseEntryFee([feeRow("0.0001", { pinCostFractionOfB: rational("0.000499999999999999"), honestKeep: rational("0.499999999999999999") })], FEE_CONSTANTS), { phiMin: undefined, phiMax: undefined });
});

test("a value that makes T-6 or T-7 FAIL is never picked, whatever else it satisfies (G1 must stay true)", () => {
  const picked = chooseEntryFee(curveRows((phi) => (phi === "0.0001" ? { t6: failing } : phi === "0.001" || phi === "0.0005" ? { t7: failing } : {})), FEE_CONSTANTS);
  assert.equal(picked.phiMin, "0.0002", "phi_min skips the value at which T-6 does not pass");
  assert.equal(picked.phiMax, "0.0002", "phi_max skips the two values at which T-7 FAILs");
});

test("when no grid value qualifies the picks are undefined, and the answer does not depend on the order of the rows", () => {
  assert.deepEqual(chooseEntryFee(curveRows(() => ({ t6: failing })), FEE_CONSTANTS), { phiMin: undefined, phiMax: undefined }, "G1 needs T-6 at both ends");
  const shuffled = [...curveRows()].reverse();
  assert.deepEqual(chooseEntryFee(shuffled, FEE_CONSTANTS), chooseEntryFee(curveRows(), FEE_CONSTANTS));
  assert.deepEqual(chooseEntryFee([], FEE_CONSTANTS), { phiMin: undefined, phiMax: undefined });
});

test("the real curve: a pin of 9 x B costs 9 phi of B, two honest forecasters keep 1 - phi / D, and T-7 FAILs at 0.05% for a 2-point edge", () => {
  const options = {
    t6: { firstAllowances: ["1000"], windows: [1], pinMultiples: [1, 9, 20] },
    t7: { forecasters: [2, 5], edges: ["2", "5"], noises: ["0", "1", "3"], multiples: ["equilibrium", 1, 10] as const },
  } as const;
  const rows = entryFeeRows(criteria, options);
  assert.deepEqual(rows.map((row) => row.phi), registration.amended.sweeps.entryFeeRate.grid);
  const at = (phi: string): EntryFeeRow => rows.find((row) => row.phi === phi)!;
  assert.equal(exactText(at("0.0001").pinCostFractionOfB.mul(Rational.of(10n ** 18n))), "0.0009");
  assert.equal(exactText(at("0.00005").pinCostFractionOfB.mul(Rational.of(10n ** 18n))), "0.00045");
  // n = 2, a 5-point edge: the rent is D = 0.0025 - noise^2; honest forecasters (each a fair share) keep 1 - phi / D. The worst noise on the grid is 3 points.
  assert.equal(exactText(at("0.0002").honestKeep.mul(Rational.of(10n ** 18n))), "0.875", "1 - 0.0002 / 0.0016");
  assert.equal(exactText(at("0.001").honestKeep.mul(Rational.of(10n ** 18n))), "0.375", "below the 50% line at the 3-point noise");
  assert.equal(at("0.005").sqrtPhiWithinMax, false, "sqrt(0.5%) is 7.1 points");
  assert.equal(at("0.002").sqrtPhiWithinMax, true);
  assert.equal(at("0.0002").sqrtPhiPoints, "1.4");
  assert.equal(at("0.001").sqrtPhiPoints, "3.2");
  for (const phi of ["0.00005", "0.0001", "0.0002"]) assert.deepEqual([at(phi).t6.notPassing, at(phi).t7.notPassing], [[], []], phi);
  const failed = at("0.0005").t7.notPassing;
  assert.ok(failed.length > 0, "T-7 does not pass at 0.05%");
  assert.ok(failed.every((cell) => cell.verdict === "FAIL" && /edge=2\//.test(cell.cellId)), "only the 2-point edge, where the honest benchmark loses money");
});

test("the real picks on the whole grid of the sweep: phi_min 0.01% and phi_max 0.02%", () => {
  const picked = chooseEntryFee(entryFeeRows(criteria, { t6: { firstAllowances: ["1000"], windows: [1], pinMultiples: [9] }, t7: { forecasters: [2], edges: ["2", "5"], noises: ["0", "3"], multiples: ["equilibrium", 1] } }), entryFeeConstants(criteria));
  assert.deepEqual(picked, { phiMin: "0.0001", phiMax: "0.0002" });
});

// ---------------------------------------------------------------------------------------------------------------------
// forecastCommitSeconds (OQ-5)
// ---------------------------------------------------------------------------------------------------------------------

test("the reference agents' polling interval is read from their sources: the loop's period 2 s, the forecaster's slowest re-list 30 s", () => {
  const polling = readReferencePolling();
  assert.equal(polling.tickSeconds, 2);
  assert.equal(polling.tickSource, "examples/agents/src/main.ts");
  assert.equal(polling.slowestSeconds, 30);
  assert.equal(polling.slowestSource, "examples/agents/src/roles/forecaster.ts");
  assert.match(readFileSync(polling.tickSource, "utf8"), /const TICK_MS = 2000;/);
  assert.match(readFileSync(polling.slowestSource, "utf8"), /export const WINDOW_RECHECK_SECONDS = 30;/);
});

test("a source that holds no polling constant stops the reader, never a default", () => {
  assert.throws(() => readReferencePolling({ tickText: "const TICK = 1;", slowestText: "export const WINDOW_RECHECK_SECONDS = 30;" }), /TICK_MS/);
  assert.throws(() => readReferencePolling({ tickText: "const TICK_MS = 2000;", slowestText: "" }), /WINDOW_RECHECK_SECONDS/);
});

const commitRow = (hours: number, success: string): CommitRow => ({ hours, phaseSeconds: BigInt(hours) * 3600n, lastSecondTaken: true, refusedAtEnd: "WindowNotOpen", success: rational(success) });

test("the commit phase is the smallest value with at least 99.9% honest commit success (inclusive), whatever the row order", () => {
  const rows = [commitRow(1, "0.5"), commitRow(2, "0.998"), commitRow(4, "0.999"), commitRow(8, "1"), commitRow(24, "1")];
  assert.equal(chooseCommitHours(rows, "0.999"), 4, "exactly 99.9% qualifies");
  assert.equal(chooseCommitHours([...rows].reverse(), "0.999"), 4);
  assert.equal(chooseCommitHours([commitRow(1, "0.5"), commitRow(2, "0.998999999999999999")], "0.999"), undefined, "one base unit below the line does not");
});

test("the real rows: the engine takes a commit one second before the phase ends and refuses one at its end; at the reference interval every phase of the grid is enough", () => {
  const polling = readReferencePolling();
  const rows = commitRows(criteria, polling.slowestSeconds);
  assert.deepEqual(rows.map((row) => row.hours), registration.amended.sweeps.forecastCommitHours.grid);
  for (const row of rows) {
    assert.equal(row.phaseSeconds, BigInt(row.hours) * 3600n, "the phase is the engine's own");
    assert.equal(row.lastSecondTaken, true);
    assert.equal(row.refusedAtEnd, "WindowNotOpen");
    assert.equal(row.success.equals(Rational.ONE), true, `${row.hours} h`);
  }
  assert.equal(chooseCommitHours(rows, commitConstants(criteria).honestCommitSuccessMin), 1, "the grid's smallest value: no shorter phase was tried");
});

test("the rule binds when the agents are slow: at a polling interval of one hour (two hours at twice) a 1-hour phase gets half of the commits, so 2 hours is the pick", () => {
  const rows = commitRows(criteria, 3600);
  assert.equal(rows[0]!.success.toString(), "1/2");
  assert.equal(chooseCommitHours(rows, commitConstants(criteria).honestCommitSuccessMin), 2);
});

// ---------------------------------------------------------------------------------------------------------------------
// forecastRevealSeconds (OQ-19), with the gate objects of T-26 and T-49
// ---------------------------------------------------------------------------------------------------------------------

const curveRow = (revealHours: number, ok: boolean): t26.CurveRow => ({ revealHours, missRate: Rational.ZERO, reference: rational("0.04"), verdict: ok ? "PASS" : "FAIL", marginOk: true, ok });

test("a reveal phase is picked only if it qualifies at every entry fee: the merged curve keeps the failing row of any fee", () => {
  const atMin = [curveRow(3, false), curveRow(6, true), curveRow(12, true)];
  const atMax = [curveRow(3, false), curveRow(6, false), curveRow(12, true)];
  assert.equal(t26.chooseRevealHours(atMin), 6, "at phi_min alone 6 hours would do");
  assert.equal(t26.chooseRevealHours(mergeRevealCurves([atMin, atMax])), 12);
  assert.equal(t26.chooseRevealHours(mergeRevealCurves([atMax, atMin])), 12, "the order of the fees does not matter");
  assert.deepEqual(mergeRevealCurves([atMin, atMax]).map((row) => row.revealHours), [3, 6, 12]);
  assert.throws(() => mergeRevealCurves([atMin, [curveRow(3, true)]]), /same phases/);
});

test("the real reveal sweep: 12 hours at the 6-hour tolerance, two 15-minute retries and both fees; 1 resend and a 3-block margin; every gate cell judged PASS", () => {
  const result = revealSweep(criteria, { fees: ["0.0001", "0.0002"] });
  assert.equal(result.revealHours, 12);
  assert.deepEqual(result.curves["0.0002"]!.map((row) => [row.revealHours, row.ok]), [[1, false], [3, false], [6, false], [12, true], [24, true], [48, true]]);
  assert.equal(result.curves["0.0002"]!.find((row) => row.revealHours === 6)!.marginOk, false, "6 hours exceeds the 6-hour outage by nothing");
  assert.deepEqual(result.agent, { resends: 1, marginBlocks: 3 });
  // The gate objects are built from the criteria constants and the two picks, one per fee.
  assert.deepEqual(result.t26Gates, [
    { entryFeeRate: "0.0001", outageHours: 6, revealHours: 12 },
    { entryFeeRate: "0.0002", outageHours: 6, revealHours: 12 },
  ]);
  assert.deepEqual(result.t49Gates, [
    { entryFeeRate: "0.0001", revealHours: 12, marginBlocks: 3, resends: 1 },
    { entryFeeRate: "0.0002", revealHours: 12, marginBlocks: 3, resends: 1 },
  ]);
  assert.equal(result.gateVerdicts.filter((v) => v.strategyId === "T-26").length, 2);
  assert.equal(result.gateVerdicts.filter((v) => v.strategyId === "T-49").length, 6, "two fees x three drop probabilities");
  assert.ok(result.gateVerdicts.every((v) => v.verdict === "PASS"), JSON.stringify(result.gateVerdicts.filter((v) => v.verdict !== "PASS")));
  // The agents' retry interval is a placeholder: the pick at 5 and at 60 minutes is reported beside it.
  assert.deepEqual(result.otherRetries.map((r) => [r.retryMinutes, r.revealHours]), [[5, 12], [60, 12]]);
  // The cost of the longer phase: the next window is delayed by it and the commit's deposit is held through it.
  assert.equal(result.cost?.phaseHours, 12);
  assert.ok(toUnits(result.cost!.depositHeld) > 0n);
});

test("when no phase of the grid qualifies the sweep says so: no pick and no gate, and nothing is judged", () => {
  const result = revealSweep(criteria, { fees: ["0.0002"], hours: [1, 3, 6] });
  assert.equal(result.revealHours, undefined);
  assert.deepEqual([result.t26Gates, result.t49Gates, result.gateVerdicts, result.agent], [[], [], [], undefined]);
  assert.equal(result.cost, undefined);
});

test("the margin rule reads the criteria: a 60-minute retry interval needs 8 hours, so 6 hours never qualifies and 12 does", () => {
  const result = revealSweep(criteria, { fees: ["0.0002"], hours: [6, 12], retryMinutes: 60, agent: { drops: ["0.05"], margins: [3], resends: [1] } });
  assert.deepEqual(result.curves["0.0002"]!.map((row) => [row.revealHours, row.marginOk]), [[6, false], [12, true]]);
  assert.equal(result.revealHours, 12);
});

// ---------------------------------------------------------------------------------------------------------------------
// minAllowanceStepBps (OQ-3): the safe depth of the worked example
// ---------------------------------------------------------------------------------------------------------------------

const stepRow = (stepBps: number, safeDepth: string, firstAllowance = "1000", over: Partial<StepRow> = {}): StepRow => ({
  stepBps,
  safeDepth: toUnits(safeDepth),
  firstAllowance: toUnits(firstAllowance),
  fractionOfB1: Rational.of(toUnits(safeDepth), toUnits(firstAllowance)),
  t2: clean,
  t3: clean,
  ...over,
});

test("the worked example of section 5: 18 equal steps give a safe depth of 14.3751 shares (1.4% of B_1 = 1,000), a 2% step 9 shares (0.9%), below the 1% rule", () => {
  const rows = [stepRow(200, "9"), stepRow(556, "14.3751")];
  assert.equal(chooseStep(rows, { safeDepthMinFractionOfB1: "0.01" }), 556);
  assert.equal(chooseStep([stepRow(200, "9")], { safeDepthMinFractionOfB1: "0.01" }), undefined, "no step qualifies: the user decides");
});

test("the step rule is inclusive at 1% of B_1 and ignores a step at which T-2 or T-3 do not pass", () => {
  const constants = { safeDepthMinFractionOfB1: "0.01" } as const;
  assert.equal(chooseStep([stepRow(100, "10")], constants), 100, "exactly 1% of B_1");
  assert.equal(chooseStep([stepRow(100, "9.999999999999999999")], constants), undefined, "one base unit below");
  const rows = [stepRow(100, "12", "1000", { t3: failing }), stepRow(250, "11", "1000", { t2: failing }), stepRow(500, "30"), stepRow(0, "6")];
  assert.equal(chooseStep(rows, constants), 500);
  assert.equal(chooseStep([...rows].reverse(), constants), 500, "the smallest step, whatever the order");
});

test("the real rows at phi = 0.01% and B_1 = 100: 0 and 250 bps fall short of 1% of B_1, 500 bps is the smallest that reaches it", () => {
  const rows = stepRows(criteria, { entryFeeRate: "0.0001", firstAllowance: "100", dragPointsChecked: ["10"] });
  assert.deepEqual(rows.map((row) => row.stepBps), registration.amended.sweeps.minAllowanceStepBps.grid);
  const at = (bps: number): StepRow => rows.find((row) => row.stepBps === bps)!;
  assert.ok(at(0).fractionOfB1.lt(rational("0.01")));
  assert.ok(at(250).fractionOfB1.lt(rational("0.01")), "0.68% at 250 bps");
  assert.ok(at(500).fractionOfB1.gte(rational("0.01")), "1.06% at 500 bps");
  assert.equal(chooseStep(rows, stepConstants(criteria)), 500);
  for (const row of rows) assert.deepEqual([row.t2.notPassing, row.t3.notPassing], [[], []], `T-2 and T-3 pass at the safe depth with ${row.stepBps} bps`);
});

test("at phi = 0.02% the same rule needs 500 bps, 250 bps reaches 0.98% of B_1, 1.9% short of the line", () => {
  const rows = stepRows(criteria, { entryFeeRate: "0.0002", firstAllowance: "100", dragPointsChecked: ["10"] });
  const at = (bps: number): StepRow => rows.find((row) => row.stepBps === bps)!;
  assert.ok(at(250).fractionOfB1.lt(rational("0.01")) && at(250).fractionOfB1.gt(rational("0.0098")), exactText(at(250).fractionOfB1.mul(Rational.of(10n ** 18n))));
  assert.equal(chooseStep(rows, stepConstants(criteria)), 500);
});

// ---------------------------------------------------------------------------------------------------------------------
// maxWindows (OQ-3)
// ---------------------------------------------------------------------------------------------------------------------

const windowsRow = (windows: number, over: Partial<WindowsRow> = {}): WindowsRow => ({ windows, t1: clean, t2: clean, t3: clean, t5: clean, t42: clean, safeDepthFractionOfB1: rational("0.014"), ...over });

test("maxWindows is the largest value of the grid at which G1 holds, not the first failure's neighbour", () => {
  assert.equal(chooseMaxWindows([3, 6, 12, 18, 24].map((t) => windowsRow(t))), 24);
  assert.equal(chooseMaxWindows([3, 6, 12, 18, 24].map((t) => windowsRow(t, t === 24 ? { t5: failing } : {}))), 18);
  assert.equal(chooseMaxWindows([3, 6, 12, 18, 24].map((t) => windowsRow(t, t >= 12 ? { t42: failing } : {}))), 6);
  assert.equal(chooseMaxWindows([3, 6].map((t) => windowsRow(t, { t1: failing }))), undefined, "no value holds: the user decides");
  assert.equal(chooseMaxWindows([24, 3, 18].map((t) => windowsRow(t))), 24, "the order of the rows does not matter");
});

test("the real rows at small counts: every cell of T-1, T-2, T-3, T-5 and T-42 passes at 3 and 6 windows, and the safe depth is a share of B_1", () => {
  const rows = windowsRows(criteria, { grid: [3, 6], dragPoints: ["10"], dragWindows: [1, 3], limits: { t1: 12, t5: 12 } });
  assert.deepEqual(rows.map((row) => row.windows), [3, 6]);
  for (const row of rows) {
    for (const key of ["t1", "t2", "t3", "t5", "t42"] as const) {
      assert.ok(row[key].cells > 0, `${key} ran cells at ${row.windows} windows`);
      assert.deepEqual(row[key].notPassing, [], `${key} at ${row.windows}`);
    }
  }
  assert.equal(rows[0]!.t42.cells, 3 + 3, "the two three-window shapes (rain and three), news before windows 1 to 3 each");
  assert.equal(rows[1]!.t42.cells, 6);
  assert.ok(rows[0]!.safeDepthFractionOfB1.gt(rational("0.055")) && rows[0]!.safeDepthFractionOfB1.lt(rational("0.057")), "3 equal steps: a safe depth of 5.6% of B_1");
  assert.equal(chooseMaxWindows(rows), 6);
});

// ---------------------------------------------------------------------------------------------------------------------
// minAllowance and maxFundingLead (OQ-25 (c)): proposals, from T-44
// ---------------------------------------------------------------------------------------------------------------------

test("minAllowance and maxFundingLead are proposals: 100 shares and 7 days, because 100 markets a day at 10 shares are squatted for 250, below 100 x the registration fee", () => {
  const sweep = allowanceSweep(criteria, { minAllowances: [10, 100], leads: [1, 7], flows: [10, 100] });
  assert.equal(sweep.floor, "1000", "100 x the registration fee of 10 shares");
  assert.equal(sweep.marketsPerDay, 100);
  const capital = (minAllowance: number, lead: number, flow: number): string => sweep.curve.find((c) => c.minAllowance === minAllowance && c.leadDays === lead && c.flow === flow)!.capital;
  assert.equal(capital(10, 7, 100).slice(0, 3), "250", "100 markets x X_min of about 2.5 shares");
  assert.equal(capital(100, 7, 100).slice(0, 4), "2500");
  assert.equal(sweep.minAllowance, 100);
  assert.equal(sweep.maxFundingLead, 7);
  assert.equal(sweep.needsUserApproval, true);
  assert.deepEqual(sweep.tally.notPassing, []);
  assert.equal(sweep.curve.find((c) => c.leadDays === 1 && c.flow === 10)!.blockedSeconds, "259200", "a day of lead and the two days of the window's phases");
  assert.equal(sweep.curve.find((c) => c.leadDays === 7 && c.flow === 10)!.blockedSeconds, "777600");
});

test("minAllowance moves up the grid when the working floor is too cheap to squat: a squat priced below the floor at 100 shares makes 1,000 the proposal", () => {
  const sweep = allowanceSweep(criteria, { minAllowances: [10, 100, 1000], leads: [7], flows: [100], registrationFeeMultiple: 1000 });
  assert.equal(sweep.floor, "10000");
  assert.equal(sweep.minAllowance, 1000, "2,500 at 100 shares is below 10,000; 25,000 at 1,000 is not");
});

// ---------------------------------------------------------------------------------------------------------------------
// minEscrowAdd (OQ-4 (c)): a proposal, from T-45's addEscrow route
// ---------------------------------------------------------------------------------------------------------------------

test("minEscrowAdd is a proposal of 100 shares: each conflicted juror then locks 100, ten times the registration fee, whatever the stake shape", () => {
  const sweep = escrowAddSweep(criteria, { shapes: ["equal", "zipf", "oneHolder30"], jurors: 10, minEscrowAdds: [1, 10, 100] });
  assert.equal(sweep.minEscrowAdd, 100);
  assert.equal(sweep.needsUserApproval, true);
  assert.deepEqual(sweep.tally.notPassing, []);
  for (const row of sweep.rows) assert.equal(Rational.of(toUnits(row.outlay), 1n).div(Rational.of(BigInt(row.conflictedJurors))).equals(Rational.of(toUnits(String(row.minEscrowAdd)))), true, "each conflicted juror locks exactly minEscrowAdd");
  assert.deepEqual(sweep.perShape.map((entry) => [entry.shape, entry.pick]), [["equal", 100], ["zipf", 100], ["oneHolder30", 100]]);
});

test("minEscrowAdd has no pick when no grid value reaches ten registration fees per juror, and a shape that has none blocks the pick", () => {
  assert.equal(escrowAddSweep(criteria, { shapes: ["equal"], jurors: 10, minEscrowAdds: [1, 10] }).minEscrowAdd, undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
// minCommitDeposit (OQ-26 (b)): a proposal, from T-48
// ---------------------------------------------------------------------------------------------------------------------

test("minCommitDeposit is a proposal of 0.1 share: the smallest grid value at which a forced releaseUnfilled costs the attacker 10 times a call (0.01 share)", () => {
  const sweep = depositSweep(criteria, { identities: [10], windows: [1] });
  assert.equal(sweep.minCommitDeposit, "0.1");
  assert.equal(sweep.needsUserApproval, true);
  assert.deepEqual(sweep.rows.map((row) => [row.deposit, row.costPerForcedCall.slice(0, 5)]), [["0", "0.000"], ["0.01", "0.010"], ["0.1", "0.100"], ["1", "1.000"], ["10", "10.00"]]);
  assert.deepEqual(sweep.tally.notPassing, [], "settlement is never blocked at any deposit (zero tolerance, judged by judgeBound)");
  assert.equal(sweep.upperLimit.evaluated, false, "the sources give no smallest supported honest request, so the rule's upper limit is not evaluated");
  assert.ok(sweep.rows.every((row) => row.overCall.length > 0));
});

test("minCommitDeposit has no pick when no value of the grid reaches the multiple", () => {
  assert.equal(depositSweep(criteria, { identities: [10], windows: [1], deposits: ["0", "0.01"] }).minCommitDeposit, undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
// The credit parameters (OQ-10): curves only, and the bucket boundary is not set
// ---------------------------------------------------------------------------------------------------------------------

test("the credit curves: an exact copy qualifies at every alpha and costs the registration fee plus nMin entry fees; a floor on filled exposure shrinks the group; the bucket boundary is not set", () => {
  const credit = creditCurves(criteria, { identities: [1, 10, 100], alphas: ["0.01", "0.1"], nMins: [10, 50], minFilled: ["0", "100"], honest: [3], captureNMins: [10], captureMinFilled: ["0", "100"] });
  const at = (alpha: string, nMin: number, minFilled: string, identities: number) => credit.sybil.find((row) => row.alpha === alpha && row.nMin === nMin && row.minFilled === minFilled && row.identities === identities)!;
  assert.equal(credit.sybil.length, 3 * 2 * 2 * 2);
  assert.equal(at("0.01", 10, "0", 10).qualified, 10);
  assert.equal(at("0.1", 50, "100", 10).qualified, 10);
  assert.equal(at("0.1", 50, "100", 10).groupSize, 10, "1,000 / 100: ten sybils fill one question");
  assert.equal(at("0.1", 50, "0", 100).groupSize, 100, "with no floor all hundred fit one question");
  assert.equal(at("0.1", 50, "0", 100).questionsNeeded, 50);
  assert.equal(at("0.1", 50, "100", 100).groupSize, 10, "a floor of 100 shares on a 1,000-share window: ten at most");
  assert.equal(at("0.1", 50, "100", 100).questionsNeeded, 500, "ten groups of ten, nMin questions each");
  assert.equal(at("0.1", 50, "100", 10).questionsNeeded, 50, "one group of ten: nMin questions");
  assert.equal(at("0.1", 50, "100", 1).costPerIdentity, "11", "10 of registration plus 50 entry fees of 0.02 share on a 100-share request");
  assert.equal(at("0.1", 10, "0", 1).costPerIdentity, "10.00000000000000001", "10 of registration plus ten entry fees of one base unit: the spec's 'about 10 bUSD of fees'");
  assert.equal(credit.capture.length, 2);
  assert.equal(credit.capture[0]!.captureSybils, 4, "three honest forecasters: four sybils move the median to the sybils' report (the record's example)");
  assert.deepEqual(credit.tally.notPassing, []);
  assert.deepEqual(credit.boundary, { set: false, note: "the long and short bucket boundary needs the first experiment's horizons (record 12.11) and is not set here" });
});

// ---------------------------------------------------------------------------------------------------------------------
// The whole of section 5, at small counts
// ---------------------------------------------------------------------------------------------------------------------

test("every row of section 5 is reported with its pick or proposal, in the order the rules depend on one another", () => {
  const report = runSweeps(criteria, QUICK_OPTIONS);
  const pick = (parameter: string) => report.picks.find((p) => p.parameter === parameter)!;
  assert.deepEqual(
    report.picks.map((p) => p.parameter),
    ["minEntryFeeWad", "maxEntryFeeWad", "forecastCommitSeconds", "forecastRevealSeconds", "maxWindows", "minAllowance", "maxFundingLead", "minAllowanceStepBps", "minEscrowAdd", "minCommitDeposit", "credit", "creditBucketBoundary"],
  );
  assert.deepEqual([pick("minEntryFeeWad").value, pick("minEntryFeeWad").status], ["0.0001", "picked"]);
  assert.deepEqual([pick("maxEntryFeeWad").value, pick("maxEntryFeeWad").status], ["0.0002", "picked"]);
  assert.deepEqual([pick("forecastCommitSeconds").value, pick("forecastCommitSeconds").status], ["3600", "picked"], "one hour, the grid's smallest");
  assert.deepEqual([pick("forecastRevealSeconds").value, pick("forecastRevealSeconds").status], ["43200", "picked"], "12 hours");
  assert.equal(pick("maxWindows").status, "picked");
  assert.deepEqual([pick("minAllowance").value, pick("minAllowance").status], ["100", "proposal"]);
  assert.deepEqual([pick("maxFundingLead").value, pick("maxFundingLead").status], ["7", "proposal"]);
  assert.deepEqual([pick("minAllowanceStepBps").value, pick("minAllowanceStepBps").status], ["500", "picked"]);
  assert.deepEqual([pick("minEscrowAdd").value, pick("minEscrowAdd").status], ["100", "proposal"]);
  assert.deepEqual([pick("minCommitDeposit").value, pick("minCommitDeposit").status], ["0.1", "proposal"]);
  assert.deepEqual([pick("credit").value, pick("credit").status], [undefined, "curves only"]);
  assert.deepEqual([pick("creditBucketBoundary").value, pick("creditBucketBoundary").status], [undefined, "not set"]);
  // The windows and step sweeps run at phi_min (not at the example generation's own fee, 0.0002).
  assert.equal(report.windows.feeUsed, pick("minEntryFeeWad").value);
  assert.equal(report.step.feeUsed, pick("minEntryFeeWad").value);
  assert.notEqual(report.windows.feeUsed, "0.0002");
  assert.match(renderSweepReport(report), /Run at phi 0\.0001\./);
  // The gates of T-26 and T-49 come from the picks of the same run.
  assert.deepEqual(report.reveal.t26Gates.map((g) => g.entryFeeRate), ["0.0001", "0.0002"]);
  assert.equal(report.polling.slowestSeconds, 30);
  const text = renderSweepReport(report);
  for (const heading of ["Picks", "entryFeeRate", "forecastCommitSeconds", "forecastRevealSeconds", "maxWindows", "minAllowanceStepBps", "minAllowance and maxFundingLead", "minEscrowAdd", "minCommitDeposit", "Credit"]) assert.match(text, new RegExp(heading), heading);
  assert.match(text, /needs the user's approval/);
  assert.match(text, /30 s/, "the polling interval read from the reference agents is in the report with its source");
  assert.match(text, /examples\/agents\/src\/roles\/forecaster\.ts/);
});

test("when no entry fee of the grid keeps G1 the report says so, and the later rules run at the strategies' own fee and say that they did", () => {
  const report = runSweeps(criteria, { ...QUICK_OPTIONS, entryFee: { ...QUICK_OPTIONS.entryFee, grid: ["0.0005", "0.001"] } });
  const lowest = report.picks.find((p) => p.parameter === "minEntryFeeWad")!;
  assert.deepEqual([lowest.value, lowest.status], [undefined, "no value passes"]);
  assert.equal(report.picks.find((p) => p.parameter === "maxEntryFeeWad")!.status, "no value passes");
  assert.match(lowest.note ?? "", /the user decides/);
  assert.deepEqual(report.reveal.fees, ["0.0002"], "the later rules fall back to the example generation's own fee");
  assert.match(report.picks.find((p) => p.parameter === "forecastRevealSeconds")!.note ?? "", /no entry-fee pick/);
});

test("the report explains why the next fee above phi_max (0.05%) is excluded: T-7 fails only at the 2-point edge, where every net is negative, and 0.05% is the user's alternative", () => {
  const report = runSweeps(criteria, { ...QUICK_OPTIONS, entryFee: { ...QUICK_OPTIONS.entryFee, t7: { forecasters: [2, 5, 10], edges: ["2", "5"], noises: ["0", "1", "3"], multiples: ["equilibrium", 1] } } });
  assert.deepEqual([report.entryFee.phiMin, report.entryFee.phiMax], ["0.0001", "0.0002"], "the picks do not change");
  const alt = report.entryFee.alternative!;
  assert.equal(alt.phi, "0.0005");
  assert.equal(alt.sqrtPhiPoints, "2.2");
  assert.equal(exactText(alt.honestKeep.mul(Rational.of(10n ** 18n))), "0.6875", "the honest keep at the worst noise (3 points)");
  assert.equal(alt.failing.length, 6);
  assert.deepEqual(alt.failing.map((f) => [f.forecasters, f.noisePoints]), [[2, "0"], [2, "1"], [5, "0"], [5, "1"], [10, "0"], [10, "1"]]);
  assert.ok(alt.failing.every((f) => f.edgePoints === "2" && f.edgeBelowSqrtPhi && /x=equilibrium/.test(f.cellId)), "every failing cell is an equilibrium request at the 2-point edge, below sqrt(phi)");
  const first = alt.failing[0]!;
  assert.deepEqual([first.requestPerForecaster, first.fairShare, first.netPerForecaster, first.honestNetPerForecaster], ["200", "500", "-0.02", "-0.05"], "n = 2, noise 0: the request is below the fair share and the all-honest benchmark itself loses money");
  assert.ok(alt.failing.every((f) => toUnits(f.netPerForecaster) < 0n && toUnits(f.honestNetPerForecaster) < 0n && toUnits(f.requestPerForecaster) < toUnits(f.fairShare)));
  assert.equal(alt.allNetsNegative, true);
  assert.deepEqual([alt.fivePointEdge.cells, alt.fivePointEdge.notPassing], [alt.fivePointEdge.cells, 0], "every 5-point-edge T-7 cell passes");
  assert.ok(alt.fivePointEdge.cells > 0);
  assert.deepEqual(alt.above.map((a) => [a.phi, exactText(a.honestKeep.mul(Rational.of(10n ** 18n))), a.belowKeepLine]).slice(0, 1), [["0.001", "0.375", true]], "0.1% fails the 50% keep rule");
  const text = renderSweepReport(report);
  assert.match(text, /phi 0\.0005 is excluded only by T-7 FAILs/);
  assert.match(text, /6 equilibrium cells at a 2-point edge/);
  assert.match(text, /n = 2, noise 0: request 200 against a fair share of 500, net -0\.02 per forecaster, all-honest benchmark -0\.05/);
  assert.match(text, /Every net in these cells is negative/);
  assert.match(text, /68\.75%/);
  assert.match(text, /phi 0\.001 keeps 37\.50%/);
  assert.match(text, /alternative for the user/i);
});
