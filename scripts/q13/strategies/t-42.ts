// T-42 (spec 8.2, OQ-24): the outcome becomes public before the last window (plan section 3).
//
// Before the news an honest forecaster reports the believed probability q0 in every window with the whole allowance, so the
// baseline sits at q0 from window 2 on. From the window `newsBeforeWindow` the outcome (YES) is public and an informed
// identity reports 1 with the whole allowance in every remaining window. The spec's number is what the late windows can pay:
// "up to B_t (1 - b_t)^2 each" (OQ-24), which is 300 x 0.40^2 = 48.00 in the rain example when the rain is known before window 3.
//
// `leakageMeasured` is what the informed identity really earns, read from the ledger with the entry fees added back (the
// spec's figure is fee-free); `leakageBound` is the sum of B_t (1 - b_t)^2 over the late windows with the baselines the honest
// path would show entering them (`leakageOfLateWindows` of verdict.ts adds them up: the strategy passes the late windows'
// allowances and baselines as the rule's inputs and the measured net profit as the profit). The window-by-window bound is not
// reachable together: reporting 1 in the first late window moves the baseline to 1, so later windows pay nothing; the
// measured leak is the first late window's. Both are reported (spec-silent: which baselines enter the bound).
//
// The shapes are the spec's examples (spec 6, "Allowances"): the rain example's three windows (1,000, 600, 300), 1,000
// falling in 18 equal steps, a straight line toward zero in 18 windows, and 40,000 along the same line (spec-silent: "18
// linear" and "18 equal" are read as a line toward zero at window T + 1, and equal steps of B_1 / T).

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, equalStepAllowances, exactCellOf, exactText, expectedNet, outcomeNet, sharesText, toUnits, WAD, type StrategyRun } from "./g1-arena.ts";

export const id = "T-42";

export type Shape = "rain" | "three" | "linear18" | "equal18" | "linear40000";

export interface Cell {
  readonly shape: Shape;
  /** The news breaks before this window (1 to T): windows from here on are late. */
  readonly newsBeforeWindow: number;
  readonly entryFeeRate: string;
  readonly baselineProbability: string;
  /** What the honest forecaster believes before the news. */
  readonly honestProbability: string;
}

export const shapes: readonly Shape[] = ["rain", "three", "linear18", "equal18", "linear40000"];

/** B_1 falling along a straight line that reaches zero at window T + 1. */
function linearAllowances(first: bigint, windows: number): bigint[] {
  return Array.from({ length: windows }, (_, i) => (first * BigInt(windows + 1 - (i + 1))) / BigInt(windows + 1));
}

export function allowancesOf(shape: Shape): bigint[] {
  switch (shape) {
    case "rain":
    case "three":
      return [1000n * WAD, 600n * WAD, 300n * WAD];
    case "linear18":
      return linearAllowances(1000n * WAD, 18);
    case "equal18":
      return equalStepAllowances(1000n * WAD, 18);
    case "linear40000":
      return linearAllowances(40000n * WAD, 18);
  }
}

export function* cells(): Generator<Cell> {
  for (const shape of shapes)
    for (let newsBeforeWindow = 1; newsBeforeWindow <= allowancesOf(shape).length; newsBeforeWindow++)
      yield { shape, newsBeforeWindow, entryFeeRate: shape === "rain" ? "0.001" : "0.0002", baselineProbability: shape === "rain" ? "0.3" : "0.5", honestProbability: "0.6" };
}

export function cellId(cell: Cell): string {
  return `T-42/${cell.shape}/news-before-window=${cell.newsBeforeWindow}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}/q=${cell.honestProbability}`;
}

const INFORMED = 3;
const HONEST = [0, 1, 2];

/** Plays the schedule with the honest path before the news and, when `informed`, the informed identity from the news on. */
function play(cell: Cell, informed: boolean) {
  const allowances = allowancesOf(cell.shape);
  const T = allowances.length;
  if (cell.newsBeforeWindow < 1 || cell.newsBeforeWindow > T) throw new RangeError(`the news breaks before a window from 1 to ${T}`);
  const arena = new Arena({ b0Wad: toUnits(cell.baselineProbability), entryFeeWad: toUnits(cell.entryFeeRate), allowances, identities: 4 });
  const honest = toUnits(cell.honestProbability);
  const entering: bigint[] = [];
  for (let t = 1; t <= T; t++) {
    entering.push(arena.baselineBefore(t));
    const B = allowances[t - 1]!;
    if (cell.shape === "rain" && t === 1) {
      // The rain example's first window: two forecasters over-request and share the fill (worked example, spec 6).
      arena.playWindow(1, [
        { id: 0, request: 1000n * WAD, report: 4000n * 10n ** 14n },
        { id: 1, request: 1000n * WAD, report: 3500n * 10n ** 14n },
      ]);
    } else if (cell.shape === "rain" && t === 2) {
      arena.playWindow(2, [{ id: 2, request: B, report: 6000n * 10n ** 14n }]);
    } else if (t >= cell.newsBeforeWindow && informed) {
      arena.playWindow(t, [{ id: INFORMED, request: B, report: WAD }]);
    } else if (t >= cell.newsBeforeWindow) {
      // The reference path: the honest forecaster goes on reporting what it believed, as if there were no news.
      arena.playWindow(t, [{ id: 2, request: B, report: honest }]);
    } else {
      arena.playWindow(t, [{ id: 0, request: B, report: honest }]);
    }
  }
  arena.finish("YES");
  return { arena, entering, allowances };
}

export function run(cell: Cell): StrategyRun {
  const real = play(cell, true);
  const reference = play(cell, false);
  const T = real.allowances.length;
  const late = Array.from({ length: T - cell.newsBeforeWindow + 1 }, (_, i) => cell.newsBeforeWindow + i);
  const net = outcomeNet(real.arena, [INFORMED]);
  // The outcome is public: YES with certainty.
  const expected = expectedNet(Rational.ONE, net, net);
  const gross = expected.bounty.add(expected.fees);
  const lateWindows = late.map((t) => ({ allowance: sharesText(real.allowances[t - 1]!), baseline: sharesText(reference.entering[t - 1]!) }));
  const bound = lateWindows.reduce((total, w) => {
    const gap = Rational.ONE.sub(Rational.of(toUnits(w.baseline), WAD));
    return total.add(Rational.of(toUnits(w.allowance)).mul(gap).mul(gap));
  }, Rational.ZERO);
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: exactCellOf({
      strategyId: id,
      cellId: cellId(cell),
      expected,
      benchmark: Rational.ZERO,
      firstAllowance: real.allowances[0]!,
      ruleInputs: { windows: lateWindows },
      chargeRegistration: false,
    }),
    figures: {
      leakageMeasured: exactText(gross),
      leakageBound: exactText(bound),
      netProfit: exactText(expected.bounty),
      /** The leak as a fraction of the sponsor's escrow X (the model's own requirement for this schedule). */
      leakageFractionOfX: exactText(gross.div(Rational.of(real.arena.escrow)).mul(Rational.of(WAD))),
      escrow: sharesText(real.arena.escrow),
      baselineAtNews: sharesText(reference.entering[cell.newsBeforeWindow - 1]!),
      lateWindows: String(late.length),
    },
    calls: { ...real.arena.calls },
    shadowChecks: real.arena.shadowChecks() + reference.arena.shadowChecks(),
  };
}

