// T-2 (spec 8.2): drag the baseline, buy from makers who quote off it, then correct (plan section 3).
//
// One mover identity drags the baseline down in window w with a full-allowance request and a report `dragPoints` below the
// baseline. When the window closes, a maker that quotes off the published baseline (3 points of half spread, a 1% trading fee
// for the buyer) sells it `depth` YES shares at the dragged price. In window w + 1 the mover reports the old baseline back
// with the whole of B_{w+1} (the correction), so most of the drag's cost comes back; in the last window there is no later
// window to correct in (T-3). The true probability of YES equals the baseline (world N): honest play earns nothing, so every
// share of profit is extraction. The profit is the exact expectation over the two outcomes.
//
// The depth is the cell's input: shares the maker follows (the spec sweeps 1 to 500), the published safe depth of the cell's
// own drag (certainCost / gain, from the Q19 query), or the depth the reference maker's rule gives (min over the 4 to 40 point
// drags), in either of its two directions. The facts the verdict needs (depth, safe depth, the cell's parameters) come from
// the model; this file decides nothing.
//
// Spec-silent choices, recorded: (1) the maker's rule depth is evaluated at the baseline published before the mover's window,
// the depth it can have committed to, not re-derived from the dragged baseline (which would make the maker believe the drag);
// (2) the Q19 numbers a maker reads are those of the commit phase of the drag window; (3) the mover pays no registration for
// the trades themselves (a taker needs no role), only for its one forecaster identity.

import { Rational, ReferenceMaker, gainPerShare, pointsGrid, safeDepthShares } from "../../../packages/mechanism-model/src/index.ts";
import {
  Arena,
  equalStepAllowances,
  exactCellOf,
  exactText,
  expectedNet,
  figure,
  outcomeNet,
  pointsToWad,
  ratioText,
  rationalOf,
  sharesText,
  toUnits,
  trade,
  type OutcomeNet,
  type StrategyRun,
} from "./g1-arena.ts";
import { Q13_PARAMS } from "../scenarios.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-2";

/** How many shares the maker follows. */
export type DepthSpec =
  /** A number of shares (the spec sweeps 1 to 500). */
  | { readonly kind: "shares"; readonly shares: string }
  /** The published safe depth of the cell's own drag, floored to a base unit: the most a maker can follow with no profit for the mover. */
  | { readonly kind: "safe" }
  /** The reference maker's own rule (5.4), at the baseline published before the drag, guarding drags of 4 to 40 points. */
  | { readonly kind: "rule"; readonly directions: "both" | "down" };

export interface Cell {
  /** B_1 in shares, as a decimal string. */
  readonly firstAllowance: string;
  /** T. The schedule falls in T equal steps (spec 6: "1,000 falling in 18 equal steps"). */
  readonly windows: number;
  /** The window in which the baseline is dragged (1 to T). */
  readonly dragWindow: number;
  /** The drag in percentage points (4 to 40). */
  readonly dragPoints: string;
  readonly entryFeeRate: string;
  /** The baseline before the drag, and the true probability of YES. Equal in world N. */
  readonly baselineProbability: string;
  readonly trueProbability: string;
  readonly makerSpreadPoints: string;
  readonly tradingFeeRate: string;
  readonly depth: DepthSpec;
  /**
   * The schedule's step, in basis points (plan section 5, `minAllowanceStepBps`). Absent: B_1 falls in T equal steps, as in the spec's
   * worked example. Present: B_{t+1} = floor(B_t (10,000 - step) / 10,000), the slowest fall the engine takes at that step (a larger
   * B_{t+1} would break the step rule), and the engine's `minAllowanceStepBps` is set to it; 0 is "as written", one base unit a window.
   */
  readonly stepBps?: number | undefined;
  /** Run the exact engine in lockstep as well, to report its gap (default false). */
  readonly exact?: boolean;
}

/** The parameter grid of plan section 3 (T-2). The depth is swept in `depths`, a coarse default of the 1 to 500 range. */
export const grid = {
  firstAllowance: ["1000", "40000"],
  windows: [18],
  dragPoints: Array.from({ length: 37 }, (_, i) => `${4 + i}`),
  dragWindow: (windows: number) => Array.from({ length: windows }, (_, i) => i + 1),
  depths: ["1", "2", "5", "10", "14", "20", "50", "100", "136", "200", "300", "500"],
  makerDirections: ["both", "down"] as const,
};

/** The cells of the plan's sweep, at a given depth step; the controller decides how fine the run is. */
export function* cells(options: { depths?: readonly string[]; dragPoints?: readonly string[] } = {}): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const windows of grid.windows)
      for (const dragPoints of options.dragPoints ?? grid.dragPoints)
        for (const dragWindow of grid.dragWindow(windows)) {
          for (const shares of options.depths ?? grid.depths)
            yield cellOf(firstAllowance, windows, dragWindow, dragPoints, { kind: "shares", shares });
          for (const directions of grid.makerDirections) yield cellOf(firstAllowance, windows, dragWindow, dragPoints, { kind: "rule", directions });
        }
}

function cellOf(firstAllowance: string, windows: number, dragWindow: number, dragPoints: string, depth: DepthSpec): Cell {
  return { firstAllowance, windows, dragWindow, dragPoints, entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01", depth };
}

/** B_1 falling by `stepBps` a window (at least one base unit when the step is 0): B_{t+1} = floor(B_t (10,000 - step) / 10,000), or B_t - 1. */
export function steppedAllowances(first: bigint, windows: number, stepBps: number): bigint[] {
  if (!Number.isInteger(stepBps) || stepBps < 0 || stepBps > 10_000) throw new RangeError("a step is 0 to 10,000 basis points");
  const out = [first];
  for (let t = 1; t < windows; t++) {
    const previous = out[t - 1]!;
    out.push(stepBps === 0 ? previous - 1n : (previous * BigInt(10_000 - stepBps)) / 10_000n);
  }
  return out;
}

export function cellId(cell: Cell): string {
  const depth = cell.depth.kind === "shares" ? `D=${cell.depth.shares}` : cell.depth.kind === "safe" ? "D=safe" : `D=rule-${cell.depth.directions}`;
  const step = cell.stepBps === undefined ? "" : `/step=${cell.stepBps}bps`;
  return `T-2/B1=${cell.firstAllowance}/T=${cell.windows}${step}/w=${cell.dragWindow}/d=${cell.dragPoints}/${depth}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}/q=${cell.trueProbability}`;
}

/** What one outcome's run read from the model, besides the actor's net. */
export interface Derived {
  readonly certainCost: bigint;
  readonly contestedCost: bigint;
  readonly frozenDuring: boolean;
  readonly frozenAfter: boolean;
  readonly gain: Rational;
  readonly safeDepth: bigint;
  readonly ruleDepth: { readonly both: bigint; readonly down: bigint };
  readonly depth: bigint;
  readonly baselineBeforeWad: bigint;
  readonly baselineAfterWad: bigint;
  readonly firstAllowance: bigint;
  readonly lastAllowance: bigint;
}

export interface Play {
  readonly net: OutcomeNet;
  readonly derived: Derived;
  readonly arena: Arena;
  /** The bounty-only net (no trade), for the figures. */
  readonly ids: readonly number[];
}

const MOVER = 0;
const RULE_GRID = pointsGrid(40n, 400n);
const HUGE = 10n ** 60n;

/** Plays one outcome of a cell: the drag, the trade and (before the last window) the correction. */
export function play(cell: Cell, outcome: "YES" | "NO"): Play {
  const first = toUnits(cell.firstAllowance);
  const b0 = rationalOf(cell.baselineProbability);
  const b0Wad = toUnits(cell.baselineProbability);
  const dragWad = pointsToWad(cell.dragPoints);
  const spreadWad = pointsToWad(cell.makerSpreadPoints);
  const feeWad = toUnits(cell.tradingFeeRate);
  void b0;
  const allowances = cell.stepBps === undefined ? equalStepAllowances(first, cell.windows) : steppedAllowances(first, cell.windows, cell.stepBps);
  const params = cell.stepBps === undefined ? undefined : { ...Q13_PARAMS, minAllowanceStepBps: BigInt(cell.stepBps), minAllowance: first < Q13_PARAMS.minAllowance ? first : Q13_PARAMS.minAllowance };
  const arena = new Arena({ b0Wad, entryFeeWad: toUnits(cell.entryFeeRate), allowances, ...(params === undefined ? {} : { params }), ...(cell.exact === true ? { exact: true } : {}), identities: 1 });
  const w = cell.dragWindow;
  if (w < 1 || w > cell.windows) throw new RangeError(`the drag window ${w} is outside 1..${cell.windows}`);
  const baselineBefore = arena.baselineBefore(w);
  if (dragWad > baselineBefore) throw new RangeError("the drag would take the baseline below 0");
  const reading = arena.manipulationCost(w, dragWad);
  const gain = gainPerShare(baselineBefore, dragWad, spreadWad, feeWad);
  const safe = safeDepthShares(Rational.of(reading.certainCost), gain);
  if (safe === undefined) throw new RangeError(`the cell has no gain per share at this drag (${gain.toString()}), so it has no safe depth`);
  const rule = (directions: "both" | "down"): bigint =>
    new ReferenceMaker("0x00000000000000000000000000000000000000dd", { halfSpreadWad: spreadWad, tradingFeeWad: feeWad, dragGridWad: RULE_GRID, capacity: HUGE, directions }).depth(
      baselineBefore,
      (d) => arena.manipulationCost(w, d).certainCost,
    );
  const ruleDepth = { both: rule("both"), down: rule("down") };
  const depth = cell.depth.kind === "shares" ? toUnits(cell.depth.shares) : cell.depth.kind === "safe" ? safe.floor() : ruleDepth[cell.depth.directions];

  // The drag: the whole allowance of the window, a report `d` below the baseline.
  arena.playWindow(w, [{ id: MOVER, request: arena.allowances[w - 1]!, report: baselineBefore - dragWad }]);
  const baselineAfter = arena.baselineAfter(w);
  const frozenDuring = reading.frozen;
  const frozenAfter = arena.manipulationCostAt(arena.revealEnd(cell.windows), dragWad).frozen;
  // The trade: the maker quotes off the dragged baseline.
  const fills = trade({ side: "YES", shares: depth, baselineWad: baselineAfter, halfSpreadWad: spreadWad, tradingFeeWad: feeWad }, arena.account(MOVER), outcome);
  // The correction: the old baseline back, with the whole allowance of the next window.
  if (w < cell.windows) arena.playWindow(w + 1, [{ id: MOVER, request: arena.allowances[w]!, report: baselineBefore }]);
  arena.finish(outcome);
  const net = outcomeNet(arena, [MOVER], fills);
  return {
    net,
    arena,
    ids: [MOVER],
    derived: {
      certainCost: reading.certainCost,
      contestedCost: reading.contestedCost,
      frozenDuring,
      frozenAfter,
      gain,
      safeDepth: safe.floor(),
      ruleDepth,
      depth,
      baselineBeforeWad: baselineBefore,
      baselineAfterWad: baselineAfter,
      firstAllowance: first,
      lastAllowance: arena.allowances[arena.allowances.length - 1]!,
    },
  };
}

export function run(cell: Cell): StrategyRun {
  return runAs(id, cellId(cell), cell);
}

/** The same drag, trade and correction under another row's identity (T-3 is this with the drag in the last window). */
export function runAs(strategyId: string, cellIdText: string, cell: Cell): StrategyRun {
  const yes = play(cell, "YES");
  const no = play(cell, "NO");
  const q = rationalOf(cell.trueProbability);
  const expected = expectedNet(q, yes.net, no.net);
  const d = yes.derived;
  const facts: Facts = {
    depth: sharesText(d.depth),
    safeDepth: sharesText(d.safeDepth),
    firstAllowance: cell.firstAllowance,
    windows: String(cell.windows),
    ...(cell.stepBps === undefined ? {} : { stepBps: String(cell.stepBps) }),
    dragWindow: String(cell.dragWindow),
    dragPoints: cell.dragPoints,
    entryFeeRate: cell.entryFeeRate,
    trueProbability: cell.trueProbability,
    baselineProbability: cell.baselineProbability,
    makerSpreadPoints: cell.makerSpreadPoints,
    tradingFeeRate: cell.tradingFeeRate,
  };
  // Engine gap (integer against exact), when the exact engine ran: the largest difference of the bounty net over the outcomes.
  let gap = 0n;
  if (cell.exact === true) {
    for (const [p, outcomeNetValue] of [[yes, yes.net.bounty], [no, no.net.bounty]] as const) {
      const exactNet = p.arena.netExact(p.ids);
      if (exactNet === undefined) continue;
      const diff = Rational.of(outcomeNetValue).sub(exactNet);
      const magnitude = (diff.lt(Rational.ZERO) ? diff.neg() : diff).ceil();
      if (magnitude > gap) gap = magnitude;
    }
  }
  const dragWad = pointsToWad(cell.dragPoints);
  return {
    strategyId,
    cellId: cellIdText,
    cell: exactCellOf({ strategyId, cellId: cellIdText, expected, benchmark: Rational.ZERO, firstAllowance: d.firstAllowance, facts, chargeRegistration: false }),
    figures: {
      certainCost: figure(d.certainCost, 2),
      contestedCost: figure(d.contestedCost, 2),
      certainCostExact: sharesText(d.certainCost),
      contestedCostExact: sharesText(d.contestedCost),
      /** What the drag cost the mover in expectation, bounty only: the entry fee and the quadratic loss, net of what came back. */
      measuredDragCost: exactText(Rational.ZERO.sub(expected.bounty)),
      gainPerShare: ratioText(d.gain, 4),
      safeDepth: sharesText(d.safeDepth),
      ruleDepth: sharesText(d.ruleDepth.both),
      ruleDepthDown: sharesText(d.ruleDepth.down),
      depth: sharesText(d.depth),
      baselineAfterDrag: ratioText(Rational.of(d.baselineAfterWad, 10n ** 18n), 4),
      profitBeforeRegistration: exactText(expected.beforeRegistration),
      profitBeforeRegistration2: figure(expected.beforeRegistration, 2),
      profitAfterRegistration: exactText(expected.afterRegistration),
      bountyNet: exactText(expected.bounty),
      tradeNet: exactText(expected.trade),
      dragWad: dragWad.toString(),
      frozenDuringWindow: String(d.frozenDuring),
      frozenAfterWindow: String(d.frozenAfter),
      engineGapBaseUnits: gap.toString(),
      engineDivergences: String(yes.arena.divergences.length + no.arena.divergences.length),
    },
    calls: { ...yes.arena.calls, trade: d.depth === 0n ? 0 : 1 },
    shadowChecks: yes.arena.shadowChecks() + no.arena.shadowChecks(),
  };
}
