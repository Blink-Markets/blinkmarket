// The Q19 query and the depth arithmetic built on it. STYLISED: this is the model of what a maker and a mover can read and
// compute, not the contract. It copies spec 4.10 (the `manipulationCost` view, with the two costs of A-10, rounded down) and
// spec 5.4 (the maker's depth: the certain cost over the mover's expected gain per share, g(d) = q - (q - d + s)(1 + f)).
// The two cost formulas live in `Formulas` (bounty.ts) and are reused here, not written again.

import { WAD } from "./arith.ts";
import { Rational } from "./rational.ts";
import type { BountyEngine } from "./bounty.ts";

/** The result of `manipulationCost` (spec 4.10), with amounts of the engine's number type `N`. */
export interface ManipulationCost<N> {
  /** The window that accepts commits now or next; 0 once none will. */
  readonly window: bigint;
  /** B_t */
  readonly allowanceNow: N;
  /** B_{t+1}; 0 when t = T. */
  readonly allowanceNext: N;
  /** phi */
  readonly entryFeeWad: bigint;
  /** E / B of the last closed window, in WAD, rounded down; 0 before any window closes. */
  readonly lastFilledWad: bigint;
  /** revealEnd_T: the baseline does not change after this time. */
  readonly frozenAt: bigint;
  readonly frozen: boolean;
  /** Shares, rounded down (A-10). */
  readonly certainCost: N;
  /** Shares, rounded down (A-10). */
  readonly contestedCost: N;
  /** The addresses that have deposited escrow. */
  readonly sponsorCount: bigint;
  /** The market's spec hash, which commits to its resolution sources; the bounty does not hold it, so the caller passes it. */
  readonly specHash: string;
}

/**
 * `manipulationCost(marketId, dragWad)` of spec 4.10 at time `now`:
 * certainCost = floor((B_t - B_{t+1}) d^2 / W^2) + floor(phi (B_t + B_{t+1}) / W), and
 * contestedCost = floor(B_t d^2 / W^2) + floor(phi B_t / W).
 *
 * Spec-silent choices (stylised): "the window that accepts commits now or next" is the first window whose commit phase has
 * not ended at `now`; `lastFilledWad` reads the windows as stored, while the contract's view could close due windows in
 * memory first, and it is a display value that no cost depends on. Once no window accepts commits, both costs are 0.
 */
export function manipulationCost<N>(engine: BountyEngine<N>, marketId: bigint, dragWad: bigint, now: bigint, specHash: string): ManipulationCost<N> {
  if (dragWad < 0n || dragWad > WAD) throw new RangeError("dragWad must be within [0, W]");
  const A = engine.algebra;
  const f = engine.formulas;
  const bounty = engine.quoteStateOf(marketId);
  let window = 0n;
  for (let i = 0; i < bounty.windows.length; i++) {
    if (now < bounty.windows[i]!.commitEnd) {
      window = BigInt(i + 1);
      break;
    }
  }
  const last = bounty.windows[bounty.windows.length - 1]!;
  let lastFilledWad = 0n;
  for (let i = bounty.windows.length - 1; i >= 0; i--) {
    if (bounty.windows[i]!.closed) {
      lastFilledWad = A.rational(bounty.windows[i]!.filled).mul(Rational.of(WAD)).div(A.rational(bounty.allowances[i]!)).floor();
      break;
    }
  }
  const index = Number(window) - 1;
  const allowanceNow = window === 0n ? f.zero : bounty.allowances[index]!;
  const allowanceNext = window === 0n || index + 1 >= bounty.allowances.length ? f.zero : bounty.allowances[index + 1]!;
  const drag = A.int(dragWad);
  const phi = A.int(bounty.entryFeeWad);
  return {
    window,
    allowanceNow,
    allowanceNext,
    entryFeeWad: bounty.entryFeeWad,
    lastFilledWad,
    frozenAt: last.revealEnd,
    frozen: now >= last.revealEnd,
    certainCost: f.certainCost(allowanceNow, allowanceNext, drag, phi),
    contestedCost: f.contestedCost(allowanceNow, drag, phi),
    sponsorCount: BigInt(bounty.sponsors.length),
    specHash,
  };
}

/**
 * The mover's expected gain per outcome share, as a fraction of one share: g(d) = q - (q - d + s)(1 + f) (spec 5.4).
 * A mover with no information drags the baseline from q to q - d, buys the outcome the drag made cheap from a maker that
 * quotes at the baseline plus a half spread s, pays the trading fee f on the price, and the true chance stays q. All of
 * q, d, s and f are WAD values; the result is exact. By the symmetry of the market, a drag the other way is the same
 * formula with q replaced by W - q.
 */
export function gainPerShare(qWad: bigint, dragWad: bigint, halfSpreadWad: bigint, feeWad: bigint): Rational {
  if (qWad < 0n || qWad > WAD) throw new RangeError("q must be within [0, W]");
  if (dragWad < 0n || dragWad > qWad) throw new RangeError("a drag cannot take the baseline below 0");
  const q = Rational.of(qWad, WAD);
  const price = Rational.of(qWad - dragWad + halfSpreadWad, WAD);
  return q.sub(price.mul(Rational.ONE.add(Rational.of(feeWad, WAD))));
}

/**
 * The safe depth: how many outcome shares (in base units, exact) a maker can sell before the mover's gain exceeds the
 * certain cost of the drag, certainCost / g. With no gain to be had (g at or below 0) nothing limits the depth, and the
 * result is `undefined`. `certainCost` is in share base units, `gain` a fraction as `gainPerShare` returns.
 */
export function safeDepthShares(certainCost: Rational, gain: Rational): Rational | undefined {
  if (gain.lte(Rational.ZERO)) return undefined;
  return certainCost.div(gain);
}

/** The mover's net gain, in share base units, for `shares` outcome shares (base units) bought at gain `gain` after paying `certainCost`. */
export function moverNetGain(shares: bigint, gain: Rational, certainCost: Rational): Rational {
  return Rational.of(shares).mul(gain).sub(certainCost);
}

/** Drags from `fromTenths` to `toTenths` tenths of a percentage point (a tenth is 10^15 in WAD), in steps of `stepTenths`. */
export function pointsGrid(fromTenths: bigint, toTenths: bigint, stepTenths: bigint = 1n): bigint[] {
  if (stepTenths < 1n || fromTenths < 0n || toTenths < fromTenths) throw new RangeError("an empty or backwards grid");
  const grid: bigint[] = [];
  for (let tenths = fromTenths; tenths <= toTenths; tenths += stepTenths) grid.push(tenths * 10n ** 15n);
  return grid;
}

export interface SafeDepthInput {
  /** The maker's belief: the baseline before any drag, in WAD. */
  readonly qWad: bigint;
  readonly halfSpreadWad: bigint;
  readonly feeWad: bigint;
  /** The drags to consider, in WAD. */
  readonly dragGridWad: readonly bigint[];
  /** The certain cost of a drag, in share base units. */
  readonly certainCostOf: (dragWad: bigint) => Rational;
}

/**
 * The smallest safe depth over a grid of drags, and the drag that gives it: min over d of certainCost(d) / g(d) (spec 5.4),
 * for a drag that lowers the baseline from q. Drags beyond q are skipped, and so are drags with no gain. `undefined` when no
 * drag of the grid gains anything.
 */
export function minimumSafeDepth(input: SafeDepthInput): { dragWad: bigint; depth: Rational } | undefined {
  let best: { dragWad: bigint; depth: Rational } | undefined;
  for (const dragWad of input.dragGridWad) {
    if (dragWad > input.qWad) continue;
    const depth = safeDepthShares(input.certainCostOf(dragWad), gainPerShare(input.qWad, dragWad, input.halfSpreadWad, input.feeWad));
    if (depth === undefined) continue;
    if (best === undefined || depth.lt(best.depth)) best = { dragWad, depth };
  }
  return best;
}
