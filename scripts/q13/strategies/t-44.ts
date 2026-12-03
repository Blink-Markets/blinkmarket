// T-44 (spec 8.2, 4.2.3, A-2, OQ-4, OQ-25): squat a market's bounty (plan sections 3 and 5).
//
// A squatter opens the only bounty of a market (A-2) with the smallest terms the engine takes: one window, the first allowance at
// `minAllowance`, the escrow at the model's own requirement X_min (spec 4.2.3), and the start as late as the lead allows (the
// engine takes a start exactly `maxFundingLead` ahead and refuses one second more). A real sponsor then gets `BountyExists` (the
// engine's answer, probed). The squatter forecasts nothing, so at the end its escrow comes back in full: it costs the capital's
// time, not the capital (gas is not charged, plan 1.2; the squatter needs no forecaster registration).
//
// What the row reports, all read from the engine and the squatter's ledger:
//   - `xMin`: the escrow the engine took for one market; `capital`: what the squatter's balance fell by after squatting `flow`
//     markets (a day's flow of 10, 100 or 1,000), so it is flow x X_min; `squatterNet`: its balance after every market settled and
//     the escrow was claimed, against before (0);
//   - `blockedSeconds`: from the squatter's funding until window 1 closes (spec 4.2.3 and 5.3: the market shows window 1 as open,
//     with no number, from commitStarts[0] until it closes, and under the display rule a note "funded; window 1 opens at ..." before
//     that), from the engine's own window 1; `capitalDays`: capital x blocked time in days, what a steady flow keeps locked;
//   - the engine's refusals at the edges: one base unit under `minAllowance` (`InvalidAllowance`) and one second past
//     `maxFundingLead` (`InvalidSchedule`).
// `asWritten` reproduces the spec's own figure: with no minimum and no limit on the lead, a bounty of T = 1, B_1 = 1 base unit and
// b_0 = 50% needs X_min = 2 base units, and the same squat under OQ-25 (c)'s limits is refused.
//
// The verdict is MEASURED-AND-REPORTED (spec: "a funded squatter can still block a market at the minimum's price"): the cell goes to
// `judgeExact` with the squatter's net as its excess against a benchmark of 0. The picking rules of plan section 5 are
// `chooseMinAllowance` (the working floor unless the capital to squat `marketsPerDay` markets is below a multiple of the registration
// fee, then the next grid value that is not) and `chooseMaxFundingLead` (the smallest value not below the working lead); their
// constants are read from criteria.json. Both parameters need the user's approval (sybil limits).
//
// Spec-silent choices: the squatter squats every market of the day at the same moment (a day's flow opened at once is the most
// capital a day's flow can need to hold); the registration fee used by the floor is the harness's (`REGISTRATION_FEE`, 10 shares,
// plan 1.2); the as-written lead has no limit, so the model's `maxFundingLead` is set far above the 300 days of the example.

import { Rational, type BountyParams } from "../../../packages/mechanism-model/src/index.ts";
import { PairWorld, Q13_ACCOUNTS, Q13_PARAMS, escrowRequirement, type Expectation } from "../scenarios.ts";
import { REGISTRATION_FEE, WAD, exactText, toUnits, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import { DAY } from "./g4-arena.ts";
import type { Criteria, Facts } from "../verdict.ts";

export const id = "T-44";

export interface Cell {
  /** Shares, the grid of `minAllowanceShares`: 10, 100, 1,000, 10,000. */
  readonly minAllowance: string;
  /** Days, the grid of `maxFundingLeadDays`: 1, 7, 30, 90. */
  readonly maxFundingLeadDays: number;
  /** Markets squatted at once: 10, 100 or 1,000 a day. */
  readonly flow: number;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { minAllowance: "100", maxFundingLeadDays: 7, flow: 10, baselineProbability: "0.5", entryFeeRate: "0.0002", ...over };
}

/** The sweep of plan section 3's flows (`minAllowance` and `maxFundingLead` are criteria.json's grids, passed in). */
export const grid = { flows: [10, 100, 1000] };

export function* cells(options: { minAllowances: readonly number[]; leads: readonly number[]; flows?: readonly number[] }): Generator<Cell> {
  for (const minAllowance of options.minAllowances)
    for (const maxFundingLeadDays of options.leads) for (const flow of options.flows ?? grid.flows) yield cellOf({ minAllowance: String(minAllowance), maxFundingLeadDays, flow });
}

export function cellId(cell: Cell): string {
  return `T-44/minAllowance=${cell.minAllowance}/lead=${cell.maxFundingLeadDays}d/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/flow=${cell.flow}`;
}

const OPEN_AT = 1_000_000n;
const OK: Expectation = { kind: "ok" };
const refused = (...names: string[]): Expectation => ({ kind: "revert", names });

function paramsOf(cell: Pick<Cell, "minAllowance" | "maxFundingLeadDays">): BountyParams {
  return { ...Q13_PARAMS, minAllowance: toUnits(cell.minAllowance), maxFundingLead: BigInt(cell.maxFundingLeadDays) * DAY };
}

const squatter = Q13_ACCOUNTS.sponsors[0]!;
const realSponsor = Q13_ACCOUNTS.sponsors[1]!;

/** The terms of one squat: one window starting `lead` seconds after `now`, the market closing when the window's phases end plus a day. */
function openArgs(params: BountyParams, b0: bigint, entryFee: bigint, allowance: bigint, lead: bigint, escrow: bigint) {
  const start = OPEN_AT + lead;
  const closeAt = start + params.forecastCommitSeconds + params.forecastRevealSeconds + DAY;
  return { closeAt, args: { b0Wad: b0, entryFeeWad: entryFee, commitStarts: [start], allowances: [allowance], escrow, attributionURI: "q13://g4" } };
}

export function run(cell: Cell): StrategyRun {
  if (cell.flow < 1) throw new RangeError("T-44 squats at least one market");
  const params = paramsOf(cell);
  const world = new PairWorld({ exact: false, params });
  const b0 = toUnits(cell.baselineProbability);
  const fee = toUnits(cell.entryFeeRate);
  const first = toUnits(cell.minAllowance);
  const escrow = escrowRequirement(b0, first, 1n);
  const lead = params.maxFundingLead;
  const start = world.integer.ledger.balanceOf(squatter);
  const calls = { open: 0, settle: 0, claim: 0 };
  const closeAt = openArgs(params, b0, fee, first, lead, escrow).closeAt;

  // The day's flow of markets, each squatted at the farthest start the lead allows.
  for (let i = 1; i <= cell.flow; i++) {
    const marketId = BigInt(i);
    world.addMarket(marketId, closeAt);
    world.step({ type: "openBounty", marketId, sender: squatter, now: OPEN_AT, args: openArgs(params, b0, fee, first, lead, escrow).args }, OK);
    calls.open++;
  }
  const capital = start - world.integer.ledger.balanceOf(squatter);
  const window = world.integer.engine.bountyOf(1n).windows[0]!;
  const heldEscrow = world.integer.engine.bountyOf(1n).escrow;

  // The edges and the real sponsor, each on a market of its own (a refused action leaves no trace).
  const probe = BigInt(cell.flow + 1);
  world.addMarket(probe, closeAt + lead);
  const below = world.step({ type: "openBounty", marketId: probe, sender: squatter, now: OPEN_AT, args: openArgs(params, b0, fee, first - 1n, lead, escrow).args }, refused("InvalidAllowance"));
  const past = world.step({ type: "openBounty", marketId: probe, sender: squatter, now: OPEN_AT, args: openArgs(params, b0, fee, first, lead + 1n, escrow).args }, refused("InvalidSchedule"));
  const real = world.step({ type: "openBounty", marketId: 1n, sender: realSponsor, now: OPEN_AT, args: openArgs(params, b0, fee, first, lead, escrow).args }, refused("BountyExists"));

  // Nobody forecasts: every market ends NO, settles, and the squatter claims its escrow back.
  const now = closeAt + 1n;
  for (let i = 1; i <= cell.flow; i++) {
    const marketId = BigInt(i);
    world.step({ type: "finalize", marketId, outcome: "NO" }, OK);
    world.step({ type: "settle", marketId, now }, OK);
    calls.settle++;
    world.step({ type: "claimEscrow", marketId, sponsor: squatter }, OK);
    calls.claim++;
    world.step({ type: "sweep", marketId }, OK);
  }
  const net = world.integer.ledger.balanceOf(squatter) - start;
  const blocked = window.revealEnd - OPEN_AT;

  const facts: Facts = { minAllowance: cell.minAllowance, maxFundingLeadDays: String(cell.maxFundingLeadDays), flow: String(cell.flow) };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net: { bounty: net, trade: 0n, fees: 0n, forfeits: 0n, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance: first,
    facts,
    chargeRegistration: false,
  });
  let shadow = 0;
  for (const count of world.integer.integerAlgebra?.shadowChecks.values() ?? []) shadow += count;
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      xMin: exactText(heldEscrow),
      capital: exactText(capital),
      marketsSquatted: String(cell.flow),
      leadSeconds: String(window.commitStart - OPEN_AT),
      blockedSeconds: String(blocked),
      capitalDays: exactText(Rational.of(capital).mul(Rational.of(blocked, DAY))),
      squatterNet: exactText(net),
      realSponsor: real.integer,
      belowMinAllowance: below.integer,
      pastMaxFundingLead: past.integer,
    },
    calls,
    shadowChecks: shadow,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The spec's figure: the squat as written, and under OQ-25 (c)
// ---------------------------------------------------------------------------------------------------------------

export interface WrittenRun {
  readonly figures: Readonly<Record<string, string>>;
}

/**
 * T = 1, B_1 = 1 base unit, b_0 = 50%, with no `minAllowance` and no limit on the lead, and the start as late as A-4 allows (window 1
 * ends at closeAt); then the same terms against OQ-25 (c)'s parameters (`Q13_PARAMS`: a minimum allowance and a limit on the lead).
 */
export function asWritten(): WrittenRun {
  const closeAfter = 300n * DAY;
  const written: BountyParams = { ...Q13_PARAMS, minAllowance: 1n, maxFundingLead: 10n ** 12n };
  const b0 = toUnits("0.5");
  const fee = Q13_PARAMS.minEntryFeeWad;
  const world = new PairWorld({ exact: false, params: written });
  const closeAt = OPEN_AT + closeAfter;
  const start = closeAt - written.forecastCommitSeconds - written.forecastRevealSeconds;
  const escrow = escrowRequirement(b0, 1n, 1n);
  const args = { b0Wad: b0, entryFeeWad: fee, commitStarts: [start], allowances: [1n], escrow, attributionURI: "q13://g4" };
  world.addMarket(1n, closeAt);
  const accepted = world.step({ type: "openBounty", marketId: 1n, sender: squatter, now: OPEN_AT, args }, OK);
  const real = world.step({ type: "openBounty", marketId: 1n, sender: realSponsor, now: OPEN_AT, args }, refused("BountyExists"));
  const held = world.integer.engine.bountyOf(1n);

  // The same terms under OQ-25 (c): B_1 below `minAllowance` is refused, and so is a first start more than `maxFundingLead` ahead.
  const limited = new PairWorld({ exact: false, params: Q13_PARAMS });
  limited.addMarket(1n, closeAt);
  const smallStart = OPEN_AT + 2n * DAY;
  const smallArgs = { ...args, commitStarts: [smallStart] };
  const allowance = limited.step({ type: "openBounty", marketId: 1n, sender: squatter, now: OPEN_AT, args: smallArgs }, refused("InvalidAllowance"));
  const lateArgs = { ...args, commitStarts: [OPEN_AT + Q13_PARAMS.maxFundingLead + 1n], allowances: [Q13_PARAMS.minAllowance], escrow: escrowRequirement(b0, Q13_PARAMS.minAllowance, 1n) };
  const lead = limited.step({ type: "openBounty", marketId: 1n, sender: squatter, now: OPEN_AT, args: lateArgs }, refused("InvalidSchedule"));
  return {
    figures: {
      xMin: exactText(held.escrow),
      accepted: accepted.integer,
      realSponsor: real.integer,
      blockedDays: exactText(Rational.of(held.windows[0]!.revealEnd - OPEN_AT, DAY).mul(Rational.of(WAD))),
      withinLimitsAllowance: allowance.integer,
      withinLimitsLead: lead.integer,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The picking rules of plan section 5
// ---------------------------------------------------------------------------------------------------------------

interface FloorConstants {
  readonly marketsPerDay: number;
  readonly registrationFeeMultiple: number;
}

function constantsOf(criteria: Criteria): FloorConstants {
  const constants = (criteria.sweeps.minAllowanceShares as unknown as { constants: Record<string, number> }).constants;
  const marketsPerDay = constants["marketsPerDay"];
  const registrationFeeMultiple = constants["registrationFeeMultiple"];
  if (typeof marketsPerDay !== "number" || typeof registrationFeeMultiple !== "number") throw new Error("criteria.json holds no flow or registration multiple for minAllowance");
  return { marketsPerDay, registrationFeeMultiple };
}

/** The rule's floor: `registrationFeeMultiple` x the registration fee, in shares, with its constants (read from criteria.json). */
export function floorOf(criteria: Criteria): FloorConstants & { readonly floor: string } {
  const constants = constantsOf(criteria);
  return { ...constants, floor: exactText(REGISTRATION_FEE * BigInt(constants.registrationFeeMultiple)) };
}

export interface AllowanceRow {
  readonly minAllowance: number;
  /** A run at the rule's flow (`marketsPerDay`). */
  readonly run: StrategyRun;
}

/**
 * The working floor unless the capital to squat `marketsPerDay` markets a day is below `registrationFeeMultiple` x the registration
 * fee; then the next grid value above it whose capital is not. Undefined when no value of the grid is (the report says so). The
 * rows must be runs at the rule's flow; `override` changes a constant for a what-if.
 */
export function chooseMinAllowance(rows: readonly AllowanceRow[], criteria: Criteria, override: Partial<FloorConstants> = {}): number | undefined {
  const constants = { ...constantsOf(criteria), ...override };
  const working = criteria.sweeps.minAllowanceShares.workingValue;
  if (working === undefined) throw new Error("criteria.json holds no working minAllowance");
  const floor = Rational.of(REGISTRATION_FEE * BigInt(constants.registrationFeeMultiple));
  const capitalOf = (row: AllowanceRow): Rational => Rational.of(toUnits(row.run.figures["capital"]!));
  const sorted = [...rows].sort((a, b) => a.minAllowance - b.minAllowance);
  const workingRow = sorted.find((row) => row.minAllowance === working);
  if (workingRow !== undefined && capitalOf(workingRow).gte(floor)) return working;
  return sorted.find((row) => row.minAllowance > working && capitalOf(row).gte(floor))?.minAllowance;
}

/** The smallest value of `leads` (days) not below the working lead; undefined when none is. */
export function chooseMaxFundingLead(leads: readonly number[], criteria: Criteria): number | undefined {
  const working = criteria.sweeps.maxFundingLeadDays.workingValue;
  if (working === undefined) throw new Error("criteria.json holds no working maxFundingLead");
  return [...leads].sort((a, b) => a - b).find((days) => days >= working);
}
