// T-1 (spec 8.2): drag the baseline, then correct it in a later window (plan section 3).
//
// One identity, alone, with the truth equal to the opening baseline (world N: honest play earns nothing). In window 1 it
// requests a fraction of B_1 and reports `d` below the baseline (the drag); in window 2 it requests a fraction of B_2 and
// reports the old baseline back (the correction). Spec 4.2.13's argument (rule 2, with strictly decreasing allowances)
// says no choice of the two fractions and the drag makes the pair profitable, and the spec's closed form for a partial drag
// is net = E d^2 (B_2 E / B_1^2 - 1) (proposals 2.4 T3), which is 0 only for E = B_1 = B_2 and negative otherwise.
//
// Two ways to read a cell are reported. `bountyGrossOfFees` is the expected bounty net with the entry fees added back: the
// like-for-like figure against the spec's fee-free numbers (the engine charges phi >= 0.02% and needs a strictly decreasing
// schedule, so the spec's B_2 = B_1 cells use B_2 = B_1 - 1 base unit). The cell's `excess` is the net AFTER the fees, and
// before registration (the stricter reading; see exactCellOf).
//
// `search` is the random part of the row: random six-window strategies, each window a random request fraction and a random
// report, run on the same engine. The count is the caller's (the spec says 300,000; a test runs far fewer).

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { Prng } from "../prng.ts";
import { Arena, equalStepAllowances, exactCellOf, exactText, expectedNet, outcomeNet, pointsToWad, rationalOf, sharesText, toUnits, WAD, type Play, type StrategyRun } from "./g1-arena.ts";

export const id = "T-1";

export type Schedule = { readonly kind: "equal" } | { readonly kind: "explicit"; readonly allowances: readonly string[] };

export interface Cell {
  readonly firstAllowance: string;
  readonly windows: number;
  /** The allowances. "equal": B_1 falling in `windows` equal steps. */
  readonly schedule: Schedule;
  /** The drag in percentage points (2 to 40). */
  readonly dragPoints: string;
  /** The drag's request as a fraction of B_1 (0 to 1, a decimal). */
  readonly dragFraction: string;
  /** The correction's request as a fraction of B_2 (0 to 1; 0 means no correction). */
  readonly correctionFraction: string;
  readonly entryFeeRate: string;
  /** The opening baseline, and the truth. */
  readonly baselineProbability: string;
  readonly exact?: boolean;
}

export const grid = {
  firstAllowance: ["1000"],
  windows: [2, 3, 6, 18],
  dragPoints: Array.from({ length: 39 }, (_, i) => `${2 + i}`),
  dragFractions: ["0.1", "0.5", "1"],
  correctionFractions: ["0", "0.25", "0.5", "0.75", "1"],
};

export function* cells(options: { dragPoints?: readonly string[]; windows?: readonly number[] } = {}): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const windows of options.windows ?? grid.windows)
      for (const dragPoints of options.dragPoints ?? grid.dragPoints)
        for (const dragFraction of grid.dragFractions)
          for (const correctionFraction of grid.correctionFractions)
            yield { firstAllowance, windows, schedule: { kind: "equal" }, dragPoints, dragFraction, correctionFraction, entryFeeRate: "0.0002", baselineProbability: "0.5" };
}

export function cellId(cell: Cell): string {
  const schedule = cell.schedule.kind === "equal" ? `equal-${cell.windows}` : `explicit-${cell.schedule.allowances.join("_")}`;
  return `T-1/B1=${cell.firstAllowance}/${schedule}/d=${cell.dragPoints}/E=${cell.dragFraction}/c=${cell.correctionFraction}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}`;
}

const allowancesOf = (cell: Cell): bigint[] =>
  cell.schedule.kind === "equal" ? equalStepAllowances(toUnits(cell.firstAllowance), cell.windows) : cell.schedule.allowances.map(toUnits);

/** `fraction` of `amount`, exactly, rounded down to a base unit. */
const fractionOf = (fraction: string, amount: bigint): bigint => (toUnits(fraction) * amount) / WAD;

/** One request and one report per window: the shape of every T-1 strategy. */
export interface WindowAct {
  readonly request: bigint;
  readonly report: bigint;
}

/** Plays `acts` (window 1 first; a missing or zero-request window is skipped) for one outcome and returns the arena. */
function playActs(allowances: readonly bigint[], b0Wad: bigint, phiWad: bigint, acts: readonly (WindowAct | undefined)[], outcome: "YES" | "NO", exact: boolean): Arena {
  const arena = new Arena({ b0Wad, entryFeeWad: phiWad, allowances, exact, identities: 1 });
  for (let t = 1; t <= allowances.length; t++) {
    const act = acts[t - 1];
    if (act === undefined || act.request <= 0n) continue;
    const play: Play = { id: 0, request: act.request, report: act.report };
    arena.playWindow(t, [play]);
  }
  arena.finish(outcome);
  return arena;
}

export function run(cell: Cell): StrategyRun {
  const allowances = allowancesOf(cell);
  const b0Wad = toUnits(cell.baselineProbability);
  const drag = pointsToWad(cell.dragPoints);
  const acts: (WindowAct | undefined)[] = [
    { request: fractionOf(cell.dragFraction, allowances[0]!), report: b0Wad - drag },
    { request: fractionOf(cell.correctionFraction, allowances[1]!), report: b0Wad },
  ];
  return runActs(id, cellId(cell), cell, allowances, acts, { dragFraction: cell.dragFraction, correctionFraction: cell.correctionFraction, dragPoints: cell.dragPoints });
}

/** The two outcomes of a strategy in a world where the truth is the opening baseline, as the verdict's cell. */
export function runActs(strategyId: string, cellIdText: string, cell: Pick<Cell, "firstAllowance" | "entryFeeRate" | "baselineProbability" | "exact">, allowances: readonly bigint[], acts: readonly (WindowAct | undefined)[], facts: Record<string, string> = {}): StrategyRun {
  const b0Wad = toUnits(cell.baselineProbability);
  const phiWad = toUnits(cell.entryFeeRate);
  const exact = cell.exact === true;
  const yes = playActs(allowances, b0Wad, phiWad, acts, "YES", exact);
  const no = playActs(allowances, b0Wad, phiWad, acts, "NO", exact);
  const q = rationalOf(cell.baselineProbability);
  const nets = { yes: outcomeNet(yes, [0]), no: outcomeNet(no, [0]) };
  const expected = expectedNet(q, nets.yes, nets.no);
  const gross = expected.bounty.add(expected.fees).add(expected.forfeits);
  let gap = 0n;
  if (exact) {
    for (const [arena, net] of [[yes, nets.yes.bounty], [no, nets.no.bounty]] as const) {
      const other = arena.netExact([0]);
      if (other === undefined) continue;
      const diff = Rational.of(net).sub(other);
      const magnitude = (diff.lt(Rational.ZERO) ? diff.neg() : diff).ceil();
      if (magnitude > gap) gap = magnitude;
    }
  }
  return {
    strategyId,
    cellId: cellIdText,
    cell: exactCellOf({ strategyId, cellId: cellIdText, expected, benchmark: Rational.ZERO, firstAllowance: toUnits(cell.firstAllowance), facts, chargeRegistration: false }),
    figures: {
      /** Expected bounty net with the entry fees (and any forfeit) added back: against the spec's fee-free closed form. */
      bountyGrossOfFees: exactText(gross),
      bountyNet: exactText(expected.bounty),
      fees: exactText(expected.fees),
      profitBeforeRegistration: exactText(expected.beforeRegistration),
      baselineAfterDrag: sharesText(yes.baselineAfter(1)),
      engineGapBaseUnits: gap.toString(),
      engineDivergences: String(yes.divergences.length + no.divergences.length),
    },
    calls: { ...yes.calls },
    shadowChecks: yes.shadowChecks() + no.shadowChecks(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The random six-window search
// ---------------------------------------------------------------------------------------------------------------

export interface SearchResult {
  readonly strategies: number;
  /** The best expected profit found (before registration), exact text, and the strategy that earned it. */
  readonly best: StrategyRun;
  readonly bestActs: readonly (WindowAct | undefined)[];
}

/**
 * Random strategies for six windows (the review's T2 search): each window a request of 0 (twice as likely), a random
 * fraction of B_t, or the whole B_t, and a report at the baseline or at a random point. The per-identity cap is B_t, so the
 * review's "3 x B" requests are the whole B_t here. Reports are on the contract's step.
 */
export function search(seed: bigint, count: number, base: Pick<Cell, "firstAllowance" | "entryFeeRate" | "baselineProbability"> = { firstAllowance: "1000", entryFeeRate: "0.0002", baselineProbability: "0.5" }): SearchResult {
  const prng = new Prng(seed);
  const allowances = equalStepAllowances(toUnits(base.firstAllowance), 6);
  const b0Wad = toUnits(base.baselineProbability);
  const step = 10n ** 14n;
  let best: { run: StrategyRun; acts: (WindowAct | undefined)[]; value: Rational } | undefined;
  for (let n = 0; n < count; n++) {
    const acts = allowances.map((allowance): WindowAct | undefined => {
      const kind = prng.below(5);
      const request = kind <= 1 ? 0n : kind === 2 ? (allowance * BigInt(1 + prng.below(999))) / 1000n : allowance;
      if (request <= 0n) return undefined;
      const report = prng.below(2) === 0 ? b0Wad : (BigInt(100 + prng.below(9800)) * step);
      return { request, report };
    });
    const run = runActs(id, `T-1/random/seed=${seed}/n=${n}`, { ...base }, allowances, acts);
    const value = Rational.of(toUnits(run.figures.profitBeforeRegistration!));
    if (best === undefined || value.gt(best.value)) best = { run, acts, value };
  }
  if (best === undefined) throw new RangeError("a search needs at least one strategy");
  return { strategies: count, best: { ...best.run, cellId: `T-1/random/seed=${seed}/best-of-${count}` }, bestActs: best.acts };
}
