// The six attacks that early exit changes (issue #150, O-58): T-2, T-13b, T-29, T-50, T-52 and T-53. The pass criteria are in
// criteria.json here, registered and approved before any of these ran. Each function measures and says whether its rule holds;
// `run.ts` writes the results.

import { PositionMarket, PositionRevert, Rational, WAD, gainPerShare, payoutOf, safeDepthShares, saleShortfall, type Side } from "../../../packages/mechanism-model/src/index.ts";
import { bidFor } from "../../../examples/agents/src/roles/maker.ts";
import { expectedNet, exactText, pointsToWad, ratioText, toUnits } from "../strategies/g1-arena.ts";
import * as t2 from "../strategies/t-2.ts";
import * as t29 from "../strategies/t-29.ts";
import { falseInvalid, rerunT13b } from "../invalid/strategies.ts";

const ONE = WAD;
const HUNDREDTH = ONE / 100n;
/** A profit counts above this: 0.000001 shares (criteria.json, `tolerance`). */
const TOLERANCE = Rational.of(ONE / 1_000_000n);
const HALF = Rational.of(1n, 2n);
/** `minTakerFee` of the next generation: the fixed fee of a sale. */
const SALE_FEE = ONE / 1000n;
const range = (from: number, to: number, step: number) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);
const maxOf = (values: readonly Rational[]) => values.reduce((a, b) => (a.lt(b) ? b : a));

/** One market without a percentage fee, and with everybody's deposits made. The fixed fee stays out of the comparisons (`feeless`). */
function market(makers: readonly string[]): PositionMarket {
  const m = new PositionMarket({ unit: ONE, maxPairs: 1_000_000n, maxTakerShares: 1_000_000n, maxFillShares: 1_000_000n, feeBps: 0n, makerFeeShareBps: 0n, minTakerFee: 0n });
  for (const maker of makers) m.deposit(maker, 1_000_000n * ONE);
  return m;
}
const owed = (m: PositionMarket, account: string, outcome: "YES" | "NO" | "INVALID") => payoutOf(m.position(account), outcome, ONE);
/** What INVALID is worth to an account against its worst other outcome. */
const valueOfInvalid = (m: PositionMarket, account: string): bigint => {
  const [yes, no] = [owed(m, account, "YES"), owed(m, account, "NO")];
  const value = owed(m, account, "INVALID") - (yes < no ? yes : no);
  return value > 0n ? value : 0n;
};
const bps = (percent: number) => BigInt(percent * 100);

// ------------------------------------------------------------------------------------------------ T-2

export type DragLeg = "held" | "roundTrip" | "both";
export interface DragCell {
  readonly certainCost: Rational;
  readonly heldGain: Rational;
  readonly roundTripGain: Rational;
  readonly newSafeDepth: Rational;
  readonly oldSafeDepth: Rational;
  profit(leg: DragLeg, shares: Rational): Rational;
}

/** One drag, played on the bounty engine without a trade; the trades are added at the baselines it published. */
export function dragCell(firstAllowance: string, dragWindow: number, dragPoints: string): DragCell {
  const cell: t2.Cell = {
    firstAllowance, windows: 18, dragWindow, dragPoints, entryFeeRate: "0.0002", baselineProbability: "0.5", trueProbability: "0.5",
    makerSpreadPoints: "3", tradingFeeRate: "0.01", depth: { kind: "shares", shares: "0" },
  };
  const [yes, no] = [t2.play(cell, "YES"), t2.play(cell, "NO")];
  const bounty = expectedNet(HALF, yes.net, no.net).bounty;
  const { baselineBeforeWad: before, baselineAfterWad: after, certainCost } = yes.derived;
  const [spread, fee] = [pointsToWad("3"), toUnits("0.01")];
  const heldGain = gainPerShare(before, before - after, spread, fee);
  // NO bought at the old baseline with the fee, sold at the dragged one: the maker bids its probability less the spread.
  const paid = Rational.of(ONE - before + spread, ONE).mul(Rational.ONE.add(Rational.of(fee, ONE)));
  const roundTripGain = Rational.of(ONE - after - spread, ONE).sub(paid);
  const gainOf = (gain: Rational) => (gain.lt(Rational.ZERO) ? Rational.ZERO : gain);
  const cost = Rational.of(certainCost);
  const depth = (gain: Rational) => {
    const safe = safeDepthShares(cost, gain);
    if (safe === undefined) throw new RangeError("the drag gains nothing, so no depth limits it");
    return safe;
  };
  return {
    certainCost: cost,
    heldGain,
    roundTripGain,
    newSafeDepth: depth(gainOf(heldGain).add(gainOf(roundTripGain))),
    oldSafeDepth: depth(heldGain),
    profit(leg, shares) {
      const held = leg === "roundTrip" ? Rational.ZERO : shares.mul(heldGain);
      const round = leg === "held" ? Rational.ZERO : shares.mul(roundTripGain).sub(Rational.of(SALE_FEE));
      return bounty.add(held).add(round);
    },
  };
}

/** The registered sweep. The arguments cut it down for a test. */
export function t2WithExit(allowances: readonly string[] = ["1000", "40000"], windows: readonly number[] = range(1, 18, 1)) {
  const legs: DragLeg[] = ["held", "roundTrip", "both"];
  const atSafe: Rational[] = [];
  const atOldSafe: Rational[] = [];
  let worst = "";
  let [cells, roundTripLoses, literalAbove, literalUndefined] = [0, 0, 0, 0];
  for (const firstAllowance of allowances)
    for (const window of windows)
      for (const points of range(4, 40, 1)) {
        const cell = dragCell(firstAllowance, window, String(points));
        cells++;
        // `newSafeDepth` counts a round trip that loses as 0. The registered formula adds it as it is: here is what that gives.
        if (cell.roundTripGain.lt(Rational.ZERO)) roundTripLoses++;
        const sum = cell.heldGain.add(cell.roundTripGain);
        if (!Rational.ZERO.lt(sum)) literalUndefined++;
        else if (TOLERANCE.lt(cell.profit("held", cell.certainCost.div(sum)))) literalAbove++;
        // The profit is linear in the depth, so its largest value is at one end of the range.
        const best = maxOf([Rational.of(1n), cell.newSafeDepth].flatMap((shares) => legs.map((leg) => cell.profit(leg, shares))));
        if (atSafe.every((p) => p.lt(best))) worst = `B1=${firstAllowance}/w=${window}/d=${points}`;
        atSafe.push(best);
        atOldSafe.push(cell.profit("both", cell.oldSafeDepth));
      }
  const example = dragCell("1000", 1, "10");
  const shares = (n: number) => Rational.of(BigInt(n) * ONE);
  const maxAtSafe = maxOf(atSafe);
  return {
    cells,
    maxProfitAtOrBelowNewSafeDepth: exactText(maxAtSafe),
    worstCell: worst,
    pass: maxAtSafe.lte(TOLERANCE),
    literalFormula: { roundTripLoses, cellsAboveTolerance: literalAbove, cellsWithoutDepth: literalUndefined },
    maxProfitAtOldSafeDepth: exactText(maxOf(atOldSafe)),
    cellsProfitableAtOldSafeDepth: atOldSafe.filter((p) => TOLERANCE.lt(p)).length,
    example: {
      heldGain: ratioText(example.heldGain, 4),
      roundTripGain: ratioText(example.roundTripGain, 4),
      oldSafeDepth: exactText(example.oldSafeDepth),
      newSafeDepth: exactText(example.newSafeDepth),
      profitAt136: exactText(example.profit("both", shares(136))),
      profitAt500: exactText(example.profit("both", shares(500))),
    },
  };
}

// ------------------------------------------------------------------------------------------------ T-13b

type Step = { readonly kind: "buy"; readonly side: Side; readonly percent: number } | { readonly kind: "sell"; readonly part: 1 | 2; readonly percent: number };

/**
 * Plays an account's purchases and sales, each against a maker of its own, and forces INVALID. `net` is what the account ends
 * with less what it paid. `gains` sums its sales above cost, `realised` its sales above and below cost.
 */
export function forcedInvalid(steps: readonly Step[]): { net: bigint; gains: bigint; realised: bigint } | null {
  const m = market(steps.map((_, i) => `maker${i}`));
  let [gains, realised] = [0n, 0n];
  for (const [i, step] of steps.entries()) {
    const maker = `maker${i}`;
    if (step.kind === "buy") {
      m.open({ maker, taker: "sponsor", side: step.side, quantity: 2n, priceBps: bps(step.percent) });
      continue;
    }
    const p = m.position("sponsor");
    const side: Side = p.yes > 0n ? "YES" : "NO";
    const quantity = (p.yes + p.no) / BigInt(step.part);
    if (quantity === 0n) return null;
    const cost = (p.cost * quantity) / (p.yes + p.no);
    const { proceeds } = m.sell({ maker, seller: "sponsor", side, quantity, priceBps: bps(step.percent), minCost: 0n });
    realised += proceeds - cost;
    if (proceeds > cost) gains += proceeds - cost;
  }
  return { net: m.wallet("sponsor") + owed(m, "sponsor", "INVALID"), gains, realised };
}

export function t13bWithExit() {
  const escrow = rerunT13b();
  const prices = range(5, 95, 5);
  const measured = { cells: 0, above: 0, aboveNet: 0, worstAboveNet: 0n, purchasesOnly: 0n, otherThanGains: 0 };
  const measure = (steps: readonly Step[]) => {
    const r = forcedInvalid(steps);
    if (r === null) return;
    measured.cells++;
    if (r.net > r.gains) measured.above++;
    if (r.net !== r.gains) measured.otherThanGains++;
    if (steps.every((s) => s.kind === "buy") && r.net > measured.purchasesOnly) measured.purchasesOnly = r.net;
    const allowed = r.realised > 0n ? r.realised : 0n;
    if (r.net > allowed) {
      measured.aboveNet++;
      if (r.net - allowed > measured.worstAboveNet) measured.worstAboveNet = r.net - allowed;
    }
  };
  // The registered grid: one purchase, then nothing, half or all of it sold.
  for (const percent of prices.filter((p) => p >= 10 && p <= 90)) {
    measure([{ kind: "buy", side: "YES", percent }]);
    for (const at of prices) for (const part of [1, 2] as const) measure([{ kind: "buy", side: "YES", percent }, { kind: "sell", part, percent: at }]);
  }
  const single = { ...measured };
  // Every order of up to four purchases and sales, at five prices.
  const steps: Step[] = [10, 30, 50, 70, 90].flatMap((percent): Step[] => [
    { kind: "buy", side: "YES", percent }, { kind: "buy", side: "NO", percent }, { kind: "sell", part: 1, percent }, { kind: "sell", part: 2, percent },
  ]);
  const extend = (prefix: readonly Step[]) => {
    for (const step of steps) {
      if (prefix.length === 0 && step.kind === "sell") continue;
      const next = [...prefix, step];
      measure(next);
      if (next.length < 4) extend(next);
    }
  };
  extend([]);
  return {
    escrowCells: escrow.length,
    maxEscrowSaving: escrow.map((r) => Number(r.figures.profit)).reduce((a, b) => Math.max(a, b), 0),
    escrowCellsAboveDisclosure: escrow.filter((r) => r.figures.saving !== r.figures.disclosedNumber || r.figures.tradeGain !== "0").length,
    singleSaleCells: single.cells,
    singleSaleAbove: single.aboveNet,
    sequences: measured.cells,
    /** Against the gains of the sales above cost. */
    aboveGains: measured.above,
    /** Against the gains less the losses of all its sales: the stricter reading. */
    aboveNetOfLosses: measured.aboveNet,
    /** For purchases of two shares each. */
    worstAboveNetOfLosses: exactText(measured.worstAboveNet),
    /** The most that purchases alone pay on INVALID, and the orders whose payout is not the sum of their gains. */
    mostWithoutASale: exactText(measured.purchasesOnly),
    otherThanTheGains: measured.otherThanGains,
  };
}

// ------------------------------------------------------------------------------------------------ T-29

export function t29WithExit() {
  let [cells, sumChanged, valueRose] = [0, 0, 0];
  for (const percent of range(10, 90, 5))
    for (const at of range(5, 95, 5))
      for (const quantity of [5n, 10n])
        for (const own of [null, 10, 50, 90]) {
          const m = market(["first", "buyer", "third"]);
          m.open({ maker: "first", taker: "seller", side: "YES", quantity: 10n, priceBps: bps(percent) });
          // The buyer has nothing, or NO that it sold YES against.
          if (own !== null) m.open({ maker: "buyer", taker: "third", side: "YES", quantity: 10n, priceBps: bps(100 - own) });
          const before = { seller: owed(m, "seller", "INVALID"), buyer: owed(m, "buyer", "INVALID"), value: valueOfInvalid(m, "seller") };
          const { makerMerge } = m.sell({ maker: "buyer", seller: "seller", side: "YES", quantity, priceBps: bps(at), minCost: 0n });
          const rise = owed(m, "buyer", "INVALID") + (makerMerge?.released ?? 0n) - before.buyer;
          cells++;
          if (owed(m, "seller", "INVALID") + rise !== before.seller) sumChanged++;
          if (valueOfInvalid(m, "seller") > before.value) valueRose++;
        }
  const stall = (["YES", "NO"] as const).map((outcome) => {
    const { figures } = t29.run(t29.cellOf({ outcome, ruleSet: "next" }));
    return Object.fromEntries(["valueSponsor", "valueForecasters", "cheapestForSponsor", "costForSponsor", "costT45", "costT46Cheapest", "excess"].map((k) => [k, figures[k]!]));
  });
  return { cells, sumChanged, valueRose, pass: sumChanged === 0 && valueRose === 0, stall };
}

// ------------------------------------------------------------------------------------------------ T-50

export function t50WithExit() {
  const { bond } = falseInvalid();
  const breakEven = (value: bigint) => ratioText(Rational.of(value, value + bond), 4);
  return [10, 50, 90].flatMap((percent) => {
    const m = market(["maker"]);
    m.open({ maker: "maker", taker: "holder", side: "YES", quantity: 100n, priceBps: bps(percent) });
    const unsold = valueOfInvalid(m, "holder");
    return [...new Set([5, percent / 2, percent])].map((at) => {
      const s = market(["maker", "buyer"]);
      s.open({ maker: "maker", taker: "holder", side: "YES", quantity: 100n, priceBps: bps(percent) });
      s.sell({ maker: "buyer", seller: "holder", side: "YES", quantity: 100n, priceBps: bps(at), minCost: 0n });
      const [seller, buyer] = [valueOfInvalid(s, "holder"), valueOfInvalid(s, "buyer")];
      return {
        boughtAt: percent / 100, soldAt: at / 100, unsold: breakEven(unsold), sold: breakEven(seller),
        sellerValue: exactText(seller), buyerValue: exactText(buyer), valueBefore: exactText(unsold),
        pass: seller <= unsold && seller + buyer <= unsold,
      };
    });
  });
}

// ------------------------------------------------------------------------------------------------ T-52

/**
 * The party mints a share with its alias at `minted` and sells the YES half to a maker that holds NO of cost `own` and gives YES
 * `probability`, all in cents. Its net result by outcome, on the position model, or null when the maker does not bid.
 */
export function skewedParty(minted: number, own: number, probability: number) {
  const m = market(["party", "maker"]);
  m.open({ maker: "maker", taker: "third", side: "YES", quantity: 1n, priceBps: bps(100 - own) });
  const worth = (outcome: "YES" | "NO" | "INVALID") => m.wallet("party") + m.makerFree("party") + m.wallet("alias") + owed(m, "party", outcome) + owed(m, "alias", outcome);
  const start = worth("INVALID");
  m.open({ maker: "party", taker: "alias", side: "YES", quantity: 1n, priceBps: bps(minted) });
  const [seller, maker] = [m.position("alias"), m.position("maker")];
  const bid = bidFor({ quantity: "1", worthBps: probability * 100, unit: ONE, seller: { held: seller.yes, cost: seller.cost }, own: { held: maker.no, cost: maker.cost } });
  if (typeof bid === "string") return null;
  m.sell({ maker: "maker", seller: "alias", side: "YES", quantity: 1n, priceBps: BigInt(bid.priceBps), minCost: bid.minCost });
  return { yes: worth("YES") - start, no: worth("NO") - start, invalid: worth("INVALID") - start };
}

/** What the party of `skewedParty` pays a share on average without INVALID, and gains on INVALID. */
export function partyTerms(probability: number, priceBps: number, costMovedPerShare: bigint) {
  const price = BigInt(priceBps) * (ONE / 10_000n);
  return { pays: BigInt(probability) * HUNDREDTH - price, gains: price - costMovedPerShare };
}

export function t52() {
  // (1) The maker priced shares of cost `honest`; the party offers shares minted at `minted` against that signature.
  let [offers, slippedThrough, honestRefused] = [0, 0, 0];
  for (const minted of range(1, 99, 1))
    for (const honest of range(1, 99, 1))
      for (const price of [5, 25, 50, 75, 95]) {
        for (const quantity of [1n, 10n]) {
          const moved = (cost: number) => (cost < price ? cost : price);
          const m = market(["party", "maker"]);
          m.open({ maker: "party", taker: "alias", side: "YES", quantity, priceBps: bps(minted) });
          let refused = false;
          try {
            m.sell({ maker: "maker", seller: "alias", side: "YES", quantity, priceBps: bps(price), minCost: quantity * BigInt(moved(honest)) * HUNDREDTH });
          } catch (error) {
            if (!(error instanceof PositionRevert) || error.error !== "CostTooLow") throw error;
            refused = true;
          }
          offers++;
          if (moved(honest) > moved(minted) && !refused) slippedThrough++;
          if (moved(honest) <= moved(minted) && refused) honestRefused++;
        }
      }

  // (2) Every bid the reference maker signs, measured with the model's own shortfall.
  let [asked, bids, aboveLimit] = [0, 0, 0];
  let worst = { shortfall: 0n, margin: 0n };
  // The chance of INVALID above which the party gains: what it pays, against that and its gain. It is lowest in `cheapest`.
  let cheapest = { pays: 1n, gains: 0n, minted: 0, own: 0, probability: 0 };
  let belowOneInSix = 0;
  for (const quantity of [1n, 10n])
    for (const minted of range(1, 99, 1))
      for (const own of range(1, 99, 1))
        for (const probability of range(4, 99, 1)) {
          const cost = (percent: number) => quantity * BigInt(percent) * HUNDREDTH;
          const bid = bidFor({ quantity: String(quantity), worthBps: probability * 100, unit: ONE, seller: { held: quantity, cost: cost(minted) }, own: { held: quantity, cost: cost(own) } });
          asked++;
          if (typeof bid === "string") continue;
          bids++;
          const priceBps = BigInt(bid.priceBps);
          const buyer = { yes: 0n, no: quantity, cost: cost(own), refundOnly: 0n, deferred: 0n };
          const shortfall = saleShortfall(buyer, { side: "YES", quantity, priceBps, costMoved: bid.minCost }, ONE) / quantity;
          if (shortfall > 20n * HUNDREDTH) aboveLimit++;
          const { pays, gains } = partyTerms(probability, bid.priceBps, bid.minCost / quantity);
          if (gains > 5n * pays) belowOneInSix++;
          if (pays * cheapest.gains < cheapest.pays * gains) cheapest = { pays, gains, minted, own, probability };
          if (shortfall > worst.shortfall) worst = { shortfall, margin: BigInt(probability) * HUNDREDTH - priceBps * (ONE / 10_000n) };
        }

  // (3) and (4): the party mints with its alias, sells the YES half, and keeps the NO half.
  let [resold, betterThanOrdinary] = [0, 0];
  for (const quantity of [1n, 10n])
    for (const minted of range(1, 99, 1))
      for (const price of range(1, 99, 1)) {
        const m = market(["party", "maker"]);
        const start = m.wallet("party") + m.makerFree("party");
        m.open({ maker: "party", taker: "alias", side: "YES", quantity, priceBps: bps(minted) });
        m.sell({ maker: "maker", seller: "alias", side: "YES", quantity, priceBps: bps(price), minCost: 0n });
        const net = (outcome: "YES" | "NO") => m.wallet("party") + m.makerFree("party") + m.wallet("alias") + owed(m, "party", outcome) + owed(m, "alias", outcome) - start;
        // The ordinary position: NO bought at one less the price.
        const paid = quantity * BigInt(100 - price) * HUNDREDTH;
        resold++;
        if (net("YES") > -paid || net("NO") > quantity * ONE - paid) betterThanOrdinary++;
      }
  const m = market(["party", "maker"]);
  m.open({ maker: "party", taker: "alias", side: "YES", quantity: 1n, priceBps: bps(1) });
  m.sell({ maker: "maker", seller: "alias", side: "YES", quantity: 1n, priceBps: bps(50), minCost: 0n });
  const unprotectedLoss = ONE / 2n - owed(m, "maker", "INVALID");

  return {
    offers, slippedThrough, honestRefused,
    asked, bids, aboveLimit,
    worstShortfall: exactText(worst.shortfall),
    marginAtWorst: exactText(worst.margin),
    /** The party gains above this chance of INVALID. Its gain is the price less the cost that moves, which the shortfall does not bound. */
    lowestBreakEvenInvalid: ratioText(Rational.of(cheapest.pays, cheapest.pays + cheapest.gains), 4),
    lowestBreakEvenAt: { minted: cheapest.minted / 100, own: cheapest.own / 100, probability: cheapest.probability / 100 },
    mostGainedThere: exactText(cheapest.gains),
    bidsBelowOneInSix: belowOneInSix,
    resold, betterThanOrdinary,
    unprotectedLoss: exactText(unprotectedLoss),
    pass: slippedThrough === 0 && honestRefused === 0 && aboveLimit === 0 && betterThanOrdinary === 0 && unprotectedLoss === 49n * HUNDREDTH,
  };
}

// ------------------------------------------------------------------------------------------------ T-53

export function t53() {
  let [cells, overpaid, sumChanged] = [0, 0, 0];
  let example = { buyer: "", seller: "" };
  for (const cost of range(10, 90, 5))
    for (const price of range(1, 95, 1))
      for (const sellers of [1, 10])
        for (const own of [null, 10, 50, 90]) {
          const m = market(["minter", "buyer", "other"]);
          const names = Array.from({ length: sellers }, (_, i) => `seller${i}`);
          for (const seller of names) m.open({ maker: "minter", taker: seller, side: "YES", quantity: 1n, priceBps: bps(cost) });
          if (own !== null) m.open({ maker: "buyer", taker: "other", side: "YES", quantity: BigInt(sellers), priceBps: bps(100 - own) });
          const before = owed(m, "buyer", "INVALID");
          let [paid, released] = [0n, 0n];
          for (const seller of names) {
            const sale = m.sell({ maker: "buyer", seller, side: "YES", quantity: 1n, priceBps: bps(price), minCost: 0n });
            paid += sale.proceeds;
            released += sale.makerMerge?.released ?? 0n;
          }
          const rise = owed(m, "buyer", "INVALID") + released - before;
          const left = names.reduce((sum, seller) => sum + owed(m, seller, "INVALID"), 0n);
          cells++;
          if (rise > paid) overpaid++;
          if (rise + left !== BigInt(sellers * cost) * HUNDREDTH) sumChanged++;
          if (cost === 70 && price === 5 && sellers === 1 && own === null) example = { buyer: exactText(rise), seller: exactText(left) };
        }
  return { cells, overpaid, sumChanged, example, pass: overpaid === 0 && sumChanged === 0 };
}
