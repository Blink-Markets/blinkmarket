import assert from "node:assert/strict";
import { test } from "node:test";
import { expectedRedeemPayout, type FilledQuote } from "../scripts/alpha/expected-payout.ts";
import { UNIT_18, UNIT_6 } from "./helpers/units.ts";

const alice = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
const bob = "0xBBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbB";
const carol = "0xcccccccccccccccccccccccccccccccccccccccc";

// 10 YES at 6800 bps: the taker pays 6.8, the maker pays the other 3.2.
const tenAtSixtyEight: FilledQuote = { taker: alice, maker: bob, takerCost: 6_800_000n, makerCost: 3_200_000n };

test("YES pays a unit a YES share and NO pays a unit a NO share", () => {
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "YES", account: alice, yes: 10n, no: 0n, fills: [tenAtSixtyEight] }), 10_000_000n);
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "NO", account: bob, yes: 0n, no: 10n, fills: [tenAtSixtyEight] }), 10_000_000n);
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "YES", account: bob, yes: 0n, no: 10n, fills: [tenAtSixtyEight] }), 0n);
});

test("a winning share pays one unit of the deployment's collateral, whatever its decimals", () => {
  assert.equal(expectedRedeemPayout({ unit: UNIT_18, outcome: "YES", account: alice, yes: 10n, no: 0n, fills: [] }), 10n * UNIT_18);
  assert.equal(expectedRedeemPayout({ unit: UNIT_18, outcome: "NO", account: bob, yes: 0n, no: 10n, fills: [] }), 10n * UNIT_18);
});

test("INVALID refunds a taker what it paid for the shares, not half a unit a share", () => {
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: alice, yes: 10n, no: 0n, fills: [tenAtSixtyEight] }), 6_800_000n);
});

test("INVALID refunds a maker the cost of its side", () => {
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: bob, yes: 0n, no: 10n, fills: [tenAtSixtyEight] }), 3_200_000n);
});

test("INVALID matches accounts without regard to the case of the address", () => {
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: alice.toLowerCase(), yes: 10n, no: 0n, fills: [tenAtSixtyEight] }), 6_800_000n);
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: bob.toUpperCase().replace("0X", "0x"), yes: 0n, no: 10n, fills: [tenAtSixtyEight] }), 3_200_000n);
});

test("INVALID adds the cost of every fill of an account that traded both sides and both roles", () => {
  const fills: FilledQuote[] = [
    tenAtSixtyEight, // alice takes 10 YES for 6.8
    { taker: alice, maker: carol, takerCost: 1_200_000n, makerCost: 2_800_000n }, // alice takes 4 NO at 3000 bps for 1.2 (NO at 3000: 4 * 3000 * 100)
    { taker: carol, maker: alice, takerCost: 5_500_000n, makerCost: 4_500_000n }, // alice makes: carol takes 10 YES at 5500 bps, alice holds 10 NO for 4.5
    { taker: bob, maker: carol, takerCost: 9_000_000n, makerCost: 1_000_000n }, // not alice
  ];
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: alice, yes: 10n, no: 14n, fills }), 6_800_000n + 1_200_000n + 4_500_000n);
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: carol, yes: 14n, no: 14n, fills }), 2_800_000n + 5_500_000n + 1_000_000n);
});

test("INVALID refunds nothing to an account that is in no fill", () => {
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: carol, yes: 0n, no: 0n, fills: [tenAtSixtyEight] }), 0n);
});

test("sales and merges move the refund of INVALID, and only YES and NO pay what a merge deferred", () => {
  const fills = [tenAtSixtyEight];
  // alice sold 5 of her 10 YES: half of her cost went with them. bob's merge deferred 1.
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "INVALID", account: alice, yes: 5n, no: 0n, fills, moved: -3_400_000n, deferred: 1_000_000n }), 3_400_000n);
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "YES", account: alice, yes: 5n, no: 0n, fills, moved: -3_400_000n, deferred: 1_000_000n }), 6_000_000n);
  assert.equal(expectedRedeemPayout({ unit: UNIT_6, outcome: "NO", account: bob, yes: 0n, no: 4n, fills, deferred: 1_000_000n }), 5_000_000n);
});
