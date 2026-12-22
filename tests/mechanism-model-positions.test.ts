import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PositionInvariantError,
  PositionMarket,
  PositionRevert,
  WAD,
  checkPositionInvariants,
  payoutOf,
  saleShortfall,
  type Outcome,
  type PositionErrorName,
  type PositionParams,
} from "../packages/mechanism-model/src/index.ts";
import { VECTORS_URL, positionSteps, serialize } from "../scripts/q13/position-steps.ts";
import { Prng, scenarioSeed } from "../scripts/q13/prng.ts";
import { units } from "./mechanism-model-fixtures.ts";

// Stage 2b, Task 1: the reference model of a position under early exit (next-generation spec O-50 to O-54, I-26 to I-29).

// The Base Sepolia preset, with fees off unless a test is about them, so that the amounts are the spec's round ones.
const PRESET: PositionParams = {
  unit: WAD,
  maxPairs: 500n,
  maxTakerShares: 25n,
  maxFillShares: 5n,
  feeBps: 100n,
  makerFeeShareBps: 2500n,
  minTakerFee: units("0.001"),
};
const NO_FEES: PositionParams = { ...PRESET, maxFillShares: 100n, maxTakerShares: 100n, feeBps: 0n, minTakerFee: 0n };
const [T, M, B, X] = ["trader", "maker", "buyer", "other"] as const;
const OUTCOMES: readonly Outcome[] = ["YES", "NO", "INVALID"];

function market(params: PositionParams = NO_FEES, makers: readonly string[] = [M, B, X]): PositionMarket {
  const m = new PositionMarket(params);
  for (const maker of makers) m.deposit(maker, units("1000"));
  return m;
}
/** What the account has gained or lost once the market ends: its wallet, its free balance and its payout. */
const net = (m: PositionMarket, who: string, outcome: Outcome) => m.wallet(who) + m.makerFree(who) + payoutOf(m.position(who), outcome, m.params.unit);
const nets = (m: PositionMarket, who: string) => OUTCOMES.map((o) => net(m, who, o));
const all = (...amounts: string[]) => amounts.map((a) => (a.startsWith("-") ? -units(a.slice(1)) : units(a)));
const reverts = (error: PositionErrorName, call: () => unknown) =>
  assert.throws(call, (e: unknown) => e instanceof PositionRevert && e.error === error, error);
const snapshot = (m: PositionMarket) =>
  m.accounts.map((a) => [a, m.position(a), m.makerFree(a), m.wallet(a)]).concat([["market", m.escrow, m.feePool, m.openPairs] as never]);

test("O-51, a gain: the seller has the whole price at once, and the buyer's refund on INVALID is the seller's cost", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 3000n });
  const sale = m.sell({ maker: B, seller: T, side: "YES", quantity: 10n, priceBps: 7000n, minCost: units("3") });
  assert.equal(sale.proceeds, units("7"));
  assert.equal(sale.costMoved, units("3"));
  assert.deepEqual(nets(m, T), all("4", "4", "4"), "the seller keeps its gain whatever the outcome");
  assert.deepEqual(nets(m, B), all("3", "-7", "-4"), "the buyer carries the INVALID risk");
  assert.deepEqual(m.position(T), { yes: 0n, no: 0n, cost: 0n, refundOnly: 0n, deferred: 0n });
});

test("O-51, a loss: the buyer's refund is what it paid, and the seller keeps the rest as a refund-only claim", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 7000n });
  m.sell({ maker: B, seller: T, side: "YES", quantity: 10n, priceBps: 500n, minCost: 0n });
  assert.equal(m.position(B).cost, units("0.5"));
  assert.deepEqual(m.position(T), { yes: 0n, no: 0n, cost: 0n, refundOnly: units("6.5"), deferred: 0n });
  assert.deepEqual(nets(m, B), all("9.5", "-0.5", "0"), "cheap losing shares are no bet on INVALID");
  assert.deepEqual(nets(m, T), all("-6.5", "-6.5", "0"));
});

test("O-52: a maker's spread waits for FINAL when its pair cost less than one unit", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 6000n });
  const { makerMerge } = m.open({ maker: M, taker: X, side: "NO", quantity: 10n, priceBps: 6000n });
  assert.deepEqual(makerMerge, { pairs: 10n, released: units("8"), deferred: units("2"), refundOnly: 0n });
  assert.equal(m.makerFree(M), units("1000"), "0.80 a pair is free again at once");
  assert.deepEqual(m.position(M), { yes: 0n, no: 0n, cost: 0n, refundOnly: 0n, deferred: units("2") });
  assert.equal(m.escrow, units("12"));
  assert.equal(m.openPairs, 10n);
  assert.deepEqual(nets(m, M), all("2", "2", "0"));
});

test("O-52: buying back what it sold gives a maker its collateral at once after a rise, and part of it after a fall", () => {
  const rise = market();
  rise.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 3000n });
  const up = rise.sell({ maker: M, seller: T, side: "YES", quantity: 10n, priceBps: 7000n, minCost: 0n });
  assert.deepEqual(up.makerMerge, { pairs: 10n, released: units("10"), deferred: 0n, refundOnly: 0n });
  assert.equal(rise.escrow, 0n);
  assert.deepEqual(nets(rise, M), all("-4", "-4", "-4"));

  const fall = market();
  fall.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 7000n });
  const down = fall.sell({ maker: M, seller: T, side: "YES", quantity: 10n, priceBps: 3000n, minCost: 0n });
  assert.deepEqual(down.makerMerge, { pairs: 10n, released: units("6"), deferred: units("4"), refundOnly: 0n });
  assert.deepEqual(nets(fall, M), all("4", "4", "0"));
  assert.deepEqual(nets(fall, T), all("-4", "-4", "0"));
});

test("O-52: a pair that cost more than one unit releases one, and the rest is a refund-only claim", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 7000n });
  const { takerMerge } = m.open({ maker: B, taker: T, side: "NO", quantity: 10n, priceBps: 7000n });
  assert.deepEqual(takerMerge, { pairs: 10n, released: units("10"), deferred: 0n, refundOnly: units("4") });
  assert.deepEqual(nets(m, T), all("-4", "-4", "0"));
});

test("O-52: a fill larger than the other side merges what it can and keeps the rest with its share of the cost", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 4n, priceBps: 5000n });
  const { takerMerge } = m.open({ maker: M, taker: T, side: "NO", quantity: 10n, priceBps: 4000n });
  assert.deepEqual(takerMerge, { pairs: 4n, released: units("3.6"), deferred: units("0.4"), refundOnly: 0n });
  assert.deepEqual(m.position(T), { yes: 0n, no: 6n, cost: units("2.4"), refundOnly: 0n, deferred: units("0.4") });
});

test("O-53: a sale that would move less cost than the maker signed reverts, and at that cost it passes", () => {
  const m = market();
  m.open({ maker: X, taker: T, side: "YES", quantity: 10n, priceBps: 100n });
  const sale = { maker: B, seller: T, side: "YES", quantity: 10n, priceBps: 5000n } as const;
  const before = snapshot(m);
  reverts("CostTooLow", () => m.sell({ ...sale, minCost: units("0.1") + 1n }));
  assert.deepEqual(snapshot(m), before, "a revert changes nothing");
  assert.equal(m.sell({ ...sale, minCost: units("0.1") }).costMoved, units("0.1"));
  assert.deepEqual(nets(m, B), all("5", "-5", "-4.9"), "what a maker that signs 0 risks (T-52)");
});

test("plan section 2: the shortfall tells honest sales from skewed ones, also when a trader cuts a loss", () => {
  const row = (openings: readonly bigint[], cost: bigint, price: bigint) => {
    const m = market();
    for (const p of openings) m.open({ maker: M, taker: X, side: "YES", quantity: 10n, priceBps: p });
    const costMoved = (10n * (cost < price ? cost : price) * WAD) / 10_000n;
    return saleShortfall(m.position(M), { side: "YES", quantity: 10n, priceBps: price, costMoved }, WAD);
  };
  assert.equal(row([3000n], 3000n, 7000n), 0n, "bought at 0.30 from this maker, sold back at 0.70");
  assert.equal(row([7000n], 7000n, 3000n), 0n, "bought at 0.70 from this maker, sold back at 0.30");
  assert.equal(row([3000n, 5000n], 3000n, 7000n), units("1"), "a mixed book: 0.10 a share");
  assert.equal(row([5000n], 100n, 5000n), units("4.9"), "skewed shares: 0.49 a share");
  assert.equal(row([3000n], 5000n, 5000n), 0n, "pairs that cost more than one unit leave no shortfall, not a negative one");
  assert.throws(() => row([], 3000n, 7000n), RangeError, "the maker must hold the other side to merge at once");
});

test("O-54: the fees of an opening fill, of a sale and of a merge, and what a round trip costs", () => {
  const m = market(PRESET);
  const open = m.open({ maker: M, taker: T, side: "YES", quantity: 5n, priceBps: 5000n });
  assert.equal(open.fee, units("0.025"));
  assert.equal(open.makerFee, units("0.0125"));
  const sale = m.sell({ maker: M, seller: T, side: "YES", quantity: 5n, priceBps: 5000n, minCost: 0n });
  assert.equal(sale.fee, units("0.001"));
  assert.equal(m.feePool, units("0.0385"), "about 1.5% of the 2.5 paid");
  assert.equal(m.wallet(T), -units("0.026"));
  assert.equal(m.makerFree(M), units("1000") - units("0.0125"), "the maker pays nothing on the sale");
});

test("a sale at a price below the fee floor pays the seller nothing and does not revert", () => {
  const m = market(PRESET);
  m.open({ maker: M, taker: T, side: "YES", quantity: 1n, priceBps: 1n });
  const before = m.wallet(T);
  assert.equal(m.sell({ maker: M, seller: T, side: "YES", quantity: 1n, priceBps: 1n, minCost: 0n }).fee, units("0.0001"));
  assert.equal(m.wallet(T), before);
});

test("O-54, the trader's cap counts what it holds: selling frees it, and a sale may be larger than one fill", () => {
  const m = market(PRESET);
  const buy = () => m.open({ maker: M, taker: T, side: "YES", quantity: 5n, priceBps: 5000n });
  for (let i = 0; i < 5; i++) buy();
  reverts("CapExceeded", buy);
  reverts("InvalidQuantity", () => m.open({ maker: M, taker: X, side: "YES", quantity: 6n, priceBps: 5000n }));
  m.sell({ maker: M, seller: T, side: "YES", quantity: 25n, priceBps: 5000n, minCost: 0n });
  buy();
  assert.equal(m.position(T).yes, 5n);
});

test("O-54: an account above the cap, which only a maker can reach, cannot open as a taker but can sell", () => {
  const m = market(PRESET);
  for (let i = 0; i < 8; i++) m.open({ maker: M, taker: i < 4 ? T : X, side: "YES", quantity: 5n, priceBps: 5000n });
  assert.equal(m.position(M).no, 40n);
  for (const side of ["YES", "NO"] as const) reverts("CapExceeded", () => m.open({ maker: B, taker: M, side, quantity: 5n, priceBps: 5000n }));
  m.sell({ maker: B, seller: M, side: "NO", quantity: 40n, priceBps: 5000n, minCost: 0n });
  assert.equal(m.position(M).no, 0n);
});

test("O-54, a full market: a merge frees room, a sale always works, and closing by buying needs the escrow not to grow", () => {
  const m = market({ ...NO_FEES, maxPairs: 10n });
  m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 3000n });
  reverts("CapExceeded", () => m.open({ maker: M, taker: X, side: "YES", quantity: 1n, priceBps: 5000n }));
  // Buying NO at 0.30 from a maker with no position: the pair cost 0.60, so 0.40 a pair would stay on top of a full escrow.
  reverts("CapExceeded", () => m.open({ maker: B, taker: T, side: "NO", quantity: 5n, priceBps: 3000n }));
  m.sell({ maker: B, seller: T, side: "YES", quantity: 5n, priceBps: 7000n, minCost: 0n });
  assert.equal(m.escrow, units("10"));
  // From the maker of the first fill the same purchase works, because that maker merges too.
  m.open({ maker: M, taker: T, side: "NO", quantity: 5n, priceBps: 3000n });
  assert.equal(m.escrow, units("7"));
  m.open({ maker: X, taker: "late", side: "YES", quantity: 3n, priceBps: 5000n });
  reverts("CapExceeded", () => m.open({ maker: X, taker: "late", side: "YES", quantity: 1n, priceBps: 5000n }));
});

test("costs that do not divide: the part that moves is rounded down and nothing is lost", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 2n, priceBps: 3333n });
  m.open({ maker: M, taker: T, side: "YES", quantity: 5n, priceBps: 1111n });
  const cost = units("1.2221");
  assert.equal(m.position(T).cost, cost);
  const first = m.sell({ maker: B, seller: T, side: "YES", quantity: 3n, priceBps: 9000n, minCost: 0n }).costMoved;
  assert.equal(first, (cost * 3n) / 7n);
  assert.notEqual((cost * 3n) % 7n, 0n, "the example does not divide");
  const second = m.sell({ maker: B, seller: T, side: "YES", quantity: 4n, priceBps: 9000n, minCost: 0n }).costMoved;
  assert.equal(first + second, cost, "the last sale moves the rest");
});

test("refused calls name the contract's error and change nothing", () => {
  const m = market();
  m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 3000n });
  const before = snapshot(m);
  const open = { maker: M, taker: T, side: "YES", quantity: 1n, priceBps: 5000n } as const;
  const sell = { maker: M, seller: T, side: "YES", quantity: 1n, priceBps: 5000n, minCost: 0n } as const;
  reverts("InvalidTaker", () => m.open({ ...open, taker: M }));
  reverts("InvalidTaker", () => m.sell({ ...sell, seller: M }));
  reverts("InvalidQuantity", () => m.open({ ...open, quantity: 0n }));
  reverts("InvalidQuantity", () => m.sell({ ...sell, quantity: 0n }));
  for (const priceBps of [0n, 10_000n]) {
    reverts("InvalidPrice", () => m.open({ ...open, priceBps }));
    reverts("InvalidPrice", () => m.sell({ ...sell, priceBps }));
  }
  reverts("NoPosition", () => m.sell({ ...sell, quantity: 11n }));
  reverts("NoPosition", () => m.sell({ ...sell, side: "NO" }));
  reverts("InsufficientMakerBalance", () => m.open({ ...open, maker: "poor" }));
  reverts("InsufficientMakerBalance", () => m.sell({ ...sell, maker: "poor" }));
  reverts("InvalidState", () => m.redeem(T));
  // When a call breaks two rules, the first check of the contract answers.
  reverts("CapExceeded", () => m.open({ ...open, maker: "poor", quantity: 91n }));
  reverts("CostTooLow", () => m.sell({ ...sell, maker: "poor", minCost: WAD }));
  assert.deepEqual(snapshot(m), before);
  m.finalize("YES");
  reverts("MarketNotOpen", () => m.open(open));
  reverts("MarketNotOpen", () => m.sell(sell));
  reverts("InvalidState", () => m.finalize("NO"));
  reverts("NoPosition", () => m.redeem("stranger"));
});

test("a claim without shares can be redeemed, once, on the outcome it is for", () => {
  for (const [outcome, seller, maker] of [["YES", 0n, units("4")], ["NO", 0n, units("4")], ["INVALID", units("4"), 0n]] as const) {
    const m = market();
    m.open({ maker: M, taker: T, side: "YES", quantity: 10n, priceBps: 7000n });
    m.sell({ maker: M, seller: T, side: "YES", quantity: 10n, priceBps: 3000n, minCost: 0n });
    m.finalize(outcome);
    assert.equal(m.redeem(T), seller, `${outcome}: the refund-only claim`);
    assert.equal(m.redeem(M), maker, `${outcome}: the deferred claim`);
    assert.equal(m.escrow, 0n);
    reverts("NoPosition", () => m.redeem(T));
  }
});

test("the invariant check names what is broken", () => {
  const ok = { yes: 1n, no: 0n, cost: units("0.4"), refundOnly: 0n, deferred: 0n };
  const other = { yes: 0n, no: 1n, cost: units("0.6"), refundOnly: 0n, deferred: 0n };
  const view = (positions: readonly (typeof ok)[], escrow = WAD) => ({ positions, escrow, unit: WAD, maxPairs: 10n, openPairs: 1n });
  checkPositionInvariants(view([ok, other]));
  const broken = (id: string, v: ReturnType<typeof view>) =>
    assert.throws(() => checkPositionInvariants(v), (e: unknown) => e instanceof PositionInvariantError && e.invariant === id, id);
  broken("I-26", view([ok, { ...other, cost: other.cost + 1n }]));
  broken("I-26", view([ok, { ...other, deferred: 1n }]));
  broken("I-26", view([{ ...ok, yes: 2n }, other]));
  broken("I-27", view([{ yes: 1n, no: 1n, cost: WAD, refundOnly: 0n, deferred: 0n }]));
  broken("I-28", { ...view([ok, other]), maxPairs: 0n });
});

test("random orders of fills and sales: every step keeps I-26 to I-29, and every outcome pays the escrow out to the last unit", () => {
  let accepted = 0;
  let merges = 0;
  const refused = new Set<string>();
  for (let s = 0; s < 400; s++) {
    const rng = new Prng(scenarioSeed(20261222n, s));
    const m = new PositionMarket({ ...PRESET, maxPairs: rng.between(5n, 60n), unit: rng.pick([10n ** 6n, WAD]), minTakerFee: 1000n });
    const who = ["a", "b", "c", "d", "e"];
    for (const w of who) m.deposit(w, m.params.unit * rng.between(5n, 200n));
    for (let i = 0; i < 80; i++) {
      const [maker, taker] = [rng.pick(who), rng.pick(who)];
      const base = { maker, side: rng.pick(["YES", "NO"] as const), priceBps: rng.between(1n, 9999n) };
      try {
        // The market checks I-26 to I-29 itself after the step.
        const r = rng.chance(1, 2)
          ? m.open({ ...base, taker, quantity: rng.between(1n, 5n) })
          : m.sell({ ...base, seller: taker, quantity: rng.between(1n, 8n), minCost: rng.chance(1, 4) ? m.params.unit : 0n });
        accepted++;
        if (r.makerMerge !== null) merges++;
      } catch (error) {
        if (!(error instanceof PositionRevert)) throw error;
        refused.add(error.error);
      }
    }
    m.finalize(OUTCOMES[s % 3]!);
    for (const w of who) {
      try {
        m.redeem(w);
      } catch (error) {
        if (!(error instanceof PositionRevert && error.error === "NoPosition")) throw error;
      }
    }
    assert.equal(m.escrow, 0n);
    assert.equal(who.reduce((sum, w) => sum + m.wallet(w) + m.makerFree(w), 0n) + m.feePool, 0n, "money is neither made nor lost");
  }
  assert.ok(accepted > 5_000, `${accepted} accepted`);
  assert.ok(merges > 500, `${merges} merges`);
  assert.deepEqual([...refused].sort(), ["CapExceeded", "CostTooLow", "InsufficientMakerBalance", "InvalidTaker", "NoPosition"]);
});

test("the committed vectors are what the model writes, and they reach every rule the contract must copy", () => {
  assert.equal(readFileSync(VECTORS_URL, "utf8"), serialize(positionSteps()), "run: node --import tsx scripts/q13/position-steps.ts");
  const { scenarios } = positionSteps();
  const steps = scenarios.flatMap((s) => s.steps);
  const some = (what: string, found: boolean) => assert.ok(found, `no step with ${what}`);
  assert.deepEqual([...new Set(scenarios.map((s) => s.outcome))].sort(), [0, 1, 2]);
  assert.deepEqual([...new Set(steps.map((s) => s.error))].sort(), ["", "CapExceeded", "CostTooLow", "InsufficientMakerBalance", "NoPosition"]);
  some("a sale of more than one fill allows", steps.some((s) => s.action === 1 && s.error === "" && s.quantity > 5));
  some("a sale that leaves a refund-only claim", steps.some((s) => s.action === 1 && s.error === "" && BigInt(s.refundOnlyLeft) > 0n));
  const capped = steps.filter((s) => s.action === 0 && s.error === "CapExceeded");
  some("the market's cap in the way", capped.some((s) => BigInt(s.escrow) + BigInt(s.quantity) * WAD > 16n * WAD && Number(s.takerAfter[s.side]) + s.quantity <= 10));
  some("the trader's cap in the way", capped.some((s) => BigInt(s.escrow) + BigInt(s.quantity) * WAD <= 16n * WAD));
  const merges = steps.flatMap((s) => [s.takerMerge, s.makerMerge]).filter((m) => m[0] !== "0");
  some("a merge that defers", merges.some((m) => m[2] !== "0"));
  some("a merge that leaves a refund-only claim", merges.some((m) => m[3] !== "0"));
  some("a merge on both sides of one fill", steps.some((s) => s.takerMerge[0] !== "0" && s.makerMerge[0] !== "0"));
  some("a cost that does not divide", steps.some((s) => [...s.takerAfter, ...s.makerAfter].some((v) => BigInt(v) % 10n ** 14n !== 0n)));
  // Each limit is met exactly, so that a contract that is off by one, or by one comparison, fails the replay.
  const passed = steps.filter((s) => s.error === "");
  const price = (s: (typeof steps)[number]) => (BigInt(s.quantity) * BigInt(s.priceBps) * WAD) / 10_000n;
  const holds = (row: readonly string[]) => Number(row[0]) + Number(row[1]);
  some("a sale below the fee floor", passed.some((s) => s.action === 1 && price(s) < WAD / 1000n));
  some("a full market reached by a fill", passed.some((s) => s.action === 0 && BigInt(s.escrow) === 16n * WAD));
  some("a taker exactly at its cap", passed.some((s) => s.action === 0 && holds(s.takerAfter) === 10));
  some("a buyer of a sale above the trader's cap", passed.some((s) => s.action === 1 && holds(s.makerAfter) > 10 && s.makerMerge[0] === "0"));
  some("a sale at exactly its minCost", passed.some((s) => s.action === 1 && s.minCost !== "0" && BigInt(s.minCost) === price(s)));
  for (const action of [0, 1]) some(`a maker that spends its whole balance, action ${action}`, passed.some((s) => s.action === action && s.makerAfter[5] === "0" && s.makerMerge[0] === "0"));
  for (const s of scenarios) assert.equal(s.payouts.reduce((sum, p) => sum + BigInt(p), 0n), BigInt(s.steps.at(-1)!.escrow));
});
