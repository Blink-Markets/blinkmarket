// The security bound of spec 4.3 and the bound ledger of spec 4.4. STYLISED: it models `BlinkMarkets`' ledger and the check
// that `createMarket`, `commit` and a juror's `requestUnstake` run, as far as the attacks need, and nothing else (no
// creator limits, no breaker; the market's own state is outside this file). It plugs into the bounty engine as the engine's
// `BoundSink` (bounty.ts): `increase` is `increaseBound`, `decrease` is `decreaseBound`.
//
// What it copies from the spec:
//   boundShares[m]  the market's maxPayout plus its forecast contributions; S1 = sum of boundShares, S2 = sum of
//                   boundShares x hardDeadline; a finalized or cancelled market leaves both sums and later increases and
//                   decreases for it do nothing (4.3, 4.4).
//   reserve         ceil(rho x max(0, S2 - now x S1) / (W x YEAR)), in shares (4.3, OQ-11 (a)).
//   price           max(hwm, convertToAssets(UNIT) + 1) (A-17), where hwm is raised to the current price only by
//                   createMarket, increaseBound and pokePrice, never by decreaseBound (4.3, OQ-11 (ii)).
//   value           ceil((S1 + reserve) x price / UNIT), in asset base units (4.3, OQ-12 (a)).
//   check           value x securityMultipleBps <= attackCost x 10,000; it runs after an increase, also with 0 shares,
//                   and never after a decrease (4.3, 4.4). I-12.
// The window cap (cap_t, OQ-16 (b)) is applied by the bounty engine, which counts min(cap_t, sum) toward the market and
// tells this ledger the change; `Formulas.windowCap` (bounty.ts) holds the formula.
//
// The vault port is only asked for `sharePrice`: this file cannot deposit into, mint from, withdraw from or redeem a vault.

import { WAD, mulDiv } from "./arith.ts";
import { Formulas, type Algebra, type BoundSink } from "./bounty.ts";
import { BountyRevert, ClockWentBackwards } from "./errors.ts";
import { checkDuration } from "./schedule.ts";
import type { VaultPort } from "./vault-port.ts";

export interface BoundParams {
  /** `securityMultipleBps`: 20,000 today. */
  readonly securityMultipleBps: bigint;
  /** rho: the interest-reserve rate per year, WAD. */
  readonly reserveRateWad: bigint;
  /** YEAR, in seconds. */
  readonly year: bigint;
  /** UNIT: one whole share, in base units. */
  readonly unit: bigint;
}

/** A juror's unstake would leave the bound broken (`UnstakeBreaksSecurity` in `BlinkJurors.requestUnstake`). */
export class UnstakeBreaksSecurity extends Error {
  override readonly name = "UnstakeBreaksSecurity";
  readonly error = "UnstakeBreaksSecurity";
}

/**
 * `BlinkJurors.attackCostMicros` (spec 4.3): the cost of the stake that can carry a level-0 round, just over half of the
 * level-0 quorum, totalStaked x price x quorumBps[0] / (1e18 x 10,000 x 2), multiplied first and rounded down once as in the
 * contract. `tokenPriceMicros` is the price source's price of the juror token; `level0QuorumBps` is `quorumBps[0]`.
 */
export function attackCostOf(totalStaked: bigint, tokenPriceMicros: bigint, level0QuorumBps: bigint): bigint {
  return mulDiv(totalStaked * tokenPriceMicros, level0QuorumBps, WAD * 10_000n * 2n, "Floor");
}

/**
 * One clock for the model's layers. The bounty engine reads its time from each action's argument, and the bound sink is
 * called inside the action without it, so a harness keeps one `ModelClock`, advances it to the action's time before the
 * call (the bounty engine does this itself when given the clock), and gives `clock.now` to every layer that needs a time. It
 * never goes backwards.
 */
export class ModelClock {
  private current = 0n;
  readonly now = (): bigint => this.current;
  advanceTo(time: bigint): void {
    if (time < this.current) throw new ClockWentBackwards(`${time} is before ${this.current}`);
    this.current = time;
  }
  /** Advances like `advanceTo` and returns the function that puts the clock back, for an action that may revert. */
  tentative(time: bigint): () => void {
    const before = this.current;
    this.advanceTo(time);
    return () => {
      this.current = before;
    };
  }
}

interface Entry<N> {
  readonly shares: N;
  readonly hardDeadline: bigint;
}

export class SecurityBound<N> implements BoundSink<N> {
  readonly formulas: Formulas<N>;
  private entries = new Map<bigint, Entry<N>>();
  /** Markets whose entry has left (finalized or cancelled): later calls for them do nothing. */
  private gone = new Set<bigint>();
  private sumShares: N;
  private sumShareSeconds: N;
  private highWater = 0n;
  private lastSeen = 0n;

  /**
   * `attackCost` returns the jurors' attack cost in asset base units (`attackCostOf`, or any function a test needs); the
   * vault port is read for the share price only. `now` is the model's clock (`ModelClock.now`); the reserve reads it, so
   * the bound and the bounty engine must share one. A clock that goes backwards throws `ClockWentBackwards`.
   */
  constructor(
    readonly algebra: Algebra<N>,
    readonly params: BoundParams,
    private readonly vault: Pick<VaultPort, "sharePrice">,
    private readonly attackCost: () => N,
    private readonly now: () => bigint,
  ) {
    this.formulas = new Formulas(algebra);
    this.sumShares = this.formulas.zero;
    this.sumShareSeconds = this.formulas.zero;
  }

  // ------------------------------------------------------------------------------------------ views

  /** The clock's time, checked to be monotone. */
  private time(): bigint {
    const time = this.now();
    if (time < this.lastSeen) throw new ClockWentBackwards(`${time} is before ${this.lastSeen}`);
    this.lastSeen = time;
    return time;
  }
  /** S1 */
  s1(): N {
    return this.sumShares;
  }
  /** S2, in share-seconds */
  s2(): N {
    return this.sumShareSeconds;
  }
  /** `boundSharesOf` (spec 4.4): 0 once the market's entry has left. */
  boundSharesOf(marketId: bigint): N {
    return this.entries.get(marketId)?.shares ?? this.formulas.zero;
  }
  /** The high-water mark of the share price, asset base units per UNIT. */
  hwm(): bigint {
    return this.highWater;
  }
  /** The interest reserve in shares at the current time. */
  reserve(): N {
    return this.reserveFor(this.sumShares, this.sumShareSeconds);
  }
  /** `boundValueAssets` (spec 4.4): the value with max(hwm, the current price), storing nothing. */
  valueAssets(): N {
    return this.valueFor(this.sumShares, this.sumShareSeconds, this.currentPrice());
  }
  /** Does the bound hold now: value x `securityMultipleBps` <= attack cost x 10,000? */
  holds(): boolean {
    return this.holdsFor(this.sumShares, this.sumShareSeconds, this.currentPrice());
  }
  /** The check of `requestUnstake` (spec 4.3), after the juror's stake has fallen: throws `UnstakeBreaksSecurity`. */
  assertUnstakeAllowed(): void {
    if (!this.holds()) throw new UnstakeBreaksSecurity("the stake that remains would not cover the bound");
  }

  // ------------------------------------------------------------------------------------------ BlinkMarkets' calls

  /**
   * `createMarket`: the market's entry starts at its maxPayout; the mark is raised and the bound checked. `maxMarketDuration`
   * is the market's class limit: a hard deadline further than that from now reverts `InvalidSchedule` (omitted: no limit).
   */
  createMarket(marketId: bigint, maxPayout: N, hardDeadline: bigint, maxMarketDuration?: bigint): void {
    if (this.entries.has(marketId)) throw new Error(`market ${marketId} already has a bound entry`);
    if (maxMarketDuration !== undefined) checkDuration(this.time(), hardDeadline, maxMarketDuration);
    const A = this.algebra;
    this.apply(marketId, { shares: maxPayout, hardDeadline }, A.add(this.sumShares, maxPayout), A.add(this.sumShareSeconds, A.mul(maxPayout, A.int(hardDeadline))));
  }

  /** `increaseBound`: raises the market's count, raises the mark, and checks the bound, also when `delta` is 0. A removed entry is left alone. */
  increase(marketId: bigint, delta: N): void {
    const entry = this.entryOf(marketId);
    if (!entry) return;
    const A = this.algebra;
    this.apply(marketId, { shares: A.add(entry.shares, delta), hardDeadline: entry.hardDeadline }, A.add(this.sumShares, delta), A.add(this.sumShareSeconds, A.mul(delta, A.int(entry.hardDeadline))));
  }

  /**
   * `decreaseBound`: lowers the market's count. It never checks the bound, never reads the vault and never changes the
   * mark, with any amount, 0 included. An amount above what the window counted cannot happen (I-13): the model throws `Overflow`.
   */
  decrease(marketId: bigint, delta: N): void {
    const entry = this.entryOf(marketId);
    if (!entry) return;
    const A = this.algebra;
    const shares = A.sub(entry.shares, delta);
    const s1 = A.sub(this.sumShares, delta);
    const s2 = A.sub(this.sumShareSeconds, A.mul(delta, A.int(entry.hardDeadline)));
    this.entries = new Map(this.entries).set(marketId, { shares, hardDeadline: entry.hardDeadline });
    this.sumShares = s1;
    this.sumShareSeconds = s2;
  }

  /**
   * A rejected creation challenge moved the market's hard deadline later by `shift` (`rejectedCreationRuling`): S2 gains the
   * entry's shares x `shift`. Like `decrease` it never checks the bound, because the ruling cannot revert; the reserve it
   * raises is checked at the next increase.
   */
  shiftHardDeadline(marketId: bigint, shift: bigint): void {
    const entry = this.entryOf(marketId);
    if (!entry) return;
    const A = this.algebra;
    this.entries = new Map(this.entries).set(marketId, { shares: entry.shares, hardDeadline: entry.hardDeadline + shift });
    this.sumShareSeconds = A.add(this.sumShareSeconds, A.mul(entry.shares, A.int(shift)));
  }

  /** `finalize` or `cancel` of the market: its whole entry leaves both sums (spec 4.3). */
  finalize(marketId: bigint): void {
    const entry = this.entryOf(marketId);
    if (!entry) return;
    const A = this.algebra;
    const s1 = A.sub(this.sumShares, entry.shares);
    const s2 = A.sub(this.sumShareSeconds, A.mul(entry.shares, A.int(entry.hardDeadline)));
    const next = new Map(this.entries);
    next.delete(marketId);
    this.entries = next;
    this.gone = new Set(this.gone).add(marketId);
    this.sumShares = s1;
    this.sumShareSeconds = s2;
  }

  /** `pokePrice`: raises the mark to the current price when that is higher, and does nothing else. */
  pokePrice(): void {
    this.highWater = this.currentPrice();
  }

  /** Restores the ledger, both sums and the mark to this moment. */
  snapshot(): () => void {
    const entries = this.entries;
    const gone = this.gone;
    const s1 = this.sumShares;
    const s2 = this.sumShareSeconds;
    const mark = this.highWater;
    const seen = this.lastSeen;
    return () => {
      this.lastSeen = seen;
      this.entries = entries;
      this.gone = gone;
      this.sumShares = s1;
      this.sumShareSeconds = s2;
      this.highWater = mark;
    };
  }

  // ------------------------------------------------------------------------------------------ internals

  /**
   * The market's entry. A market whose entry has left is `undefined`, and the calls for it do nothing (spec 4.3); a market
   * that was never created is a harness error, and throws.
   */
  private entryOf(marketId: bigint): Entry<N> | undefined {
    const entry = this.entries.get(marketId);
    if (!entry && !this.gone.has(marketId)) throw new Error(`market ${marketId} has no bound entry: createMarket was never called for it`);
    return entry;
  }

  /** max(hwm, convertToAssets(UNIT) + 1): A-17 and spec 4.3. */
  private currentPrice(): bigint {
    const price = this.vault.sharePrice() + 1n;
    return price > this.highWater ? price : this.highWater;
  }

  private reserveFor(s1: N, s2: N): N {
    const A = this.algebra;
    return this.formulas.boundReserve(A.int(this.params.reserveRateWad), s1, s2, A.int(this.time()), A.int(this.params.year));
  }

  private valueFor(s1: N, s2: N, price: bigint): N {
    return this.formulas.boundValue(s1, this.reserveFor(s1, s2), this.algebra.int(price), this.algebra.int(this.params.unit));
  }

  private holdsFor(s1: N, s2: N, price: bigint): boolean {
    const A = this.algebra;
    const left = A.mul(this.valueFor(s1, s2, price), A.int(this.params.securityMultipleBps));
    const right = A.mul(this.attackCost(), A.int(10_000n));
    return A.cmp(left, right) <= 0;
  }

  /** Sets the entry, the sums and the mark after the check passed; a failed check changes nothing. */
  private apply(marketId: bigint, entry: Entry<N>, s1: N, s2: N): void {
    const price = this.currentPrice();
    if (!this.holdsFor(s1, s2, price)) throw new BountyRevert("SecurityBoundExceeded");
    this.entries = new Map(this.entries).set(marketId, entry);
    this.sumShares = s1;
    this.sumShareSeconds = s2;
    this.highWater = price;
  }
}
