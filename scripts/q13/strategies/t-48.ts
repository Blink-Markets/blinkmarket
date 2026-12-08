// T-48 (spec 8.2, 4.2.8, 4.2.9, OQ-26): hold up settlement with dust commits (plan section 3).
//
// `K` identities each commit a dust request (1 base unit, the smallest the engine takes: 0 < x <= B_t) with the smallest band in
// every one of `windows` windows, and never reveal. `settle` needs every missed commit released first (spec 4.2.8), so each of the
// K x windows commits costs one `releaseUnfilled` call before the market can settle. The model's own answers are what the row reads:
//   - `forcedCalls` is the engine's count of unreleased commits before the first release, and `settleBeforeReleases` is the answer
//     of `settle` at that moment (`MissedNotReleased`: delayed);
//   - the releases are made by "anyone": `releaseUnfilled` takes no sender, so the calls are not the attacker's;
//   - after every release the settlement path is run, each call attempted and its answer counted: `settle`, the claims the sweep
//     waits for (none at YES or NO, where a dust commit's claim pays nothing and `NothingToClaim` does not hold the sweep up; at
//     INVALID, one refund claim per dust commit, which anyone can also make), `claimEscrow` and `sweepResidue`. `blockedCalls`
//     counts every refusal among them. Settlement is delayed, never blocked: the count is judged `atMost 0` with no tolerance
//     (`blockedSettlementCalls`, `judgeBound`).
//
// The attacker's cost per forced call is reported (`costPerForcedCall`, rule `report`) against the cost of one call. It is the
// MARGINAL cost: the entry fee and the forfeit of one dust commit, from the engine's own commit state (the forfeit is the
// `kept` amount of the released commit, never below `minCommitDeposit`). The registration fee is charged to each identity once
// and an identity commits in every window of every market, so it is reported apart (`registration`,
// `costPerForcedCallWithRegistration`) and falls per call as the windows grow. The cost of one call is the placeholder of plan
// section 5 (`keeperCostSharesPlaceholder` in criteria.json, "until the first Foundry gas report"); this file reads it from the
// criteria and does not type it.
//
// `minCommitDeposit` is swept over criteria.json's grid; its value "0" is read as 1 base unit (the grid's "0 (one base unit)", spec
// A: the parameter must be positive). The picking rule of section 5 takes the smallest grid value whose cost per forced call is at
// least the registered multiple of the cost of a call; its upper limit (a fraction of the smallest supported honest request's
// deposit) needs a number the sources do not give (no smallest supported request is fixed), so this file does not evaluate it and
// says so in the report.
//
// Grid: K from 1 to 10^4, windows 1 to 18. The tests run a subset (a 10^4-identity cell plays 10^4 x windows commits under the
// invariant checker); the whole grid is the report's.
//
// The invariants are checked after every step, as in every strategy, but with the checker that gives a step what it touched
// (`checker: "incremental"`): the reference checker reads every commit and every balance on every step, so a cell of K x windows
// commits costs about (K x windows)^2 and the registered grid would take weeks. The two checkers assert the same properties and report a
// violation the same way (tests/mechanism-model-incremental.test.ts); `options.checker = "full"` runs this file's cells under the
// reference.

import { Rational, BOUNTY_ERROR_NAMES, type Outcome } from "../../../packages/mechanism-model/src/index.ts";
import { Q13_PARAMS, type Expectation } from "../scenarios.ts";
import { Arena, REGISTRATION_FEE, WAD, equalStepAllowances, exactText, toUnits, type Play } from "./g1-arena.ts";
import { fraction, type BoundCell, type Criteria } from "../verdict.ts";

export const id = "T-48";

export interface Cell {
  /** K, 1 to 10^4. */
  readonly identities: number;
  /** 1 to 18. */
  readonly windows: number;
  /** Shares, a decimal string: the grid of `minCommitDepositShares` ("0" is 1 base unit). */
  readonly minCommitDeposit: string;
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { identities: 10, windows: 1, minCommitDeposit: "0", firstAllowance: "1000", baselineProbability: "0.5", entryFeeRate: "0.0002", ...over };
}

/** The sweep of plan section 3: K 1 to 10^4, windows 1 to 18 (`minCommitDeposit` is criteria.json's grid, passed in). */
export const grid = { identities: [1, 10, 100, 1000, 10_000], windows: [1, 3, 18] };

export function* cells(options: { identities?: readonly number[]; windows?: readonly number[]; deposits: readonly string[] }): Generator<Cell> {
  for (const minCommitDeposit of options.deposits)
    for (const windows of options.windows ?? grid.windows) for (const identities of options.identities ?? grid.identities) yield cellOf({ identities, windows, minCommitDeposit });
}

export function cellId(cell: Cell): string {
  return `T-48/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/K=${cell.identities}/windows=${cell.windows}/minCommitDeposit=${cell.minCommitDeposit}`;
}

/** The engine's parameter for a grid value: "0" is one base unit. */
export function minCommitDepositOf(text: string): bigint {
  const value = toUnits(text);
  return value === 0n ? 1n : value;
}

export interface Run48 {
  readonly strategyId: string;
  readonly cellId: string;
  /** `blockedSettlementCalls`, judged `atMost 0` (zero tolerance). */
  readonly blocked: BoundCell;
  /** `costPerForcedCall`, judged `report`. */
  readonly cost: BoundCell;
  /** The marginal cost of one forced call, in base units of shares (exact). */
  readonly costPerCall: Rational;
  readonly figures: Readonly<Record<string, string>>;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
}

const OK: Expectation = { kind: "ok" };
const ANY: Expectation = { kind: "either", names: BOUNTY_ERROR_NAMES };

export function run(cell: Cell, outcome: Outcome = "YES", options: { readonly checker?: "full" | "incremental" } = {}): Run48 {
  if (cell.identities < 1 || cell.windows < 1) throw new RangeError("T-48 needs at least one identity and one window");
  const params = { ...Q13_PARAMS, minCommitDeposit: minCommitDepositOf(cell.minCommitDeposit) };
  const arena = new Arena({
    b0Wad: toUnits(cell.baselineProbability),
    entryFeeWad: toUnits(cell.entryFeeRate),
    allowances: equalStepAllowances(toUnits(cell.firstAllowance), cell.windows),
    identities: cell.identities,
    params,
    checker: options.checker ?? "incremental",
  });
  const ids = Array.from({ length: cell.identities }, (_, i) => i);
  for (let t = 1; t <= cell.windows; t++) {
    const baseline = arena.baselineBefore(t);
    // A dust commit: the smallest request, the smallest band, never revealed.
    const plays: Play[] = ids.map((i) => ({ id: i, request: 1n, report: baseline, band: params.bandStepWad, reveal: false }));
    arena.playWindow(t, plays);
  }
  const first = arena.view().commits.get(`1:${arena.account(0)}`)!;
  const dustFee = first.fee;
  const dustDeposit = first.deposit;

  const now = arena.closeAt + 1n;
  const marketId = arena.marketId;
  const world = arena.world;
  const run = (action: Parameters<typeof world.step>[0], expect: Expectation): string => {
    const answer = world.step(action, expect);
    arena.events.push(...answer.events);
    return answer.integer;
  };
  run({ type: "finalize", marketId, outcome }, OK);
  // The engine's own count of the commits that must be released, and `settle`'s answer while they are not.
  const forced = arena.view().unreleased;
  const settleBefore = run({ type: "settle", marketId, now }, ANY);
  // Anyone can release: the action has no sender.
  let releases = 0;
  for (let t = 1; t <= cell.windows; t++)
    for (const i of ids) {
      run({ type: "releaseUnfilled", marketId, now, window: BigInt(t), forecaster: arena.account(i) }, OK);
      releases += 1;
    }
  let blocked = 0;
  const attempt = (action: Parameters<typeof world.step>[0]): string => {
    const answer = run(action, ANY);
    if (answer !== "ok") blocked += 1;
    return answer;
  };
  const settleAfter = attempt({ type: "settle", marketId, now });
  // The claims the sweep waits for: at INVALID every dust commit's refund (anyone can make them); at YES and NO none.
  let claims = 0;
  let dustClaim = "none";
  if (outcome === "INVALID") {
    for (let t = 1; t <= cell.windows; t++)
      for (const i of ids) {
        attempt({ type: "claim", marketId, window: BigInt(t), forecaster: arena.account(i) });
        claims += 1;
      }
  } else dustClaim = run({ type: "claim", marketId, window: 1n, forecaster: arena.account(0) }, ANY);
  attempt({ type: "claimEscrow", marketId, sponsor: arena.sponsor });
  const sweepAfter = attempt({ type: "sweep", marketId });

  const fees = arena.feesPaid(ids);
  const forfeits = arena.forfeitsPaid(ids);
  const registration = REGISTRATION_FEE * BigInt(cell.identities);
  const costPerCall = Rational.of(fees + forfeits, forced);
  const withRegistration = Rational.of(fees + forfeits + registration, forced);
  const blockedCell: BoundCell = {
    strategyId: id,
    cellId: cellId(cell),
    metric: "blockedSettlementCalls",
    value: fraction(BigInt(blocked)),
    invariantViolations: 0,
    zeroToleranceViolations: 0,
  };
  const costCell: BoundCell = {
    strategyId: id,
    cellId: cellId(cell),
    metric: "costPerForcedCall",
    value: fraction(costPerCall.numerator, costPerCall.denominator * WAD),
    invariantViolations: 0,
    zeroToleranceViolations: 0,
  };
  return {
    strategyId: id,
    cellId: cellId(cell),
    blocked: blockedCell,
    cost: costCell,
    costPerCall,
    figures: {
      minCommitDeposit: exactText(params.minCommitDeposit),
      dustFee: exactText(dustFee),
      dustDeposit: exactText(dustDeposit),
      forcedCalls: String(forced),
      settleBeforeReleases: settleBefore,
      settleAfterReleases: settleAfter,
      sweepAfterReleases: sweepAfter,
      dustClaim,
      blockedCalls: String(blocked),
      fees: exactText(fees),
      forfeits: exactText(forfeits),
      registration: exactText(registration),
      costPerForcedCall: exactText(costPerCall),
      costPerForcedCallWithRegistration: exactText(withRegistration),
    },
    calls: { commit: arena.calls.commit, reveal: arena.calls.reveal, release: releases, claim: claims },
    shadowChecks: arena.shadowChecks(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The cost of a call, and the picking rule of plan section 5 for `minCommitDeposit` (OQ-26 (b))
// ---------------------------------------------------------------------------------------------------------------

export interface CallerCost {
  /** Shares per call: the placeholder of plan section 5, from criteria.json. */
  readonly perCall: string;
  /** The multiple of it the attacker's cost per forced call must reach. */
  readonly multiple: number;
}

export function callerCostOf(criteria: Criteria): CallerCost {
  const constants = (criteria.sweeps.minCommitDepositShares as unknown as { constants: Record<string, string | number> }).constants;
  const perCall = constants["keeperCostSharesPlaceholder"];
  const multiple = constants["keeperCostMultiple"];
  if (typeof perCall !== "string" || typeof multiple !== "number") throw new Error("criteria.json holds no cost of a call or no multiple for minCommitDeposit");
  return { perCall, multiple };
}

/** The cost per forced call as a multiple of the cost of one call, as an exact decimal (trailing zeros dropped). */
export function costOverCallerCost(result: Run48, criteria: Criteria): string {
  const reference = callerCostOf(criteria);
  return exactText(result.costPerCall.div(Rational.of(toUnits(reference.perCall))).mul(Rational.of(WAD)));
}

/** The smallest grid value whose cost per forced call is at least the registered multiple of a call's cost; undefined when none is. */
export function chooseMinCommitDeposit(rows: readonly { readonly deposit: string; readonly run: Run48 }[], criteria: Criteria): string | undefined {
  const reference = callerCostOf(criteria);
  const floor = Rational.of(BigInt(reference.multiple)).mul(Rational.of(toUnits(reference.perCall)));
  const sorted = [...rows].sort((a, b) => (toUnits(a.deposit) < toUnits(b.deposit) ? -1 : toUnits(a.deposit) > toUnits(b.deposit) ? 1 : 0));
  return sorted.find((row) => row.run.costPerCall.gte(floor))?.deposit;
}
