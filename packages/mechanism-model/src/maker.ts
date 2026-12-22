// The reference maker of spec 5.4. STYLISED: it copies the reference agent's rule, not a contract. A maker quotes off the
// published baseline with a half spread (3 points in the spec's example), and follows it with a depth of at most
//   min over d of certainCost(d) / g(d)
// over a grid of drags (4 to 40 points in the spec), where g(d) is the expected gain per share of a mover without
// information that drags the baseline by d and then buys from the maker (q19.ts). The depth is a total across every maker
// that quotes off the baseline; one maker cannot see the others, so the reference maker assumes it is the only one, and the
// model can show what happens when it is not (several makers, each within its own depth).
//
// Prices are WAD values, shares are base units. What a taker pays rounds up (spec 4.0, rule 1). A fill is a record: the
// taker's payoff is computed from the records and the outcome, and no shares move here.

import { WAD, mulDiv } from "./arith.ts";
import { Rational } from "./rational.ts";
import { gainPerShare, safeDepthShares } from "./q19.ts";
import type { Outcome } from "./events.ts";

export type Side = "YES" | "NO";

export interface MakerParams {
  /** s: the half spread added to the baseline, in WAD (3 points: 0.03). */
  readonly halfSpreadWad: bigint;
  /** f: the trading fee a buyer pays on the price, in WAD (1%: 0.01). */
  readonly tradingFeeWad: bigint;
  /** The drags the maker guards against, in WAD (`pointsGrid(40n, 400n)` is 4 to 40 points in tenths of a point). */
  readonly dragGridWad: readonly bigint[];
  /** The most the maker will ever sell in total, in outcome-share base units, whatever the depth rule says. */
  readonly capacity: bigint;
  /**
   * Which drags the depth guards. "both" (the default) guards a drag down with q = baseline and a drag up with q = W - baseline;
   * "down" guards the drag down only, the reading of spec 5.4 whose depth is larger above a 50% baseline. A report shows both.
   */
  readonly directions?: "both" | "down";
}

/** A sale was refused because the maker's total would pass its depth. */
export class DepthExceeded extends Error {
  override readonly name = "DepthExceeded";
}

export interface Fill {
  readonly maker: string;
  readonly taker: string;
  readonly side: Side;
  /** Outcome shares, in base units. */
  readonly shares: bigint;
  /** The price of one outcome share, WAD. */
  readonly priceWad: bigint;
  /** What the taker pays for the shares, rounded up. */
  readonly notional: bigint;
  /** The trading fee on the notional, rounded up. */
  readonly fee: bigint;
  /** The published baseline the quote came from. */
  readonly baselineWad: bigint;
}

export interface SellInput {
  readonly taker: string;
  readonly side: Side;
  readonly shares: bigint;
  /** The published baseline the maker quotes from, in WAD. */
  readonly baselineWad: bigint;
  /** The certain cost of a drag, in share base units, from the Q19 query (`manipulationCost`). */
  readonly certainCostOf: (dragWad: bigint) => bigint;
}

export class ReferenceMaker {
  private readonly book: Fill[] = [];
  private total = 0n;

  constructor(
    readonly account: string,
    readonly params: MakerParams,
  ) {
    if (params.capacity < 0n) throw new RangeError("capacity must not be negative");
  }

  /** The price of one outcome share of `side`: the baseline of that side plus the half spread, never above one share. */
  askPrice(side: Side, baselineWad: bigint): bigint {
    if (baselineWad < 0n || baselineWad > WAD) throw new RangeError("the baseline must be within [0, W]");
    const own = side === "YES" ? baselineWad : WAD - baselineWad;
    const price = own + this.params.halfSpreadWad;
    return price > WAD ? WAD : price;
  }

  /**
   * The most this maker will sell in total, in outcome-share base units, at this baseline: the smallest over drags of
   * certainCost(d) / g(d), floored to a whole base unit, and never above the capacity. The maker's belief is the baseline;
   * a drag down is guarded with q = baseline and a drag up with q = W - baseline (the market is symmetric). A drag with no
   * gain for the mover limits nothing.
   */
  depth(baselineWad: bigint, certainCostOf: (dragWad: bigint) => bigint): bigint {
    if (baselineWad < 0n || baselineWad > WAD) throw new RangeError("the baseline must be within [0, W]");
    let limit = this.params.capacity;
    const guarded = this.params.directions === "down" ? [baselineWad] : [baselineWad, WAD - baselineWad];
    for (const q of guarded) {
      for (const dragWad of this.params.dragGridWad) {
        if (dragWad > q) continue;
        const depth = safeDepthShares(Rational.of(certainCostOf(dragWad)), gainPerShare(q, dragWad, this.params.halfSpreadWad, this.params.tradingFeeWad));
        if (depth === undefined) continue;
        const whole = depth.floor();
        if (whole < limit) limit = whole;
      }
    }
    return limit;
  }

  /** Sells outcome shares at the quote, or throws `DepthExceeded` and records nothing. */
  sell(input: SellInput): Fill {
    if (input.shares <= 0n) throw new RangeError("shares must be positive");
    const depth = this.depth(input.baselineWad, input.certainCostOf);
    if (this.total + input.shares > depth) throw new DepthExceeded(`${this.total + input.shares} would pass the depth ${depth}`);
    const priceWad = this.askPrice(input.side, input.baselineWad);
    const notional = mulDiv(input.shares, priceWad, WAD, "Ceil");
    const fee = mulDiv(notional, this.params.tradingFeeWad, WAD, "Ceil");
    const fill: Fill = Object.freeze({ maker: this.account, taker: input.taker, side: input.side, shares: input.shares, priceWad, notional, fee, baselineWad: input.baselineWad });
    this.book.push(fill);
    this.total += input.shares;
    return fill;
  }

  /** Every outcome share sold so far, both sides together: what the depth rule limits. */
  get soldTotal(): bigint {
    return this.total;
  }

  /** The fills in order; a frozen copy. */
  get fills(): readonly Fill[] {
    return Object.freeze(this.book.slice());
  }
}

/**
 * How an INVALID market redeems: half a share for each outcome share (spec 4.4, generation p2-alpha-1), or the position's
 * cost, fees not refunded (issue #65 D4).
 */
export type InvalidPayout = "half" | "cost";

/** What a taker's fills pay out at the outcome, in share base units: a winning outcome share is worth one share; an INVALID market pays by `invalidPayout`. */
export function takerPayoff(fills: readonly Fill[], taker: string, outcome: Outcome, invalidPayout: InvalidPayout = "half"): bigint {
  if (outcome === "INVALID" && invalidPayout === "cost") return fills.reduce((cost, fill) => (fill.taker === taker ? cost + fill.notional : cost), 0n);
  let held = 0n;
  for (const fill of fills) {
    if (fill.taker !== taker) continue;
    // An INVALID market redeems the holder's outcome shares together at half a share each: one division, as in `redeem`.
    if (outcome === "INVALID" || fill.side === outcome) held += fill.shares;
  }
  return outcome === "INVALID" ? held / 2n : held;
}

/** The taker's net at the outcome: its payoff minus every notional and fee it paid. */
export function takerNet(fills: readonly Fill[], taker: string, outcome: Outcome, invalidPayout: InvalidPayout = "half"): bigint {
  let paid = 0n;
  for (const fill of fills) if (fill.taker === taker) paid += fill.notional + fill.fee;
  return takerPayoff(fills, taker, outcome, invalidPayout) - paid;
}
