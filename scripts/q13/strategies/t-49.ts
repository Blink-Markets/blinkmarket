// T-49 (spec 8.2, rule 9, I-19, OQ-19): a reorganization or a sequencer delay near a phase end (plan sections 3 and 5).
//
// The honest agent sends its reveal `marginBlocks` blocks before revealEnd (spec 5.4: "sends each commit and reveal with a margin of
// blocks before the phase ends"), and when a reorganization drops that send it notices after `detectBlocks` blocks and sends again,
// up to `resends` times. Every send lands `delayBlocks` blocks after it is sent (a sequencer delay), and a send that has landed is
// dropped by a reorganization with probability `dropProbability`, independently. A send whose landing is at or after revealEnd is
// refused by the engine ("too late", `NotRevealPhase`) and so are all later ones, so the agent misses when every send that lands
// inside the phase is dropped:
//
//     miss rate = dropProbability ^ n,   n = the number of sends the engine takes inside the phase
//
// (exact, a rational: 1 when n = 0). n comes from the engine: each send is played, at its second on the world's one `ModelClock`,
// as a reveal in a market of its own, and the engine's answer (taken or `NotRevealPhase`) is counted. The phase length is the
// engine's (a generation parameter of the world); it matters only when the margin reaches back past the phase's start, where the
// send is clamped to commitEnd (the engine refuses a reveal before it).
//
// The measure, judged by `judgeBound`: the honest miss rate against the cell's T-18 break-even (the registered bound, fraction 1,
// the reference computed from the model at the cell's fee, edge and band). The picking of the agents' margin and resend count
// (`chooseAgent`) takes the smallest resend count, then the smallest margin, at which every drop probability of the grid passes.
//
// Spec-silent choices:
//   - the block time is 2 seconds (the chain is not chosen; it is a parameter of the cell, 12 seconds is run too);
//   - the agent notices a drop after `detectBlocks` = 2 blocks (it resends no sooner than it can know);
//   - a refusal ends the agent's sends (every later send is later still);
//   - drops are independent per send, which the spec's "drop probability" does not say; a correlated reorganization would make a
//     resend within a few blocks drop with its predecessor, which this row does not model (it is an input the cell does not have);
//   - the reveal phase of the gate cell is the phase T-26 picks (12 hours at the working outage tolerance).
//
// Gate cells and curve cells. The sweep runs many cells that FAIL on purpose (no margin, or a resend that does not fit in the
// margin): they are the curve the choice of the agents' settings reads. They have the `curve` role and carry no `bound`; only a
// gate cell does: the phase T-26 picked, the chosen margin and resend count, at one entry fee (a parameter of the gate: the
// controller sets it from the sweep of section 5's `entryFeeRate`, and the tests use 0.0002), at each drop probability. The
// reference of a cell is the exact T-18 break-even at that cell's own fee.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, ratioText, toUnits } from "./g1-arena.ts";
import { TimedWorld, boundRun, hoursToSeconds, judgeCurve, type BoundRun } from "./g3-arena.ts";
import { commitOf, economics, cellOf as economicsCell, type Cell as EconomicsCell } from "./t-18.ts";
import { fraction, type BoundCell, type Criteria, type Verdict } from "../verdict.ts";

export const id = "T-49";

export interface Cell {
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  readonly edgePoints: string;
  readonly commitHours: number;
  readonly revealHours: number;
  /** A decimal probability. */
  readonly dropProbability: string;
  /** Blocks before revealEnd at which the first reveal is sent. */
  readonly marginBlocks: number;
  /** How many times the agent sends again after a drop. */
  readonly resends: number;
  readonly blockSeconds: number;
  /** Blocks until the agent knows a send was dropped. */
  readonly detectBlocks: number;
  /** Blocks between a send and its landing. */
  readonly delayBlocks: number;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return {
    firstAllowance: "1000",
    baselineProbability: "0.5",
    entryFeeRate: "0.0002",
    edgePoints: "5",
    commitHours: 24,
    revealHours: 12,
    dropProbability: "0.05",
    marginBlocks: 3,
    resends: 1,
    blockSeconds: 2,
    detectBlocks: 2,
    delayBlocks: 0,
    ...over,
  };
}

/** The sweep of plan section 3: drop probability 0.1%, 1%, 5%; send margin 0 to 20 blocks; resends 0 to 3. */
export const grid = {
  dropProbability: ["0.001", "0.01", "0.05"],
  marginBlocks: Array.from({ length: 21 }, (_, i) => i),
  resends: [0, 1, 2, 3],
};

export function* cells(options: { drops?: readonly string[]; margins?: readonly number[]; resends?: readonly number[]; revealHours?: number } = {}): Generator<Cell> {
  for (const dropProbability of options.drops ?? grid.dropProbability)
    for (const resends of options.resends ?? grid.resends)
      for (const marginBlocks of options.margins ?? grid.marginBlocks) yield cellOf({ dropProbability, resends, marginBlocks, ...(options.revealHours === undefined ? {} : { revealHours: options.revealHours }) });
}

/** The cells the gate judges: the chosen phase, margin and resend count at one entry fee, at any drop probability. */
export interface Gate {
  readonly entryFeeRate: string;
  /** The reveal phase T-26 picked, hours. */
  readonly revealHours: number;
  readonly marginBlocks: number;
  readonly resends: number;
}

export function gateCell(gate: Gate, over: Partial<Cell> = {}): Cell {
  return cellOf({ ...over, entryFeeRate: gate.entryFeeRate, revealHours: gate.revealHours, marginBlocks: gate.marginBlocks, resends: gate.resends });
}

/** Whether `cell` is one of the gate's cells (same fee, phase, margin and resends); every other cell is a curve cell. */
export function isGateCell(cell: Cell, gate: Gate): boolean {
  return cell.entryFeeRate === gate.entryFeeRate && cell.revealHours === gate.revealHours && cell.marginBlocks === gate.marginBlocks && cell.resends === gate.resends;
}

export function cellId(cell: Cell): string {
  return `T-49/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/edge=${cell.edgePoints}/reveal=${cell.revealHours}h/drop=${cell.dropProbability}/margin=${cell.marginBlocks}/resends=${cell.resends}/block=${cell.blockSeconds}s/detect=${cell.detectBlocks}/delay=${cell.delayBlocks}`;
}

export function referenceCell(cell: Pick<Cell, "firstAllowance" | "baselineProbability" | "entryFeeRate" | "edgePoints">): EconomicsCell {
  return economicsCell({ firstAllowance: cell.firstAllowance, baselineProbability: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, edgePoints: cell.edgePoints });
}

/** A decimal probability as an exact rational. */
function probabilityOf(text: string): Rational {
  const value = toUnits(text);
  if (value < 0n || value > 10n ** 18n) throw new RangeError(`not a probability: ${text}`);
  return Rational.of(value, 10n ** 18n);
}

export interface Run49 extends BoundRun {
  /** The sends the engine took inside the phase. */
  readonly sendsInPhase: number;
  readonly missRate: Rational;
  readonly reference: Rational;
}

export function run(cell: Cell, gate?: Gate): Run49 {
  const base = referenceCell(cell);
  const e = economics(base);
  const commit = commitOf(base);
  const world = new TimedWorld({ entryFeeRate: cell.entryFeeRate, commitSeconds: hoursToSeconds(cell.commitHours), revealSeconds: hoursToSeconds(cell.revealHours) });
  const spec = { b0: cell.baselineProbability, firstAllowance: cell.firstAllowance } as const;
  const block = BigInt(cell.blockSeconds);
  const p = probabilityOf(cell.dropProbability);

  let taken = 0;
  // A send the engine takes at or after revealEnd breaks the time order of I-19: no tolerance, so the bound fails.
  let lateTaken = 0;
  const landings: string[] = [];
  const answers: string[] = [];
  for (let j = 0; j <= cell.resends; j++) {
    const market = world.market(spec);
    market.commit(commit.request, commit.report, commit.band);
    const sent = market.revealEnd - BigInt(cell.marginBlocks) * block + BigInt(j * cell.detectBlocks) * block;
    const landing = (sent > market.commitEnd ? sent : market.commitEnd) + BigInt(cell.delayBlocks) * block;
    const answer = market.reveal(landing);
    landings.push(String(landing - market.revealEnd));
    answers.push(answer);
    if (answer === "ok") {
      taken += 1;
      if (landing >= market.revealEnd) lateTaken += 1;
    }
  }

  let missRate = Rational.ONE;
  for (let i = 0; i < taken; i++) missRate = missRate.mul(p);
  const bound: BoundCell = {
    strategyId: id,
    cellId: cellId(cell),
    metric: "honestMissRate",
    value: fraction(missRate.numerator, missRate.denominator),
    reference: fraction(e.breakEven.numerator, e.breakEven.denominator),
    invariantViolations: 0,
    zeroToleranceViolations: lateTaken,
  };
  const expectedForfeit = missRate.mul(Rational.of(e.forfeit));
  return boundRun(gate !== undefined && isGateCell(cell, gate) ? "gate" : "curve", bound, {
    strategyId: id,
    cellId: cellId(cell),
    figures: {
      missRate: ratioText(missRate, 9),
      sendsInPhase: String(taken),
      sends: String(cell.resends + 1),
      lateSends: String(lateTaken),
      /** Each send's landing, seconds from revealEnd (negative: inside the phase). */
      landingsFromRevealEnd: landings.join(","),
      engineAnswers: answers.join(","),
      reference: ratioText(e.breakEven, 6),
      forfeitPerMiss: exactText(e.forfeit),
      expectedForfeit: exactText(expectedForfeit),
    },
    calls: { ...world.calls },
    shadowChecks: world.shadowChecks(),
    sendsInPhase: taken,
    missRate,
    reference: e.breakEven,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The agents' settings
// ---------------------------------------------------------------------------------------------------------------

export interface AgentRow {
  readonly marginBlocks: number;
  readonly resends: number;
  readonly dropProbability: string;
  readonly missRate: Rational;
  readonly reference: Rational;
  readonly verdict: Verdict;
}

/** Every (margin, resends, drop probability) of the grid judged by `judgeCurve` (a curve verdict, never a gate row). */
export function agentCurve(base: Cell, options: { drops?: readonly string[]; margins?: readonly number[]; resends?: readonly number[] }, criteria: Criteria): AgentRow[] {
  const rows: AgentRow[] = [];
  for (const cell of cells({ ...options, revealHours: base.revealHours })) {
    const merged = { ...base, dropProbability: cell.dropProbability, marginBlocks: cell.marginBlocks, resends: cell.resends };
    const result = run(merged);
    rows.push({
      marginBlocks: merged.marginBlocks,
      resends: merged.resends,
      dropProbability: merged.dropProbability,
      missRate: result.missRate,
      reference: result.reference,
      verdict: judgeCurve(result, criteria).verdict,
    });
  }
  return rows;
}

/** The smallest resend count, then the smallest margin, at which every drop probability of the curve passes; undefined if none. */
export function chooseAgent(rows: readonly AgentRow[]): { readonly resends: number; readonly marginBlocks: number } | undefined {
  const keys = new Map<string, AgentRow[]>();
  for (const row of rows) keys.set(`${row.resends}/${row.marginBlocks}`, [...(keys.get(`${row.resends}/${row.marginBlocks}`) ?? []), row]);
  const passing = [...keys.values()].filter((group) => group.every((row) => row.verdict === "PASS")).map((group) => ({ resends: group[0]!.resends, marginBlocks: group[0]!.marginBlocks }));
  passing.sort((a, b) => a.resends - b.resends || a.marginBlocks - b.marginBlocks);
  return passing[0];
}
