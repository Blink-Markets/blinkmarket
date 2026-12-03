// T-6 (spec 8.2): pin the baseline with a huge request and a baseline report (plan section 3).
//
// An honest forecaster requests the whole B_t and reports 0.7 against a baseline of 0.5 (truth 0.7). A pinner requests
// `pinMultiple` x B_t more, reporting the baseline, to hold the baseline where it is: with a fill scaled by B / R, the new
// baseline is P / R, so 9 x B of pinning leaves it at 0.52 (spec: "the baseline moves only to 0.52"). The pinner pays the
// entry fee on every requested share (9 phi B = 72 at B = 40,000 and phi = 0.02%) and, reporting the baseline, earns no score.
//
// The per-identity cap is B_t, so a pin of m x B takes m identities (each needing a registration, which this row charges).
// With a persistent pin the pinner reports the baseline of each window, rounded to the report step, so the gap to 0.7 closes
// by 10% a window (85% after 18). The benchmark is not pinning (net 0).

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, equalStepAllowances, exactCellOf, exactText, expectedNet, outcomeNet, rationalOf, sharesText, toUnits, WAD, type StrategyRun } from "./g1-arena.ts";

export const id = "T-6";

export interface Cell {
  readonly firstAllowance: string;
  /** How many windows the pin lasts (the schedule falls in this many equal steps). */
  readonly windows: number;
  readonly entryFeeRate: string;
  readonly baselineProbability: string;
  readonly honestReport: string;
  /** The pin's request as a multiple of B_t, 1 to 20. */
  readonly pinMultiple: number;
}

export const grid = { firstAllowance: ["1000", "40000"], pinMultiple: Array.from({ length: 20 }, (_, i) => i + 1), entryFeeRate: ["0.00005", "0.0001", "0.0002", "0.0005", "0.001", "0.002", "0.005"], windows: [1, 18] };

export function* cells(): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const windows of grid.windows)
      for (const entryFeeRate of grid.entryFeeRate)
        for (const pinMultiple of grid.pinMultiple) yield { firstAllowance, windows, entryFeeRate, baselineProbability: "0.5", honestReport: "0.7", pinMultiple };
}

export function cellId(cell: Cell): string {
  return `T-6/B1=${cell.firstAllowance}/T=${cell.windows}/pin=${cell.pinMultiple}xB/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}/honest=${cell.honestReport}`;
}

const STEP = 10n ** 14n;
const roundToStep = (wad: bigint): bigint => ((wad + STEP / 2n) / STEP) * STEP;

function play(cell: Cell, outcome: "YES" | "NO") {
  const allowances = equalStepAllowances(toUnits(cell.firstAllowance), cell.windows);
  const b0 = toUnits(cell.baselineProbability);
  const honest = toUnits(cell.honestReport);
  const pinners = Array.from({ length: cell.pinMultiple }, (_, i) => i + 1);
  const arena = new Arena({ b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), allowances, identities: 1 + cell.pinMultiple });
  let afterFirst = 0n;
  for (let t = 1; t <= cell.windows; t++) {
    const baseline = arena.baselineBefore(t);
    const B = allowances[t - 1]!;
    arena.playWindow(t, [{ id: 0, request: B, report: honest }, ...pinners.map((who) => ({ id: who, request: B, report: roundToStep(baseline) }))]);
    if (t === 1) afterFirst = arena.baselineAfter(1);
  }
  const baselineFinal = arena.baselineAfter(cell.windows);
  arena.finish(outcome);
  return { arena, pinners, afterFirst, baselineFinal, pin: outcomeNet(arena, pinners), honest: outcomeNet(arena, [0]) };
}

export function run(cell: Cell): StrategyRun {
  const yes = play(cell, "YES");
  const no = play(cell, "NO");
  const q = rationalOf(cell.honestReport);
  const pin = expectedNet(q, yes.pin, no.pin);
  const honest = expectedNet(q, yes.honest, no.honest);
  const b0 = toUnits(cell.baselineProbability);
  const gap = Rational.of(toUnits(cell.honestReport) - b0);
  const closed = Rational.of(yes.baselineFinal - b0).div(gap);
  const pinFeesFirst = yes.arena.feesPaid(yes.pinners, 1);
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: exactCellOf({ strategyId: id, cellId: cellId(cell), expected: pin, benchmark: Rational.ZERO, firstAllowance: toUnits(cell.firstAllowance) }),
    figures: {
      baselineAfterFirstWindow: sharesText(yes.afterFirst),
      pinFeesFirstWindow: sharesText(pinFeesFirst),
      pinnerIdentities: String(cell.pinMultiple),
      /** What the pin cost: fees and forfeits only (registration is charged in the cell's excess). */
      pinnerProfit: exactText(pin.beforeRegistration),
      pinnerProfitAfterRegistration: exactText(pin.afterRegistration),
      honestNet: exactText(honest.bounty),
      /** The share of the gap between the baseline and the honest report that the windows closed, as a fraction. */
      gapClosed: closed.numerator === 0n ? "0" : exactText(closed.mul(Rational.of(WAD))),
      baselineFinal: sharesText(yes.baselineFinal),
    },
    calls: { ...yes.arena.calls },
    shadowChecks: yes.arena.shadowChecks() + no.arena.shadowChecks(),
  };
}
