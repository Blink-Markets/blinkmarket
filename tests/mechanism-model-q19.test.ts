import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ExactAlgebra,
  Formulas,
  IntegerAlgebra,
  Rational,
  WAD,
  gainPerShare,
  manipulationCost,
  minimumSafeDepth,
  moverNetGain,
  pointsGrid,
  safeDepthShares,
} from "../packages/mechanism-model/src/index.ts";
import { A, DAY, MARKET, S, T0, cents, closeTime, commitTime, exactWorld, fixed, integerWorld, plain, revealTime, saltOf, truncated, units, xMin, type World } from "./mechanism-model-fixtures.ts";

// Q13 plan, section 2.7 and Task 4: the Q19 query of spec 4.10 and the makers' depth arithmetic of spec 5.4, checked against
// round 3 of the reconfirmed decisions (the vector file) and the spec's worked numbers.

const RECONFIRMED = JSON.parse(readFileSync(new URL("../packages/mechanism-model/vectors/reconfirmed-examples.json", import.meta.url), "utf8"));
const R3 = RECONFIRMED.round3;

const HALF_SPREAD = units("0.03");
const FEE = units("0.01");
const PHI = units("0.0002");
const DRAG_10 = units("0.10");

/** Round 3's schedule: 18 equal steps from B_1, so B_2 = 17/18 of B_1 (944.4 for 1,000). */
function schedule(first: bigint): bigint[] {
  return Array.from({ length: 18 }, (_, i) => (first * BigInt(18 - i)) / 18n);
}
const STARTS = Array.from({ length: 18 }, (_, i) => T0 + DAY + BigInt(i) * 3n * DAY);

function open18<N>(world: World<N>, first: bigint): void {
  const allowances = schedule(first);
  world.engine.openBounty({
    marketId: MARKET,
    sender: S,
    now: T0,
    args: { b0Wad: units("0.50"), entryFeeWad: PHI, commitStarts: STARTS, allowances, escrow: xMin(units("0.50"), allowances[0]!, 18n), attributionURI: "ipfs://round-3" },
  });
}

const SPEC_HASH = `0x${"ab".repeat(32)}`;

function bothEngines(name: string, body: <N>(make: () => World<N>) => void): void {
  test(`${name} (integer engine)`, () => body(() => integerWorld()));
  test(`${name} (exact engine)`, () => body(() => exactWorld()));
}

// ------------------------------------------------------------------------------------------------ the query (spec 4.10)

bothEngines("manipulationCost, window 1 of 18, B_1 = 1,000, phi = 0.02%, a drag of 10 points: certain cost 0.94, contested cost 10.20", (make) => {
  const world = make();
  open18(world, units("1000"));
  const q = manipulationCost(world.engine, MARKET, DRAG_10, STARTS[0]! + 1n, SPEC_HASH);
  assert.equal(q.window, 1n);
  assert.equal(cents(world.algebra.rational(q.allowanceNow)), "1000.00");
  assert.equal(fixed(world.algebra.rational(q.allowanceNext), 1), R3.secondAllowance, "B_2 = 944.4");
  assert.equal(q.entryFeeWad, PHI);
  assert.equal(q.lastFilledWad, 0n, "no window has closed");
  assert.equal(q.frozen, false);
  assert.equal(q.frozenAt, STARTS[17]! + 2n * DAY, "revealEnd_T");
  assert.equal(q.sponsorCount, 1n);
  assert.equal(q.specHash, SPEC_HASH);
  const certain = world.algebra.rational(q.certainCost);
  const contested = world.algebra.rational(q.contestedCost);
  assert.equal(fixed(certain, 4), R3.certainCost);
  assert.equal(cents(certain), "0.94", "spec 4.10: 55.6 x 0.01 + 0.0002 x 1,944.4 = 0.94");
  assert.equal(fixed(contested, 4), R3.contestedCost);
  assert.equal(cents(contested), "10.20", "spec 4.10: 1,000 x 0.01 + 0.0002 x 1,000 = 10.20");
});

test("manipulationCost uses the formulas of spec 4.10 with both terms rounded down (A-10): never above the exact cost", () => {
  const world = integerWorld();
  open18(world, units("1000"));
  const exact = new Formulas(new ExactAlgebra());
  const q = manipulationCost(world.engine, MARKET, DRAG_10, STARTS[0]! + 1n, SPEC_HASH);
  const bt = Rational.of(units("1000"));
  const bn = Rational.of(q.allowanceNext);
  assert.ok(Rational.of(q.certainCost).lte(exact.certainCost(bt, bn, Rational.of(DRAG_10), Rational.of(PHI))));
  assert.ok(Rational.of(q.contestedCost).lte(exact.contestedCost(bt, Rational.of(DRAG_10), Rational.of(PHI))));
  assert.equal(q.certainCost, world.engine.formulas.certainCost(units("1000"), q.allowanceNext, DRAG_10, PHI));
});

bothEngines("manipulationCost in the last window: B_{t+1} = 0, so the certain and the contested cost are equal; after it, nothing is open and the baseline is frozen", (make) => {
  const world = make();
  open18(world, units("1000"));
  const last = manipulationCost(world.engine, MARKET, DRAG_10, STARTS[17]! + 1n, SPEC_HASH);
  assert.equal(last.window, 18n);
  assert.equal(world.algebra.rational(last.allowanceNext).toString(), "0");
  assert.equal(world.algebra.rational(last.certainCost).toString(), world.algebra.rational(last.contestedCost).toString());
  assert.equal(last.frozen, false);
  const after = manipulationCost(world.engine, MARKET, DRAG_10, STARTS[17]! + 2n * DAY, SPEC_HASH);
  assert.equal(after.window, 0n, "no window accepts commits any more");
  assert.equal(after.frozen, true);
  assert.equal(world.algebra.rational(after.certainCost).toString(), "0");
});

test("manipulationCost between two windows names the next window, and reports the fill of the last closed one", () => {
  const world = integerWorld();
  open18(world, units("1000"));
  const between = manipulationCost(world.engine, MARKET, DRAG_10, STARTS[0]! + 2n * DAY + 5n, SPEC_HASH);
  assert.equal(between.window, 2n, "window 1's commit phase is over, window 2 accepts commits next");
  assert.equal(fixed(between.allowanceNow, 1), R3.secondAllowance);
  assert.equal(manipulationCost(world.engine, MARKET, DRAG_10, STARTS[0]! + DAY - 1n, SPEC_HASH).window, 1n, "the last second of the commit phase still accepts commits");
  assert.equal(manipulationCost(world.engine, MARKET, DRAG_10, STARTS[0]! + DAY, SPEC_HASH).window, 2n, "commitEnd itself does not");
  // E = min(R, B_t) of the revealed total R (spec 4.2.6 rule 1), and lastFilledWad = floor(E W / B_t) of the latest closed window (4.10).
  const playWindow = (window: bigint, request: bigint) => {
    const start = STARTS[Number(window) - 1]!;
    const report = units("0.40");
    const commitment = world.engine.commitmentOf(MARKET, window, A, report, saltOf(A, window));
    world.engine.commit({ marketId: MARKET, sender: A, now: commitTime(start), window, request, bandWad: units("0.10"), commitment });
    world.engine.reveal({ marketId: MARKET, now: revealTime(start), window, forecaster: A, reportWad: report, salt: saltOf(A, window) });
    world.engine.closeWindow({ marketId: MARKET, now: closeTime(start), window });
  };
  playWindow(1n, units("250"));
  assert.equal(manipulationCost(world.engine, MARKET, DRAG_10, STARTS[0]! + 2n * DAY + 5n, SPEC_HASH).lastFilledWad, units("0.25"), "250 revealed of B_1 = 1,000");
  playWindow(2n, units("400"));
  // B_2 = floor(1,000 x 17 / 18), so 400 / B_2 = 36 / 85 = 0.423529411764705882 35..., rounded down to 18 decimals.
  assert.equal(manipulationCost(world.engine, MARKET, DRAG_10, STARTS[1]! + 2n * DAY + 5n, SPEC_HASH).lastFilledWad, 423_529_411_764_705_882n, "400 revealed of B_2: the latest closed window, not the first");
});

// ------------------------------------------------------------------------------------------------ the mover's gain and the safe depth (spec 4.10, 5.4)

test("round 3: the mover's expected gain per share is 0.5 - 0.43 x 1.01 = 0.0657", () => {
  const g = gainPerShare(units("0.50"), DRAG_10, HALF_SPREAD, FEE);
  assert.equal(plain(g, 4), R3.expectedGainPerShare);
  assert.equal(g.toString(), Rational.of(657n, 10_000n).toString(), "exactly 0.0657");
});

test("round 3: the safe depth is the certain cost over the gain, 14.4 shares (exactly 14.3751), and 575 at B_1 = 40,000", () => {
  const exact = new Formulas(new ExactAlgebra());
  const g = gainPerShare(units("0.50"), DRAG_10, HALF_SPREAD, FEE);
  const certain = (first: bigint) => exact.certainCost(Rational.of(first), Rational.of(first).mul(Rational.of(17n, 18n)), Rational.of(DRAG_10), Rational.of(PHI));
  const depth = safeDepthShares(certain(units("1000")), g);
  assert.ok(depth !== undefined);
  // The exact value is 14.3751...: the plan's "14.37" is that number cut at two decimals, the script's "14.4" the same rounded half up.
  assert.equal(truncated(depth, 2), "14.37");
  assert.ok(depth.gt(Rational.of(14375n, 1000n).mul(Rational.of(WAD))) && depth.lt(Rational.of(14376n, 1000n).mul(Rational.of(WAD))));
  assert.equal(plain(depth.div(Rational.of(WAD)), 1), R3.safeDepth.shares, "14.4 as the script prints it");
  assert.equal(truncated(depth, 1), "14.3");
  const big = safeDepthShares(certain(units("40000")), g);
  assert.equal(plain(big!.div(Rational.of(WAD)), 0), R3.firstAllowance40000.safeDepth);
});

test("safeDepthShares has no limit when the mover cannot gain (a gain at or below 0)", () => {
  assert.equal(safeDepthShares(Rational.of(units("1")), Rational.ZERO), undefined);
  assert.equal(safeDepthShares(Rational.of(units("1")), Rational.of(-1n, 100n)), undefined);
  assert.equal(gainPerShare(units("0.50"), units("0.04"), units("0.6"), FEE).lte(Rational.ZERO), true);
});

test("gainPerShare refuses a drag below zero: the baseline cannot fall by more than it is", () => {
  assert.throws(() => gainPerShare(units("0.05"), units("0.10"), HALF_SPREAD, FEE), RangeError);
});

test("round 3: the gain after the certain cost is -0.02 at 14 shares, +7.99 (+8.0) at 136 and +31.91 (+31.9) at 500", () => {
  const exact = new Formulas(new ExactAlgebra());
  const certain = exact.certainCost(Rational.of(units("1000")), Rational.of(units("1000")).mul(Rational.of(17n, 18n)), Rational.of(DRAG_10), Rational.of(PHI));
  const g = gainPerShare(units("0.50"), DRAG_10, HALF_SPREAD, FEE);
  const net = (shares: bigint) => moverNetGain(shares * WAD, g, certain);
  assert.equal(plain(net(14n).div(Rational.of(WAD)), 2), "-0.02");
  assert.equal(plain(net(136n).div(Rational.of(WAD)), 2), "7.99");
  assert.equal(plain(net(136n).div(Rational.of(WAD)), 1), "8.0");
  assert.equal(plain(net(500n).div(Rational.of(WAD)), 2), "31.91");
  assert.equal(plain(net(500n).div(Rational.of(WAD)), 1), "31.9");
  // The gross gains the vector prints.
  assert.equal(plain(Rational.of(136n).mul(g), 2), R3.depth["136"].gain);
  assert.equal(plain(Rational.of(500n).mul(g), 2), R3.depth["500"].gain);
});

test("round 3: over drags of 4 to 40 points the smallest safe depth is 13.8 shares, at 12.6 points", () => {
  const exact = new Formulas(new ExactAlgebra());
  const bt = Rational.of(units("1000"));
  const bn = bt.mul(Rational.of(17n, 18n));
  const best = minimumSafeDepth({
    qWad: units("0.50"),
    halfSpreadWad: HALF_SPREAD,
    feeWad: FEE,
    dragGridWad: pointsGrid(40n, 400n),
    certainCostOf: (d) => exact.certainCost(bt, bn, Rational.of(d), Rational.of(PHI)),
  });
  assert.ok(best !== undefined);
  assert.equal(plain(Rational.of(best.dragWad, 10n ** 16n), 1), R3.bestDrag.atPoints);
  assert.equal(plain(best.depth.div(Rational.of(WAD)), 1), R3.bestDrag.safeDepth);
});

test("round 3: with the integer formulas of spec 4.10 the smallest safe depth is the same to one decimal", () => {
  const integer = new Formulas(new IntegerAlgebra());
  const first = units("1000");
  const second = (first * 17n) / 18n;
  const best = minimumSafeDepth({
    qWad: units("0.50"),
    halfSpreadWad: HALF_SPREAD,
    feeWad: FEE,
    dragGridWad: pointsGrid(40n, 400n),
    certainCostOf: (d) => Rational.of(integer.certainCost(first, second, d, PHI)),
  });
  assert.equal(plain(best!.depth.div(Rational.of(WAD)), 1), R3.bestDrag.safeDepth);
});

test("pointsGrid counts tenths of a point from 4 to 40 points inclusive", () => {
  const grid = pointsGrid(40n, 400n);
  assert.equal(grid.length, 361);
  assert.equal(grid[0], units("0.04"));
  assert.equal(grid[grid.length - 1], units("0.40"));
  assert.equal(pointsGrid(40n, 400n, 10n).length, 37, "a step of 10 tenths is one whole point");
});

test("the exact certain cost at B_1 = 1,000 and B_2 = 944.4 is the script's 0.9444, and the contested cost 10.2000", () => {
  const exact = new Formulas(new ExactAlgebra());
  const bt = Rational.of(units("1000"));
  const bn = bt.mul(Rational.of(17n, 18n));
  assert.equal(fixed(exact.certainCost(bt, bn, Rational.of(DRAG_10), Rational.of(PHI)), 4), R3.certainCost);
  assert.equal(fixed(exact.contestedCost(bt, Rational.of(DRAG_10), Rational.of(PHI)), 4), R3.contestedCost);
});

test("minimumSafeDepth skips the drags larger than q: from q = 20% a grid of 4 to 40 points limits itself to 4 to 20 points", () => {
  const seen: bigint[] = [];
  const best = minimumSafeDepth({
    qWad: units("0.20"),
    halfSpreadWad: HALF_SPREAD,
    feeWad: FEE,
    dragGridWad: pointsGrid(40n, 400n),
    certainCostOf: (d) => {
      seen.push(d);
      return Rational.of(units("1000"));
    },
  });
  assert.ok(best !== undefined);
  assert.equal(seen.length, 161, "4.0 to 20.0 points in tenths of a point");
  assert.equal(seen[seen.length - 1], units("0.20"));
  assert.ok(best.dragWad <= units("0.20"));
  // Without the skip a drag of 40 points would give gain = 0.20 - (0.20 - 0.40 + s)(1 + f) < 0: no safe depth, so the result would not change; the call count is what shows the skip.
  assert.equal(minimumSafeDepth({ qWad: units("0.02"), halfSpreadWad: HALF_SPREAD, feeWad: FEE, dragGridWad: pointsGrid(40n, 400n), certainCostOf: () => Rational.of(units("1000")) }), undefined, "no drag of the grid fits below q = 2%");
});
