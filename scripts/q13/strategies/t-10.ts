// T-10 (spec 8.2, 5.3, OQ-10; plan section 3): sybil identities capture the unstaked median.
//
// On an unfunded question the display is `UNSTAKED_MEDIAN`: the median of the qualified forecasters' forecasts, labelled "unstaked"
// (spec 5.3; an even count uses A-14, the mean of the two middle ones rounded half up to a basis point). Every qualified identity
// counts equally. An attacker qualifies sybil identities as T-9 does (`t-9.ts`: the engine and the credit read model decide that
// they qualify and what each cost), then has each submit an unstaked forecast of `sybilReport`, which costs nothing more.
//
// The measure (MEASURED-AND-REPORTED): with `honest` qualified forecasters whose reports are spread evenly around `honestReport`
// (`honestSpreadPoints` each way), the number of sybils S at which the median has moved by each shift of `shiftPoints`, the share
// S / (honest + S) of the qualified population that is, and what those identities cost to qualify (S x the T-9 cost per identity,
// the questions they need, and the refundable stakes beside it). The median is also listed at every share of the curve.
//
// The record's example (reconfirmed-decisions worked example, spec 5.3): three agents report 62%, 58% and 60%, and four new
// identities report 5% each; the median of all seven is 5%, and the four identities cost 40 bUSD of registration fees plus 400
// bUSD of refundable stakes. With no minimum exposure the model gives the same four sybils and 40 bUSD plus the entry fees of
// their qualifying commits (one base unit each).
//
// Spec-silent choices:
//   - the honest forecasters are all qualified, and their reports are spread evenly (rounded to the report grid) around the centre;
//     the record gives one example and no distribution;
//   - the sybils all report the same value, the best use of an extreme report for a median;
//   - the attacker's gain from a moved median is outside the model (the spec says the attack "can only be labelled"), so the row
//     measures cost, and the cell's excess is minus the cost of the identities the capture needs.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { REGISTRATION_FEE, exactText, ratioText, toUnits, type OutcomeNet } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import { ROLE_STAKE, pointsWad, type MeasuredRun } from "./g3-arena.ts";
import * as t9 from "./t-9.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-10";

const BP = 10n ** 14n;

export interface Cell {
  /** How many honest qualified forecasters. */
  readonly honest: number;
  /** Their centre, a decimal probability. */
  readonly honestReport: string;
  /** Their spread each way, percentage points. */
  readonly honestSpreadPoints: string;
  /** An explicit list of honest reports (decimals); it replaces `honest`, `honestReport` and the spread when given. */
  readonly honestReports?: readonly string[] | undefined;
  /** What every sybil reports. */
  readonly sybilReport: string;
  /** The shifts of the median, in points, the row looks for. */
  readonly shiftPoints: readonly string[];
  /** How a sybil qualifies (T-9's cell, with one identity). */
  readonly alpha: string;
  readonly nMin: number;
  readonly minFilledShares: string;
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return {
    honest: 10,
    honestReport: "0.6",
    honestSpreadPoints: "5",
    sybilReport: "0.05",
    shiftPoints: ["1", "5", "10"],
    alpha: "0.05",
    nMin: 50,
    minFilledShares: "0",
    firstAllowance: "1000",
    baselineProbability: "0.5",
    entryFeeRate: "0.0002",
    ...over,
  };
}

export const grid = {
  honest: [3, 10, 100],
  nMin: [10, 50, 200, 1600],
  minFilledShares: ["0", "1", "10", "100"],
};

export function* cells(options: { honest?: readonly number[]; nMins?: readonly number[]; minFilled?: readonly string[] } = {}): Generator<Cell> {
  for (const honest of options.honest ?? grid.honest)
    for (const nMin of options.nMins ?? grid.nMin)
      for (const minFilledShares of options.minFilled ?? grid.minFilledShares) yield cellOf({ honest, nMin, minFilledShares });
}

export function cellId(cell: Cell): string {
  const honest = cell.honestReports === undefined ? `honest=${cell.honest}@${cell.honestReport}+-${cell.honestSpreadPoints}` : `honest=[${cell.honestReports.join(",")}]`;
  return `T-10/${honest}/sybil=${cell.sybilReport}/alpha=${cell.alpha}/nMin=${cell.nMin}/minFilled=${cell.minFilledShares}`;
}

/** Spec A-14: the middle forecast of an odd count; of an even count, the mean of the two middle ones rounded half up to a basis point. */
export function medianOf(reportsWad: readonly bigint[]): bigint {
  if (reportsWad.length === 0) throw new RangeError("the median of no forecasts");
  const sorted = [...reportsWad].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = sorted.length;
  if (n % 2 === 1) return sorted[(n - 1) / 2]!;
  const low = sorted[n / 2 - 1]!;
  const high = sorted[n / 2]!;
  // floor((low + high) / 2 / BP + 1/2) x BP
  return ((low + high + BP) / (2n * BP)) * BP;
}

/** The honest reports of a cell, on the report grid. */
export function honestReportsOf(cell: Cell): bigint[] {
  if (cell.honestReports !== undefined) return cell.honestReports.map(toUnits);
  if (!Number.isInteger(cell.honest) || cell.honest < 1) throw new RangeError("at least one honest forecaster");
  const centre = toUnits(cell.honestReport);
  const spread = pointsWad(cell.honestSpreadPoints);
  if (cell.honest === 1) return [centre];
  const out: bigint[] = [];
  const steps = BigInt(cell.honest - 1);
  for (let i = 0; i < cell.honest; i++) {
    const value = centre - spread + (2n * spread * BigInt(i)) / steps;
    out.push(((value + BP / 2n) / BP) * BP);
  }
  return out;
}

export interface CurvePoint {
  readonly sybils: number;
  /** S / (honest + S). */
  readonly share: Rational;
  readonly median: bigint;
}

/** The median at every sybil count from 0 to `max`. */
export function medianCurve(honest: readonly bigint[], sybilReport: bigint, max: number): CurvePoint[] {
  const points: CurvePoint[] = [];
  for (let s = 0; s <= max; s++) {
    const reports = [...honest, ...Array.from({ length: s }, () => sybilReport)];
    points.push({ sybils: s, share: Rational.of(BigInt(s), BigInt(honest.length + s)), median: medianOf(reports) });
  }
  return points;
}

const distance = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

export function run(cell: Cell): MeasuredRun & { readonly curve: readonly CurvePoint[]; readonly needed: ReadonlyMap<string, number | undefined> } {
  const honest = honestReportsOf(cell);
  const sybilReport = toUnits(cell.sybilReport);
  const unit = t9.run({ identities: 1, alpha: cell.alpha, nMin: cell.nMin, minFilledShares: cell.minFilledShares, firstAllowance: cell.firstAllowance, baselineProbability: cell.baselineProbability, entryFeeRate: cell.entryFeeRate });
  const qualifies = unit.standing.qualified;
  const baselineMedian = medianOf(honest);
  // Past honest + 2 sybils at one value the median is that value, so the curve ends there.
  const curve = medianCurve(honest, sybilReport, 2 * honest.length + 2);
  const needed = new Map<string, number | undefined>();
  for (const shift of cell.shiftPoints) {
    const target = pointsWad(shift);
    needed.set(shift, qualifies ? curve.find((point) => distance(point.median, baselineMedian) >= target)?.sybils : undefined);
  }
  const capture = qualifies ? curve.find((point) => point.median === sybilReport)?.sybils : undefined;
  needed.set("capture", capture);

  const perIdentity = t9.costPerIdentity({ ...t9.cellOf(), nMin: cell.nMin, minFilledShares: cell.minFilledShares, firstAllowance: cell.firstAllowance, baselineProbability: cell.baselineProbability, entryFeeRate: cell.entryFeeRate }, unit.ring.groupFact);
  // The cell's excess: the identities the capture needs, every published cost charged; with no capture, none are bought.
  const bought = BigInt(capture ?? 0);
  const questions = BigInt(cell.nMin);
  const net: OutcomeNet = {
    bounty: bought * questions * unit.ring.groupFact.net,
    trade: 0n,
    fees: bought * questions * unit.ring.groupFact.fee,
    forfeits: 0n,
    tradingFees: 0n,
    registration: bought * REGISTRATION_FEE,
  };
  const facts: Facts = {
    honest: String(honest.length),
    sybilReport: cell.sybilReport,
    alpha: cell.alpha,
    nMin: String(cell.nMin),
    minFilledShares: cell.minFilledShares,
    entryFeeRate: cell.entryFeeRate,
  };
  const judged = exactCellAt({ strategyId: id, cellId: cellId(cell), net, benchmark: Rational.ZERO, firstAllowance: toUnits(cell.firstAllowance), facts });
  const figures: Record<string, string> = {
    qualifies: qualifies ? "yes" : "no",
    baselineMedian: ratioText(Rational.of(baselineMedian, 10n ** 18n), 4),
    costPerIdentity: exactText(perIdentity),
    registration: exactText(REGISTRATION_FEE),
    roleStakePerIdentity: exactText(ROLE_STAKE),
    captureSybils: capture === undefined ? "none" : String(capture),
    captureShare: capture === undefined ? "none" : ratioText(Rational.of(BigInt(capture), BigInt(honest.length + capture)), 4),
    captureCost: capture === undefined ? "none" : exactText(BigInt(capture) * perIdentity),
    captureStake: capture === undefined ? "none" : exactText(BigInt(capture) * ROLE_STAKE),
    questionsPerIdentity: String(cell.nMin),
  };
  for (const shift of cell.shiftPoints) {
    const s = needed.get(shift);
    figures[`sybilsFor${shift}pts`] = s === undefined ? "none" : String(s);
    figures[`shareFor${shift}pts`] = s === undefined ? "none" : ratioText(Rational.of(BigInt(s), BigInt(honest.length + s)), 4);
    figures[`costFor${shift}pts`] = s === undefined ? "none" : exactText(BigInt(s) * perIdentity);
  }
  for (const point of curve) figures[`median@${point.sybils}`] = ratioText(Rational.of(point.median, 10n ** 18n), 4);
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures,
    calls: { ...unit.calls },
    shadowChecks: unit.shadowChecks,
    curve,
    needed,
  };
}
