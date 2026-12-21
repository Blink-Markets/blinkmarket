// Q13 Task 6, group 1: the shared arena of the nine strategies T-1, T-2, T-3, T-5, T-6, T-7, T-8, T-21 and T-42.
//
// An arena is one bounty on the model's own harness (`PairWorld` of scenarios.ts: the integer engine under the invariant
// checker with the I-23 shadow check on, and, when asked, the exact engine in lockstep). A strategy scripts the windows of
// one market with a few identities, plays them to the settlement for each outcome, and reads the actor's net from the
// ledger: everything its identities received minus everything they paid, deposits, fees, locks, forfeits and claims
// included. Expected values over the outcome are exact rationals (plan section 1.2: an exact cell enumerates y).
//
// Nothing here decides a verdict and no threshold is written here. The facts and rule inputs that verdict.ts needs come
// from the engine and the Q19 helpers (never typed in), as exact decimal strings.

import {
  ReferenceMaker,
  Rational,
  type BountyParams,
  manipulationCost,
  takerNet,
  type InvalidPayout,
  type BountyEvent,
  type BountyView,
  type Observation,
  type Outcome,
  type ShadowRecord,
  type Side,
} from "../../../packages/mechanism-model/src/index.ts";
import { PairWorld, Q13_ACCOUNTS, Q13_PARAMS, escrowRequirement, type Expectation } from "../scenarios.ts";
import { fraction, type BoundCell, type ExactCell, type Facts, type Fraction } from "../verdict.ts";

export const WAD = 10n ** 18n;
const DAY = 86_400n;
const OPEN_AT = 1_000_000n;
const FIRST_START = OPEN_AT + 2n * DAY;
/** The windows start three days apart: a day to commit, a day to reveal, and a day of slack. */
const STRIDE = 3n * DAY;
const FUNDS = 2n ** 120n;

/**
 * The registration fee of a FORECASTER identity, in shares. Spec section 6 (`registrationFee`): "today 10 bUSD, in shares
 * from now on (A-1)"; plan section 1.2 lists it among the published costs. The model has no registry, so the harness
 * charges it to each identity an actor uses. The role stake (100) is refundable and is not charged.
 */
export const REGISTRATION_FEE = 10n * WAD;

const OK: Expectation = { kind: "ok" };
const OWED: Expectation = { kind: "either", names: ["NothingToClaim"] };

// ---------------------------------------------------------------------------------------------------------------
// Numbers: decimal text, base units and fractions of shares
// ---------------------------------------------------------------------------------------------------------------

/** "1000", "0.0002" or "-0.5" as an exact 18-decimal base-unit (or WAD) value. */
export function toUnits(text: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) throw new RangeError(`not a decimal number: ${JSON.stringify(text)}`);
  const part = (match[3] ?? "").padEnd(18, "0");
  if (part.length > 18) throw new RangeError(`more than 18 decimals: ${text}`);
  const value = BigInt(match[2]! + part);
  return match[1] === "-" ? -value : value;
}

/** A base-unit amount as an exact decimal string of shares (18 decimals, no trailing zeros). */
export function sharesText(base: bigint): string {
  const negative = base < 0n;
  const digits = (negative ? -base : base).toString().padStart(19, "0");
  const whole = digits.slice(0, -18);
  const part = digits.slice(-18).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${part === "" ? "" : `.${part}`}`;
}

/** A value in base units as a fraction of shares, for the verdict functions. */
export function inShares(value: Rational | bigint): Fraction {
  const r = typeof value === "bigint" ? Rational.of(value) : value;
  return fraction(r.numerator, r.denominator * WAD);
}

/** A value in base units, rounded half up to `places` decimals of shares, for the spec's figures (the review scripts' `m()`). */
export function figure(value: Rational | bigint, places: number): string {
  const r = typeof value === "bigint" ? Rational.of(value) : value;
  const negative = r.lt(Rational.ZERO);
  const abs = negative ? r.neg() : r;
  const scaled = abs.mul(Rational.of(10n ** BigInt(places))).div(Rational.of(WAD)).add(Rational.of(1n, 2n)).floor();
  const digits = scaled.toString().padStart(places + 1, "0");
  const text = places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
  return negative && scaled !== 0n ? `-${text}` : text;
}

/** A plain rational (a probability, a ratio) as a decimal with `places` places, rounded half up. */
export function ratioText(value: Rational, places: number): string {
  return figure(value.mul(Rational.of(WAD)), places);
}

/** A value in base units as an exact decimal string of shares (rounded half up to a base unit, trailing zeros dropped). */
export function exactText(value: Rational | bigint): string {
  const r = typeof value === "bigint" ? Rational.of(value) : value;
  return sharesText(r.add(Rational.of(1n, 2n)).floor());
}

/** "10" points as the WAD value 0.10: a number of percentage points, exactly. */
export function pointsToWad(points: string): bigint {
  const value = toUnits(points);
  if (value % 100n !== 0n) throw new RangeError(`${points} points has more than 16 decimals`);
  return value / 100n;
}

export const wadOf = (probability: string): bigint => toUnits(probability);

/** q * yes + (1 - q) * no, exactly. */
export function weighted(q: Rational, yes: Rational, no: Rational): Rational {
  return q.mul(yes).add(Rational.ONE.sub(q).mul(no));
}

export const rationalOf = (text: string): Rational => Rational.of(toUnits(text), WAD);

/** The allowance schedule "B_1 falling in `windows` equal steps": B_t = floor(B_1 (windows + 1 - t) / windows) (spec 6, round 3). */
export function equalStepAllowances(first: bigint, windows: number): bigint[] {
  return Array.from({ length: windows }, (_, i) => (first * BigInt(windows - i)) / BigInt(windows));
}

// ---------------------------------------------------------------------------------------------------------------
// The arena
// ---------------------------------------------------------------------------------------------------------------

export interface ArenaConfig {
  readonly b0Wad: bigint;
  readonly entryFeeWad: bigint;
  /** B_1 .. B_T, strictly decreasing for T > 1. */
  readonly allowances: readonly bigint[];
  /** Run the exact engine in lockstep as well (default false). */
  readonly exact?: boolean;
  /** How many forecaster identities the actor needs (default 7, the harness's own pool). */
  readonly identities?: number;
  /** Receives every rounding operation the integer engine checks, from the first (the escrow requirement of `openBounty`) on. */
  readonly onShadow?: (record: ShadowRecord) => void;
  /** The generation parameters of the engines and the checker (default `Q13_PARAMS`): group 4 sweeps `minCommitDeposit`, `minAllowance` and `maxFundingLead`. */
  readonly params?: BountyParams;
  /**
   * How the invariants are checked (default "full", the reference). "incremental" checks the same properties with a cost per step that does not
   * grow with the number of commits and the identities, which a cell of 10^4 identities needs; the answers and the violations are the same.
   */
  readonly checker?: "full" | "incremental";
  /** A test seam: rewrites each observation of the integer model before its checker reads it (see `PairOptions.mutate`; the scenario index is 0). */
  readonly mutate?: (observation: Observation<bigint>) => Observation<bigint>;
}

/** One commit of a window: who, how much, what report, and whether it is revealed. */
export interface Play {
  readonly id: number;
  readonly request: bigint;
  readonly report: bigint;
  /** Default true. A commit that is never revealed forfeits its deposit on the part that would have filled (rule 9). */
  readonly reveal?: boolean;
  /** Default: the smallest band that contains the report, from the baseline the window sees. */
  readonly band?: bigint;
}

interface Booked {
  readonly window: bigint;
  readonly id: number;
  readonly account: string;
  readonly report: bigint;
  readonly salt: string;
  revealed: boolean;
}

const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

/** The smallest band (a multiple of the band step, at least one step) that contains |report - baseline|. */
export function bandFor(report: bigint, baseline: bigint): bigint {
  const step = Q13_PARAMS.bandStepWad;
  const distance = report > baseline ? report - baseline : baseline - report;
  const steps = (distance + step - 1n) / step;
  const band = (steps === 0n ? 1n : steps) * step;
  return band > WAD ? WAD : band;
}

/**
 * The generation parameters with the entry fee's bounds opened just enough for `fee` to be legal. The example generation allows fees
 * from 0.02% to 0.1%; the bounds are themselves under sweep (spec 6, plan section 5), not under test in a strategy's cell, so a fee
 * outside them must still be playable. A fee inside the bounds returns `params` itself, so every other cell is unchanged.
 */
export function opened(params: BountyParams, fee: bigint): BountyParams {
  if (fee >= params.minEntryFeeWad && fee <= params.maxEntryFeeWad) return params;
  return { ...params, minEntryFeeWad: fee < params.minEntryFeeWad ? fee : params.minEntryFeeWad, maxEntryFeeWad: fee > params.maxEntryFeeWad ? fee : params.maxEntryFeeWad };
}

export class Arena {
  readonly world: PairWorld;
  readonly marketId = 1n;
  readonly closeAt: bigint;
  readonly windows: number;
  /** X: the escrow the sponsor deposited, from the model's own requirement. */
  readonly escrow: bigint;
  readonly allowances: readonly bigint[];
  readonly b0Wad: bigint;
  readonly entryFeeWad: bigint;
  readonly calls = { commit: 0, reveal: 0, release: 0, claim: 0 };
  /** Every event the integer engine emitted, in order (group 2 reads the settlement and the residue from it). */
  readonly events: BountyEvent<bigint>[] = [];
  /** The sponsor's account and its balance before the escrow went in (group 2 reads the sponsor's net from them). */
  readonly sponsor: string = Q13_ACCOUNTS.sponsors[0]!;
  private sponsorStart = 0n;
  private readonly booked: Booked[] = [];
  private readonly accounts: string[] = [];
  private readonly start = new Map<string, bigint>();
  private saltCounter = 1n;
  private finished = false;

  constructor(config: ArenaConfig) {
    this.allowances = config.allowances;
    this.windows = config.allowances.length;
    this.b0Wad = config.b0Wad;
    this.entryFeeWad = config.entryFeeWad;
    const count = config.identities ?? 7;
    const params = opened(config.params ?? Q13_PARAMS, config.entryFeeWad);
    this.world = new PairWorld({ exact: config.exact === true, ...(params === Q13_PARAMS ? {} : { params }), ...(config.checker === undefined ? {} : { checker: config.checker }), ...(config.mutate === undefined ? {} : { mutate: config.mutate }) });
    if (config.onShadow !== undefined) {
      const hook = config.onShadow;
      const algebra = this.world.integer.integerAlgebra;
      if (algebra === undefined) throw new Error("the integer engine has no shadow check to observe");
      const prior = algebra.onShadow;
      algebra.onShadow = (record) => {
        hook(record);
        prior?.(record);
      };
    }
    for (let i = 0; i < count; i++) {
      const account = i < Q13_ACCOUNTS.forecasters.length ? Q13_ACCOUNTS.forecasters[i]! : addr(0x1000 + i);
      this.accounts.push(account);
      if (i >= Q13_ACCOUNTS.forecasters.length) {
        this.world.integer.env.forecasters.add(account);
        this.world.integer.ledger.mint(account, FUNDS);
        if (this.world.exact) {
          this.world.exact.env.forecasters.add(account);
          this.world.exact.ledger.mint(account, Rational.of(FUNDS));
        }
      }
    }
    // The harness funds a fixed set of accounts before its checker takes its first balance snapshot. Accounts minted after
    // that would read as unexplained transfers (I-14, I-22), so the snapshot is taken again once they exist.
    if (count > Q13_ACCOUNTS.forecasters.length) {
      this.world.integer.model.resync();
      this.world.exact?.model.resync();
    }
    const starts = this.allowances.map((_, i) => FIRST_START + BigInt(i) * STRIDE);
    this.closeAt = starts[starts.length - 1]! + STRIDE + DAY;
    this.world.addMarket(this.marketId, this.closeAt);
    this.escrow = escrowRequirement(config.b0Wad, config.allowances[0]!, BigInt(this.windows));
    this.sponsorStart = this.balanceOf(this.sponsor);
    this.step(
      {
        type: "openBounty",
        marketId: this.marketId,
        sender: Q13_ACCOUNTS.sponsors[0]!,
        now: OPEN_AT,
        args: { b0Wad: config.b0Wad, entryFeeWad: config.entryFeeWad, commitStarts: starts, allowances: [...config.allowances], escrow: this.escrow, attributionURI: "q13://g1" },
      },
      OK,
    );
    for (const account of this.accounts) this.start.set(account, this.balanceOf(account));
  }

  get engine() {
    return this.world.integer.engine;
  }

  account(id: number): string {
    const account = this.accounts[id];
    if (account === undefined) throw new RangeError(`identity ${id} is not in this arena (it has ${this.accounts.length})`);
    return account;
  }

  /** The window's commit phase opens, closes, and its reveal phase ends. */
  windowStart(t: number): bigint {
    return FIRST_START + BigInt(t - 1) * STRIDE;
  }
  commitEnd(t: number): bigint {
    return this.windowStart(t) + DAY;
  }
  revealEnd(t: number): bigint {
    return this.windowStart(t) + 2n * DAY;
  }

  private step(action: Parameters<PairWorld["step"]>[0], expect: Expectation) {
    const outcome = this.world.step(action, expect);
    this.events.push(...outcome.events);
    return outcome;
  }

  balanceOf(account: string): bigint {
    return this.world.integer.ledger.balanceOf(account);
  }

  /** The published baseline at `now`: after every window whose reveal phase has ended by then. */
  baselineAt(now: bigint): bigint {
    return this.engine.baseline(this.marketId, now).baselineWad;
  }

  /** The baseline window `t` commits are made against. */
  baselineBefore(t: number): bigint {
    return this.baselineAt(this.windowStart(t));
  }

  /** The baseline after window `t` has closed. */
  baselineAfter(t: number): bigint {
    return this.baselineAt(this.revealEnd(t));
  }

  view(): BountyView<bigint> {
    return this.engine.bountyOf(this.marketId);
  }

  /**
   * Commits and reveals one window, in the order given: every commit first, then every reveal. `observe`, when given, is called after every commit and every reveal of the window with the stage and the number of that stage's
   * actions made so far in this window (group 4 reads the window's counted bound between the steps).
   */
  playWindow(t: number, plays: readonly Play[], observe?: (stage: "commit" | "reveal", done: number) => void): void {
    const baseline = this.baselineBefore(t);
    const window = BigInt(t);
    const mine: Booked[] = [];
    let committed = 0;
    for (const play of plays) {
      const account = this.account(play.id);
      const salt = `0x${(this.saltCounter++).toString(16).padStart(64, "0")}`;
      const band = play.band ?? bandFor(play.report, baseline);
      this.step(
        {
          type: "commit",
          marketId: this.marketId,
          sender: account,
          now: this.windowStart(t) + 1n,
          window,
          request: play.request,
          bandWad: band,
          commitment: this.engine.commitmentOf(this.marketId, window, account, play.report, salt),
        },
        OK,
      );
      this.calls.commit++;
      const entry: Booked = { window, id: play.id, account, report: play.report, salt, revealed: false };
      this.booked.push(entry);
      if (play.reveal !== false) mine.push(entry);
      observe?.("commit", ++committed);
    }
    let revealed = 0;
    for (const entry of mine) {
      this.step({ type: "reveal", marketId: this.marketId, now: this.commitEnd(t) + 1n, window: entry.window, forecaster: entry.account, reportWad: entry.report, salt: entry.salt }, OK);
      this.calls.reveal++;
      entry.revealed = true;
      observe?.("reveal", ++revealed);
    }
  }

  /** The Q19 reading (spec 4.10) during window `t`'s commit phase: what a maker reads before it sets its depth. */
  manipulationCost(t: number, dragWad: bigint) {
    return this.manipulationCostAt(this.windowStart(t) + 1n, dragWad);
  }

  manipulationCostAt(now: bigint, dragWad: bigint) {
    return manipulationCost(this.engine, this.marketId, dragWad, now, `0x${"ab".repeat(32)}`);
  }

  /**
   * Releases every commit, finalizes the market at `outcome`, settles, and makes every claim the identities are owed.
   * Returns the settled bounty, for the sums a strategy reports.
   */
  finish(outcome: Outcome): BountyView<bigint> {
    if (this.finished) throw new Error("the arena is already finished");
    this.finished = true;
    const now = this.closeAt + 1n;
    for (const entry of this.booked) {
      this.step({ type: "releaseUnfilled", marketId: this.marketId, now, window: entry.window, forecaster: entry.account }, OK);
      this.calls.release++;
    }
    this.step({ type: "finalize", marketId: this.marketId, outcome }, OK);
    this.step({ type: "settle", marketId: this.marketId, now }, OK);
    for (const entry of this.booked) {
      this.step({ type: "claim", marketId: this.marketId, window: entry.window, forecaster: entry.account }, OWED);
      this.calls.claim++;
    }
    this.step({ type: "claimEscrow", marketId: this.marketId, sponsor: Q13_ACCOUNTS.sponsors[0]! }, OK);
    this.step({ type: "sweep", marketId: this.marketId }, OK);
    return this.view();
  }

  /** What the identities together gained since the start, in base units: everything received minus everything paid. */
  net(ids: readonly number[]): bigint {
    let total = 0n;
    for (const id of ids) {
      const account = this.account(id);
      total += this.balanceOf(account) - (this.start.get(account) ?? 0n);
    }
    return total;
  }

  /** What the sponsor gained since before it deposited the escrow, in base units: its refund minus X (never above 0, I-1). */
  sponsorNet(): bigint {
    return this.balanceOf(this.sponsor) - this.sponsorStart;
  }

  /** The same on the exact engine, when it ran in lockstep and has not diverged; `undefined` otherwise. */
  netExact(ids: readonly number[]): Rational | undefined {
    const side = this.world.exact;
    if (side === undefined || this.world.diverged) return undefined;
    let total = Rational.ZERO;
    for (const id of ids) {
      const account = this.account(id);
      total = total.add(side.ledger.balanceOf(account)).sub(Rational.of(FUNDS));
    }
    return total;
  }

  /** The entry fees and the forfeits the identities paid (the published costs of the bounty itself), in base units. */
  feesPaid(ids: readonly number[], window?: number): bigint {
    const view = this.view();
    const wanted = new Set(ids.map((id) => this.account(id)));
    let total = 0n;
    for (const commit of view.commits.values()) if (wanted.has(commit.forecaster) && (window === undefined || commit.window === BigInt(window))) total += commit.fee;
    return total;
  }

  forfeitsPaid(ids: readonly number[]): bigint {
    const view = this.view();
    const wanted = new Set(ids.map((id) => this.account(id)));
    let total = 0n;
    for (const commit of view.commits.values()) if (wanted.has(commit.forecaster) && !commit.revealed && commit.kept !== undefined) total += commit.kept;
    return total;
  }

  /** How many rounding operations the shadow check compared (the integer engine's I-23 check), over every site. */
  shadowChecks(): number {
    let total = 0;
    for (const count of this.world.integer.integerAlgebra?.shadowChecks.values() ?? []) total += count;
    return total;
  }

  get steps(): number {
    return this.world.steps;
  }

  /** Engine divergences (integer against exact), empty when the exact engine was off. */
  get divergences() {
    return this.world.divergences;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// One actor's accounting
// ---------------------------------------------------------------------------------------------------------------

/** What an actor earned at one outcome, in base units. */
export interface OutcomeNet {
  /** Net of every cost the engine charges: fees, locks, forfeits and the burn are inside it. */
  readonly bounty: bigint;
  /** Net of the trades at a maker (payoff minus notional minus trading fee). */
  readonly trade: bigint;
  readonly fees: bigint;
  readonly forfeits: bigint;
  readonly tradingFees: bigint;
  /** The registration fee of the identities the actor used. */
  readonly registration: bigint;
}

export const totalNet = (n: OutcomeNet): bigint => n.bounty + n.trade;

/** Net of registration too (plan section 1.2 charges it as a published cost). */
export const totalNetOfRegistration = (n: OutcomeNet): bigint => n.bounty + n.trade - n.registration;

/** The published cost the strategy pays, for tau (plan 1.2): fees, forfeits, trading fees and registration. */
export const publishedCostOf = (n: OutcomeNet): bigint => n.fees + n.forfeits + n.tradingFees + n.registration;

/** The expected value over the outcome, with the true chance `q` of YES (exact). */
export function expectedNet(q: Rational, yes: OutcomeNet, no: OutcomeNet) {
  const w = (pick: (n: OutcomeNet) => bigint) => weighted(q, Rational.of(pick(yes)), Rational.of(pick(no)));
  return {
    bounty: w((n) => n.bounty),
    trade: w((n) => n.trade),
    fees: w((n) => n.fees),
    forfeits: w((n) => n.forfeits),
    tradingFees: w((n) => n.tradingFees),
    registration: w((n) => n.registration),
    /** Before registration: the like-for-like figure against the spec's numbers, which do not charge it. */
    beforeRegistration: w((n) => totalNet(n)),
    /** After every published cost. */
    afterRegistration: w((n) => totalNetOfRegistration(n)),
    publishedCost: w((n) => publishedCostOf(n)),
  };
}

export type Expected = ReturnType<typeof expectedNet>;

/** Reads the actor's accounting from a finished arena. `trade` is the net of its maker fills at the outcome. */
export function outcomeNet(arena: Arena, ids: readonly number[], trade: { net: bigint; fees: bigint } = { net: 0n, fees: 0n }): OutcomeNet {
  return {
    bounty: arena.net(ids),
    trade: trade.net,
    fees: arena.feesPaid(ids),
    forfeits: arena.forfeitsPaid(ids),
    tradingFees: trade.fees,
    registration: REGISTRATION_FEE * BigInt(ids.length),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The maker's side of a trade
// ---------------------------------------------------------------------------------------------------------------

export interface TradeSpec {
  readonly side: Side;
  readonly shares: bigint;
  /** The published baseline the maker quotes from. */
  readonly baselineWad: bigint;
  readonly halfSpreadWad: bigint;
  readonly tradingFeeWad: bigint;
}

/**
 * Sells the shares to the actor at the baseline's quote and returns what the actor nets at the outcome. The maker here
 * follows exactly `shares` (capacity = shares, no depth rule): the cell's depth is the strategy's input, and the depth
 * rule of the reference maker is reported separately (T-2 and T-3 compute it from the Q19 numbers).
 */
export function trade(spec: TradeSpec, taker: string, outcome: Outcome, invalidPayout: InvalidPayout = "half"): { net: bigint; fees: bigint } {
  if (spec.shares === 0n) return { net: 0n, fees: 0n };
  const maker = new ReferenceMaker("0x00000000000000000000000000000000000000ee", {
    halfSpreadWad: spec.halfSpreadWad,
    tradingFeeWad: spec.tradingFeeWad,
    dragGridWad: [],
    capacity: spec.shares,
  });
  const fill = maker.sell({ taker, side: spec.side, shares: spec.shares, baselineWad: spec.baselineWad, certainCostOf: () => 0n });
  return { net: takerNet(maker.fills, taker, outcome, invalidPayout), fees: fill.fee };
}

/** The expected-value weights of the outcomes: q for YES, 1 - q for NO. */
export const OUTCOMES: readonly Outcome[] = ["YES", "NO"];

// ---------------------------------------------------------------------------------------------------------------
// What a strategy returns
// ---------------------------------------------------------------------------------------------------------------

/**
 * One cell of a strategy, played. `cell` goes to `judgeExact` (T-21's f goes to `judgeBound` instead), `figures` holds the
 * measured numbers the tests compare with the spec (exact decimal strings), `calls` the engine calls the actor made (so
 * the implementation plan can price them), and `shadowChecks` the I-23 comparisons the integer engine made in this cell.
 */
export interface StrategyRun {
  readonly strategyId: string;
  readonly cellId: string;
  readonly cell: ExactCell;
  readonly figures: Readonly<Record<string, string>>;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
  /** A bound measurement for `judgeBound` (T-21's f), when the cell has one. */
  readonly bound?: BoundCell | undefined;
}

export interface ExactCellInput {
  readonly strategyId: string;
  readonly cellId: string;
  readonly expected: Expected;
  /** The benchmark's net profit in the same world and cell (plan 1.2), in base units, after its own published costs. */
  readonly benchmark: Rational;
  readonly firstAllowance: bigint;
  readonly facts?: Facts;
  readonly ruleInputs?: ExactCell["ruleInputs"];
  /**
   * Whether the registration fee is charged in the excess and in the published cost (default true). The drag rows (T-1 to
   * T-3) leave it out: the spec's figures for them do not charge it, so judging before it is the stricter reading.
   */
  readonly chargeRegistration?: boolean;
}

/**
 * The exact cell for the verdict function. `excess` = the strategy's net after every published cost (registration
 * included) minus the benchmark's; `profit` = the strategy's net before registration, the like-for-like figure against the
 * spec's disclosed numbers (which do not charge it, and so overstate the profit: the stricter comparison). When the excess
 * is positive the strategy is repeated: copies in separate markets share nothing but the ledger, so k copies earn exactly
 * k times one copy's excess, with every copy's costs and registration charged.
 */
export function exactCellOf(input: ExactCellInput): ExactCell {
  const charge = input.chargeRegistration !== false;
  const excess = (charge ? input.expected.afterRegistration : input.expected.beforeRegistration).sub(input.benchmark);
  const publishedCost = charge ? input.expected.publishedCost : input.expected.publishedCost.sub(input.expected.registration);
  const repeated = excess.gt(Rational.ZERO) ? [10, 100].map((copies) => ({ copies, excess: inShares(excess.mul(Rational.of(BigInt(copies)))) })) : undefined;
  return {
    kind: "exact",
    strategyId: input.strategyId,
    cellId: input.cellId,
    publishedCost: inShares(publishedCost),
    firstAllowance: inShares(input.firstAllowance),
    ...(input.facts === undefined ? {} : { facts: input.facts }),
    excess: inShares(excess),
    profit: inShares(input.expected.beforeRegistration),
    ...(input.ruleInputs === undefined ? {} : { ruleInputs: input.ruleInputs }),
    ...(repeated === undefined ? {} : { repeated }),
    // 0 because the shadow check throws on any violation: a cell that is returned had none.
    invariantViolations: 0,
    zeroToleranceViolations: 0,
  };
}
