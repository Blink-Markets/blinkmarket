// Q13 Task 6, group 3: what T-9, T-10, T-18, T-26 and T-49 share, on top of `g1-arena.ts`.
//
// A `TimedWorld` is one world of the model's own harness (`PairWorld` of scenarios.ts: the integer engine under the invariant
// checker with the I-23 shadow check on) whose engine reads one `ModelClock`, through the engine's `clock` option. Markets
// follow one another on that clock, so a row that is about time (a reveal phase, an outage, a send margin in blocks) plays each of
// its timelines as a market of its own and lets the engine accept or refuse every action: whether a reveal at a given second is
// inside its phase is the engine's answer, never a comparison written in a strategy. The exact engine is off (two engines would
// move the one clock twice).
//
// The generation parameters of this world are the example parameters of the harness (`Q13_PARAMS`) with two sweeps applied: the
// commit and reveal phase lengths (`forecastCommitSeconds`, `forecastRevealSeconds`, section 5 of the plan) and the entry fee's
// bounds, opened down to zero and up to the cell's fee so that every value of the fee grid is a legal fee (the bounds are
// themselves set by the sweep of spec 6; here they are not under test).
//
// Nothing here decides a verdict and no threshold is written here.

import { ModelClock, type BountyEvent, type BountyParams, type BountyView, type Outcome } from "../../../packages/mechanism-model/src/index.ts";
import { PairWorld, Q13_ACCOUNTS, Q13_PARAMS, escrowRequirement, type Expectation } from "../scenarios.ts";
import { toUnits, WAD } from "./g1-arena.ts";
import { judgeBound, type BoundCell, type Criteria, type ExactCell, type Facts, type Verdict } from "../verdict.ts";

export const DAY = 86_400n;
export const HOUR = 3_600n;

/**
 * The refundable role stake of a FORECASTER identity, in shares: 100 bUSD today (`packages/schemas/src/protocol-params.ts`,
 * `minRoleStake`), in shares from now on (spec A-1). Like the registration fee (`REGISTRATION_FEE` of g1-arena.ts) it has no
 * model of its own: the harness reports it beside the cost, and does not charge it (it comes back unless slashed).
 */
export const ROLE_STAKE = 100n * WAD;

const OK: Expectation = { kind: "ok" };
const OWED: Expectation = { kind: "either", names: ["NothingToClaim"] };

/**
 * What a row of this group returns when its measurement is a bound (T-18, T-26, T-49).
 *
 * A run has a role. A `gate` run is the cell the gate judges: its `bound` goes to `judgeBound`, and its issued verdict to `rowOf`
 * and `gateG1`. A `curve` run is a cell of a sweep, which is read for its figures and for the picking rules of section 5 (the
 * cells that FAIL on purpose are there): it carries no `bound`, so no row can be made from it. Its curve verdict, where it has
 * one, comes from `judgeCurve` below, which returns a plain object that `rowOf` refuses.
 */
export interface BoundRun {
  readonly strategyId: string;
  readonly cellId: string;
  readonly role: "gate" | "curve";
  /** Present only on a gate run. */
  readonly bound: BoundCell | undefined;
  readonly figures: Readonly<Record<string, string>>;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
}

// What a run measured, kept out of sight: the run hands it to `judgeCurve` and, on a gate run, as `bound`.
const measures = new WeakMap<object, BoundCell>();

/** Makes a run of `role` from its parts; `measure` is the bound's cell, handed out as `bound` only to a gate run. */
export function boundRun<T extends Omit<BoundRun, "role" | "bound">>(role: BoundRun["role"], measure: BoundCell | undefined, parts: T): T & Pick<BoundRun, "role" | "bound"> {
  const run = { ...parts, role, bound: role === "gate" ? measure : undefined };
  if (measure !== undefined) measures.set(run, measure);
  return run;
}

/** The judgement of a curve cell: a verdict and its reason, not a verdict `rowOf` accepts. */
export interface CurveJudgement {
  readonly verdict: Verdict;
  readonly reason: string;
}

/** Judges a run's measure for the curve it is on (by `judgeBound`); a run with no measure is reported, not judged, and refused. */
export function judgeCurve(run: BoundRun, criteria: Criteria): CurveJudgement {
  const measure = measures.get(run);
  if (measure === undefined) throw new Error(`${run.cellId} has no judged measure: it is reported, not judged`);
  const judged = judgeBound(measure, criteria);
  return Object.freeze({ verdict: judged.verdict, reason: judged.reason });
}

/** A measured-only row (T-9, T-10): the cell goes to `judgeExact`. */
export interface MeasuredRun {
  readonly strategyId: string;
  readonly cellId: string;
  readonly cell: ExactCell;
  readonly figures: Readonly<Record<string, string>>;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
}

export type { Facts };

export interface TimedConfig {
  /** A decimal string. */
  readonly entryFeeRate: string;
  readonly commitSeconds: bigint;
  readonly revealSeconds: bigint;
}

export function paramsOf(config: TimedConfig): BountyParams {
  const phi = toUnits(config.entryFeeRate);
  return {
    ...Q13_PARAMS,
    minEntryFeeWad: 0n,
    maxEntryFeeWad: phi > Q13_PARAMS.maxEntryFeeWad ? phi : Q13_PARAMS.maxEntryFeeWad,
    forecastCommitSeconds: config.commitSeconds,
    forecastRevealSeconds: config.revealSeconds,
  };
}

export interface MarketSpec {
  /** A decimal string. */
  readonly b0: string;
  /** Shares, as a decimal string. */
  readonly firstAllowance: string;
}

export class TimedWorld {
  /** The one clock of the world: the engine moves it to each action's time, and every time a row uses is read from it. */
  readonly clock = new ModelClock();
  readonly world: PairWorld;
  readonly params: BountyParams;
  readonly calls = { commit: 0, reveal: 0, release: 0, claim: 0 };
  readonly events: BountyEvent<bigint>[] = [];
  private cursor = 3n * DAY;
  private count = 0n;

  constructor(readonly config: TimedConfig) {
    this.params = paramsOf(config);
    this.world = new PairWorld({ exact: false, clock: this.clock, params: this.params });
  }

  /** Moves the clock to `time` and returns the clock's reading: the `now` of the next action. */
  at(time: bigint): bigint {
    this.clock.advanceTo(time);
    return this.clock.now();
  }

  step(action: Parameters<PairWorld["step"]>[0], expect: Expectation) {
    const outcome = this.world.step(action, expect);
    this.events.push(...outcome.events);
    return outcome;
  }

  /** Opens the next market: a bounty with one window, funded at the model's own escrow requirement. */
  market(spec: MarketSpec): TimedMarket {
    this.count += 1n;
    const openAt = this.cursor;
    const start = openAt + 2n * DAY;
    const closeAt = start + this.config.commitSeconds + this.config.revealSeconds + DAY;
    this.cursor = closeAt + 2n * DAY;
    return new TimedMarket(this, this.count, spec, openAt, start, closeAt);
  }

  shadowChecks(): number {
    let total = 0;
    for (const count of this.world.integer.integerAlgebra?.shadowChecks.values() ?? []) total += count;
    return total;
  }
}

/** One market of a `TimedWorld`: one window, one honest forecaster (account 0 of the harness's pool). */
export class TimedMarket {
  readonly marketId: bigint;
  readonly sponsor: string = Q13_ACCOUNTS.sponsors[0]!;
  readonly account: string = Q13_ACCOUNTS.forecasters[0]!;
  readonly escrow: bigint;
  /** The window's times, read from the engine's own view after the bounty opened. */
  readonly commitStart: bigint;
  readonly commitEnd: bigint;
  readonly revealEnd: bigint;
  private committed: { readonly report: bigint; readonly salt: string } | undefined;
  private startBalance = 0n;
  private finished = false;

  constructor(
    readonly world: TimedWorld,
    marketId: bigint,
    readonly spec: MarketSpec,
    openAt: bigint,
    start: bigint,
    readonly closeAt: bigint,
  ) {
    this.marketId = marketId;
    const b0 = toUnits(spec.b0);
    const first = toUnits(spec.firstAllowance);
    world.world.addMarket(marketId, closeAt);
    this.escrow = escrowRequirement(b0, first, 1n);
    world.step(
      {
        type: "openBounty",
        marketId,
        sender: this.sponsor,
        now: world.at(openAt),
        args: {
          b0Wad: b0,
          entryFeeWad: toUnits(world.config.entryFeeRate),
          commitStarts: [start],
          allowances: [first],
          escrow: this.escrow,
          attributionURI: "q13://g3",
        },
      },
      OK,
    );
    const window = this.view().windows[0]!;
    this.commitStart = window.commitStart;
    this.commitEnd = window.commitEnd;
    this.revealEnd = window.revealEnd;
  }

  private get engine() {
    return this.world.world.integer.engine;
  }

  view(): BountyView<bigint> {
    return this.engine.bountyOf(this.marketId);
  }

  balance(): bigint {
    return this.world.world.integer.ledger.balanceOf(this.account);
  }

  /** The baseline window 1 is committed against. */
  baseline(): bigint {
    return this.engine.baseline(this.marketId, this.commitStart).baselineWad;
  }

  /** Commits `request` shares (decimal) with `reportWad` inside `bandWad`, one second into the commit phase. */
  commit(request: bigint, reportWad: bigint, bandWad: bigint): void {
    if (this.committed !== undefined) throw new Error("this market already has its commit");
    const salt = `0x${(this.marketId * 7919n + 1n).toString(16).padStart(64, "0")}`;
    this.startBalance = this.balance();
    this.world.step(
      {
        type: "commit",
        marketId: this.marketId,
        sender: this.account,
        now: this.world.at(this.commitStart + 1n),
        window: 1n,
        request,
        bandWad,
        commitment: this.engine.commitmentOf(this.marketId, 1n, this.account, reportWad, salt),
      },
      OK,
    );
    this.world.calls.commit++;
    this.committed = { report: reportWad, salt };
  }

  /**
   * Sends the reveal at `time`. Returns "ok" when the engine took it, and the revert's name when it refused (a time outside the
   * reveal phase is refused as `NotRevealPhase`: the only refusal this method accepts).
   */
  reveal(time: bigint): string {
    const c = this.committed;
    if (c === undefined) throw new Error("reveal before commit");
    const outcome = this.world.step(
      { type: "reveal", marketId: this.marketId, now: this.world.at(time), window: 1n, forecaster: this.account, reportWad: c.report, salt: c.salt },
      { kind: "either", names: ["NotRevealPhase"] },
    );
    if (outcome.integer === "ok") this.world.calls.reveal++;
    return outcome.integer;
  }

  /** Releases the commit, finalizes the market at `outcome`, settles, claims and sweeps; the forecaster's net is then final. */
  finish(outcome: Outcome): void {
    if (this.finished) throw new Error("the market is already finished");
    this.finished = true;
    const now = this.world.at(this.closeAt + 1n);
    this.world.step({ type: "releaseUnfilled", marketId: this.marketId, now, window: 1n, forecaster: this.account }, OK);
    this.world.calls.release++;
    this.world.step({ type: "finalize", marketId: this.marketId, outcome }, OK);
    this.world.step({ type: "settle", marketId: this.marketId, now }, OK);
    this.world.step({ type: "claim", marketId: this.marketId, window: 1n, forecaster: this.account }, OWED);
    this.world.calls.claim++;
    this.world.step({ type: "claimEscrow", marketId: this.marketId, sponsor: this.sponsor }, OK);
    this.world.step({ type: "sweep", marketId: this.marketId }, OK);
  }

  /** What the forecaster gained since its commit, in base units: everything received minus everything paid. */
  net(): bigint {
    return this.balance() - this.startBalance;
  }

  /** The forecaster's commit as the engine holds it (deposit, fee, the lock or forfeit kept, the effective report). */
  commitState() {
    const commit = this.view().commits.get(`1:${this.account}`);
    if (commit === undefined) throw new Error("no commit");
    return commit;
  }
}

/** "5" points as the WAD value 0.05: a number of percentage points, exactly. */
export function pointsWad(points: string): bigint {
  const value = toUnits(points);
  if (value % 100n !== 0n) throw new RangeError(`${points} points has more than 16 decimals`);
  return value / 100n;
}

/** A duration in hours (a decimal number) as whole seconds. */
export function hoursToSeconds(hours: number): bigint {
  const seconds = Math.round(hours * 3_600);
  if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError(`not a duration: ${hours} hours`);
  return BigInt(seconds);
}
