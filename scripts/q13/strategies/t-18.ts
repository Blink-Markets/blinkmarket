// T-18 (spec 8.2, rule 9, I-8): an honest operator misses reveals (plan section 3).
//
// One honest forecaster with an edge of `edgePoints` over the baseline (it knows the true chance q = b_0 + edge and reports it, in
// a band equal to the edge) commits the whole allowance in a window it fills alone. At each commit it reveals, or it misses its
// reveal and forfeits its deposit on the part that would have filled (spec 4.2.7: the deposit, which here is the worst loss inside
// the band). The model plays the four runs on the engine: reveal and miss, each at YES and at NO. With R the expected net of a
// revealed commit and M the expected net of a missed one (q-weighted over the outcome, the entry fee charged in both), the miss
// rate m that makes the net zero is (1 - m) R + m M = 0, so
//
//     breakEvenMissRate = R / (R - M)        (0 when R <= 0: the commit does not pay even with no miss)
//
// and the net at a miss rate m is (1 - m) R + m M, reported at 0, 1, .. 10% (the plan's "miss rate 0 to 10%").
//
// The spec's figure (4.8% at a 5-point edge, band equal to the edge; proposals 2.4, review script `reopen_mechanism.py` T9) is the
// FIRST-ORDER ratio "expected gain / amount lost on a miss", with no entry fee: d^2 / (the deposit per share) = 0.0025 / 0.0525 =
// 4.76%. That ratio is reported as `specRatio` (gross gain over the forfeit, both read from the engine). The exact break-even
// above is lower: the miss also costs the reveal's gain (the (1 - m) factor, 1/22 = 4.55% with no fee) and the entry fee is paid on
// every commit (4.18% at 0.02%).
//
// Which cell the registered bound judges (amendment of 2026-12-03 to the pass rule in criteria-amendments.json, a user decision):
// the cell of the spec's figure, at an entry fee of 0, where the exact break-even is 1/22 = 0.0455 and passes 0.048 within 0.005.
// The spec states 4.8% as a fee-free first-order figure, so judging the exact break-even at a nonzero fee would compare unlike
// quantities. The fee grid of section 5 (and every other edge, band and baseline) is run and reported as a curve: those runs
// have the `curve` role, carry no `bound` and cannot reach the gate. T-26 and T-49 do not use this judgement: they take each of
// their cells' own exact break-even, at the cell's own fee, as their reference (`economics`).
//
// Spec-silent choices: the registered cell is an edge of 5 points, a band equal to the edge and a baseline of 0.5 (the spec states
// the figure only for "a 5-point edge when the band equals the edge"; its script uses a baseline of 0.5). The spec's 9.1% at 10
// points is the first-order figure of another edge: reported, not judged.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, ratioText, toUnits } from "./g1-arena.ts";
import { TimedWorld, boundRun, hoursToSeconds, pointsWad, type BoundRun } from "./g3-arena.ts";
import { fraction, type BoundCell } from "../verdict.ts";

export const id = "T-18";

export interface Cell {
  /** Shares, decimal. The forecaster requests all of it. */
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  /** The forecaster's edge in percentage points. */
  readonly edgePoints: string;
  /** The declared band in percentage points; the edge when absent. */
  readonly bandPoints?: string | undefined;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { firstAllowance: "1000", baselineProbability: "0.5", entryFeeRate: "0.0002", edgePoints: "5", ...over };
}

/** The cell the registered bound judges: the registered family at an entry fee of 0 (the spec's figure has no fee). */
export function gateCell(over: Partial<Cell> = {}): Cell {
  return cellOf({ ...over, entryFeeRate: "0" });
}

/** The fee grid of plan section 5 (`entryFeeRate`), and the miss rates of the plan's curve. */
export const grid = {
  entryFeeRate: ["0.00005", "0.0001", "0.0002", "0.0005", "0.001", "0.002", "0.005"],
  missRatePercent: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
};

export function* cells(options: { entryFeeRates?: readonly string[]; edges?: readonly string[]; baselines?: readonly string[]; firstAllowances?: readonly string[] } = {}): Generator<Cell> {
  for (const firstAllowance of options.firstAllowances ?? ["1000"])
    for (const baselineProbability of options.baselines ?? ["0.5"])
      for (const edgePoints of options.edges ?? ["5"])
        for (const entryFeeRate of options.entryFeeRates ?? grid.entryFeeRate) yield cellOf({ firstAllowance, baselineProbability, edgePoints, entryFeeRate });
}

export function cellId(cell: Cell): string {
  const band = cell.bandPoints === undefined ? "" : `/band=${cell.bandPoints}`;
  return `T-18/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/edge=${cell.edgePoints}${band}`;
}

/** Whether the cell is in the registered family (4.8% within 0.5 points): a 5-point edge, band equal to the edge, baseline 0.5. */
export function isRegisteredCell(cell: Cell): boolean {
  return toUnits(cell.baselineProbability) === toUnits("0.5") && toUnits(cell.edgePoints) === toUnits("5") && (cell.bandPoints === undefined || toUnits(cell.bandPoints) === toUnits(cell.edgePoints));
}

/** The commit of the cell's honest forecaster, base units: the whole allowance, the true chance as its report, and its band. */
export function commitOf(cell: Cell): { readonly request: bigint; readonly report: bigint; readonly band: bigint } {
  return {
    request: toUnits(cell.firstAllowance),
    report: toUnits(cell.baselineProbability) + pointsWad(cell.edgePoints),
    band: pointsWad(cell.bandPoints ?? cell.edgePoints),
  };
}

export interface Economics {
  /** Expected net of a revealed commit (q-weighted, entry fee charged), base units. */
  readonly reveal: Rational;
  /** Expected net of a missed commit. */
  readonly miss: Rational;
  readonly net: { readonly revealYes: bigint; readonly revealNo: bigint; readonly missYes: bigint; readonly missNo: bigint };
  readonly fee: bigint;
  readonly deposit: bigint;
  /** What the missed commit forfeited (the engine's `kept`). */
  readonly forfeit: bigint;
  /** The lock a revealed commit keeps. */
  readonly lock: bigint;
  /** q = the true chance of YES, the report. */
  readonly q: Rational;
  readonly breakEven: Rational;
  /** The spec's ratio: the gross expected gain over the forfeit. */
  readonly specRatio: Rational;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
}

const memo = new Map<string, Economics>();

/** The four runs of a cell on the engine (cached: the same cell always gives the same numbers). */
export function economics(cell: Cell): Economics {
  const key = cellId(cell);
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const { request, report, band } = commitOf(cell);
  // The commit phase is not under test here; a day each, like the harness's own phases.
  const world = new TimedWorld({ entryFeeRate: cell.entryFeeRate, commitSeconds: hoursToSeconds(24), revealSeconds: hoursToSeconds(24) });
  const play = (reveals: boolean, outcome: "YES" | "NO") => {
    const market = world.market({ b0: cell.baselineProbability, firstAllowance: cell.firstAllowance });
    market.commit(request, report, band);
    if (reveals && market.reveal(market.commitEnd) !== "ok") throw new Error("the engine refused a reveal at the start of the reveal phase");
    market.finish(outcome);
    return { net: market.net(), commit: market.commitState() };
  };
  const revealYes = play(true, "YES");
  const revealNo = play(true, "NO");
  const missYes = play(false, "YES");
  const missNo = play(false, "NO");
  const q = Rational.of(report, 10n ** 18n);
  const weigh = (yes: bigint, no: bigint) => q.mul(Rational.of(yes)).add(Rational.ONE.sub(q).mul(Rational.of(no)));
  const reveal = weigh(revealYes.net, revealNo.net);
  const miss = weigh(missYes.net, missNo.net);
  const breakEven = reveal.lte(Rational.ZERO) ? Rational.ZERO : reveal.div(reveal.sub(miss));
  const fee = revealYes.commit.fee;
  const forfeit = missYes.commit.kept ?? 0n;
  const result: Economics = {
    reveal,
    miss,
    net: { revealYes: revealYes.net, revealNo: revealNo.net, missYes: missYes.net, missNo: missNo.net },
    fee,
    deposit: revealYes.commit.deposit,
    forfeit,
    lock: revealYes.commit.kept ?? 0n,
    q,
    breakEven,
    specRatio: forfeit === 0n ? Rational.ZERO : reveal.add(Rational.of(fee)).div(Rational.of(forfeit)),
    calls: { ...world.calls },
    shadowChecks: world.shadowChecks(),
  };
  memo.set(key, result);
  return result;
}

/** The net of an operator that misses at rate `missRate`, base units. */
export function netAt(e: Economics, missRate: Rational): Rational {
  return Rational.ONE.sub(missRate).mul(e.reveal).add(missRate.mul(e.miss));
}

export interface Run18 extends BoundRun {
  /** The exact break-even miss rate of the cell. */
  readonly breakEven: Rational;
}

/** Whether the cell is judged: the registered family at an entry fee of 0 (a gate run); every other cell is a curve cell. */
export function isGateCell(cell: Cell): boolean {
  return isRegisteredCell(cell) && toUnits(cell.entryFeeRate) === 0n;
}

export function run(cell: Cell): Run18 {
  const e = economics(cell);
  const registered = isRegisteredCell(cell);
  const gate = isGateCell(cell);
  const bound: BoundCell | undefined = gate
    ? {
        strategyId: id,
        cellId: cellId(cell),
        metric: "breakEvenMissRate",
        value: fraction(e.breakEven.numerator, e.breakEven.denominator),
        invariantViolations: 0,
        zeroToleranceViolations: 0,
      }
    : undefined;
  const figures: Record<string, string> = {
    breakEven: ratioText(e.breakEven, 6),
    specRatio: ratioText(e.specRatio, 6),
    netReveal: exactText(e.reveal),
    netMiss: exactText(e.miss),
    fee: exactText(e.fee),
    deposit: exactText(e.deposit),
    forfeit: exactText(e.forfeit),
    lock: exactText(e.lock),
    /** The expected gross gain of a revealed commit (before its fee): the numerator of the spec's ratio. */
    grossGain: exactText(e.reveal.add(Rational.of(e.fee))),
    registeredCell: registered ? "yes" : "no",
  };
  for (const percent of grid.missRatePercent) figures[`net@${percent}%`] = exactText(netAt(e, Rational.of(BigInt(percent), 100n)));
  return boundRun(gate ? "gate" : "curve", bound, { strategyId: id, cellId: cellId(cell), figures, calls: e.calls, shadowChecks: e.shadowChecks, breakEven: e.breakEven });
}
