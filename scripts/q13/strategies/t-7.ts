// T-7 (spec 8.2): identically informed forecasters over-request (plan section 3).
//
// n forecasters hold the same information in one window. The truth is `edgePoints` above the opening baseline and each
// reports `noisePoints` short of it, so a unit of exposure is worth D = edge^2 - noise^2 to each (the review's scenarios:
// a 5-point edge with 3-point noise, a 10-point edge with 2-point noise; reopen_cashflow 4b). Fills scale by B / R and the
// entry fee is paid on the REQUEST, so each forecaster can raise its share of a contested window by requesting more, up to
// the per-identity cap B. The Tullock race ends at x* = min(B, B D (n - 1) / (n^2 phi)) per forecaster, and the share of the
// rent that turns into fees is min((n - 1) / n, n phi / D) (spec 8.2 T-7): 62.5% at n = 5, 5 points, phi = 0.02% (the
// spec's "62%": its script rounds 62.5 half to even), and 4.17% at n = 2, 10 points ("4%").
//
// The row's benchmark is the all-honest profile: every forecaster requests its fair share B / n, so nobody is scaled and the
// fees are n phi B / n = phi B. A symmetric over-request has the same fills and more fees, so it nets less. A LONE
// over-requester, with the rest honest, does net more; it is reported (`loneOverRequesterNet`) and is not what the row's
// rule compares (spec-silent: the plan reads "honest benchmark" as the all-honest profile).
//
// The shares of rent, fees and nets are read from the engine's ledger and commit records (expected over the two outcomes at
// the true chance). The equilibrium request uses the spec's formula as an INPUT to the cell (a request to play), not as a
// verdict: the model then measures what that request does.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, exactCellOf, exactText, expectedNet, outcomeNet, pointsToWad, sharesText, toUnits, WAD, type StrategyRun } from "./g1-arena.ts";

export const id = "T-7";

export type Request =
  /** Each forecaster requests `multiple` times its fair share B / n, at most B. */
  | { readonly kind: "multiple"; readonly multiple: number }
  /** Each requests the equilibrium amount of the race, x* = min(B, B D (n - 1) / (n^2 phi)). */
  | { readonly kind: "equilibrium" };

export interface Cell {
  readonly firstAllowance: string;
  readonly entryFeeRate: string;
  readonly baselineProbability: string;
  readonly forecasters: number;
  readonly edgePoints: string;
  readonly noisePoints: string;
  readonly request: Request;
}

export const grid = {
  forecasters: [2, 5, 10],
  edgePoints: ["2", "5", "10"],
  noisePoints: ["0", "1", "2", "3"],
  multiples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  entryFeeRate: ["0.00005", "0.0001", "0.0002", "0.0005", "0.001", "0.002", "0.005"],
  firstAllowance: ["1000"],
};

export function* cells(): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const entryFeeRate of grid.entryFeeRate)
      for (const forecasters of grid.forecasters)
        for (const edgePoints of grid.edgePoints)
          for (const noisePoints of grid.noisePoints) {
            if (toUnits(noisePoints) >= toUnits(edgePoints)) continue; // no rent left: D <= 0
            const base = { firstAllowance, entryFeeRate, baselineProbability: "0.5", forecasters, edgePoints, noisePoints };
            yield { ...base, request: { kind: "equilibrium" } };
            for (const multiple of grid.multiples) yield { ...base, request: { kind: "multiple", multiple } };
          }
}

export function cellId(cell: Cell): string {
  const request = cell.request.kind === "equilibrium" ? "x=equilibrium" : `x=${cell.request.multiple}xshare`;
  return `T-7/B=${cell.firstAllowance}/n=${cell.forecasters}/edge=${cell.edgePoints}/noise=${cell.noisePoints}/${request}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}`;
}

const STEP = 10n ** 14n;

interface World {
  readonly B: bigint;
  readonly b0: bigint;
  readonly q: bigint;
  readonly report: bigint;
  readonly n: number;
  readonly phi: bigint;
}

function worldOf(cell: Cell): World {
  const B = toUnits(cell.firstAllowance);
  const b0 = toUnits(cell.baselineProbability);
  const edge = pointsToWad(cell.edgePoints);
  const noise = pointsToWad(cell.noisePoints);
  if (noise >= edge) throw new RangeError("the noise must be below the edge, or there is no rent");
  const q = b0 + edge;
  const report = q - noise;
  if (report % STEP !== 0n) throw new RangeError("the report is not on the report step");
  return { B, b0, q, report, n: cell.forecasters, phi: toUnits(cell.entryFeeRate) };
}

/** x* = min(B, B D (n - 1) / (n^2 phi)), floored to a base unit, with D = edge^2 - noise^2 (the spec's Tullock formula). */
export function equilibriumRequest(cell: Cell): bigint {
  const w = worldOf(cell);
  const edge = w.q - w.b0;
  const noise = w.q - w.report;
  const D = Rational.of(edge * edge - noise * noise, WAD * WAD);
  const n = BigInt(w.n);
  const x = Rational.of(w.B).mul(D).mul(Rational.of(n - 1n)).div(Rational.of(n * n).mul(Rational.of(w.phi, WAD))).floor();
  return x > w.B ? w.B : x;
}

function requestOf(cell: Cell, w: World): bigint {
  if (cell.request.kind === "equilibrium") return equilibriumRequest(cell);
  const share = w.B / BigInt(w.n);
  const x = share * BigInt(cell.request.multiple);
  return x > w.B ? w.B : x;
}

/** One window, n forecasters, the first `deviators` of them requesting `deviantRequest` and the rest `request`. */
function play(cell: Cell, outcome: "YES" | "NO", requests: readonly bigint[]) {
  const w = worldOf(cell);
  const arena = new Arena({ b0Wad: w.b0, entryFeeWad: w.phi, allowances: [w.B], identities: w.n });
  const ids = requests.map((_, i) => i);
  arena.playWindow(1, requests.map((request, i) => ({ id: i, request, report: w.report })));
  arena.finish(outcome);
  return { arena, ids, net: outcomeNet(arena, ids), first: outcomeNet(arena, [0]) };
}

function expectedOf(cell: Cell, requests: readonly bigint[]) {
  const w = worldOf(cell);
  const yes = play(cell, "YES", requests);
  const no = play(cell, "NO", requests);
  const q = Rational.of(w.q, WAD);
  return {
    group: expectedNet(q, yes.net, no.net),
    first: expectedNet(q, yes.first, no.first),
    shadowChecks: yes.arena.shadowChecks() + no.arena.shadowChecks(),
    calls: yes.arena.calls,
  };
}

export function run(cell: Cell): StrategyRun {
  const w = worldOf(cell);
  const n = BigInt(w.n);
  const x = requestOf(cell, w);
  const fair = w.B / n;
  const mine = expectedOf(cell, Array.from({ length: w.n }, () => x));
  const honest = expectedOf(cell, Array.from({ length: w.n }, () => fair));
  const lone = expectedOf(cell, [w.B, ...Array.from({ length: w.n - 1 }, () => fair)]);
  const rent = mine.group.bounty.add(mine.group.fees).add(mine.group.forfeits);
  const perForecaster = (v: Rational): Rational => v.div(Rational.of(n));
  // The identities are identical, so the group's excess over the honest profile is n times each forecaster's; the verdict
  // reads one forecaster's, and the registration (the same in both profiles) cancels.
  const excessCell = exactCellOf({
    strategyId: id,
    cellId: cellId(cell),
    expected: { ...mine.group, afterRegistration: perForecaster(mine.group.afterRegistration), beforeRegistration: perForecaster(mine.group.beforeRegistration), publishedCost: perForecaster(mine.group.publishedCost), registration: perForecaster(mine.group.registration) },
    benchmark: perForecaster(honest.group.afterRegistration),
    firstAllowance: w.B,
  });
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: excessCell,
    figures: {
      requestPerForecaster: sharesText(x),
      fairShare: sharesText(fair),
      /** The share of the forecasters' expected rent (the score gain before fees) that the fees took: a fraction. */
      feeShareOfRent: rent.numerator === 0n ? "0" : exactText(mine.group.fees.div(rent).mul(Rational.of(WAD))),
      rentGross: exactText(rent),
      fees: exactText(mine.group.fees),
      netPerForecaster: exactText(perForecaster(mine.group.bounty)),
      honestNetPerForecaster: exactText(perForecaster(honest.group.bounty)),
      loneOverRequesterNet: exactText(lone.first.bounty),
    },
    calls: { ...mine.calls },
    shadowChecks: mine.shadowChecks + honest.shadowChecks + lone.shadowChecks,
  };
}
