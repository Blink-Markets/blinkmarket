import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Formulas, IntegerAlgebra, Rational, ReferenceMaker, WAD, gainPerShare, pointsGrid, takerNet, takerPayoff, type MakerParams } from "../packages/mechanism-model/src/index.ts";
import { addr, plain, units } from "./mechanism-model-fixtures.ts";

// Q13 plan, section 2.7 and Task 4: the reference maker of spec 5.4 (a half spread of 3 points, a depth of at most the
// smallest certain cost over expected gain), against round 3 of the reconfirmed decisions.

const R3 = JSON.parse(readFileSync(new URL("../packages/mechanism-model/vectors/reconfirmed-examples.json", import.meta.url), "utf8")).round3;

const PHI = units("0.0002");
const FIRST = units("1000");
const SECOND = (FIRST * 17n) / 18n;
const integer = new Formulas(new IntegerAlgebra());
const certainCostOf = (dragWad: bigint): bigint => integer.certainCost(FIRST, SECOND, dragWad, PHI);

const PARAMS: MakerParams = {
  halfSpreadWad: units("0.03"),
  tradingFeeWad: units("0.01"),
  dragGridWad: pointsGrid(40n, 400n),
  capacity: units("500"),
};
const MAKER = addr(0x3a);
const MOVER = addr(0x3b);
const shares = (n: string): bigint => units(n);

test("the maker quotes off the published baseline plus the half spread: YES at 0.43 when the baseline has been dragged to 40%", () => {
  const maker = new ReferenceMaker(MAKER, PARAMS);
  assert.equal(maker.askPrice("YES", units("0.40")), units("0.43"), "the script: K sells YES at 0.43");
  assert.equal(maker.askPrice("NO", units("0.40")), units("0.63"));
  assert.equal(maker.askPrice("YES", units("0.50")), units("0.53"));
  assert.equal(maker.askPrice("YES", units("0.99")), WAD, "a price never exceeds one share");
});

test("the maker's depth at a 50% baseline is the smallest over drags of 4 to 40 points, 13.8 shares (spec 5.4, round 3)", () => {
  const maker = new ReferenceMaker(MAKER, PARAMS);
  const depth = maker.depth(units("0.50"), certainCostOf);
  assert.equal(plain(Rational.of(depth, WAD), 1), R3.bestDrag.safeDepth);
});

test("no drag at a baseline can make the maker's depth worse than the certain cost: depth x gain stays within the certain cost on every drag of the grid", () => {
  const maker = new ReferenceMaker(MAKER, PARAMS);
  for (const baseline of [units("0.50"), units("0.30"), units("0.85")]) {
    const depth = maker.depth(baseline, certainCostOf);
    for (const side of [baseline, WAD - baseline]) {
      for (const drag of PARAMS.dragGridWad) {
        if (drag > side) continue;
        const gain = gainPerShare(side, drag, PARAMS.halfSpreadWad, PARAMS.tradingFeeWad);
        if (gain.lte(Rational.ZERO)) continue;
        assert.ok(Rational.of(depth).mul(gain).lte(Rational.of(certainCostOf(drag))), `baseline ${baseline} drag ${drag}`);
      }
    }
  }
});

const UNLIMITED_COST = (): bigint => units("100");

test("a sale prices at the baseline plus the half spread, and the taker's notional and fee round up (spec 4.0, rule 1)", () => {
  const maker = new ReferenceMaker(MAKER, PARAMS);
  const fill = maker.sell({ taker: MOVER, side: "YES", shares: 3n, baselineWad: units("0.40"), certainCostOf: UNLIMITED_COST });
  assert.equal(fill.priceWad, units("0.43"));
  assert.equal(fill.notional, 2n, "3 base units at 0.43 are 1.29 base units, rounded up to 2");
  assert.equal(fill.fee, 1n, "1% of 2 base units is 0.02, rounded up to 1");
});

test("a mover that drags the baseline from 50% to 40% and buys 14 YES shares at 0.43 expects +0.92 before the certain cost (the vector's 14-share row)", () => {
  const f14 = new ReferenceMaker(MAKER, PARAMS).sell({ taker: MOVER, side: "YES", shares: shares("14"), baselineWad: units("0.40"), certainCostOf: UNLIMITED_COST });
  const expected = Rational.of(1n, 2n).mul(Rational.of(takerPayoff([f14], MOVER, "YES"))).add(Rational.of(1n, 2n).mul(Rational.of(takerPayoff([f14], MOVER, "NO"))));
  const net = expected.sub(Rational.of(f14.notional + f14.fee));
  assert.equal(plain(net.div(Rational.of(WAD)), 2), R3.depth["14"].gain, "14 shares: gain 0.92");
  assert.equal(takerNet([f14], MOVER, "YES"), shares("14") - f14.notional - f14.fee);
  assert.equal(takerNet([f14], MOVER, "NO"), -(f14.notional + f14.fee));
  assert.equal(takerNet([f14], MOVER, "INVALID"), shares("14") / 2n - f14.notional - f14.fee, "an INVALID market pays half a share per outcome share (spec 4.4, redemption)");
});

test("a maker sells nothing beyond its depth in total, across both sides, and says so", () => {
  const maker = new ReferenceMaker(MAKER, PARAMS);
  const depth = maker.depth(units("0.40"), certainCostOf);
  assert.ok(depth > 0n);
  maker.sell({ taker: MOVER, side: "YES", shares: depth / 2n, baselineWad: units("0.40"), certainCostOf });
  maker.sell({ taker: MOVER, side: "NO", shares: depth - depth / 2n, baselineWad: units("0.40"), certainCostOf });
  assert.equal(maker.soldTotal, depth);
  assert.throws(() => maker.sell({ taker: MOVER, side: "YES", shares: 1n, baselineWad: units("0.40"), certainCostOf }), { name: "DepthExceeded" });
  assert.equal(maker.fills.length, 2, "a refused sale leaves no fill");
  assert.equal(maker.soldTotal, depth);
});

test("round 3: seventeen makers that each follow the depth rule alone sell 136 shares together, and the mover gains 8.94 against a certain cost of 0.94", () => {
  // Spec 5.4: the safe depth is a total across every maker; a single maker cannot see the others.
  const fills = [];
  for (let i = 0; i < 17; i++) {
    const maker = new ReferenceMaker(addr(0x400 + i), PARAMS);
    fills.push(maker.sell({ taker: MOVER, side: "YES", shares: shares("8"), baselineWad: units("0.40"), certainCostOf }));
  }
  const total = fills.reduce((sum, f) => sum + f.shares, 0n);
  assert.equal(total, shares("136"));
  const expected = Rational.of(1n, 2n).mul(Rational.of(takerPayoff(fills, MOVER, "YES")));
  const cost = fills.reduce((sum, f) => sum + f.notional + f.fee, 0n);
  const gain = expected.sub(Rational.of(cost));
  assert.equal(plain(gain.div(Rational.of(WAD)), 2), R3.depth["136"].gain, "136 shares: gain 8.94");
  const certain = certainCostOf(units("0.10"));
  assert.equal(plain(gain.sub(Rational.of(certain)).div(Rational.of(WAD)), 1), "8.0", "after the certain cost: +8.0");
});

test("a maker with no profitable drag is limited only by its capacity", () => {
  const generous: MakerParams = { ...PARAMS, halfSpreadWad: units("0.6"), capacity: units("7") };
  const maker = new ReferenceMaker(MAKER, generous);
  assert.equal(maker.depth(units("0.50"), certainCostOf), units("7"));
});

test("a maker's depth never exceeds its capacity", () => {
  const small: MakerParams = { ...PARAMS, capacity: units("5") };
  assert.equal(new ReferenceMaker(MAKER, small).depth(units("0.50"), certainCostOf), units("5"));
});

test("fills are detached copies, and a sale of zero shares or at a baseline outside [0, W] is refused", () => {
  const maker = new ReferenceMaker(MAKER, PARAMS);
  assert.throws(() => maker.sell({ taker: MOVER, side: "YES", shares: 0n, baselineWad: units("0.4"), certainCostOf }), RangeError);
  assert.throws(() => maker.sell({ taker: MOVER, side: "YES", shares: 1n, baselineWad: WAD + 1n, certainCostOf }), RangeError);
  maker.sell({ taker: MOVER, side: "YES", shares: units("1"), baselineWad: units("0.4"), certainCostOf });
  const copy = maker.fills;
  assert.equal(copy.length, 1);
  assert.throws(() => (copy as unknown as unknown[]).push(1), TypeError, "the list is frozen");
});

test("the guarded directions: 'both' guards a drag down with q = b and a drag up with q = W - b, 'down' only the drag down; at a 70% baseline the two differ", () => {
  const baseline = units("0.70");
  const both = new ReferenceMaker(MAKER, { ...PARAMS, directions: "both" }).depth(baseline, certainCostOf);
  const down = new ReferenceMaker(MAKER, { ...PARAMS, directions: "down" }).depth(baseline, certainCostOf);
  const dflt = new ReferenceMaker(MAKER, PARAMS).depth(baseline, certainCostOf);
  assert.equal(dflt, both, "the default is both");
  assert.ok(down > both, "the drag up from 70% has a smaller q (30%) and a larger gain per share, so guarding it lowers the depth");
  // The 'down' depth is the smallest over the drags down alone.
  let expected = PARAMS.capacity;
  for (const drag of PARAMS.dragGridWad) {
    if (drag > baseline) continue;
    const gain = gainPerShare(baseline, drag, PARAMS.halfSpreadWad, PARAMS.tradingFeeWad);
    if (gain.lte(Rational.ZERO)) continue;
    const whole = Rational.of(certainCostOf(drag)).div(gain).floor();
    if (whole < expected) expected = whole;
  }
  assert.equal(down, expected);
});

test("at a 50% baseline the two directions give the same depth (the market is symmetric there)", () => {
  const a = new ReferenceMaker(MAKER, { ...PARAMS, directions: "down" }).depth(units("0.50"), certainCostOf);
  const b = new ReferenceMaker(MAKER, { ...PARAMS, directions: "both" }).depth(units("0.50"), certainCostOf);
  assert.equal(a, b);
});
