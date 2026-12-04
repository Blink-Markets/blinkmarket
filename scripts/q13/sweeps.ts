// Q13 Task 7, part B: the parameter sweeps of plan section 5 (spec 6, "set by simulation").
//
// Each sweep runs the Task 6 strategies that bind its parameter over the registered grid (criteria.json `sweeps`), keeps every
// row of the curve, and applies the picking rule of section 5 by code. A strategy is never re-implemented here: a row is a run of
// the strategy's own `run`, judged by `judgeExact` or `judgeBound` under the criteria passed in (the amended registration). A
// picking rule never contains a threshold either: its constants come from criteria.json.
//
// "The sweeps never pick a value that makes a strategy FAIL" (section 5, criteria.json `sweeps.rule`): a row whose strategy cells
// do not all pass the gate (`passesGate`) is not a candidate, and when no grid value qualifies the pick is `undefined` and the
// report says so (the user decides). Every count is a parameter (the options of each sweep); the defaults are the strategies' own
// grids, and a test runs far fewer.
//
// Parameters that need the user's approval (`minAllowance`, `maxFundingLead`, `minEscrowAdd`, `minCommitDeposit`, criteria.json
// `needsUserApproval`) are reported as PROPOSALS, never as settled values. The credit parameters are curves only, and the long and
// short bucket boundary is not set here (it needs the first experiment's horizons, record 12.11).
//
// Spec-silent choices (section 5 gives the rule, not these inputs):
//   - entryFeeRate. The pin whose cost the rule reads is the spec's: 9 x B (T-6: it moves the baseline only to 0.52 and costs
//     9 phi B = 72 at B = 40,000, phi = 0.02%), at the first window. "T-6 passes" means every T-6 cell of the options at that fee is
//     judged PASS; "keeps G1 true" adds every T-7 cell of the options. Two honest forecasters share a 5-point edge: each requests
//     its fair share (a multiple of 1 in T-7), and the share they keep is 1 minus the fees' share of the rent, taken at the worst
//     noise of the T-7 grid (the spec's example uses 3 points), so a lower noise cannot hide a failing fee. sqrt(phi) is compared
//     exactly, as phi <= (limit / 100)^2.
//   - forecastCommitSeconds. The reference agents' polling interval is read from their sources (`readReferencePolling`): the
//     slowest is the forecaster's idle re-list (`WINDOW_RECHECK_SECONDS`, 30 s), and the loop's own period is `TICK_MS` (2 s). An
//     agent notices a window that has opened at a uniformly random time within `pollingMultiple` times that interval, so the share
//     of honest commits that land inside a phase of `phase` seconds is min(1, phase / (pollingMultiple x interval)); the engine
//     decides where the phase ends (a commit one second before commitEnd is taken, one at commitEnd is refused: `WindowNotOpen`).
//     T-20 does not take the commit phase as an input (its counted bound is the same at every length), so it is not re-run.
//   - forecastRevealSeconds. The reveal curve is T-26's at the accepted outage (SQ2: 6 hours) and the agents' retry interval of
//     15 minutes (T-26's placeholder; 5 and 60 minutes are reported), at both entry-fee picks; a phase qualifies only if it
//     qualifies at every fee. The gate objects are built from these picks (`revealGates`).
//   - maxWindows. A row is a window count T of the grid; its cells are T-1 at T windows, T-2 and T-3 at the published safe depth with
//     the drag in every window, T-5 at T windows, and the T-42 shapes that fit in T windows. The safe depth by T is reported.
//   - minAllowanceStepBps. The schedule falls by exactly the step each window (the slowest fall the engine takes at that step), the
//     drag is in window 1, the safe depth is read from the Q19 query at phi_min and B_1 = the minAllowance pick (the working value
//     when none), with the maker of T-2 (half spread 3 points, trading fee 1%, true chance = baseline = 50%). The safe depth of
//     the rule is floored to a base unit and compared with 1% of B_1.
//
// Nothing here decides a verdict and no threshold is written here.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Rational } from "../../packages/mechanism-model/src/index.ts";
import { loadRegistration } from "./report.ts";
import { judgeBound, judgeExact, passesGate, type Criteria, type Verdict } from "./verdict.ts";
import { WAD, exactText, figure, ratioText, rationalOf, toUnits, type StrategyRun } from "./strategies/g1-arena.ts";
import { TimedWorld, hoursToSeconds } from "./strategies/g3-arena.ts";
import { economics } from "./strategies/t-18.ts";
import * as t1 from "./strategies/t-1.ts";
import * as t2 from "./strategies/t-2.ts";
import * as t26 from "./strategies/t-26.ts";
import * as t3 from "./strategies/t-3.ts";
import * as t42 from "./strategies/t-42.ts";
import * as t44 from "./strategies/t-44.ts";
import * as t45 from "./strategies/t-45.ts";
import * as t48 from "./strategies/t-48.ts";
import * as t49 from "./strategies/t-49.ts";
import * as t5 from "./strategies/t-5.ts";
import * as t9 from "./strategies/t-9.ts";
import * as t10 from "./strategies/t-10.ts";
import type { StakeShape } from "./strategies/g4-arena.ts";
import * as t6 from "./strategies/t-6.ts";
import * as t7 from "./strategies/t-7.ts";

// ---------------------------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------------------------

/** The constants of a sweep in criteria.json (`sweeps.<name>.constants`), whose type the loader does not describe. */
function constantsOf(criteria: Criteria, name: keyof Criteria["sweeps"]): Readonly<Record<string, unknown>> {
  const sweep = criteria.sweeps[name] as { readonly constants?: Readonly<Record<string, unknown>> };
  if (sweep.constants === undefined) throw new Error(`criteria.json holds no constants for the sweep ${String(name)}`);
  return sweep.constants;
}

function textConstant(constants: Readonly<Record<string, unknown>>, key: string): string {
  const value = constants[key];
  if (typeof value !== "string") throw new Error(`criteria.json holds no text constant ${key}`);
  return value;
}

function numberConstant(constants: Readonly<Record<string, unknown>>, key: string): number {
  const value = constants[key];
  if (typeof value !== "number") throw new Error(`criteria.json holds no number constant ${key}`);
  return value;
}

/** The cells of a strategy at which G1 does not hold: the verdicts the gate does not pass. */
export interface CellTally {
  readonly cells: number;
  readonly notPassing: readonly { readonly cellId: string; readonly verdict: Verdict; readonly reason: string }[];
}

function tally(runs: Iterable<Pick<StrategyRun, "cell">>, criteria: Criteria): CellTally {
  let cells = 0;
  const notPassing: { cellId: string; verdict: Verdict; reason: string }[] = [];
  for (const run of runs) {
    cells += 1;
    const judged = judgeExact(run.cell, criteria);
    if (!passesGate(judged.verdict)) notPassing.push({ cellId: judged.cellId, verdict: judged.verdict, reason: judged.reason });
  }
  return { cells, notPassing };
}

const holds = (t: CellTally): boolean => t.notPassing.length === 0;

/** At most `limit` of the items, evenly spaced and always including the first and the last (all of them when `limit` is absent). */
function thin<T>(items: readonly T[], limit: number | undefined): T[] {
  if (limit === undefined || items.length <= limit) return [...items];
  if (limit < 1 || !Number.isInteger(limit)) throw new RangeError("a limit is a positive whole number");
  if (limit === 1) return [items[0]!];
  return Array.from({ length: limit }, (_, i) => items[Math.round((i * (items.length - 1)) / (limit - 1))]!);
}

/** A decimal text compared as a number: the grid's order, from the smallest. */
const byValue = (a: string, b: string): number => {
  const x = toUnits(a);
  const y = toUnits(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

// ---------------------------------------------------------------------------------------------------------------
// entryFeeRate (phi_min, phi_max; OQ-2)
// ---------------------------------------------------------------------------------------------------------------

/** The spec's pin (T-6): 9 x B, which holds the baseline at 0.52 and costs 9 phi B. */
export const PIN_MULTIPLE = 9;

export interface EntryFeeOptions {
  /** The fees to sweep; the grid of criteria.json when absent. */
  readonly grid?: readonly string[];
  readonly t6?: { readonly firstAllowances?: readonly string[]; readonly windows?: readonly number[]; readonly pinMultiples?: readonly number[] };
  readonly t7?: {
    readonly forecasters?: readonly number[];
    readonly edges?: readonly string[];
    readonly noises?: readonly string[];
    readonly multiples?: readonly (number | "equilibrium")[];
  };
}

export interface EntryFeeRow {
  readonly phi: string;
  readonly t6: CellTally;
  readonly t7: CellTally;
  /** What the spec's 9 x B pin costs at the first window, as a fraction of B. */
  readonly pinCostFractionOfB: Rational;
  /** The share of the gross reward two honest forecasters at a 5-point edge keep, at the worst noise of the T-7 grid. */
  readonly honestKeep: Rational;
  /** sqrt(phi) in points, to one place (display only). */
  readonly sqrtPhiPoints: string;
  readonly sqrtPhiWithinMax: boolean;
}

export interface EntryFeeConstants {
  readonly minPinCostFractionOfB: string;
  readonly honestShareOfGrossMin: string;
}

export function entryFeeConstants(criteria: Criteria): EntryFeeConstants {
  const c = constantsOf(criteria, "entryFeeRate");
  return { minPinCostFractionOfB: textConstant(c, "minPinCostFractionOfB"), honestShareOfGrossMin: textConstant(c, "honestShareOfGrossMin") };
}

type T7Options = NonNullable<EntryFeeOptions["t7"]>;

/** The T-7 cells of the options at one fee. */
function t7CellsAt(phi: string, o7: T7Options): t7.Cell[] {
  return [...t7.cells()].filter(
    (cell) =>
      cell.entryFeeRate === phi &&
      (o7.forecasters === undefined || o7.forecasters.includes(cell.forecasters)) &&
      (o7.edges === undefined || o7.edges.includes(cell.edgePoints)) &&
      (o7.noises === undefined || o7.noises.includes(cell.noisePoints)) &&
      (o7.multiples === undefined || o7.multiples.includes(cell.request.kind === "equilibrium" ? "equilibrium" : cell.request.multiple)),
  );
}

/** Every fee of the grid with its T-6 and T-7 cells judged and the three quantities of the rule measured. */
export function entryFeeRows(criteria: Criteria, options: EntryFeeOptions = {}): EntryFeeRow[] {
  const c = constantsOf(criteria, "entryFeeRate");
  const honestForecasters = numberConstant(c, "honestForecasters");
  const edgePoints = String(numberConstant(c, "edgePoints"));
  const sqrtLimit = numberConstant(c, "sqrtPhiMaxPoints");
  const grid = options.grid ?? criteria.sweeps.entryFeeRate.grid;
  const o6 = options.t6 ?? {};
  const o7 = options.t7 ?? {};
  const measureAllowance = (o6.firstAllowances ?? t6.grid.firstAllowance)[0]!;
  const sqrtLimitSquared = Rational.of(BigInt(sqrtLimit * sqrtLimit), 10_000n);
  return grid.map((phi) => {
    const t6Cells = [...t6.cells()].filter(
      (cell) =>
        cell.entryFeeRate === phi &&
        (o6.firstAllowances === undefined || o6.firstAllowances.includes(cell.firstAllowance)) &&
        (o6.windows === undefined || o6.windows.includes(cell.windows)) &&
        (o6.pinMultiples === undefined || o6.pinMultiples.includes(cell.pinMultiple)),
    );
    const t7Cells = t7CellsAt(phi, o7);
    const pin = t6.run({ firstAllowance: measureAllowance, windows: 1, entryFeeRate: phi, baselineProbability: "0.5", honestReport: "0.7", pinMultiple: PIN_MULTIPLE });
    const pinFees = Rational.of(toUnits(pin.figures["pinFeesFirstWindow"]!), WAD);
    // Two honest forecasters at the 5-point edge, each requesting its fair share (a multiple of 1), at every noise below the edge.
    let keep: Rational | undefined;
    for (const noisePoints of t7.grid.noisePoints) {
      if (toUnits(noisePoints) >= toUnits(edgePoints) || (o7.noises !== undefined && !o7.noises.includes(noisePoints))) continue;
      const run = t7.run({ firstAllowance: t7.grid.firstAllowance[0]!, entryFeeRate: phi, baselineProbability: "0.5", forecasters: honestForecasters, edgePoints, noisePoints, request: { kind: "multiple", multiple: 1 } });
      const share = Rational.ONE.sub(rationalOf(run.figures["feeShareOfRent"]!));
      if (keep === undefined || share.lt(keep)) keep = share;
    }
    if (keep === undefined) throw new RangeError("no noise below the edge: the honest share cannot be measured");
    return {
      phi,
      t6: tally(t6Cells.map((cell) => t6.run(cell)), criteria),
      t7: tally(t7Cells.map((cell) => t7.run(cell)), criteria),
      pinCostFractionOfB: pinFees.div(Rational.of(toUnits(measureAllowance), WAD)),
      honestKeep: keep,
      sqrtPhiPoints: (Math.sqrt(Number(phi)) * 100).toFixed(1),
      sqrtPhiWithinMax: rationalOf(phi).lte(sqrtLimitSquared),
    };
  });
}

/**
 * phi_min: the smallest value at which T-6 passes, a pin costs at least `minPinCostFractionOfB` of B and G1 holds (T-7 too).
 * phi_max: the largest at which the honest forecasters keep at least `honestShareOfGrossMin`, sqrt(phi) is within the limit and G1
 * holds. Both lines are inclusive. A value that makes a strategy FAIL is never a candidate; `undefined` when none qualifies.
 */
export function chooseEntryFee(rows: readonly EntryFeeRow[], constants: EntryFeeConstants): { readonly phiMin: string | undefined; readonly phiMax: string | undefined } {
  const sorted = [...rows].sort((a, b) => byValue(a.phi, b.phi));
  const minPin = rationalOf(constants.minPinCostFractionOfB);
  const minKeep = rationalOf(constants.honestShareOfGrossMin);
  const g1 = (row: EntryFeeRow): boolean => holds(row.t6) && holds(row.t7);
  const phiMin = sorted.find((row) => g1(row) && row.pinCostFractionOfB.gte(minPin))?.phi;
  const phiMax = [...sorted].reverse().find((row) => g1(row) && row.honestKeep.gte(minKeep) && row.sqrtPhiWithinMax)?.phi;
  return { phiMin, phiMax };
}


/** A T-7 cell that does not pass at the fee above phi_max, with the figures the model measured in it. */
export interface FailingFeeCell {
  readonly cellId: string;
  readonly forecasters: number;
  readonly edgePoints: string;
  readonly noisePoints: string;
  readonly requestPerForecaster: string;
  readonly fairShare: string;
  /** Expected net of one forecaster at the cell's own request (the equilibrium request), and in the all-honest profile. */
  readonly netPerForecaster: string;
  readonly honestNetPerForecaster: string;
  /** The edge is below sqrt(phi): plan section 5 calls such an edge "not worth reporting". */
  readonly edgeBelowSqrtPhi: boolean;
}

/** Why the smallest grid fee above phi_max is not the pick, with every figure computed from the model's cells. */
export interface EntryFeeAlternative {
  readonly phi: string;
  readonly sqrtPhiPoints: string;
  readonly honestKeep: Rational;
  readonly t7Cells: number;
  readonly failing: readonly FailingFeeCell[];
  readonly allNetsNegative: boolean;
  /** The T-7 cells at the 5-point edge, and how many of them do not pass. */
  readonly fivePointEdge: { readonly cells: number; readonly notPassing: number };
  /** The grid fees above the alternative: the honest share each keeps and whether it is below the rule's line. */
  readonly above: readonly { readonly phi: string; readonly honestKeep: Rational; readonly belowKeepLine: boolean }[];
}

/**
 * The first grid fee above phi_max, when T-7 is what excludes it: the failing cells re-run for the figures the report shows. Never
 * changes a pick or a verdict; `undefined` when there is no phi_max or no fee above it.
 */
export function entryFeeAlternative(criteria: Criteria, rows: readonly EntryFeeRow[], phiMax: string | undefined, options: EntryFeeOptions = {}): EntryFeeAlternative | undefined {
  if (phiMax === undefined) return undefined;
  const constants = entryFeeConstants(criteria);
  const edgePoints = String(numberConstant(constantsOf(criteria, "entryFeeRate"), "edgePoints"));
  const sorted = [...rows].sort((a, b) => byValue(a.phi, b.phi));
  const higher = sorted.filter((row) => byValue(row.phi, phiMax) > 0);
  const row = higher[0];
  if (row === undefined) return undefined;
  const o7 = options.t7 ?? {};
  const cells = t7CellsAt(row.phi, o7);
  const failingIds = new Set(row.t7.notPassing.map((cell) => cell.cellId));
  const failing: FailingFeeCell[] = [];
  let five = 0;
  let fiveNotPassing = 0;
  for (const cell of cells) {
    const id = t7.cellId(cell);
    const fails = failingIds.has(id);
    if (cell.edgePoints === edgePoints) {
      five += 1;
      if (fails) fiveNotPassing += 1;
    }
    if (!fails) continue;
    const run = t7.run(cell);
    const edge = Rational.of(toUnits(cell.edgePoints), 100n * WAD);
    failing.push({
      cellId: id,
      forecasters: cell.forecasters,
      edgePoints: cell.edgePoints,
      noisePoints: cell.noisePoints,
      requestPerForecaster: run.figures["requestPerForecaster"]!,
      fairShare: run.figures["fairShare"]!,
      netPerForecaster: run.figures["netPerForecaster"]!,
      honestNetPerForecaster: run.figures["honestNetPerForecaster"]!,
      edgeBelowSqrtPhi: edge.mul(edge).lt(rationalOf(row.phi)),
    });
  }
  const minKeep = rationalOf(constants.honestShareOfGrossMin);
  return {
    phi: row.phi,
    sqrtPhiPoints: row.sqrtPhiPoints,
    honestKeep: row.honestKeep,
    t7Cells: cells.length,
    failing,
    allNetsNegative: failing.length > 0 && failing.every((f) => toUnits(f.netPerForecaster) < 0n && toUnits(f.honestNetPerForecaster) < 0n),
    fivePointEdge: { cells: five, notPassing: fiveNotPassing },
    above: higher.slice(1).map((r) => ({ phi: r.phi, honestKeep: r.honestKeep, belowKeepLine: r.honestKeep.lt(minKeep) })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// forecastCommitSeconds (OQ-5)
// ---------------------------------------------------------------------------------------------------------------

/** What the reference agents' sources say about how often they look (read, never typed in). */
export interface ReferencePolling {
  /** The loop's period: every role's tick runs once per period (`TICK_MS`). */
  readonly tickSeconds: number;
  readonly tickSource: string;
  /** The slowest a reference forecaster looks at an idle market again (`WINDOW_RECHECK_SECONDS`). */
  readonly slowestSeconds: number;
  readonly slowestSource: string;
}

const TICK_SOURCE = "examples/agents/src/main.ts";
const SLOWEST_SOURCE = "examples/agents/src/roles/forecaster.ts";

function constantOf(text: string, pattern: RegExp, name: string): number {
  const match = pattern.exec(text);
  if (match === null) throw new Error(`the reference agents' source holds no ${name} constant: the polling interval is not read from it`);
  return Number(match[1]);
}

/** Reads the reference agents' polling interval from `examples/agents` (the texts are parameters for a test; the sources are the default). */
export function readReferencePolling(texts: { readonly tickText?: string; readonly slowestText?: string } = {}): ReferencePolling {
  const tickText = texts.tickText ?? readFileSync(new URL("../../examples/agents/src/main.ts", import.meta.url), "utf8");
  const slowestText = texts.slowestText ?? readFileSync(new URL("../../examples/agents/src/roles/forecaster.ts", import.meta.url), "utf8");
  return {
    tickSeconds: constantOf(tickText, /^const TICK_MS = (\d+);/m, "TICK_MS") / 1000,
    tickSource: TICK_SOURCE,
    slowestSeconds: constantOf(slowestText, /^export const WINDOW_RECHECK_SECONDS = (\d+);/m, "WINDOW_RECHECK_SECONDS"),
    slowestSource: SLOWEST_SOURCE,
  };
}

export interface CommitConstants {
  readonly honestCommitSuccessMin: string;
  readonly pollingMultiple: number;
}

export function commitConstants(criteria: Criteria): CommitConstants {
  const c = constantsOf(criteria, "forecastCommitHours");
  return { honestCommitSuccessMin: textConstant(c, "honestCommitSuccessMin"), pollingMultiple: numberConstant(c, "pollingMultiple") };
}

export interface CommitRow {
  readonly hours: number;
  /** The commit phase as the engine holds it, seconds. */
  readonly phaseSeconds: bigint;
  /** The engine took a commit one second before the phase's end. */
  readonly lastSecondTaken: boolean;
  /** The engine's answer to a commit at the phase's end. */
  readonly refusedAtEnd: string;
  /** The share of honest commits that land inside the phase: min(1, phase / (pollingMultiple x interval)). */
  readonly success: Rational;
}

/**
 * One row per phase length of the grid. An agent that polls every `pollingSeconds` notices a window that has opened at a uniformly
 * random time within `pollingMultiple` times that, and commits at once; the commits that land inside the phase are the honest
 * successes. Where the phase ends is the engine's answer: a commit one second before commitEnd is taken and one at commitEnd is
 * refused, each in a market of its own (a refused action leaves no trace).
 */
export function commitRows(criteria: Criteria, pollingSeconds: number): CommitRow[] {
  const { pollingMultiple } = commitConstants(criteria);
  if (!(pollingSeconds > 0)) throw new RangeError("a polling interval is positive");
  const lateness = Rational.of(BigInt(Math.round(pollingSeconds * pollingMultiple * 1000)), 1000n);
  return criteria.sweeps.forecastCommitHours.grid.map((hours) => {
    const world = new TimedWorld({ entryFeeRate: "0.0002", commitSeconds: hoursToSeconds(hours), revealSeconds: hoursToSeconds(1) });
    const spec = { b0: "0.5", firstAllowance: "1000" } as const;
    const engine = world.world.integer.engine;
    const commitAt = (market: ReturnType<TimedWorld["market"]>, time: bigint, expect: Parameters<TimedWorld["step"]>[1]): string => {
      const baseline = market.baseline();
      const salt = `0x${"11".repeat(32)}`;
      const outcome = world.step(
        {
          type: "commit",
          marketId: market.marketId,
          sender: market.account,
          now: world.at(time),
          window: 1n,
          request: toUnits("100"),
          bandWad: 10n ** 14n,
          commitment: engine.commitmentOf(market.marketId, 1n, market.account, baseline, salt),
        },
        expect,
      );
      return outcome.integer;
    };
    const last = world.market(spec);
    const takenLast = commitAt(last, last.commitEnd - 1n, { kind: "ok" }) === "ok";
    const end = world.market(spec);
    const refused = commitAt(end, end.commitEnd, { kind: "revert", names: ["WindowNotOpen"] });
    const phase = end.commitEnd - end.commitStart;
    const share = Rational.of(phase).div(lateness);
    return { hours, phaseSeconds: phase, lastSecondTaken: takenLast, refusedAtEnd: refused, success: share.gt(Rational.ONE) ? Rational.ONE : share };
  });
}

/** The smallest phase of the grid with at least `minSuccess` honest commit success (inclusive); undefined when none has it. */
export function chooseCommitHours(rows: readonly CommitRow[], minSuccess: string): number | undefined {
  const line = rationalOf(minSuccess);
  return [...rows].sort((a, b) => a.hours - b.hours).find((row) => row.lastSecondTaken && row.success.gte(line))?.hours;
}

// ---------------------------------------------------------------------------------------------------------------
// forecastRevealSeconds (OQ-19) and the gate objects of T-26 and T-49
// ---------------------------------------------------------------------------------------------------------------

/** One curve per fee into one: a phase qualifies only if it qualifies at every fee, so the row of a phase is a failing one if any fee has it. */
export function mergeRevealCurves(curves: readonly (readonly t26.CurveRow[])[]): t26.CurveRow[] {
  const first = curves[0];
  if (first === undefined) return [];
  const phases = first.map((row) => row.revealHours).join(",");
  for (const curve of curves) if (curve.map((row) => row.revealHours).join(",") !== phases) throw new RangeError("the curves must have the same phases");
  return first.map((row, index) => {
    const rows = curves.map((curve) => curve[index]!);
    return rows.find((r) => !r.ok) ?? row;
  });
}

export interface RevealOptions {
  /** The entry fees the gates are built at: phi_min and phi_max. */
  readonly fees: readonly string[];
  /** The phases to try; the grid of criteria.json when absent. */
  readonly hours?: readonly number[];
  /** The agents' retry interval, minutes (T-26's placeholder, 15, when absent). */
  readonly retryMinutes?: number;
  readonly slotMinutes?: number;
  readonly offsets?: number;
  readonly agent?: { readonly drops?: readonly string[]; readonly margins?: readonly number[]; readonly resends?: readonly number[] };
}

export interface GateVerdict {
  readonly strategyId: string;
  readonly cellId: string;
  readonly metric: string;
  readonly verdict: Verdict;
  readonly reason: string;
}

export interface RevealResult {
  readonly fees: readonly string[];
  readonly retryMinutes: number;
  /** T-26's curve at the accepted outage, by fee. */
  readonly curves: Readonly<Record<string, readonly t26.CurveRow[]>>;
  readonly revealHours: number | undefined;
  readonly agentRows: readonly t49.AgentRow[];
  readonly agent: { readonly resends: number; readonly marginBlocks: number } | undefined;
  /** The gate objects, one per fee, built from the criteria constants and the two picks; empty when there is no pick. */
  readonly t26Gates: readonly t26.Gate[];
  readonly t49Gates: readonly t49.Gate[];
  /** Every gate cell, judged by `judgeBound`. */
  readonly gateVerdicts: readonly GateVerdict[];
  /** The pick at the other retry intervals of T-26's grid (the agents' interval is a placeholder). */
  readonly otherRetries: readonly { readonly retryMinutes: number; readonly revealHours: number | undefined }[];
  /** What the longer phase costs: the next window waits for it, and a commit's deposit is held through it. */
  readonly cost: { readonly phaseHours: number; readonly depositHeld: string } | undefined;
}

export function revealRule(criteria: Criteria): t26.RevealRule {
  const c = constantsOf(criteria, "forecastRevealHours");
  const outageToleranceHours = numberConstant(c, "outageToleranceHours");
  // The accepted outage is SQ2's; a gate built on another number would judge a different question.
  if (outageToleranceHours !== criteria.decisions.SQ2.revealOutageToleranceHours) throw new Error("the sweep's outage tolerance is not SQ2's");
  return { outageToleranceHours, resendIntervals: numberConstant(c, "resendIntervals") };
}

export function revealSweep(criteria: Criteria, options: RevealOptions): RevealResult {
  const rule = revealRule(criteria);
  const hours = options.hours ?? criteria.sweeps.forecastRevealHours.grid;
  const retryMinutes = options.retryMinutes ?? t26.cellOf().retryMinutes;
  const shape = { ...(options.slotMinutes === undefined ? {} : { slotMinutes: options.slotMinutes }), ...(options.offsets === undefined ? {} : { offsets: options.offsets }) };
  const curvesAt = (retry: number): Record<string, t26.CurveRow[]> =>
    Object.fromEntries(options.fees.map((fee) => [fee, t26.revealCurve(t26.cellOf({ ...shape, entryFeeRate: fee, retryMinutes: retry }), hours, rule, criteria)]));
  const curves = curvesAt(retryMinutes);
  const revealHours = t26.chooseRevealHours(mergeRevealCurves(Object.values(curves)));
  const otherRetries = t26.grid.retryMinutes
    .filter((retry) => retry !== retryMinutes)
    .map((retry) => ({ retryMinutes: retry, revealHours: t26.chooseRevealHours(mergeRevealCurves(Object.values(curvesAt(retry)))) }));
  if (revealHours === undefined)
    return { fees: options.fees, retryMinutes, curves, revealHours, agentRows: [], agent: undefined, t26Gates: [], t49Gates: [], gateVerdicts: [], otherRetries, cost: undefined };

  const agentRows = options.fees.flatMap((fee) => t49.agentCurve(t49.cellOf({ entryFeeRate: fee, revealHours }), options.agent ?? {}, criteria));
  const agent = t49.chooseAgent(agentRows);
  const t26Gates: t26.Gate[] = options.fees.map((entryFeeRate) => ({ entryFeeRate, outageHours: rule.outageToleranceHours, revealHours }));
  const t49Gates: t49.Gate[] = agent === undefined ? [] : options.fees.map((entryFeeRate) => ({ entryFeeRate, revealHours, marginBlocks: agent.marginBlocks, resends: agent.resends }));
  const gateVerdicts: GateVerdict[] = [];
  const judged = (run: { readonly role: string; readonly bound: Parameters<typeof judgeBound>[0] | undefined }): void => {
    if (run.role !== "gate" || run.bound === undefined) throw new Error("a gate cell must be a gate run");
    const verdict = judgeBound(run.bound, criteria);
    gateVerdicts.push({ strategyId: verdict.strategyId, cellId: verdict.cellId, metric: verdict.metric, verdict: verdict.verdict, reason: verdict.reason });
  };
  for (const gate of t26Gates) judged(t26.run(t26.gateCell(gate, { ...shape, retryMinutes }), gate));
  for (const gate of t49Gates) for (const dropProbability of options.agent?.drops ?? t49.grid.dropProbability) judged(t49.run(t49.gateCell(gate, { dropProbability }), gate));
  const deposit = economics(t26.referenceCell(t26.cellOf({ entryFeeRate: options.fees[0]! }))).deposit;
  return { fees: options.fees, retryMinutes, curves, revealHours, agentRows, agent, t26Gates, t49Gates, gateVerdicts, otherRetries, cost: { phaseHours: revealHours, depositHeld: exactText(deposit) } };
}

// ---------------------------------------------------------------------------------------------------------------
// maxWindows (OQ-3)
// ---------------------------------------------------------------------------------------------------------------

export interface WindowsOptions {
  readonly grid?: readonly number[];
  /** The drags of T-2 and T-3 at the safe depth (T-2's own 4 to 40 when absent). */
  readonly dragPoints?: readonly string[];
  /** The windows the drag is in (every window of the schedule when absent). */
  readonly dragWindows?: readonly number[];
  /** At most this many cells of a strategy per window count. */
  readonly limits?: { readonly t1?: number; readonly t2?: number; readonly t3?: number; readonly t5?: number; readonly t42?: number };
  readonly entryFeeRate?: string;
}

export interface WindowsRow {
  readonly windows: number;
  readonly t1: CellTally;
  readonly t2: CellTally;
  readonly t3: CellTally;
  readonly t5: CellTally;
  readonly t42: CellTally;
  /** The published safe depth at a 10-point drag, window 1, B_1 = 1,000 and the schedule's T equal steps, as a share of B_1. */
  readonly safeDepthFractionOfB1: Rational;
}

const SAFE_DEPTH: t2.DepthSpec = { kind: "safe" };

function t2Cell(base: Omit<t2.Cell, "depth" | "dragWindow"> & { readonly dragWindow: number }): t2.Cell {
  return { ...base, depth: SAFE_DEPTH };
}

export function windowsRows(criteria: Criteria, options: WindowsOptions = {}): WindowsRow[] {
  const fee = options.entryFeeRate ?? "0.0002";
  const limits = options.limits ?? {};
  return (options.grid ?? criteria.sweeps.maxWindows.grid).map((windows) => {
    const dragWindows = options.dragWindows ?? Array.from({ length: windows }, (_, i) => i + 1);
    const t2Cells: t2.Cell[] = [];
    for (const firstAllowance of t2.grid.firstAllowance)
      for (const dragPoints of options.dragPoints ?? t2.grid.dragPoints)
        for (const dragWindow of dragWindows.filter((w) => w >= 1 && w <= windows))
          t2Cells.push(t2Cell({ firstAllowance, windows, dragWindow, dragPoints, entryFeeRate: fee, baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01" }));
    const t3Cells: t3.Cell[] = t2Cells.map(({ dragWindow: _dragWindow, ...cell }) => cell);
    const fraction = t2.run(t2Cell({ firstAllowance: "1000", windows, dragWindow: 1, dragPoints: "10", entryFeeRate: fee, baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01" }));
    return {
      windows,
      t1: tally(thin([...t1.cells({ windows: [windows], ...(options.dragPoints === undefined ? {} : { dragPoints: options.dragPoints }) })], limits.t1).map((cell) => t1.run({ ...cell, entryFeeRate: fee })), criteria),
      t2: tally(thin(t2Cells, limits.t2).map((cell) => t2.run(cell)), criteria),
      t3: tally(thin(t3Cells, limits.t3).map((cell) => t3.run(cell)), criteria),
      t5: tally(thin([...t5.cells({ windows: [windows] })], limits.t5).map((cell) => t5.run({ ...cell, entryFeeRate: fee })), criteria),
      t42: tally(thin([...t42.cells()].filter((cell) => t42.allowancesOf(cell.shape).length <= windows), limits.t42).map((cell) => t42.run(cell)), criteria),
      safeDepthFractionOfB1: Rational.of(toUnits(fraction.figures["safeDepth"]!), toUnits("1000")),
    };
  });
}

/** The largest window count of the grid at which G1 holds (every strategy cell passes); undefined when none does. */
export function chooseMaxWindows(rows: readonly WindowsRow[]): number | undefined {
  const holding = rows.filter((row) => holds(row.t1) && holds(row.t2) && holds(row.t3) && holds(row.t5) && holds(row.t42)).map((row) => row.windows);
  return holding.length === 0 ? undefined : Math.max(...holding);
}

// ---------------------------------------------------------------------------------------------------------------
// minAllowanceStepBps (OQ-3)
// ---------------------------------------------------------------------------------------------------------------

export interface StepConstants {
  readonly safeDepthMinFractionOfB1: string;
  readonly dragPoints: string;
}

export function stepConstants(criteria: Criteria): StepConstants {
  const c = constantsOf(criteria, "minAllowanceStepBps");
  return { safeDepthMinFractionOfB1: textConstant(c, "safeDepthMinFractionOfB1"), dragPoints: String(numberConstant(c, "dragPoints")) };
}

export interface StepOptions {
  /** phi_min (the rule's fee). */
  readonly entryFeeRate: string;
  /** B_1 = the minAllowance pick, shares. */
  readonly firstAllowance: string;
  /** The windows of the schedule (18, the spec's example, when absent). */
  readonly windows?: number;
  /** The drags at which T-2 and T-3 at the safe depth are judged, as well as the rule's own (4, 10, 20 and 40 when absent). */
  readonly dragPointsChecked?: readonly string[];
  readonly grid?: readonly number[];
}

export interface StepRow {
  readonly stepBps: number;
  /** The published safe depth of the rule's drag, window 1, floored to a base unit. */
  readonly safeDepth: bigint;
  readonly firstAllowance: bigint;
  readonly fractionOfB1: Rational;
  readonly t2: CellTally;
  readonly t3: CellTally;
}

export function stepRows(criteria: Criteria, options: StepOptions): StepRow[] {
  const constants = stepConstants(criteria);
  const windows = options.windows ?? 18;
  const checked = [...new Set([constants.dragPoints, ...(options.dragPointsChecked ?? ["4", "10", "20", "40"])])];
  const base = { firstAllowance: options.firstAllowance, windows, entryFeeRate: options.entryFeeRate, baselineProbability: "0.5", trueProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01" } as const;
  return (options.grid ?? criteria.sweeps.minAllowanceStepBps.grid).map((stepBps) => {
    const reading = t2.run({ ...base, stepBps, dragWindow: 1, dragPoints: constants.dragPoints, depth: SAFE_DEPTH });
    const safeDepth = toUnits(reading.figures["safeDepth"]!);
    const first = toUnits(options.firstAllowance);
    const t2Cells = checked.map((dragPoints) => t2.run({ ...base, stepBps, dragWindow: 1, dragPoints, depth: SAFE_DEPTH }));
    const t3Cells = checked.map((dragPoints) => t3.run({ ...base, stepBps, dragPoints, depth: SAFE_DEPTH }));
    return { stepBps, safeDepth, firstAllowance: first, fractionOfB1: Rational.of(safeDepth, first), t2: tally(t2Cells, criteria), t3: tally(t3Cells, criteria) };
  });
}

/** The smallest step of the grid at which the safe depth is at least the rule's fraction of B_1 (inclusive) and T-2 and T-3 pass; undefined when none is. */
export function chooseStep(rows: readonly StepRow[], constants: Pick<StepConstants, "safeDepthMinFractionOfB1">): number | undefined {
  const line = rationalOf(constants.safeDepthMinFractionOfB1);
  return [...rows].sort((a, b) => a.stepBps - b.stepBps).find((row) => holds(row.t2) && holds(row.t3) && row.fractionOfB1.gte(line))?.stepBps;
}

// ---------------------------------------------------------------------------------------------------------------
// minAllowance and maxFundingLead (OQ-25 (c)): proposals, from T-44
// ---------------------------------------------------------------------------------------------------------------

export interface AllowanceSweepOptions {
  readonly minAllowances?: readonly number[];
  readonly leads?: readonly number[];
  /** The squatted flows of the curve (T-44's 10, 100 and 1,000 a day, with the rule's own flow, when absent). */
  readonly flows?: readonly number[];
  /** A what-if for the registration multiple of the floor (criteria.json's when absent). */
  readonly registrationFeeMultiple?: number;
  readonly entryFeeRate?: string;
}

export interface AllowanceCurveRow {
  readonly minAllowance: number;
  readonly leadDays: number;
  readonly flow: number;
  /** What the squatter's balance fell by, shares (exact decimal). */
  readonly capital: string;
  readonly capitalDays: string;
  readonly blockedSeconds: string;
}

export interface AllowanceSweep {
  /** The rule's floor in shares: the registration multiple x the registration fee. */
  readonly floor: string;
  readonly marketsPerDay: number;
  /** The runs at the rule's flow, one per minimum allowance, at the working lead. */
  readonly rows: readonly t44.AllowanceRow[];
  readonly curve: readonly AllowanceCurveRow[];
  readonly tally: CellTally;
  /** A proposal: both parameters are sybil limits that need the user's approval. */
  readonly minAllowance: number | undefined;
  readonly maxFundingLead: number | undefined;
  readonly needsUserApproval: true;
}

export function allowanceSweep(criteria: Criteria, options: AllowanceSweepOptions = {}): AllowanceSweep {
  const minAllowances = options.minAllowances ?? criteria.sweeps.minAllowanceShares.grid;
  const leads = options.leads ?? criteria.sweeps.maxFundingLeadDays.grid;
  const override = options.registrationFeeMultiple === undefined ? {} : { registrationFeeMultiple: options.registrationFeeMultiple };
  const { marketsPerDay, floor } = { ...t44.floorOf(criteria), ...(options.registrationFeeMultiple === undefined ? {} : { floor: exactText(toUnits("10") * BigInt(options.registrationFeeMultiple)) }) };
  const workingLead = criteria.sweeps.maxFundingLeadDays.workingValue;
  if (workingLead === undefined) throw new Error("criteria.json holds no working maxFundingLead");
  const fee = options.entryFeeRate === undefined ? {} : { entryFeeRate: options.entryFeeRate };
  const rows = minAllowances.map((minAllowance) => ({ minAllowance, run: t44.run(t44.cellOf({ ...fee, minAllowance: String(minAllowance), maxFundingLeadDays: workingLead, flow: marketsPerDay })) }));
  const flows = options.flows ?? [...new Set([...t44.grid.flows, marketsPerDay])].sort((a, b) => a - b);
  const curve: AllowanceCurveRow[] = [];
  const runs: StrategyRun[] = [];
  for (const cell of t44.cells({ minAllowances, leads, flows })) {
    const run = t44.run({ ...cell, ...fee });
    runs.push(run);
    curve.push({ minAllowance: Number(cell.minAllowance), leadDays: cell.maxFundingLeadDays, flow: cell.flow, capital: run.figures["capital"]!, capitalDays: run.figures["capitalDays"]!, blockedSeconds: run.figures["blockedSeconds"]! });
  }
  return {
    floor,
    marketsPerDay,
    rows,
    curve,
    tally: tally([...runs, ...rows.map((row) => row.run)], criteria),
    minAllowance: t44.chooseMinAllowance(rows, criteria, override),
    maxFundingLead: t44.chooseMaxFundingLead(leads, criteria),
    needsUserApproval: true,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// minEscrowAdd (OQ-4 (c)): a proposal, from T-45's addEscrow route
// ---------------------------------------------------------------------------------------------------------------

export interface EscrowAddOptions {
  readonly shapes?: readonly StakeShape[];
  readonly jurors?: number;
  readonly minEscrowAdds?: readonly number[];
}

export interface EscrowAddRowOut extends t45.EscrowAddRow {
  readonly shape: StakeShape;
  readonly conflictedJurors: number;
  readonly outlay: string;
}

export interface EscrowAddSweep {
  readonly rows: readonly EscrowAddRowOut[];
  readonly perShape: readonly { readonly shape: StakeShape; readonly pick: number | undefined }[];
  readonly tally: CellTally;
  /** The smallest value that every shape's rule accepts: a proposal that needs the user's approval. */
  readonly minEscrowAdd: number | undefined;
  readonly needsUserApproval: true;
}

export function escrowAddSweep(criteria: Criteria, options: EscrowAddOptions = {}): EscrowAddSweep {
  const shapes = options.shapes ?? (["equal", "zipf", "oneHolder30"] as const);
  const grid = options.minEscrowAdds ?? criteria.sweeps.minEscrowAddShares.grid;
  const rows: EscrowAddRowOut[] = [];
  for (const shape of shapes)
    for (const minEscrowAdd of grid) {
      const run = t45.run(t45.cellOf({ shape, route: "addEscrow", ruleSet: "oq29e", minEscrowAdd: String(minEscrowAdd), ...(options.jurors === undefined ? {} : { jurors: options.jurors }) }));
      rows.push({ shape, minEscrowAdd, run, conflictedJurors: Number(run.figures["conflictedJurors"]!), outlay: run.figures["outlay"]! });
    }
  const perShape = shapes.map((shape) => ({ shape, pick: t45.chooseMinEscrowAdd(rows.filter((row) => row.shape === shape), criteria) }));
  const picks = perShape.map((entry) => entry.pick);
  const everyShape = picks.every((pick): pick is number => pick !== undefined);
  return {
    rows,
    perShape,
    tally: tally(rows.map((row) => row.run), criteria),
    minEscrowAdd: everyShape ? Math.max(...(picks as number[])) : undefined,
    needsUserApproval: true,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// minCommitDeposit (OQ-26 (b)): a proposal, from T-48
// ---------------------------------------------------------------------------------------------------------------

export interface DepositOptions {
  readonly deposits?: readonly string[];
  readonly identities?: readonly number[];
  readonly windows?: readonly number[];
}

export interface DepositRow {
  readonly deposit: string;
  readonly run: t48.Run48;
  /** The attacker's cost per forced call, shares (exact decimal). */
  readonly costPerForcedCall: string;
  /** That cost as a multiple of the cost of one call (the placeholder), exact decimal. */
  readonly overCall: string;
}

export interface DepositSweep {
  /** One row per deposit, at the first (K, windows) of the options: the cost per call does not depend on them. */
  readonly rows: readonly DepositRow[];
  /** Every cell of the curve with its two bounds judged: only the zero-tolerance bound (settlement never blocked) is a gate, the cost is reported. */
  readonly curve: readonly { readonly deposit: string; readonly identities: number; readonly windows: number; readonly costPerForcedCall: string; readonly forcedCalls: string; readonly blockedVerdict: Verdict }[];
  readonly tally: CellTally;
  readonly minCommitDeposit: string | undefined;
  readonly needsUserApproval: true;
  /** The rule's upper limit is a fraction of the smallest supported honest request's deposit, and no source fixes that request. */
  readonly upperLimit: { readonly evaluated: false; readonly reason: string };
}

export function depositSweep(criteria: Criteria, options: DepositOptions = {}): DepositSweep {
  const deposits = options.deposits ?? criteria.sweeps.minCommitDepositShares.grid;
  const identities = options.identities ?? [1, 10, 100];
  const windows = options.windows ?? [1, 3];
  const curve: DepositSweep["curve"][number][] = [];
  const failures: CellTally["notPassing"][number][] = [];
  let cells = 0;
  const rows: DepositRow[] = [];
  for (const deposit of deposits)
    for (const w of windows)
      for (const k of identities) {
        const run = t48.run(t48.cellOf({ minCommitDeposit: deposit, identities: k, windows: w }));
        const blocked = judgeBound(run.blocked, criteria);
        judgeBound(run.cost, criteria);
        cells += 1;
        if (!passesGate(blocked.verdict)) failures.push({ cellId: run.cellId, verdict: blocked.verdict, reason: blocked.reason });
        curve.push({ deposit, identities: k, windows: w, costPerForcedCall: run.figures["costPerForcedCall"]!, forcedCalls: run.figures["forcedCalls"]!, blockedVerdict: blocked.verdict });
        if (w === windows[0] && k === identities[0]) rows.push({ deposit, run, costPerForcedCall: run.figures["costPerForcedCall"]!, overCall: t48.costOverCallerCost(run, criteria) });
      }
  return {
    rows,
    curve,
    tally: { cells, notPassing: failures },
    minCommitDeposit: t48.chooseMinCommitDeposit(rows, criteria),
    needsUserApproval: true,
    upperLimit: { evaluated: false, reason: "the upper limit is a fraction of the smallest supported honest request's deposit, and no source fixes a smallest supported request" },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The credit parameters (OQ-10): curves only
// ---------------------------------------------------------------------------------------------------------------

export interface CreditOptions {
  readonly identities?: readonly number[];
  readonly alphas?: readonly string[];
  readonly nMins?: readonly number[];
  readonly minFilled?: readonly string[];
  /** T-10's honest populations, and the (nMin, minFilled) it is measured at. */
  readonly honest?: readonly number[];
  readonly captureNMins?: readonly number[];
  readonly captureMinFilled?: readonly string[];
}

export interface SybilRow {
  readonly identities: number;
  readonly alpha: string;
  readonly nMin: number;
  readonly minFilled: string;
  readonly qualified: number;
  readonly costPerIdentity: string;
  readonly groupSize: number;
  readonly questionsNeeded: number;
}

export interface CaptureRow {
  readonly honest: number;
  readonly nMin: number;
  readonly minFilled: string;
  readonly captureSybils: number | undefined;
  readonly captureShare: string;
  readonly captureCost: string;
}

export interface CreditCurves {
  readonly sybil: readonly SybilRow[];
  readonly capture: readonly CaptureRow[];
  readonly tally: CellTally;
  /** The long and short bucket boundary is not set here (criteria.json `boundaryNotSetHere`). */
  readonly boundary: { readonly set: false; readonly note: string };
}

export function creditCurves(criteria: Criteria, options: CreditOptions = {}): CreditCurves {
  const credit = criteria.sweeps.credit;
  if (credit.boundaryNotSetHere !== true) throw new Error("criteria.json no longer says the bucket boundary is not set here: the sweep does not set it either");
  const alphas = options.alphas ?? credit.alpha;
  const nMins = options.nMins ?? credit.nMin;
  const minFilled = options.minFilled ?? credit.minFilledExposureShares.map(String);
  const sybil: SybilRow[] = [];
  const nine: t9.Cell[] = [];
  const runs: Pick<StrategyRun, "cell">[] = [];
  for (const cell of t9.cells({ identities: options.identities ?? t9.grid.identities, alphas, nMins, minFilled })) {
    nine.push(cell);
    const run = t9.run(cell);
    runs.push(run);
    sybil.push({ identities: cell.identities, alpha: cell.alpha, nMin: cell.nMin, minFilled: cell.minFilledShares, qualified: Number(run.figures["qualified"]!), costPerIdentity: run.figures["costPerIdentity"]!, groupSize: Number(run.figures["groupSize"]!), questionsNeeded: Number(run.figures["questionsNeeded"]!) });
  }
  const capture: CaptureRow[] = [];
  for (const cell of t10.cells({ honest: options.honest ?? t10.grid.honest, nMins: options.captureNMins ?? nMins, minFilled: options.captureMinFilled ?? minFilled })) {
    const run = t10.run(cell);
    runs.push(run);
    const sybils = run.figures["captureSybils"]!;
    capture.push({ honest: cell.honest, nMin: cell.nMin, minFilled: cell.minFilledShares, captureSybils: sybils === "none" ? undefined : Number(sybils), captureShare: run.figures["captureShare"]!, captureCost: run.figures["captureCost"]! });
  }
  return {
    sybil,
    capture,
    tally: tally(runs, criteria),
    boundary: { set: false, note: "the long and short bucket boundary needs the first experiment's horizons (record 12.11) and is not set here" },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// All of section 5, in the order the rules depend on one another
// ---------------------------------------------------------------------------------------------------------------

/** The entry fee the example generation and the strategies use (0.02%): the later rules run at it when no fee of the grid keeps G1. */
export const DEFAULT_FEE = "0.0002";

export interface SweepOptions {
  readonly entryFee?: EntryFeeOptions;
  readonly windows?: Omit<WindowsOptions, "entryFeeRate">;
  readonly reveal?: Omit<RevealOptions, "fees">;
  readonly allowance?: Omit<AllowanceSweepOptions, "entryFeeRate">;
  readonly step?: Pick<StepOptions, "dragPointsChecked" | "windows" | "grid">;
  readonly escrow?: EscrowAddOptions;
  readonly deposit?: DepositOptions;
  readonly credit?: CreditOptions;
}

export type PickStatus = "picked" | "proposal" | "no value passes" | "curves only" | "not set";

export interface PickRecord {
  readonly parameter: string;
  readonly oq: string;
  readonly status: PickStatus;
  readonly value: string | undefined;
  readonly unit: string;
  readonly basis: string;
  readonly note?: string;
}

export interface SweepReport {
  readonly entryFee: { readonly rows: readonly EntryFeeRow[]; readonly phiMin: string | undefined; readonly phiMax: string | undefined; readonly alternative: EntryFeeAlternative | undefined };
  readonly polling: ReferencePolling;
  readonly commit: { readonly rows: readonly CommitRow[]; readonly hours: number | undefined };
  readonly reveal: RevealResult;
  readonly windows: { readonly rows: readonly WindowsRow[]; readonly pick: number | undefined; readonly feeUsed: string };
  readonly allowance: AllowanceSweep;
  readonly step: { readonly rows: readonly StepRow[]; readonly pick: number | undefined; readonly feeUsed: string; readonly firstAllowance: string };
  readonly escrow: EscrowAddSweep;
  readonly deposit: DepositSweep;
  readonly credit: CreditCurves;
  readonly picks: readonly PickRecord[];
}

/** The counts of a run that takes a minute or two instead of the hour of the recorded run. */
export const QUICK_OPTIONS = {
  entryFee: { t6: { firstAllowances: ["1000"], windows: [1], pinMultiples: [9] }, t7: { forecasters: [2], edges: ["2", "5"], noises: ["0", "3"], multiples: ["equilibrium", 1] } },
  windows: { grid: [3, 6], dragPoints: ["10"], dragWindows: [1, 3], limits: { t1: 12, t5: 12 } },
  reveal: { agent: { margins: [0, 1, 2, 3, 4], resends: [0, 1, 2] } },
  allowance: { flows: [10, 100] },
  step: { dragPointsChecked: ["10"] },
  escrow: { shapes: ["equal"], jurors: 10 },
  deposit: { identities: [10], windows: [1] },
  credit: { identities: [1, 10], alphas: ["0.05"], nMins: [10], minFilled: ["0", "100"], honest: [3], captureNMins: [10], captureMinFilled: ["0"] },
} as const satisfies SweepOptions;

const NO_VALUE = "no grid value keeps G1 true: the user decides";

export function runSweeps(criteria: Criteria, options: SweepOptions = {}): SweepReport {
  const rows = entryFeeRows(criteria, options.entryFee);
  const { phiMin, phiMax } = chooseEntryFee(rows, entryFeeConstants(criteria));
  const picked = [...new Set([phiMin, phiMax].filter((fee): fee is string => fee !== undefined))].sort(byValue);
  const fallback = picked.length === 0;
  const fees = fallback ? [DEFAULT_FEE] : picked;
  const feeUsed = phiMin ?? DEFAULT_FEE;

  const polling = readReferencePolling();
  const commitRowsOut = commitRows(criteria, polling.slowestSeconds);
  const commitHours = chooseCommitHours(commitRowsOut, commitConstants(criteria).honestCommitSuccessMin);
  const reveal = revealSweep(criteria, { ...options.reveal, fees });
  const allowance = allowanceSweep(criteria, options.allowance);
  const workingFloor = criteria.sweeps.minAllowanceShares.workingValue;
  if (workingFloor === undefined) throw new Error("criteria.json holds no working minAllowance");
  const firstAllowance = String(allowance.minAllowance ?? workingFloor);
  const windows = windowsRows(criteria, { ...options.windows, entryFeeRate: feeUsed });
  const stepOut = stepRows(criteria, { ...options.step, entryFeeRate: feeUsed, firstAllowance });
  const escrow = escrowAddSweep(criteria, options.escrow);
  const deposit = depositSweep(criteria, options.deposit);
  const credit = creditCurves(criteria, options.credit);

  const grid = criteria.sweeps;
  const fallbackNote = fallback ? "no entry-fee pick: this run used the example generation's own fee (0.02%), so the value stands only if the entry-fee decision allows that fee" : undefined;
  const feeNote = (fee: string | undefined): string | undefined => (fee === undefined ? undefined : `= ${toUnits(fee).toString()} in WAD`);
  const record = (r: Omit<PickRecord, "note"> & { readonly note?: string | undefined }): PickRecord => {
    const { note, ...rest } = r;
    return note === undefined ? rest : { ...rest, note };
  };
  const decided = <T,>(value: T | undefined, shown: (v: T) => string, status: "picked" | "proposal") => (value === undefined ? { status: "no value passes" as const, value: undefined, note: NO_VALUE } : { status, value: shown(value) });
  const picks: PickRecord[] = [
    record({ parameter: "minEntryFeeWad", oq: "OQ-2", unit: "fraction of the filled exposure", basis: "T-6 passes and a 9 x B pin costs at least 0.05% of B; T-7 keeps G1", ...(phiMin === undefined ? { status: "no value passes" as const, value: undefined, note: NO_VALUE } : { status: "picked" as const, value: phiMin, note: feeNote(phiMin) }) }),
    record({ parameter: "maxEntryFeeWad", oq: "OQ-2", unit: "fraction of the filled exposure", basis: "two honest forecasters at a 5-point edge keep at least 50% of the gross reward, sqrt(phi) is within 5 points, G1 holds", ...(phiMax === undefined ? { status: "no value passes" as const, value: undefined, note: NO_VALUE } : { status: "picked" as const, value: phiMax, note: feeNote(phiMax) }) }),
    record({ parameter: "forecastCommitSeconds", oq: "OQ-5", unit: "seconds", basis: `at least 99.9% honest commit success at twice the slowest reference polling interval (${polling.slowestSeconds} s, ${polling.slowestSource})`, ...decided(commitHours, (h) => String(h * 3600), "picked"), ...(commitHours === grid.forecastCommitHours.grid[0] ? { note: "the grid's smallest value: no shorter phase was tried" } : {}) }),
    record({ parameter: "forecastRevealSeconds", oq: "OQ-19", unit: "seconds", basis: "T-26 at the 6-hour tolerance: above the outage by two retry intervals, honest miss rate below a tenth of the T-18 break-even, at every entry-fee pick; T-49 gate cells judged", ...decided(reveal.revealHours, (h) => String(h * 3600), "picked"), ...(fallbackNote === undefined ? {} : { note: fallbackNote }) }),
    record({ parameter: "maxWindows", oq: "OQ-3", unit: "windows", basis: "the largest value at which T-1, T-2, T-3, T-5 and T-42 keep G1 (a ceiling: gas can only lower it)", ...decided(chooseMaxWindows(windows), String, "picked"), ...(fallbackNote === undefined ? {} : { note: fallbackNote }) }),
    record({ parameter: "minAllowance", oq: "OQ-25 (c)", unit: "shares", basis: "the working floor unless the capital to squat 100 markets a day is below 100 x the registration fee (T-44)", ...decided(allowance.minAllowance, String, "proposal"), note: "needs the user's approval (a sybil limit, P5 R5)" }),
    record({ parameter: "maxFundingLead", oq: "OQ-25 (c)", unit: "days", basis: "the smallest value not below the working lead (T-44)", ...decided(allowance.maxFundingLead, String, "proposal"), note: "needs the user's approval" }),
    record({ parameter: "minAllowanceStepBps", oq: "OQ-3", unit: "basis points", basis: `the smallest step at which the safe depth at a 10-point drag, phi = ${feeUsed} and B_1 = ${firstAllowance} shares is at least 1% of B_1 (T-2, T-3)`, ...decided(chooseStep(stepOut, stepConstants(criteria)), String, "picked"), ...(fallbackNote === undefined ? {} : { note: fallbackNote }) }),
    record({ parameter: "minEscrowAdd", oq: "OQ-4 (c)", unit: "shares", basis: "the smallest value at which the cheapest conflicted stake that denies quorum locks 10 x the registration fee for every conflicted juror (T-45)", ...decided(escrow.minEscrowAdd, String, "proposal"), note: "needs the user's approval" }),
    record({ parameter: "minCommitDeposit", oq: "OQ-26 (b)", unit: "shares", basis: "the smallest value at which a forced releaseUnfilled costs the attacker 10 x a call (the 0.01-share placeholder until the first gas report) (T-48)", ...decided(deposit.minCommitDeposit, (v) => v, "proposal"), note: `needs the user's approval; ${deposit.upperLimit.reason}, so the rule's upper limit is not evaluated` }),
    record({ parameter: "credit", oq: "OQ-10", unit: "alpha, n_min, minimum filled exposure", basis: "T-9 and T-10 curves: qualifying sybils and their cost; the values are set with the first experiment's data (OQ-10 (b))", status: "curves only", value: undefined }),
    record({ parameter: "creditBucketBoundary", oq: "OQ-10", unit: "horizon", basis: credit.boundary.note, status: "not set", value: undefined }),
  ];
  return { entryFee: { rows, phiMin, phiMax, alternative: entryFeeAlternative(criteria, rows, phiMax, options.entryFee) }, polling, commit: { rows: commitRowsOut, hours: commitHours }, reveal, windows: { rows: windows, pick: chooseMaxWindows(windows), feeUsed }, allowance, step: { rows: stepOut, pick: chooseStep(stepOut, stepConstants(criteria)), feeUsed, firstAllowance }, escrow, deposit, credit, picks };
}

// ---------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------

const pct = (value: Rational, places = 3): string => `${ratioText(value.mul(Rational.of(100n)), places)}%`;
const tallyText = (t: CellTally): string => `${t.cells} cells, ${t.notPassing.length} not passing`;
const table = (head: readonly string[], body: readonly (readonly string[])[]): string[] => [`| ${head.join(" | ")} |`, `|${" --- |".repeat(head.length)}`, ...body.map((row) => `| ${row.join(" | ")} |`)];

export function renderSweepReport(report: SweepReport): string {
  const out: string[] = ["## Picks", ""];
  out.push(...table(["parameter", "OQ", "status", "value", "unit", "rule", "note"], report.picks.map((p) => [p.parameter, p.oq, p.status, p.value ?? "none", p.unit, p.basis, p.note ?? ""])));
  out.push("", "A proposal is a value for the user to approve; it is not settled. No pick is a value that makes a strategy FAIL.", "");

  out.push("## entryFeeRate (OQ-2)", "", "T-6 and T-7 at each fee. The pin is the spec's 9 x B; the honest share is the worst noise of the T-7 grid at a 5-point edge.", "");
  out.push(...table(["phi", "T-6", "T-7", "9 phi (pin cost / B)", "two honest keep", "sqrt(phi), points"], report.entryFee.rows.map((r) => [r.phi, tallyText(r.t6), tallyText(r.t7), pct(r.pinCostFractionOfB, 4), pct(r.honestKeep, 2), `${r.sqrtPhiPoints}${r.sqrtPhiWithinMax ? "" : " (above the limit)"}`])));
  for (const r of report.entryFee.rows) for (const cell of [...r.t6.notPassing, ...r.t7.notPassing]) out.push(`- phi ${r.phi}: ${cell.verdict} ${cell.cellId}: ${cell.reason}`);
  const alt = report.entryFee.alternative;
  if (alt !== undefined && alt.failing.length > 0) {
    const noises = [...new Set(alt.failing.map((f) => f.noisePoints))].join(", ");
    const counts = [...new Set(alt.failing.map((f) => f.forecasters))].join(", ");
    out.push("", `phi_max stays ${report.entryFee.phiMax}. phi ${alt.phi} is excluded only by T-7 FAILs in ${alt.failing.length} equilibrium cells at a ${[...new Set(alt.failing.map((f) => f.edgePoints))].join(", ")}-point edge (n = ${counts}; noise ${noises}): the equilibrium request is below the fair share, and the all-honest fair-share benchmark itself loses money, so no one profits there.`, "");
    for (const f of alt.failing) out.push(`- n = ${f.forecasters}, noise ${f.noisePoints}: request ${f.requestPerForecaster} against a fair share of ${f.fairShare}, net ${f.netPerForecaster} per forecaster, all-honest benchmark ${f.honestNetPerForecaster}${f.edgeBelowSqrtPhi ? "; the edge is below sqrt(phi)" : ""}.`);
    out.push("", `${alt.allNetsNegative ? "Every net in these cells is negative" : "Not every net in these cells is negative"}. A ${alt.failing[0]!.edgePoints}-point edge is below sqrt(phi) = ${alt.sqrtPhiPoints} points (plan section 5: such an edge is not worth reporting). At the 5-point edge ${alt.fivePointEdge.cells - alt.fivePointEdge.notPassing} of ${alt.fivePointEdge.cells} T-7 cells pass.`);
    out.push(`Alternative for the user: phi ${alt.phi}. The honest forecasters keep ${pct(alt.honestKeep, 2)} at the worst noise (sqrt(phi) = ${alt.sqrtPhiPoints} points).${alt.above.length === 0 ? "" : ` ${alt.above.map((a) => `phi ${a.phi} keeps ${pct(a.honestKeep, 2)}${a.belowKeepLine ? ", below the keep rule's line" : ""}`).join("; ")}.`}`);
  }

  out.push("", "## forecastCommitSeconds (OQ-5)", "");
  out.push(`The reference agents' loop runs every ${report.polling.tickSeconds} s (\`TICK_MS\`, ${report.polling.tickSource}); the slowest a forecaster looks at an idle market again is ${report.polling.slowestSeconds} s (\`WINDOW_RECHECK_SECONDS\`, ${report.polling.slowestSource}). The rule uses the slowest, at twice.`, "");
  out.push(...table(["phase (h)", "phase in the engine (s)", "last second taken", "at the end", "honest commit success"], report.commit.rows.map((r) => [String(r.hours), String(r.phaseSeconds), String(r.lastSecondTaken), r.refusedAtEnd, pct(r.success, 3)])));

  out.push("", "## forecastRevealSeconds (OQ-19), T-26 and T-49", "");
  for (const fee of report.reveal.fees) {
    out.push(`T-26 at phi ${fee}, outage tolerance 6 h, retry every ${report.reveal.retryMinutes} min:`, "");
    out.push(...table(["phase (h)", "honest miss rate", "reference (T-18 break-even)", "verdict", "outage + 2 retries fit", "qualifies"], (report.reveal.curves[fee] ?? []).map((r) => [String(r.revealHours), pct(r.missRate, 3), pct(r.reference, 3), r.verdict, String(r.marginOk), String(r.ok)])), "");
  }
  out.push(report.reveal.revealHours === undefined ? `No phase of the grid qualifies: ${NO_VALUE}.` : `Pick: ${report.reveal.revealHours} hours. Cost of the longer phase: the next window waits ${report.reveal.cost?.phaseHours} hours and a commit's deposit (${report.reveal.cost?.depositHeld} shares per 1,000-share commit) is held through it.`);
  out.push(`The pick at the other retry intervals: ${report.reveal.otherRetries.map((r) => `${r.retryMinutes} min: ${r.revealHours === undefined ? "none" : `${r.revealHours} h`}`).join("; ")}.`);
  if (report.reveal.agent !== undefined) out.push(`Agents' settings (T-49, smallest resend count then smallest margin that passes at every drop probability and fee): ${report.reveal.agent.resends} resend(s), ${report.reveal.agent.marginBlocks}-block margin.`);
  out.push(`Gate objects: T-26 ${JSON.stringify(report.reveal.t26Gates)}; T-49 ${JSON.stringify(report.reveal.t49Gates)}. Gate cells judged: ${report.reveal.gateVerdicts.length}, ${report.reveal.gateVerdicts.filter((v) => v.verdict !== "PASS").length} not PASS.`);

  out.push("", "## maxWindows (OQ-3)", "", `Run at phi ${report.windows.feeUsed}.`, "");
  out.push(...table(["T", "T-1", "T-2 at the safe depth", "T-3 at the safe depth", "T-5", "T-42", "safe depth / B_1 (10-point drag, window 1)"], report.windows.rows.map((r) => [String(r.windows), tallyText(r.t1), tallyText(r.t2), tallyText(r.t3), tallyText(r.t5), tallyText(r.t42), pct(r.safeDepthFractionOfB1, 3)])));

  out.push("", "## minAllowanceStepBps (OQ-3)", "", `phi ${report.step.feeUsed}, B_1 = ${report.step.firstAllowance} shares, 10-point drag, window 1.`, "");
  out.push(...table(["step (bps)", "safe depth (shares)", "safe depth / B_1", "T-2", "T-3"], report.step.rows.map((r) => [String(r.stepBps), figure(r.safeDepth, 4), pct(r.fractionOfB1, 3), tallyText(r.t2), tallyText(r.t3)])));

  out.push("", "## minAllowance and maxFundingLead (OQ-25 (c)), T-44, a proposal that needs the user's approval", "");
  out.push(`The rule's floor: ${report.allowance.floor} shares (the registration multiple x the registration fee); the flow of the rule is ${report.allowance.marketsPerDay} markets a day.`, "");
  out.push(...table(["minAllowance", "lead (days)", "markets a day", "capital to squat (shares)", "capital-days", "blocked (s)"], report.allowance.curve.map((c) => [String(c.minAllowance), String(c.leadDays), String(c.flow), c.capital, c.capitalDays, c.blockedSeconds])));

  out.push("", "## minEscrowAdd (OQ-4 (c)), T-45, a proposal that needs the user's approval", "");
  out.push(...table(["shape", "minEscrowAdd", "conflicted jurors", "locked (shares)"], report.escrow.rows.map((r) => [r.shape, String(r.minEscrowAdd), String(r.conflictedJurors), r.outlay])));

  out.push("", "## minCommitDeposit (OQ-26 (b)), T-48, a proposal that needs the user's approval", "");
  out.push(...table(["deposit", "cost per forced call (shares)", "multiple of a call's cost"], report.deposit.rows.map((r) => [r.deposit, r.costPerForcedCall, r.overCall])));
  out.push("", `Settlement blocked in any cell: ${report.deposit.tally.notPassing.length} of ${report.deposit.tally.cells}. The upper limit is not evaluated: ${report.deposit.upperLimit.reason}.`);

  out.push("", "## Credit parameters (OQ-10): curves only", "", `The bucket boundary is not set: ${report.credit.boundary.note}.`, "");
  out.push(...table(["identities", "alpha", "n_min", "min filled", "qualified", "cost per identity", "group size", "questions needed"], report.credit.sybil.map((r) => [String(r.identities), r.alpha, String(r.nMin), r.minFilled, String(r.qualified), r.costPerIdentity, String(r.groupSize), String(r.questionsNeeded)])), "");
  out.push(...table(["honest", "n_min", "min filled", "sybils to capture the median", "share", "cost"], report.credit.capture.map((r) => [String(r.honest), String(r.nMin), r.minFilled, r.captureSybils === undefined ? "none" : String(r.captureSybils), r.captureShare, r.captureCost])));
  return out.join("\n");
}

function main(argv: readonly string[]): number {
  let quick = false;
  for (const flag of argv) {
    if (flag === "--") continue;
    if (flag === "--quick") quick = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  console.log(renderSweepReport(runSweeps(loadRegistration().amended, quick ? QUICK_OPTIONS : {})));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
