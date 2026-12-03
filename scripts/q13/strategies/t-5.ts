// T-5 (spec 8.2): hold private information until a later window (plan section 3).
//
// One or more forecasters know the truth q while the baseline sits at b (an edge of q - b). The strategy reports it in
// `steps` equal steps over consecutive windows starting after `delay` windows, each holder requesting 1/holders of the
// window's allowance. The benchmark is the same holders reporting the whole edge in window 1 (delay 0, one step). Under the
// strictly decreasing schedule each window pays less than the one before, so delay should never beat window 1 (spec 8.2 T-5;
// the review's T6: a monopolist's pay is B_t x edge^2, 10.0 in window 1 and 1.0 in window 10; five 2-point steps earn 8.8).
//
// Spec-silent: `holders` identically informed forecasters follow the same plan together (the "shared" case), each with the
// same request; the cell reports the group's gross and each holder's share. Registration is charged to every holder in the
// strategy and in the benchmark alike, so it cancels in the excess.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, equalStepAllowances, exactCellOf, exactText, expectedNet, outcomeNet, rationalOf, toUnits, type StrategyRun } from "./g1-arena.ts";

export const id = "T-5";

/** Reports lie on the contract's report step; a step that does not divide the edge evenly is rounded to the nearest. */
const STEP = 10n ** 14n;
const roundToStep = (wad: bigint): bigint => ((wad + STEP / 2n) / STEP) * STEP;

export interface Cell {
  readonly firstAllowance: string;
  readonly windows: number;
  readonly entryFeeRate: string;
  readonly baselineProbability: string;
  /** The truth the holders know. */
  readonly trueProbability: string;
  /** Windows the holders wait before the first report (0 to T - 1). */
  readonly delay: number;
  /** One report (1) or 2 to 5 steps. */
  readonly steps: number;
  /** 1 is a monopolist; 2 or more share the information. */
  readonly holders: number;
}

export const grid = { firstAllowance: ["1000", "40000"], windows: [10, 18], steps: [1, 2, 3, 4, 5], holders: [1, 2, 5] };

export function* cells(options: { windows?: readonly number[] } = {}): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const windows of options.windows ?? grid.windows)
      for (const holders of grid.holders)
        for (const steps of grid.steps)
          for (let delay = 0; delay + steps <= windows; delay++)
            yield { firstAllowance, windows, entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.6", delay, steps, holders };
}

export function cellId(cell: Cell): string {
  return `T-5/B1=${cell.firstAllowance}/T=${cell.windows}/delay=${cell.delay}/steps=${cell.steps}/holders=${cell.holders}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}/q=${cell.trueProbability}`;
}

function play(cell: Cell, outcome: "YES" | "NO") {
  if (cell.delay < 0 || cell.delay + cell.steps > cell.windows) throw new RangeError("the plan does not fit in the windows");
  const allowances = equalStepAllowances(toUnits(cell.firstAllowance), cell.windows);
  const b0 = toUnits(cell.baselineProbability);
  const q = toUnits(cell.trueProbability);
  const arena = new Arena({ b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), allowances, identities: cell.holders });
  const ids = Array.from({ length: cell.holders }, (_, i) => i);
  for (let j = 1; j <= cell.steps; j++) {
    const t = cell.delay + j;
    const report = roundToStep(b0 + ((q - b0) * BigInt(j)) / BigInt(cell.steps));
    const request = allowances[t - 1]! / BigInt(cell.holders);
    arena.playWindow(t, ids.map((who) => ({ id: who, request, report })));
  }
  arena.finish(outcome);
  return { arena, ids, net: outcomeNet(arena, ids) };
}

function expectedOf(cell: Cell) {
  const yes = play(cell, "YES");
  const no = play(cell, "NO");
  return { expected: expectedNet(rationalOf(cell.trueProbability), yes.net, no.net), shadowChecks: yes.arena.shadowChecks() + no.arena.shadowChecks(), calls: yes.arena.calls };
}

export function run(cell: Cell): StrategyRun {
  const mine = expectedOf(cell);
  const benchmarkCell: Cell = { ...cell, delay: 0, steps: 1 };
  const benchmark = expectedOf(benchmarkCell);
  const gross = mine.expected.bounty.add(mine.expected.fees).add(mine.expected.forfeits);
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: exactCellOf({ strategyId: id, cellId: cellId(cell), expected: mine.expected, benchmark: benchmark.expected.afterRegistration, firstAllowance: toUnits(cell.firstAllowance) }),
    figures: {
      /** The holders' expected reward with the entry fees added back: the spec's fee-free figure (10.0, 1.0, 8.8). */
      grossOfFees: exactText(gross),
      grossPerHolder: exactText(gross.div(Rational.of(BigInt(cell.holders)))),
      netOfFees: exactText(mine.expected.bounty),
      benchmarkNetOfFees: exactText(benchmark.expected.bounty),
    },
    calls: { ...mine.calls },
    shadowChecks: mine.shadowChecks,
  };
}
