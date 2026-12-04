// Q13 Task 7, part A: the sponsor's cost under burning (plan section 6, OQ-18, C-11).
//
// The decided rule burns the net loss: the sponsor gets back min(X, X + F + M + L_y - G_y), so its cost at the outcome y is
// max(0, G_y - L_y - F - M) and its expected cost is the sum over y of P(y) x that, with P(YES) = q. The worst case is X (I-1).
// Every sum (G, L, F, M, the refund, the burn) is read from the engine's `BountySettled` event of a played bounty; the formula
// is applied to them and has to reproduce the engine's own refund and burn, or the run throws (a model error is never a count).
//
// Reproduced first: the rain example (spec 4.2.8; criteria.json `sponsorCost.workedExample`).
//
// The six scenarios (A to F) are those of `reopen_cashflow.py`, section 1, and their inputs are the script's: the sponsor's
// money X, the number of forecasters n, the edge d, the noise sigma, whether the collateral earns yield. The script's own "expected
// cost if all n forecasters are as described" is the earlier rule's figure (608 for A, 3,648 for D); it is a closed form
// (the sum over the windows of B_t (d^2 - sigma^2)) and is reproduced from the same inputs (`earlierRuleScript`).
//
// Spec-silent choices (the script is silent on all of them, because it computes an expected value and never plays an outcome):
// 1. The script lets a forecaster earn d^2 - sigma^2 per unit of exposure in EVERY window. The mechanism moves the baseline to
//    the mean report after each window, so that holds only if fresh information of size d arrives before each window. The
//    consistent world is therefore a martingale: the truth q_t starts at b_0 and moves by +s or -s with equal chance before each
//    window, with s = min(d, q - 1%, 99% - q) (the same step in both directions, so it stays a martingale and inside 1% to 99%; it
//    is d except within d of a limit, where the walk is shortened, and it stops at a limit; each result reports the share of paths
//    with a shortened step, and E[G - L] then uses E[s^2], not d^2, in the sum below); the forecasters of window t report
//    q_t +/- sigma (fresh noise, equal chance); the question resolves YES with probability q_T, the last window's truth. In it
//    E[G - L] is the script's sum of B_t (E[s_t^2] - sigma^2), except that the noise of the previous window's mean report
//    (sigma^2 / n) adds to the next window's edge. A report is the truth plus or minus sigma, kept inside 1% to 99% (a report
//    outside is refused by the model). The paths are sampled with the seeded generator in antithetic pairs (a path and its mirror
//    1 - q), and every figure carries a standard error over the pairs. The sampled count is a parameter; the tests use few paths
//    and the recorded run uses many.
// 2. The "revelation" world is the other bound and is exact: the truth is q = b_0 + d from the first window on and the noise of
//    each forecaster has a fixed sign, enumerated by the number of forecasters with a plus sign (the binomial weights). After
//    window 1 the baseline sits at the mean report and the edge is gone, so it is the cheap end of the range. Its closed form
//    is checked in the tests.
// 3. The script's persistent edge cannot be played as one question with a baseline that never moves: eighteen windows of full
//    exposure against a baseline that stays at 50% would owe the forecasters about 17,630 at YES in scenario A, against X = 10,000,
//    which I-1 forbids. The model has no such world, and the consistent one is choice 1.
// 4. P(YES) = q_T. The scenarios have no other probability of their own.
// 5. Each forecaster requests B_t / n in window t (floor), so that the window is filled to the allowance and never over it, with
//    the smallest band that contains the report. The entry fee is 0.02% (the script's "proposal"), b_0 = 50%, 18 windows, the
//    declining schedule B_t = B_1 (18 + 1 - t) / 18 with B_1 = X / max(b_0^2, (1 - b_0)^2) (the script's `proposal`). The model's X
//    is the model's X_min for that B_1: X plus the reserve of 2 base units per window per share of B_1.
// 6. No forecaster misses a reveal (M = 0), so a missed-reveal chance is not an input; the script's p_miss, inference cost, gas
//    and carry are the forecaster's own and reach the sponsor only through M, which is 0 here. "Net to forecasters" is the
//    bounty channel only, G - L - F - M.
// 7. The generation parameter `minAllowance` is set to one base unit for these runs: scenario F's first allowance is 50 shares,
//    which the working floor of 100 shares (SQ3) would refuse; the result says so (`belowWorkingFloor`). The entry-fee bounds are
//    widened to include the swept fee (the grid reaches 0.5%, above the example generation's 0.1% ceiling).
//
// Nothing here decides a verdict and no threshold is written here.

import { pathToFileURL } from "node:url";
import { Rational, type Outcome } from "../../packages/mechanism-model/src/index.ts";
import { Prng } from "./prng.ts";
import { loadRegistration } from "./report.ts";
import { Q13_PARAMS, escrowRequirement } from "./scenarios.ts";
import { sampleStandardDeviation } from "./stats.ts";
import { Arena, bandFor, equalStepAllowances, figure, pointsToWad, toUnits, WAD, type Play } from "./strategies/g1-arena.ts";
import { playSponsored, settledOf, type Settled } from "./strategies/g2-arena.ts";
import * as t13b from "./strategies/t-13b.ts";
import type { Criteria } from "./verdict.ts";

// ---------------------------------------------------------------------------------------------------------------
// The formula
// ---------------------------------------------------------------------------------------------------------------

/** The sums of a settlement, in base units. */
export interface Gross {
  /** G_y */
  readonly gains: bigint;
  /** L_y */
  readonly losses: bigint;
  /** F */
  readonly fees: bigint;
  /** M */
  readonly forfeits: bigint;
}

/** cost(y) = max(0, G_y - L_y - F - M) (plan section 6). */
export function costOf(gross: Gross): bigint {
  const net = gross.gains - gross.losses - gross.fees - gross.forfeits;
  return net > 0n ? net : 0n;
}

export interface OutcomeCost extends Gross {
  readonly outcome: "YES" | "NO";
  /** X */
  readonly escrow: bigint;
  /** What the sponsor pays: X minus its refund. */
  readonly cost: bigint;
  /** min(X, X + F + M + L - G). */
  readonly refund: bigint;
  /** What is burned: the net loss the forecasters bore, F + M + L - G when that is positive. */
  readonly burned: bigint;
  /** What the forecasters get from the bounty after fees and forfeits: G - L - F - M (negative at a net loss). */
  readonly forecastersNet: bigint;
}

/**
 * The cost of a FINAL outcome from the engine's settlement. The formula's refund and burn must equal the engine's own: a
 * difference is a model error and throws. A cost above X would be the solvency guard (I-1) and throws too.
 */
export function outcomeCost(escrow: bigint, settled: Settled): OutcomeCost {
  if (settled.outcome === "INVALID") throw new RangeError("INVALID gives the sponsor X back at no cost: the formula is for a FINAL outcome (YES or NO)");
  const cost = costOf(settled);
  if (cost > escrow) throw new RangeError(`the cost ${cost} is above the escrow ${escrow}: the solvency guard of spec 4.2.8 (I-1)`);
  const refund = escrow - cost;
  const remaining = escrow + settled.fees + settled.forfeits + settled.losses - settled.gains;
  const burned = remaining - refund;
  if (refund !== settled.sponsorRefund) throw new Error(`the formula's refund ${refund} is not the engine's ${settled.sponsorRefund}`);
  if (burned !== settled.burned) throw new Error(`the formula's burn ${burned} is not the engine's ${settled.burned}`);
  return {
    outcome: settled.outcome,
    escrow,
    gains: settled.gains,
    losses: settled.losses,
    fees: settled.fees,
    forfeits: settled.forfeits,
    cost,
    refund,
    burned,
    forecastersNet: settled.gains - settled.losses - settled.fees - settled.forfeits,
  };
}

/** q x yes + (1 - q) x no, exactly. */
const mix = (q: Rational, yes: bigint, no: bigint): Rational => q.mul(Rational.of(yes)).add(Rational.ONE.sub(q).mul(Rational.of(no)));

export interface Expected {
  /** The sponsor's expected cost. */
  readonly cost: Rational;
  /** The forecasters' expected net from the bounty, G - L - F - M. */
  readonly net: Rational;
  /** The expected burn. */
  readonly burn: Rational;
  /** The expected gross edge G - L, before fees: what the earlier rule's script computes. */
  readonly gross: Rational;
  /** The share of the sponsor's expected payment that reaches the forecasters, net over cost; undefined when the cost is 0. */
  readonly share: Rational | undefined;
}

const shareOf = (net: Rational, cost: Rational): Rational | undefined => (cost.equals(Rational.ZERO) ? undefined : net.div(cost));

export function expectedOf(q: Rational, yes: OutcomeCost, no: OutcomeCost): Expected {
  const cost = mix(q, yes.cost, no.cost);
  const net = mix(q, yes.forecastersNet, no.forecastersNet);
  return { cost, net, burn: mix(q, yes.burned, no.burned), gross: mix(q, yes.gains - yes.losses, no.gains - no.losses), share: shareOf(net, cost) };
}

/** The expected cost of a pair of outcomes at q = P(YES). */
export function expectedCost(q: Rational, yes: OutcomeCost, no: OutcomeCost): Rational {
  return expectedOf(q, yes, no).cost;
}

// ---------------------------------------------------------------------------------------------------------------
// The registered figures
// ---------------------------------------------------------------------------------------------------------------

export interface RegisteredSponsorCost {
  readonly scenarios: readonly string[];
  readonly earlierRuleExpectedCost: Readonly<Record<string, number>>;
  readonly workedExample: {
    readonly X: string;
    readonly G_yes: string;
    readonly F: string;
    readonly cost_yes: string;
    readonly cost_no: string;
    readonly expectedCost: string;
  };
}

/** `sponsorCost` of the (amended) criteria, checked for its shape. */
export function registeredSponsorCost(criteria: Criteria): RegisteredSponsorCost {
  const value = criteria["sponsorCost"] as Partial<RegisteredSponsorCost> | undefined;
  if (value === undefined || !Array.isArray(value.scenarios) || value.earlierRuleExpectedCost === undefined || value.workedExample === undefined)
    throw new Error("criteria.json has no usable sponsorCost section");
  for (const key of ["X", "G_yes", "F", "cost_yes", "cost_no", "expectedCost"] as const)
    if (typeof value.workedExample[key] !== "string") throw new Error(`criteria.json sponsorCost.workedExample.${key} is not a string`);
  return value as RegisteredSponsorCost;
}

// ---------------------------------------------------------------------------------------------------------------
// The rain example
// ---------------------------------------------------------------------------------------------------------------

export interface RainExample {
  readonly q: Rational;
  readonly escrow: bigint;
  readonly worstCase: bigint;
  readonly yes: OutcomeCost;
  readonly no: OutcomeCost;
  readonly expected: Expected;
  /** The earlier rule returned the losses: its expected cost is the expected net of the forecasters, with no truncation at 0. */
  readonly earlierRuleModel: Rational;
}

/** The rain example's bounty (the spec's worked example, as `t-13b` plays it) settled at YES and at NO. */
export function rainExample(q: Rational = Rational.of(85n, 100n)): RainExample {
  const config = t13b.configOf(t13b.rainCell());
  const atYes = playSponsored(config, "YES");
  const atNo = playSponsored(config, "NO");
  const yes = outcomeCost(atYes.escrow, atYes.settled);
  const no = outcomeCost(atNo.escrow, atNo.settled);
  const expected = expectedOf(q, yes, no);
  return { q, escrow: atYes.escrow, worstCase: atYes.escrow, yes, no, expected, earlierRuleModel: expected.net };
}

// ---------------------------------------------------------------------------------------------------------------
// The six scenarios
// ---------------------------------------------------------------------------------------------------------------

export interface Scenario {
  readonly id: string;
  readonly label: string;
  /** The sponsor's money X, shares as a decimal string. */
  readonly escrowShares: string;
  readonly forecasters: number;
  /** The edge d, in points. */
  readonly edgePoints: string;
  /** The noise sigma, in points. */
  readonly noisePoints: string;
  readonly yieldBearing: boolean;
}

/** `reopen_cashflow.py`, section 1 (`scen`): the script's inputs, sponsor money 10,000 unless stated. */
export const SCENARIOS: readonly Scenario[] = [
  { id: "A", label: "public-info LLM, 5 rivals, edge 5pt, noise 3pt, yield-bearing", escrowShares: "10000", forecasters: 5, edgePoints: "5", noisePoints: "3", yieldBearing: true },
  { id: "B", label: "same, collateral bears no yield", escrowShares: "10000", forecasters: 5, edgePoints: "5", noisePoints: "3", yieldBearing: false },
  { id: "C", label: "public-info LLM, edge 4pt, noise 7pt", escrowShares: "10000", forecasters: 5, edgePoints: "4", noisePoints: "7", yieldBearing: true },
  { id: "D", label: "private data, edge 10pt, noise 2pt, 2 sharing", escrowShares: "10000", forecasters: 2, edgePoints: "10", noisePoints: "2", yieldBearing: true },
  { id: "E", label: "private data, alone, sponsor 100,000", escrowShares: "100000", forecasters: 1, edgePoints: "10", noisePoints: "2", yieldBearing: true },
  { id: "F", label: "creator-funded at the fee ceiling (12.5), alone", escrowShares: "12.5", forecasters: 1, edgePoints: "10", noisePoints: "2", yieldBearing: true },
];

const DEFAULT_WINDOWS = 18;
const DEFAULT_ENTRY_FEE = "0.0002";
const DEFAULT_B0 = "0.5";
const REPORT_MIN = toUnits("0.01");
const REPORT_MAX = toUnits("0.99");

const clamp = (value: bigint): bigint => (value < REPORT_MIN ? REPORT_MIN : value > REPORT_MAX ? REPORT_MAX : value);

/**
 * The size of the step the truth takes from q: min(d, q - 1%, 99% - q). It is the same upward and downward, so that the truth stays a
 * martingale; clamping only the side that would leave 1% to 99% would shorten one direction and pull the walk inward.
 */
export function stepOf(q: bigint, d: bigint): bigint {
  const room = q - REPORT_MIN < REPORT_MAX - q ? q - REPORT_MIN : REPORT_MAX - q;
  const step = room < d ? room : d;
  return step < 0n ? 0n : step;
}
const rationalOfPoints = (points: string): Rational => Rational.of(pointsToWad(points), WAD);

/** max(b_0^2, (1 - b_0)^2): the escrow per unit of the first allowance. */
function worstLoss(b0: string): Rational {
  const b = Rational.of(toUnits(b0), WAD);
  const other = Rational.ONE.sub(b);
  const a = b.mul(b);
  const c = other.mul(other);
  return a.gt(c) ? a : c;
}

/** B_1 = X / max(b_0^2, (1 - b_0)^2), in base units (rounded down). */
export function firstAllowanceOf(scenario: Scenario, b0: string = DEFAULT_B0): bigint {
  return Rational.of(toUnits(scenario.escrowShares)).div(worstLoss(b0)).floor();
}

/**
 * The script's expected cost under the earlier rule ("expected cost if all n forecasters are as described"): the sum over the
 * windows of B_t (d^2 - sigma^2), with B_t = B_1 (W - t) / W for t = 0 .. W - 1 (n forecasters share each window equally, so n
 * cancels). Base units, exact; negative when the noise exceeds the edge.
 */
export function earlierRuleScript(scenario: Scenario, windows: number = DEFAULT_WINDOWS, b0: string = DEFAULT_B0): Rational {
  const first = Rational.of(toUnits(scenario.escrowShares)).div(worstLoss(b0));
  const d = rationalOfPoints(scenario.edgePoints);
  const s = rationalOfPoints(scenario.noisePoints);
  let total = Rational.ZERO;
  for (let t = 0; t < windows; t++) total = total.add(first.mul(Rational.of(BigInt(windows - t), BigInt(windows))));
  return total.mul(d.mul(d).sub(s.mul(s)));
}

// ---------------------------------------------------------------------------------------------------------------
// Paths: what the forecasters know and report, window by window
// ---------------------------------------------------------------------------------------------------------------

export interface Path {
  /** q_t in WAD: the truth the forecasters of window t know (before their noise). */
  readonly truths: readonly bigint[];
  /** noiseUp[t][i]: forecaster i of window t reports q_t + sigma (true) or q_t - sigma (false). */
  readonly noiseUp: readonly (readonly boolean[])[];
  /** The number of steps of the walk that were shorter than d because the truth was within d of 1% or 99% (0 for a constant truth). */
  readonly shortenedSteps: number;
}

export interface WeightedPath {
  readonly path: Path;
  readonly weight: Rational;
  /** Paths of one group are one sampling unit (a path and its mirror). */
  readonly group: number;
  /** True for a sampled path (a standard error applies), false for an exactly enumerated one. */
  readonly sampled: boolean;
}

export type World = "martingale" | "revelation";

/** The exact world: q = b_0 + d from the first window on, with a fixed sign of noise per forecaster, enumerated by the count of plus signs. */
export function revelationPaths(scenario: Scenario, windows: number, b0: string = DEFAULT_B0): WeightedPath[] {
  const n = scenario.forecasters;
  const q = clamp(toUnits(b0) + pointsToWad(scenario.edgePoints));
  const out: WeightedPath[] = [];
  let choose = 1n;
  for (let k = 0; k <= n; k++) {
    if (k > 0) choose = (choose * BigInt(n - k + 1)) / BigInt(k);
    out.push({
      path: { truths: Array.from({ length: windows }, () => q), noiseUp: Array.from({ length: windows }, () => Array.from({ length: n }, (_, i) => i < k)), shortenedSteps: 0 },
      weight: Rational.of(choose, 2n ** BigInt(n)),
      group: k,
      sampled: false,
    });
  }
  return out;
}

/**
 * The sampled world: q_0 = b_0 and q_t = q_{t-1} +/- s with equal chance, s = min(d, q_{t-1} - 1%, 99% - q_{t-1}) (the same step up and
 * down, so the walk is a martingale and stays inside 1% to 99%; it stops at a limit); fresh noise of sigma per forecaster per
 * window. `count` paths (even) are drawn as antithetic pairs. Each stream is forked from the seed by its name, so a different edge or
 * number of forecasters changes nothing about the draws that remain (common random numbers across a table's cells).
 */
export function martingalePaths(scenario: Scenario, windows: number, count: number, seed: bigint, b0: string = DEFAULT_B0): WeightedPath[] {
  if (!Number.isInteger(count) || count < 2 || count % 2 !== 0) throw new RangeError("the number of sampled paths is even and at least 2 (antithetic pairs)");
  const d = pointsToWad(scenario.edgePoints);
  const root = new Prng(seed);
  const out: WeightedPath[] = [];
  for (let pair = 0; pair < count / 2; pair++) {
    const steps = root.fork(`steps-${pair}`);
    const truths: bigint[] = [];
    let q = toUnits(b0);
    let shortenedSteps = 0;
    for (let t = 0; t < windows; t++) {
      const step = stepOf(q, d);
      if (step < d) shortenedSteps++;
      q = steps.below(2) === 0 ? q - step : q + step;
      truths.push(q);
    }
    const noiseUp: boolean[][] = [];
    for (let t = 0; t < windows; t++) {
      const row: boolean[] = [];
      for (let i = 0; i < scenario.forecasters; i++) row.push(root.fork(`noise-${pair}-${t}-${i}`).below(2) === 0);
      noiseUp.push(row);
    }
    const weight = Rational.of(1n, BigInt(count));
    out.push({ path: { truths, noiseUp, shortenedSteps }, weight, group: pair, sampled: true });
    out.push({ path: { truths: truths.map((x) => WAD - x), noiseUp, shortenedSteps }, weight, group: pair, sampled: true });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Playing a path on the model
// ---------------------------------------------------------------------------------------------------------------

/**
 * The generation parameters of a run: the working floor of `minAllowance` is lowered to one base unit (spec-silent choice 7), and the
 * entry-fee bounds are widened to include the swept fee, so that the whole grid of `entryFeeRate` (0.005% to 0.5%) can be played.
 */
function paramsFor(entryFeeWad: bigint) {
  return {
    ...Q13_PARAMS,
    minAllowance: 1n,
    minEntryFeeWad: entryFeeWad < Q13_PARAMS.minEntryFeeWad ? entryFeeWad : Q13_PARAMS.minEntryFeeWad,
    maxEntryFeeWad: entryFeeWad > Q13_PARAMS.maxEntryFeeWad ? entryFeeWad : Q13_PARAMS.maxEntryFeeWad,
  };
}

export interface WorldOptions {
  readonly windows: number;
  readonly entryFeeRate: string;
  readonly b0?: string;
}

interface Played {
  readonly escrow: bigint;
  readonly cost: OutcomeCost;
  readonly shadowChecks: number;
}

/** One bounty over the path's windows, settled at `outcome`; the cost comes from the engine's settlement. */
export function playPath(scenario: Scenario, path: Path, outcome: "YES" | "NO", options: WorldOptions): Played {
  const b0 = options.b0 ?? DEFAULT_B0;
  const windows = options.windows;
  if (path.truths.length !== windows) throw new RangeError(`the path has ${path.truths.length} windows, the run ${windows}`);
  const sigma = pointsToWad(scenario.noisePoints);
  const n = scenario.forecasters;
  const allowances = equalStepAllowances(firstAllowanceOf(scenario, b0), windows);
  const entryFeeWad = toUnits(options.entryFeeRate);
  const arena = new Arena({ b0Wad: toUnits(b0), entryFeeWad, allowances, identities: n, params: paramsFor(entryFeeWad) });
  if (arena.escrow !== escrowRequirement(toUnits(b0), allowances[0]!, BigInt(windows))) throw new Error("the arena's escrow is not the model's requirement");
  for (let t = 1; t <= windows; t++) {
    const truth = path.truths[t - 1]!;
    const up = path.noiseUp[t - 1]!;
    const request = allowances[t - 1]! / BigInt(n);
    const baseline = arena.baselineBefore(t);
    const plays: Play[] = [];
    for (let i = 0; i < n; i++) {
      const report = clamp(up[i] === true ? truth + sigma : truth - sigma);
      plays.push({ id: i, request, report, band: bandFor(report, baseline) });
    }
    arena.playWindow(t, plays);
  }
  arena.finish(outcome);
  return { escrow: arena.escrow, cost: outcomeCost(arena.escrow, settledOf(arena.events)), shadowChecks: arena.shadowChecks() };
}

export interface WorldResult {
  readonly scenario: Scenario;
  readonly windows: number;
  readonly entryFeeRate: string;
  readonly paths: number;
  /** X, from the model's requirement for the first allowance. */
  readonly escrow: bigint;
  readonly worstCase: bigint;
  readonly firstAllowance: bigint;
  readonly expected: Expected;
  /** The earlier rule's cost on the same plays: the forecasters' expected net, with no truncation at 0. */
  readonly earlierRuleModel: Rational;
  /** The dearest single path-and-outcome the run played, in base units. */
  readonly maxCost: bigint;
  /** The share of the paths (by weight) with at least one shortened step of the walk. */
  readonly shortenedShare: Rational;
  /** Standard errors, in shares, over the sampling units (0 for an exactly enumerated world). */
  readonly standardError: { readonly cost: number; readonly net: number; readonly burn: number; readonly gross: number };
  readonly shadowChecks: number;
}

const sharesNumber = (value: Rational): number => Number((value.numerator * 1_000_000n) / value.denominator) / 1e6 / 1e18;

/** The expected figures over weighted paths: for each path, q_T x the cost at YES + (1 - q_T) x the cost at NO. */
export function evaluateWorld(scenario: Scenario, paths: readonly WeightedPath[], options: WorldOptions): WorldResult {
  if (paths.length === 0) throw new RangeError("no paths");
  let cost = Rational.ZERO;
  let net = Rational.ZERO;
  let burn = Rational.ZERO;
  let gross = Rational.ZERO;
  let maxCost = 0n;
  let shortenedShare = Rational.ZERO;
  let escrow = 0n;
  let shadowChecks = 0;
  const weightSum = paths.reduce((sum, p) => sum.add(p.weight), Rational.ZERO);
  if (!weightSum.equals(Rational.ONE)) throw new RangeError(`the path weights add up to ${weightSum.toString()}, not 1`);
  const perGroup = new Map<number, { weight: Rational; cost: Rational; net: Rational; burn: Rational; gross: Rational }>();
  for (const { path, weight, group } of paths) {
    const yes = playPath(scenario, path, "YES", options);
    const no = playPath(scenario, path, "NO", options);
    escrow = yes.escrow;
    if (path.shortenedSteps > 0) shortenedShare = shortenedShare.add(weight);
    shadowChecks += yes.shadowChecks + no.shadowChecks;
    if (yes.cost.cost > maxCost) maxCost = yes.cost.cost;
    if (no.cost.cost > maxCost) maxCost = no.cost.cost;
    const q = Rational.of(path.truths[path.truths.length - 1]!, WAD);
    const one = expectedOf(q, yes.cost, no.cost);
    cost = cost.add(weight.mul(one.cost));
    net = net.add(weight.mul(one.net));
    burn = burn.add(weight.mul(one.burn));
    gross = gross.add(weight.mul(one.gross));
    const seen = perGroup.get(group) ?? { weight: Rational.ZERO, cost: Rational.ZERO, net: Rational.ZERO, burn: Rational.ZERO, gross: Rational.ZERO };
    perGroup.set(group, {
      weight: seen.weight.add(weight),
      cost: seen.cost.add(weight.mul(one.cost)),
      net: seen.net.add(weight.mul(one.net)),
      burn: seen.burn.add(weight.mul(one.burn)),
      gross: seen.gross.add(weight.mul(one.gross)),
    });
  }
  const sampled = paths.every((p) => p.sampled);
  const errorOf = (pick: (g: { weight: Rational; cost: Rational; net: Rational; burn: Rational; gross: Rational }) => Rational): number => {
    if (!sampled || perGroup.size < 2) return 0;
    const values = [...perGroup.values()].map((g) => sharesNumber(pick(g).div(g.weight)));
    return sampleStandardDeviation(values) / Math.sqrt(values.length);
  };
  const first = firstAllowanceOf(scenario, options.b0 ?? DEFAULT_B0);
  return {
    scenario,
    windows: options.windows,
    entryFeeRate: options.entryFeeRate,
    paths: paths.length,
    escrow,
    worstCase: escrow,
    firstAllowance: first,
    expected: { cost, net, burn, gross, share: shareOf(net, cost) },
    earlierRuleModel: net,
    maxCost,
    shortenedShare,
    standardError: { cost: errorOf((g) => g.cost), net: errorOf((g) => g.net), burn: errorOf((g) => g.burn), gross: errorOf((g) => g.gross) },
    shadowChecks,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------

export interface ScenarioRunOptions {
  readonly world: World;
  readonly windows?: number;
  /** Sampled paths (martingale world; even). */
  readonly paths?: number;
  readonly seed?: bigint;
  readonly entryFeeRate?: string;
  /** The smallest first allowance the generation allows, in shares: from the registered working value (SQ3) when absent. */
  readonly workingFloorShares?: number;
}

export interface ScenarioResult extends WorldResult {
  readonly world: World;
  /** The script's own expected cost under the earlier rule, in base units. */
  readonly earlierRuleScript: Rational;
  /** The first allowance is below the working floor of `minAllowance`: the scenario could not be opened as specified. */
  readonly belowWorkingFloor: boolean;
}

export function runScenario(scenario: Scenario, options: ScenarioRunOptions): ScenarioResult {
  const windows = options.windows ?? DEFAULT_WINDOWS;
  const entryFeeRate = options.entryFeeRate ?? DEFAULT_ENTRY_FEE;
  const paths = options.world === "revelation" ? revelationPaths(scenario, windows) : martingalePaths(scenario, windows, options.paths ?? 200, options.seed ?? 1n);
  const result = evaluateWorld(scenario, paths, { windows, entryFeeRate });
  const floor = options.workingFloorShares ?? loadRegistration().amended.decisions.SQ3.minAllowanceShares;
  return {
    ...result,
    world: options.world,
    earlierRuleScript: earlierRuleScript(scenario, windows),
    belowWorkingFloor: result.firstAllowance < BigInt(floor) * WAD,
  };
}

export type Factor = "forecasters" | "edge" | "entryFee";

export interface CostTableOptions {
  readonly base: Scenario;
  readonly forecasters: readonly number[];
  readonly edges: readonly string[];
  readonly entryFees: readonly string[];
  /** The entry fee of the forecasters and edges rows. */
  readonly entryFeeRate?: string;
  readonly windows?: number;
  readonly paths?: number;
  readonly seed?: bigint;
}

export interface CostTableRow {
  readonly factor: Factor;
  readonly value: string;
  readonly result: ScenarioResult;
}

/** The cost against the number of forecasters, the edge and the entry fee, one factor at a time around `base`, on common random paths. */
export function costTable(options: CostTableOptions): CostTableRow[] {
  const entryFeeRate = options.entryFeeRate ?? DEFAULT_ENTRY_FEE;
  const common = { world: "martingale" as const, ...(options.windows === undefined ? {} : { windows: options.windows }), ...(options.paths === undefined ? {} : { paths: options.paths }), ...(options.seed === undefined ? {} : { seed: options.seed }) };
  const rows: CostTableRow[] = [];
  for (const n of options.forecasters) rows.push({ factor: "forecasters", value: String(n), result: runScenario({ ...options.base, forecasters: n }, { ...common, entryFeeRate }) });
  for (const edge of options.edges) rows.push({ factor: "edge", value: edge, result: runScenario({ ...options.base, edgePoints: edge }, { ...common, entryFeeRate }) });
  for (const fee of options.entryFees) rows.push({ factor: "entryFee", value: fee, result: runScenario(options.base, { ...common, entryFeeRate: fee }) });
  return rows;
}

const money = (value: Rational | bigint): string => figure(value, 2);
const percent = (value: Rational | undefined): string => (value === undefined ? "n/a" : `${figure(value.mul(Rational.of(100n * WAD)), 1)}%`);
const plusMinus = (se: number): string => (se === 0 ? "exact" : `${se.toFixed(1)}`);

const FLOOR_FLAG = "below working floor";

/** The table of section 6: every column it lists, one row per scenario, with the flags and the notes that qualify the columns. */
export function renderScenarioTable(rows: readonly ScenarioResult[]): string {
  const head =
    "| id | world | X, worst case | expected cost (se) | cost / X | expected net to forecasters | expected burn | share that reaches forecasters | earlier rule, script | earlier rule, same plays | paths with a shortened step | flags |";
  const lines = [head, `|${" --- |".repeat(12)}`];
  for (const r of rows) {
    const flags = r.belowWorkingFloor ? `${FLOOR_FLAG} (first allowance ${figure(r.firstAllowance, 2)} shares)` : "";
    lines.push(
      `| ${r.scenario.id} | ${r.world} | ${money(r.worstCase)} | ${money(r.expected.cost)} (${plusMinus(r.standardError.cost)}) | ${percent(r.expected.cost.div(Rational.of(r.worstCase)))} | ${money(r.expected.net)} | ${money(r.expected.burn)} | ${percent(r.expected.share)} | ${money(r.earlierRuleScript)} | ${money(r.earlierRuleModel)} | ${percent(r.shortenedShare)} | ${flags} |`,
    );
  }
  lines.push(
    "",
    "Notes:",
    "- B equals A by construction: the yield on the collateral is not an input to the sponsor's cost, so the two rows are the same run.",
    "- The script's 608 and 3,648 exclude fees (they are the sum over the windows of B_t (d^2 - sigma^2)); the \"same plays\" column is net of F (the forecasters' expected G - L - F - M), so the two columns differ by the fees as well as by the world.",
    `- ${FLOOR_FLAG}: the first allowance is smaller than the registered working floor of \`minAllowance\` (SQ3), so the scenario could not be opened as specified; the run lowers the floor to one base unit.`,
    "- paths with a shortened step: the share of sampled paths where the walk came within d of 1% or 99% and took a shorter step (the same step up and down); 0% in the revelation world.",
  );
  return lines.join("\n");
}

export function renderCostTable(rows: readonly CostTableRow[]): string {
  const label = (factor: Factor): string => (factor === "entryFee" ? "entry fee" : factor);
  const lines = ["| factor | value | expected cost (se) | cost / X | expected net to forecasters | share that reaches forecasters |", `|${" --- |".repeat(6)}`];
  for (const { factor, value, result: r } of rows)
    lines.push(`| ${label(factor)} | ${value} | ${money(r.expected.cost)} (${plusMinus(r.standardError.cost)}) | ${percent(r.expected.cost.div(Rational.of(r.worstCase)))} | ${money(r.expected.net)} | ${percent(r.expected.share)} |`);
  return lines.join("\n");
}

/** The rain example as a short table. */
export function renderRainExample(rain: RainExample): string {
  return [
    "| outcome | G | L | F | M | cost | back to the sponsor | burned |",
    `|${" --- |".repeat(8)}`,
    ...[rain.yes, rain.no].map((o) => `| ${o.outcome} | ${figure(o.gains, 3)} | ${figure(o.losses, 3)} | ${figure(o.fees, 2)} | ${figure(o.forfeits, 2)} | ${figure(o.cost, 3)} | ${figure(o.refund, 3)} | ${figure(o.burned, 3)} |`),
    `expected cost at q = ${rain.q.toString()}: ${figure(rain.expected.cost, 5)}; worst case X = ${figure(rain.worstCase, 2)}`,
  ].join("\n");
}

function main(argv: readonly string[]): number {
  let paths = 200;
  let windows = DEFAULT_WINDOWS;
  let seed = 1n;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[++i];
    if (flag === "--") {
      i--;
      continue;
    }
    if (next === undefined || !/^\d+$/.test(next)) throw new Error(`${String(flag)} needs a non-negative integer`);
    if (flag === "--paths") paths = Number(next);
    else if (flag === "--windows") windows = Number(next);
    else if (flag === "--seed") seed = BigInt(next);
    else throw new Error(`unknown argument ${String(flag)}`);
  }
  const registration = loadRegistration();
  console.log("## The rain example\n");
  console.log(renderRainExample(rainExample()));
  for (const world of ["martingale", "revelation"] as const) {
    console.log(`\n## Six scenarios, ${world} world (${windows} windows${world === "martingale" ? `, ${paths} sampled paths, seed ${seed}` : ""})\n`);
    console.log(renderScenarioTable(SCENARIOS.map((s) => runScenario(s, { world, windows, paths, seed }))));
  }
  const grid = registration.amended.sweeps.entryFeeRate.grid;
  console.log(`\n## Cost against forecasters, edge and entry fee (scenario A around, ${windows} windows, ${paths} sampled paths)\n`);
  console.log(renderCostTable(costTable({ base: SCENARIOS[0]!, forecasters: [1, 2, 5, 10], edges: ["2", "3", "5", "7", "10"], entryFees: grid, windows, paths, seed })));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));

export type { Outcome };
