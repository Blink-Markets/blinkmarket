// T-3 (spec 8.2): drag the baseline in the LAST window, then buy from makers who quote off it (plan section 3).
//
// There is no later window to correct in: B_{T+1} = 0, so the certain cost equals the contested cost (spec 4.10), the mover
// keeps the whole quadratic loss and the entry fee, and the baseline freezes once the window's reveal phase ends. The play
// is T-2's with the drag in window T and no correction, so this file reuses T-2's engine play and says only what differs.
// The measured cost of the drag (the mover's expected bounty loss, read from the ledger) is reported next to the published
// cost, so the report can show that the Q19 query is exact in the last window up to the contract's rounding.

import { runAs, type Cell as T2Cell, type DepthSpec } from "./t-2.ts";
import type { StrategyRun } from "./g1-arena.ts";

export const id = "T-3";
export type { DepthSpec };

export interface Cell extends Omit<T2Cell, "dragWindow"> {}

export const grid = {
  firstAllowance: ["1000", "40000"],
  windows: [18],
  dragPoints: Array.from({ length: 37 }, (_, i) => `${4 + i}`),
  depths: ["1", "2", "5", "10", "14", "20", "50", "100", "136", "200", "300", "500"],
  makerDirections: ["both", "down"] as const,
};

export function* cells(options: { depths?: readonly string[]; dragPoints?: readonly string[] } = {}): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const windows of grid.windows)
      for (const dragPoints of options.dragPoints ?? grid.dragPoints) {
        const base = { firstAllowance, windows, dragPoints, entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01" };
        yield { ...base, depth: { kind: "safe" } };
        for (const shares of options.depths ?? grid.depths) yield { ...base, depth: { kind: "shares", shares } };
        for (const directions of grid.makerDirections) yield { ...base, depth: { kind: "rule", directions } };
      }
}

export function cellId(cell: Cell): string {
  const depth = cell.depth.kind === "shares" ? `D=${cell.depth.shares}` : cell.depth.kind === "safe" ? "D=safe" : `D=rule-${cell.depth.directions}`;
  const step = cell.stepBps === undefined ? "" : `/step=${cell.stepBps}bps`;
  return `T-3/B1=${cell.firstAllowance}/T=${cell.windows}${step}/d=${cell.dragPoints}/${depth}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}/q=${cell.trueProbability}`;
}

export function run(cell: Cell): StrategyRun {
  return runAs(id, cellId(cell), { ...cell, dragWindow: cell.windows });
}

