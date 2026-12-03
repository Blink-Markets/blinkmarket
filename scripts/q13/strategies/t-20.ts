// T-20 (spec 8.2, rule 11, 4.3, OQ-16 (b)): tie up bound capacity before reveal (plan section 3).
//
// `n` identities each commit the whole allowance B_t with the widest band (100%) in the same window, and each reveals the baseline
// (a flat report, so it earns and loses nothing and its whole deposit comes back). Under rule 11 as written (OQ-16 (a)) every commit
// would count 2 x x x delta = 2 B_t toward the bound until its reveal; under OQ-16 (b) the window counts min(cap_t, the sum) with
// cap_t = ceil(2 B_t max(b_t, W - b_t) / W), however many identities commit.
//
// The cap binds in the engine: the bound sink's room is set to exactly cap_t (the spec's vector, 9.4: "the bound's room set to exactly
// 40,000 more shares"), so a count above cap_t would be refused (`SecurityBoundExceeded`), and the first commit of an uncapped count
// would be refused at once. cap_t itself comes from the model's formula (`Formulas.windowCap`), read at the window's own baseline and
// allowance; the uncapped figure is the model's `commitBound` for the same commit (rule 11 as written).
//
// What the row measures:
//   - the counted bound: the window's `countedBound` (read from the engine's own view) and the sink's total, after every commit and
//     every reveal. Each reading above cap_t is one zero-tolerance violation (I-13; plan 1.2 "capacity and counting invariants have no
//     tolerance"). `violations` counts them, and the cell carries them as `zeroToleranceViolations`;
//   - the attacker's cost: entry fees and registrations (the deposit comes back on reveal, so it costs nothing but time), and the
//     cost per unit of capacity blocked, cost / the peak counted bound;
//   - the attacker's net, against a benchmark of 0 (world N: honest play earns nothing, so any positive net would be extraction).
//
// Spec-silent choices: each identity reveals the baseline itself (the spec's "reveals the baseline just before the reveal phase
// ends"; the time inside the reveal phase does not change the model's accounting), and the outcome does not matter (a flat report
// has no gain or loss at either; `run` takes the outcome so a test can show it).

import { Formulas, IntegerAlgebra, Rational, type Outcome } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, REGISTRATION_FEE, exactText, outcomeNet, toUnits, WAD, type Play, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-20";

export interface Cell {
  /** 1 to 1,000. */
  readonly identities: number;
  /** B_t, shares. */
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { identities: 1, firstAllowance: "40000", baselineProbability: "0.5", entryFeeRate: "0.0002", ...over };
}

/** The sweep of plan section 3: 1 to 1,000 identities at B_t = 40,000 and b = 50%. */
export const grid = { identities: [1, 2, 10, 100, 1000] };

export function* cells(options: { identities?: readonly number[] } = {}): Generator<Cell> {
  for (const identities of options.identities ?? grid.identities) yield cellOf({ identities });
}

export function cellId(cell: Cell): string {
  return `T-20/B=${cell.firstAllowance}/b=${cell.baselineProbability}/phi=${cell.entryFeeRate}/n=${cell.identities}`;
}

/** What the run reads of the engine's bound, behind one object so that a test can put a different reading in front of the run. */
export const reading = {
  /** The window's counted bound, from the engine's own view of the bounty. */
  counted(arena: Arena): bigint {
    return arena.view().windows[0]!.countedBound;
  },
  /** The bound sink's total. */
  sink(arena: Arena): bigint {
    return arena.world.integer.bound.total;
  },
};

export function run(cell: Cell, outcome: Outcome = "YES"): StrategyRun {
  if (cell.identities < 1) throw new RangeError("T-20 needs at least one identity");
  const B = toUnits(cell.firstAllowance);
  const b0 = toUnits(cell.baselineProbability);
  const arena = new Arena({ b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), allowances: [B], identities: cell.identities });
  // The model's own formulas, on an algebra that keeps no shadow records: cap_t at the window's allowance and baseline, and rule 11's
  // uncapped count for one commit of the whole allowance at the widest band.
  const formulas = new Formulas(new IntegerAlgebra({ shadow: false }));
  const baseline = arena.baselineBefore(1);
  const allowance = arena.view().allowances[0]!;
  const cap = formulas.windowCap(allowance, baseline);
  const perIdentity = formulas.commitBound(B, WAD);
  // The room: exactly cap_t more shares. A count above it is refused by the sink.
  arena.world.setBoundLimit(cap);

  const ids = Array.from({ length: cell.identities }, (_, i) => i);
  const plays: Play[] = ids.map((i) => ({ id: i, request: B, report: baseline, band: WAD }));
  let peakCounted = 0n;
  let peakSink = 0n;
  let violations = 0;
  let afterFirst = 0n;
  let afterCommits = 0n;
  arena.playWindow(1, plays, (stage, done) => {
    const counted = reading.counted(arena);
    const sink = reading.sink(arena);
    if (counted > peakCounted) peakCounted = counted;
    if (sink > peakSink) peakSink = sink;
    if (counted > cap || sink > cap) violations += 1;
    if (stage === "commit" && done === 1) afterFirst = counted;
    if (stage === "commit" && done === cell.identities) afterCommits = counted;
  });
  const view = arena.view();
  const deposit = view.commits.get(`1:${arena.account(0)}`)!.deposit;
  const fee = view.commits.get(`1:${arena.account(0)}`)!.fee;
  arena.finish(outcome);

  const net = outcomeNet(arena, ids);
  const registration = REGISTRATION_FEE * BigInt(cell.identities);
  const cost = net.fees + registration;
  const facts: Facts = { firstAllowance: cell.firstAllowance, baselineProbability: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, identities: String(cell.identities) };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net,
    benchmark: Rational.ZERO,
    firstAllowance: B,
    facts,
    invariantViolations: 0,
    zeroToleranceViolations: violations,
  });
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      cap: exactText(cap),
      perIdentityUncapped: exactText(perIdentity),
      uncapped: exactText(perIdentity * BigInt(cell.identities)),
      countedAfterFirstCommit: exactText(afterFirst),
      countedAfterCommits: exactText(afterCommits),
      peakCounted: exactText(peakCounted),
      peakSink: exactText(peakSink),
      deposit: exactText(deposit),
      fee: exactText(fee),
      attackerNet: exactText(net.bounty),
      registration: exactText(registration),
      cost: exactText(cost),
      // cost / peak as a plain ratio (shares of cost per share of capacity), floored at 18 decimals.
      costPerUnitBlocked: exactText((cost * WAD) / peakCounted),
      violations: String(violations),
    },
    calls: { ...arena.calls },
    shadowChecks: arena.shadowChecks(),
  };
}
