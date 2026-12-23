// The reference model of trading with early exit: one market of `BlinkMarkets` with opening fills, sales to a maker, the
// automatic merge, the caps and the payouts (next-generation spec O-50 to O-54). Integers only, with the contract's rounding.
// The contract is tested against it, step by step, on the vectors in `vectors/position-steps.json`.
//
// Not here, because no amount depends on it: roles, times, epochs, nonces and signatures. A quote is taken as valid.
// Who paid a fee (`feesPaidBy`, which feeds the credit basis) is not here either.
//
// What an account gets on INVALID is `cost + refundOnly`; on YES or NO it is one unit a winning share plus `deferred`. Every
// step keeps the sum of each of these over all accounts equal to the escrow (I-26), and the engine checks that after each.

import { mulDiv } from "./arith.ts";
import type { Outcome } from "./events.ts";
import type { Side } from "./maker.ts";

const BPS = 10_000n;

export interface PositionParams {
  /** The base units of one whole collateral token; a multiple of 10,000. */
  readonly unit: bigint;
  readonly maxPairs: bigint;
  readonly maxTakerShares: bigint;
  readonly maxFillShares: bigint;
  readonly feeBps: bigint;
  readonly makerFeeShareBps: bigint;
  readonly minTakerFee: bigint;
}

export interface Position {
  readonly yes: bigint;
  readonly no: bigint;
  /** What the open shares pay on INVALID. */
  readonly cost: bigint;
  /** Paid on INVALID only: what is left of a seller's cost, or of a pair that cost more than one unit. */
  readonly refundOnly: bigint;
  /** Paid on YES or NO only: what a merged pair is worth above its cost. */
  readonly deferred: bigint;
}

export interface Merge {
  readonly pairs: bigint;
  /** Paid at once. */
  readonly released: bigint;
  readonly deferred: bigint;
  readonly refundOnly: bigint;
}

export interface OpenInput {
  readonly maker: string;
  readonly taker: string;
  /** The side the taker buys. */
  readonly side: Side;
  readonly quantity: bigint;
  readonly priceBps: bigint;
}

export interface OpenResult {
  readonly takerCost: bigint;
  readonly makerCost: bigint;
  readonly fee: bigint;
  readonly makerFee: bigint;
  readonly takerMerge: Merge | null;
  readonly makerMerge: Merge | null;
}

export interface SaleInput {
  /** The buyer. */
  readonly maker: string;
  readonly seller: string;
  /** The side sold. */
  readonly side: Side;
  readonly quantity: bigint;
  readonly priceBps: bigint;
  /** The least cost the maker signed for: the sale reverts when it would move less. */
  readonly minCost: bigint;
}

export interface SaleResult {
  readonly proceeds: bigint;
  readonly costMoved: bigint;
  readonly fee: bigint;
  readonly makerMerge: Merge | null;
}

/** The errors of `BlinkMarkets` that this model can reach. */
export const POSITION_ERROR_NAMES = [
  "MarketNotOpen",
  "InvalidState",
  "InvalidTaker",
  "InvalidQuantity",
  "InvalidPrice",
  "CapExceeded",
  "InsufficientMakerBalance",
  "NoPosition",
  "CostTooLow",
] as const;
export type PositionErrorName = (typeof POSITION_ERROR_NAMES)[number];

/** A refused call: the state is unchanged. `error` is the contract's error name. */
export class PositionRevert extends Error {
  override readonly name = "PositionRevert";
  readonly error: PositionErrorName;
  constructor(error: PositionErrorName) {
    super(error);
    this.error = error;
  }
}

/** A step broke an invariant of spec section 7: a bug in the rules or in this model, never a caller's error. */
export class PositionInvariantError extends Error {
  override readonly name = "PositionInvariantError";
  readonly invariant: string;
  constructor(invariant: string, detail: string) {
    super(`${invariant}: ${detail}`);
    this.invariant = invariant;
  }
}

const EMPTY: Position = Object.freeze({ yes: 0n, no: 0n, cost: 0n, refundOnly: 0n, deferred: 0n });
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const held = (p: Position, side: Side): bigint => (side === "YES" ? p.yes : p.no);
const opposite = (side: Side): Side => (side === "YES" ? "NO" : "YES");
const withShares = (p: Position, side: Side, shares: bigint): Position => (side === "YES" ? { ...p, yes: shares } : { ...p, no: shares });

/** The cost of `quantity` of `shares` shares that cost `cost` together: rounded down, so the rest stays with the holder. */
const partOf = (cost: bigint, quantity: bigint, shares: bigint): bigint => mulDiv(cost, quantity, shares, "Floor");

/** Adds shares at a cost to a position, and burns the pairs this makes (O-52). */
function addShares(position: Position, side: Side, quantity: bigint, cost: bigint, unit: bigint): { position: Position; merge: Merge | null } {
  const other = opposite(side);
  const against = held(position, other);
  const pairs = min(against, quantity);
  let next = position;
  let merge: Merge | null = null;
  let keptCost = cost;
  if (pairs > 0n) {
    const oldPart = partOf(position.cost, pairs, against);
    const newPart = partOf(cost, pairs, quantity);
    const value = pairs * unit;
    const released = min(oldPart + newPart, value);
    merge = Object.freeze({ pairs, released, deferred: value - released, refundOnly: oldPart + newPart - released });
    next = {
      ...withShares(position, other, against - pairs),
      cost: position.cost - oldPart,
      refundOnly: position.refundOnly + merge.refundOnly,
      deferred: position.deferred + merge.deferred,
    };
    keptCost = cost - newPart;
  }
  next = { ...withShares(next, side, held(next, side) + quantity - pairs), cost: next.cost + keptCost };
  return { position: Object.freeze(next), merge };
}

/** What a position pays at an outcome. */
export function payoutOf(position: Position, outcome: Outcome, unit: bigint): bigint {
  if (outcome === "INVALID") return position.cost + position.refundOnly;
  return held(position, outcome) * unit + position.deferred;
}

/**
 * What a maker would lose on INVALID, and on no other outcome, by buying these shares and merging them at once (O-57). For the
 * whole quantity, in base units: the smaller of what the pairs are worth above their cost, and the price above the cost
 * moved. The first alone would also count a gain that the maker only waits for, when a trader cuts a loss.
 */
export function saleShortfall(
  buyer: Position,
  sale: { readonly side: Side; readonly quantity: bigint; readonly priceBps: bigint; readonly costMoved: bigint },
  unit: bigint,
): bigint {
  const against = held(buyer, opposite(sale.side));
  if (sale.quantity <= 0n || sale.quantity > against) throw new RangeError("the buyer must hold as many shares of the other side");
  const pairCost = partOf(buyer.cost, sale.quantity, against) + sale.costMoved;
  const price = sale.quantity * sale.priceBps * (unit / BPS);
  return max(0n, min(sale.quantity * unit - pairCost, price - sale.costMoved));
}

export interface PositionView {
  readonly positions: readonly Position[];
  readonly escrow: bigint;
  readonly unit: bigint;
  readonly maxPairs: bigint;
  readonly openPairs: bigint;
}

/**
 * I-26, I-27 and I-28, for a market before its first redemption. `PositionMarket` checks I-29 on every sale; an opening
 * fill cannot break it, because what the taker pays is its cost.
 */
export function checkPositionInvariants(view: PositionView): void {
  const sum = (of: (p: Position) => bigint) => view.positions.reduce((total, p) => total + of(p), 0n);
  for (const p of view.positions) {
    if (p.yes !== 0n && p.no !== 0n) throw new PositionInvariantError("I-27", "an account holds both sides");
    if (min(min(p.yes, p.no), min(p.cost, min(p.refundOnly, p.deferred))) < 0n) throw new PositionInvariantError("I-26", "a negative amount");
  }
  for (const side of ["YES", "NO"] as const) {
    if (sum((p) => held(p, side)) !== view.openPairs) throw new PositionInvariantError("I-26", `${side} shares differ from the open pairs`);
  }
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const owed = sum((p) => payoutOf(p, outcome, view.unit));
    if (owed !== view.escrow) throw new PositionInvariantError("I-26", `${outcome} pays ${owed} from an escrow of ${view.escrow}`);
  }
  if (view.escrow > view.maxPairs * view.unit) throw new PositionInvariantError("I-28", `an escrow of ${view.escrow} passes the market's cap`);
}

export class PositionMarket {
  readonly params: PositionParams;
  private readonly positions = new Map<string, Position>();
  private readonly free = new Map<string, bigint>();
  private readonly wallets = new Map<string, bigint>();
  private outcome: Outcome | null = null;
  private escrowed = 0n;
  private fees = 0n;
  private pairs = 0n;

  constructor(params: PositionParams) {
    if (params.unit < BPS || params.unit % BPS !== 0n) throw new RangeError("unit must be a multiple of 10,000");
    this.params = Object.freeze({ ...params });
  }

  get escrow(): bigint {
    return this.escrowed;
  }
  get feePool(): bigint {
    return this.fees;
  }
  /** `totalMintedPairs`: it falls when pairs merge. */
  get openPairs(): bigint {
    return this.pairs;
  }
  /** Every account that ever acted, in the order it first did. */
  get accounts(): readonly string[] {
    return [...new Set([...this.wallets.keys(), ...this.positions.keys()])];
  }
  position(account: string): Position {
    return this.positions.get(account) ?? EMPTY;
  }
  makerFree(account: string): bigint {
    return this.free.get(account) ?? 0n;
  }
  /** What the account has received less what it has paid, in all: negative while its money is in the market. */
  wallet(account: string): bigint {
    return this.wallets.get(account) ?? 0n;
  }

  deposit(maker: string, amount: bigint): void {
    if (amount <= 0n) throw new RangeError("a deposit must be positive");
    this.pay(maker, -amount);
    this.credit(maker, amount);
  }

  /** The taker buys `side` at the price, and the maker takes the other side (`fillQuote` with action 0). */
  open(input: OpenInput): OpenResult {
    const { maker, taker, side, quantity, priceBps } = input;
    const { unit, maxPairs, maxTakerShares, maxFillShares, feeBps, makerFeeShareBps, minTakerFee } = this.params;
    this.checkQuote(maker, taker, quantity, priceBps, maxFillShares);
    const notional = quantity * unit;
    const takerCost = quantity * priceBps * (unit / BPS);
    const makerCost = notional - takerCost;
    const fee = max(mulDiv(takerCost, feeBps, BPS, "Floor"), minTakerFee);
    const makerFee = mulDiv(notional, feeBps * makerFeeShareBps, BPS * BPS, "Floor");

    const bought = addShares(this.position(taker), side, quantity, takerCost, unit);
    const sold = addShares(this.position(maker), opposite(side), quantity, makerCost, unit);
    const released = (bought.merge?.released ?? 0n) + (sold.merge?.released ?? 0n);
    const escrow = this.escrowed + notional - released;
    const holds = bought.position.yes + bought.position.no;
    // Both caps look at the state after the merges.
    if (escrow > maxPairs * unit || holds > maxTakerShares) throw new PositionRevert("CapExceeded");
    if (this.makerFree(maker) < makerCost + makerFee) throw new PositionRevert("InsufficientMakerBalance");

    this.escrowed = escrow;
    this.pairs += quantity - (bought.merge?.pairs ?? 0n) - (sold.merge?.pairs ?? 0n);
    this.fees += fee + makerFee;
    this.credit(maker, (sold.merge?.released ?? 0n) - makerCost - makerFee);
    this.pay(taker, (bought.merge?.released ?? 0n) - takerCost - fee);
    this.positions.set(taker, bought.position);
    this.positions.set(maker, sold.position);
    this.check();
    return Object.freeze({ takerCost, makerCost, fee, makerFee, takerMerge: bought.merge, makerMerge: sold.merge });
  }

  /** The seller gives `side` to the maker for the price (`fillQuote` with action 1). */
  sell(input: SaleInput): SaleResult {
    const { maker, seller, side, quantity, priceBps, minCost } = input;
    const { unit, minTakerFee } = this.params;
    this.checkQuote(maker, seller, quantity, priceBps, null);
    const from = this.position(seller);
    const shares = held(from, side);
    if (shares < quantity) throw new PositionRevert("NoPosition");
    const proceeds = quantity * priceBps * (unit / BPS);
    const cost = partOf(from.cost, quantity, shares);
    const costMoved = min(cost, proceeds);
    if (costMoved < minCost) throw new PositionRevert("CostTooLow");
    if (this.makerFree(maker) < proceeds) throw new PositionRevert("InsufficientMakerBalance");
    const fee = min(minTakerFee, proceeds);

    const buyer = this.position(maker);
    const bought = addShares(buyer, side, quantity, costMoved, unit);
    const released = bought.merge?.released ?? 0n;
    const refundRise = payoutOf(bought.position, "INVALID", unit) + released - payoutOf(buyer, "INVALID", unit);
    if (refundRise > proceeds) throw new PositionInvariantError("I-29", `paying ${proceeds} raised the payout on INVALID by ${refundRise}`);

    this.escrowed -= released;
    this.pairs -= bought.merge?.pairs ?? 0n;
    this.fees += fee;
    this.credit(maker, released - proceeds);
    this.pay(seller, proceeds - fee);
    this.positions.set(seller, Object.freeze({ ...withShares(from, side, shares - quantity), cost: from.cost - cost, refundOnly: from.refundOnly + cost - costMoved }));
    this.positions.set(maker, bought.position);
    this.check();
    return Object.freeze({ proceeds, costMoved, fee, makerMerge: bought.merge });
  }

  finalize(outcome: Outcome): void {
    if (this.outcome !== null) throw new PositionRevert("InvalidState");
    this.outcome = outcome;
  }

  /** Pays an account's shares and claims at the outcome, and closes its position. */
  redeem(account: string): bigint {
    if (this.outcome === null) throw new PositionRevert("InvalidState");
    const p = this.position(account);
    if (p.yes + p.no + p.cost + p.refundOnly + p.deferred === 0n) throw new PositionRevert("NoPosition");
    const payout = payoutOf(p, this.outcome, this.params.unit);
    if (payout > this.escrowed) throw new PositionInvariantError("I-26", `a payout of ${payout} from an escrow of ${this.escrowed}`);
    this.escrowed -= payout;
    this.positions.delete(account);
    this.pay(account, payout);
    return payout;
  }

  /** The checks that come first in `fillQuote`, in its order. `most` is null for a sale, which has no cap per fill. */
  private checkQuote(maker: string, taker: string, quantity: bigint, priceBps: bigint, most: bigint | null): void {
    if (this.outcome !== null) throw new PositionRevert("MarketNotOpen");
    if (maker === taker) throw new PositionRevert("InvalidTaker");
    if (quantity <= 0n || (most !== null && quantity > most)) throw new PositionRevert("InvalidQuantity");
    if (priceBps <= 0n || priceBps >= BPS) throw new PositionRevert("InvalidPrice");
  }
  private credit(maker: string, amount: bigint): void {
    this.free.set(maker, this.makerFree(maker) + amount);
  }
  private pay(account: string, amount: bigint): void {
    this.wallets.set(account, this.wallet(account) + amount);
  }
  private check(): void {
    checkPositionInvariants({ positions: [...this.positions.values()], escrow: this.escrowed, unit: this.params.unit, maxPairs: this.params.maxPairs, openPairs: this.pairs });
  }
}
