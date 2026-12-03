// T-26 (spec 8.2, OQ-19): a sequencer outage during a reveal phase (plan sections 3 and 5).
//
// An honest forecaster has committed and must reveal inside the reveal phase [commitEnd, revealEnd). Its agent retries every
// `retryMinutes` from a start offset of its own until revealEnd (spec 5.4: "retrying until revealEnd_t"), and an outage of
// `outageHours` makes the sequencer take no transaction from its start to its end: a send inside the outage is lost, and the
// agent sends again at its next retry. The cases are exact and finite: the outage starts at each `slotMinutes` slot from just after
// the phase's start minus the outage length to the phase's end (every start from which the outage overlaps the phase at all), and
// the agent's retry grid starts at each of `offsets` evenly spaced offsets inside one retry interval. Nothing is sampled.
//
// The honest miss rate is taken at the WORST START SLOT: the share of the retry offsets whose every retry of the phase falls inside
// the outage, at the start that makes that share largest. (A share over all the starts would dilute: an outage as long as the
// phase covers every retry from the same few starts at any span, so its share over all starts falls as the span grows, 12 of 4,604
// cases at 48 hours against 12 of 572 at 6, though the same 12 cases miss at every length. At the worst start an outage as long
// as the phase misses in every offset, at every length, which is what spec 8.2 says: "every honest forecaster may forfeit at once
// during an outage longer than the phase".) The totals over all starts are reported as `cases` and `misses`.
//
// What the engine decides. The phase's times are read from the engine's own view (the reveal phase's length is a generation
// parameter set on the engine, and the enumeration takes it from there). The one clock of the world (`TimedWorld`) drives the
// replays: the case with the latest surviving retry is replayed on the engine, which must accept that reveal, and the first
// retry at revealEnd is sent too and the engine must refuse it (`NotRevealPhase`); the first case that misses is replayed as a
// commit that is never revealed and the engine's forfeit is read. The retry grid is checked against the phase as the engine
// holds it, never against a number written here.
//
// The measure: the honest miss rate, judged by `judgeBound` against the registered bound, with the cell's T-18 break-even as the
// reference (computed from the model: T-18's exact break-even at this cell's own fee, edge and band, which is also the reference
// of a gate cell at its fee; it is not T-18's judged cell at an entry fee of 0).
//
// Gate cells and curve cells. The sweep of the plan runs many cells that FAIL on purpose (a phase no longer than the outage): they
// are the curve the picking rule of section 5 reads. They have the `curve` role and carry no `bound`; only the gate cell does,
// the cell at the tolerance and the chosen phase, at one entry fee. The gate's fee is a parameter (`Gate.entryFeeRate`): the
// controller sets it from the sweep of section 5's `entryFeeRate`, and the tests use 0.0002. The expected forfeit per forecaster
// (miss rate x what a miss forfeits) and its share of the expected gross reward are reported beside it.
//
// Spec-silent choices (plan section 10 and SQ2 fix the 6-hour tolerance; nothing fixes the rest):
//   - the agents' retry interval is 15 minutes (the repository's reveal agent does not exist yet; its off-chain forecaster
//     retries every 10 seconds, `RETRY_SPACING_SECONDS`, and its snapshot retries every 60). The curve is also run at 5 and 60
//     minutes;
//   - a send during an outage is lost, not queued (a conservative reading: a queued send would land when the sequencer returns);
//   - a send takes no time to land: it is in the block of the retry;
//   - the commit phase is a day (it is not under test) and the outage does not touch it.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, ratioText } from "./g1-arena.ts";
import { TimedWorld, boundRun, hoursToSeconds, judgeCurve, type BoundRun } from "./g3-arena.ts";
import { commitOf, economics, cellOf as economicsCell, type Cell as EconomicsCell } from "./t-18.ts";
import { fraction, type BoundCell, type Criteria, type Verdict } from "../verdict.ts";

export const id = "T-26";

export interface Cell {
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  readonly edgePoints: string;
  readonly commitHours: number;
  /** The reveal phase, hours. */
  readonly revealHours: number;
  /** The outage, hours. */
  readonly outageHours: number;
  /** The agents' retry interval, minutes. */
  readonly retryMinutes: number;
  /** The outage's start slots, minutes. */
  readonly slotMinutes: number;
  /** How many evenly spaced start offsets of the agent's retry grid are enumerated. */
  readonly offsets: number;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return {
    firstAllowance: "1000",
    baselineProbability: "0.5",
    entryFeeRate: "0.0002",
    edgePoints: "5",
    commitHours: 24,
    revealHours: 12,
    outageHours: 6,
    retryMinutes: 15,
    slotMinutes: 5,
    offsets: 4,
    ...over,
  };
}

/** The sweep of plan section 3: outage 0.5 to 48 hours, reveal phase 1 to 48 hours (the start slots are inside each cell). */
export const grid = {
  outageHours: [0.5, 1, 3, 6, 12, 24, 48],
  revealHours: [1, 3, 6, 12, 24, 48],
  retryMinutes: [5, 15, 60],
};

export function* cells(options: { outages?: readonly number[]; reveals?: readonly number[]; retries?: readonly number[]; entryFeeRates?: readonly string[] } = {}): Generator<Cell> {
  for (const entryFeeRate of options.entryFeeRates ?? ["0.0002"])
    for (const retryMinutes of options.retries ?? [15])
      for (const outageHours of options.outages ?? grid.outageHours)
        for (const revealHours of options.reveals ?? grid.revealHours) yield cellOf({ entryFeeRate, retryMinutes, outageHours, revealHours });
}

/** The one cell the gate judges: the tolerance and the chosen phase, at one entry fee (a parameter set from the section 5 sweep). */
export interface Gate {
  readonly entryFeeRate: string;
  /** The accepted outage, hours (SQ2). */
  readonly outageHours: number;
  /** The reveal phase the section 5 rule picked, hours. */
  readonly revealHours: number;
}

export function gateCell(gate: Gate, over: Partial<Cell> = {}): Cell {
  return cellOf({ ...over, entryFeeRate: gate.entryFeeRate, outageHours: gate.outageHours, revealHours: gate.revealHours });
}

/** Whether `cell` is the gate's cell (same fee, outage and phase); every other cell is a curve cell. */
export function isGateCell(cell: Cell, gate: Gate): boolean {
  return cell.entryFeeRate === gate.entryFeeRate && cell.outageHours === gate.outageHours && cell.revealHours === gate.revealHours;
}

export function cellId(cell: Cell): string {
  return `T-26/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/edge=${cell.edgePoints}/outage=${cell.outageHours}h/reveal=${cell.revealHours}h/retry=${cell.retryMinutes}m`;
}

/** The T-18 cell whose break-even is this cell's reference: the same fee, edge and baseline, band equal to the edge. */
export function referenceCell(cell: Pick<Cell, "firstAllowance" | "baselineProbability" | "entryFeeRate" | "edgePoints">): EconomicsCell {
  return economicsCell({ firstAllowance: cell.firstAllowance, baselineProbability: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, edgePoints: cell.edgePoints });
}

// ---------------------------------------------------------------------------------------------------------------
// The outage cases (exact, finite, in seconds relative to the phase's start)
// ---------------------------------------------------------------------------------------------------------------

export interface OutageCases {
  /** All the cases: start slots x offsets. */
  readonly cases: number;
  /** The cases that miss, over all start slots (reported; it dilutes as the span grows). */
  readonly misses: number;
  /** The retry offsets enumerated per start slot. */
  readonly offsets: number;
  /** The most offsets that miss at any one start slot: the honest miss rate is this over `offsets`. */
  readonly worstStartMisses: number;
  /** The latest second, from the phase's start, at which some case's agent gets its reveal in (undefined when every case misses). */
  readonly latestLanding: bigint | undefined;
  /** The first case (start slot, retry offset) that misses (undefined when none does). */
  readonly firstMiss: { readonly start: bigint; readonly offset: bigint } | undefined;
}

/**
 * The cases of an outage of `outage` seconds against a phase of `phase` seconds. The agent sends at offset + k x retry, for every k
 * with that second inside the phase (the engine refuses a send at `phase` or later, and the agent stops there), and a send inside
 * [start, start + outage) is lost.
 */
export function outageCases(input: { readonly phase: bigint; readonly outage: bigint; readonly retry: bigint; readonly slot: bigint; readonly offsets: number }): OutageCases {
  const { phase, outage, retry, slot, offsets } = input;
  if (phase <= 0n || outage <= 0n || retry <= 0n || slot <= 0n || offsets < 1) throw new RangeError("a phase, an outage, a retry interval, a slot and an offset count are all positive");
  let cases = 0;
  let misses = 0;
  let worstStartMisses = 0;
  let latestLanding: bigint | undefined;
  let firstMiss: { start: bigint; offset: bigint } | undefined;
  // The outage touches the phase: it ends after the phase's start (the first start is one slot after the one that would end exactly
  // at it) and begins before the phase's end.
  for (let start = slot - outage; start < phase; start += slot) {
    let missesHere = 0;
    for (let i = 0; i < offsets; i++) {
      const offset = (BigInt(i) * retry) / BigInt(offsets);
      let landed: bigint | undefined;
      for (let at = offset; at < phase; at += retry) {
        if (at >= start && at < start + outage) continue;
        landed = at;
        break;
      }
      cases += 1;
      if (landed === undefined) {
        misses += 1;
        missesHere += 1;
        firstMiss ??= { start, offset };
      } else if (latestLanding === undefined || landed > latestLanding) latestLanding = landed;
    }
    if (missesHere > worstStartMisses) worstStartMisses = missesHere;
  }
  return { cases, misses, offsets, worstStartMisses, latestLanding, firstMiss };
}

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------

export interface Run26 extends BoundRun {
  readonly outageCases: OutageCases;
  readonly missRate: Rational;
  /** The cell's T-18 break-even, the bound's reference. */
  readonly reference: Rational;
}

export function run(cell: Cell, gate?: Gate): Run26 {
  const base = referenceCell(cell);
  const e = economics(base);
  const commit = commitOf(base);
  const world = new TimedWorld({ entryFeeRate: cell.entryFeeRate, commitSeconds: hoursToSeconds(cell.commitHours), revealSeconds: hoursToSeconds(cell.revealHours) });
  const spec = { b0: cell.baselineProbability, firstAllowance: cell.firstAllowance } as const;

  // The phase as the engine holds it, and the cases over it.
  const replayed = world.market(spec);
  replayed.commit(commit.request, commit.report, commit.band);
  const phase = replayed.revealEnd - replayed.commitEnd;
  const cases = outageCases({ phase, outage: hoursToSeconds(cell.outageHours), retry: BigInt(Math.round(cell.retryMinutes * 60)), slot: BigInt(Math.round(cell.slotMinutes * 60)), offsets: cell.offsets });
  if (cases.cases === 0) throw new RangeError("no start slot of this outage touches the phase");

  // The engine takes the latest reveal any case's agent gets in, and refuses the first send at revealEnd.
  if (cases.latestLanding !== undefined && replayed.reveal(replayed.commitEnd + cases.latestLanding) !== "ok")
    throw new Error(`the engine refused a reveal ${cases.latestLanding} seconds into a ${phase}-second reveal phase`);
  const atEnd = replayed.reveal(replayed.revealEnd);
  // A reveal at revealEnd that the engine takes breaks the time order of I-19: no tolerance, so the bound fails.
  const lateTaken = atEnd === "ok" ? 1 : 0;

  // A case that misses: the commit is never revealed, and the engine's forfeit is read.
  let forfeitReplay: bigint | undefined;
  if (cases.firstMiss !== undefined) {
    const missed = world.market(spec);
    missed.commit(commit.request, commit.report, commit.band);
    missed.finish("YES");
    forfeitReplay = missed.commitState().kept;
  }

  const missRate = Rational.of(BigInt(cases.worstStartMisses), BigInt(cases.offsets));
  const forfeit = Rational.of(e.forfeit);
  const expectedForfeit = missRate.mul(forfeit);
  const grossReward = e.reveal.add(Rational.of(e.fee));
  const bound: BoundCell = {
    strategyId: id,
    cellId: cellId(cell),
    metric: "honestMissRate",
    value: fraction(missRate.numerator, missRate.denominator),
    reference: fraction(e.breakEven.numerator, e.breakEven.denominator),
    invariantViolations: 0,
    zeroToleranceViolations: lateTaken,
  };
  return boundRun(gate !== undefined && isGateCell(cell, gate) ? "gate" : "curve", bound, {
    strategyId: id,
    cellId: cellId(cell),
    figures: {
      missRate: ratioText(missRate, 6),
      cases: String(cases.cases),
      misses: String(cases.misses),
      worstStartMisses: String(cases.worstStartMisses),
      offsets: String(cases.offsets),
      reference: ratioText(e.breakEven, 6),
      phaseSeconds: String(phase),
      latestLandingSeconds: cases.latestLanding === undefined ? "none" : String(cases.latestLanding),
      refusedAtRevealEnd: atEnd,
      lateReveals: String(lateTaken),
      forfeitPerMiss: exactText(forfeit),
      forfeitReplayed: forfeitReplay === undefined ? "none" : exactText(forfeitReplay),
      expectedForfeit: exactText(expectedForfeit),
      grossReward: exactText(grossReward),
      forfeitShareOfReward: grossReward.lte(Rational.ZERO) ? "n/a" : ratioText(expectedForfeit.div(grossReward), 6),
    },
    calls: { ...world.calls },
    shadowChecks: world.shadowChecks(),
    outageCases: cases,
    missRate,
    reference: e.breakEven,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The picking rule of plan section 5 for `forecastRevealSeconds` (OQ-19)
// ---------------------------------------------------------------------------------------------------------------

/** The constants of the rule, from `criteria.sweeps.forecastRevealHours.constants` and the SQ2 decision (nothing is written here). */
export interface RevealRule {
  /** The accepted outage, hours (SQ2: the working value). */
  readonly outageToleranceHours: number;
  /** How many agent resend intervals the phase must exceed the outage by. */
  readonly resendIntervals: number;
}

export interface CurveRow {
  readonly revealHours: number;
  readonly missRate: Rational;
  readonly reference: Rational;
  readonly verdict: Verdict;
  /** The phase exceeds the accepted outage by at least `resendIntervals` retry intervals. */
  readonly marginOk: boolean;
  /** The pick's two conditions together: the margin and a passing bound. */
  readonly ok: boolean;
}

/** The curve at the accepted outage, one row per phase length of the grid, judged by `judgeCurve` (a curve verdict, never a gate row). */
export function revealCurve(base: Cell, hours: readonly number[], rule: RevealRule, criteria: Criteria): CurveRow[] {
  return hours.map((revealHours) => {
    const cell = { ...base, outageHours: rule.outageToleranceHours, revealHours };
    const result = run(cell);
    const verdict = judgeCurve(result, criteria).verdict;
    const marginOk = revealHours * 60 - rule.outageToleranceHours * 60 >= rule.resendIntervals * cell.retryMinutes;
    return { revealHours, missRate: result.missRate, reference: result.reference, verdict, marginOk, ok: marginOk && verdict === "PASS" };
  });
}

/** The smallest phase of the curve that meets both conditions; undefined when no grid value does (the report says so). */
export function chooseRevealHours(curve: readonly CurveRow[]): number | undefined {
  return [...curve].sort((a, b) => a.revealHours - b.revealHours).find((row) => row.ok)?.revealHours;
}
