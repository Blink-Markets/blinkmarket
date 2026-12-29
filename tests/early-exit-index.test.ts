// The index of sales and merges against the reference model: the vectors that the contract replays too
// (contracts/test/protocol/PositionVectors.t.sol), as the events the contract emits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyProtocolEvent,
  emptyProtocolProjection,
  foldProtocolEvents,
  hasInterest,
  positionPayout,
  type ProtocolEvent,
  type ProtocolProjection,
} from "../packages/domain/src/protocol-reducer.ts";
import { presets } from "../packages/schemas/src/index.ts";
import type { PositionSteps, Scenario, Step } from "../scripts/q13/position-steps.ts";
import { UNIT_18 } from "./helpers/units.ts";

const data = JSON.parse(readFileSync("packages/mechanism-model/vectors/position-steps.json", "utf8")) as PositionSteps;
const rules = { ...presets.alpha, resolutionRules: "current" as const };
const who = (account: number) => "0x" + String(account + 1).repeat(40);
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const CREATOR = "0x" + "c".repeat(40);
const OUTCOMES = ["YES", "NO", "INVALID"] as const;
let log = 0;
const event = (name: string, args: Record<string, unknown>) =>
  ({
    contract: "MARKETS", emitter: "0x" + "e".repeat(40), name, args,
    blockNumber: 1n, blockHash: hash(1), blockTimestamp: 1000n, txHash: hash(2), txIndex: 0, logIndex: log++,
  }) as unknown as ProtocolEvent;

function openMarket(scenario: Scenario): ProtocolEvent[] {
  return [
    event("TemplateRegistered", { templateId: hash(3), cls: "0", parserHash: hash(4), uri: "ipfs://t" }),
    event("MarketCreated", {
      marketId: "1", creator: CREATOR, specHash: hash(5), specURI: "ipfs://s", templateId: hash(3), cls: "0", replay: false,
      openAt: "900", closeAt: "5000", proposalDeadline: "6000", hardDeadline: "7000", maxPairs: data.params.maxPairs, creationBond: "0",
    }),
    event("MarketOpened", { marketId: "1", openAt: "900", closeAt: "5000", proposalDeadline: "6000", hardDeadline: "7000" }),
    ...scenario.deposits.map((amount, i) => event("MakerDeposited", { maker: who(i), amount })),
  ];
}

const unit = BigInt(data.params.unit);
const merged = (account: number, [pairs, released, deferred, refundOnly]: readonly string[]) =>
  pairs === "0" ? [] : [event("PositionMerged", { marketId: "1", account: who(account), pairs, released, deferred, refundOnly })];

/** The events of one step that passed. The fees are the rise of the pool; the cost moved is what the seller's cost lost. */
function eventsOf(step: Step, index: number, before: ProtocolProjection): ProtocolEvent[] {
  const quantity = BigInt(step.quantity);
  const price = quantity * BigInt(step.priceBps) * (unit / 10_000n);
  const fees = BigInt(step.feePool) - BigInt(before.markets.get("1")!.feePoolMicros);
  const terms = { marketId: "1", digest: hash(100 + index), maker: who(step.maker), side: String(step.side), quantity: String(quantity), priceBps: String(step.priceBps) };
  if (step.action === 1) {
    const costBefore = BigInt(before.positions.get(`1:${who(step.taker)}`)!.costMicros!);
    const costMoved = costBefore - BigInt(step.takerAfter[2]!) - BigInt(step.refundOnlyLeft);
    return [
      event("PositionSold", { ...terms, seller: who(step.taker), proceeds: String(price), costMoved: String(costMoved), refundOnly: step.refundOnlyLeft, fee: String(fees) }),
      ...merged(step.maker, step.makerMerge),
    ];
  }
  const makerFee = (quantity * unit * BigInt(data.params.feeBps) * BigInt(data.params.makerFeeShareBps)) / 100_000_000n;
  return [
    event("MakerFeeCharged", { marketId: "1", maker: who(step.maker), fee: String(makerFee) }),
    event("QuoteFilled", { ...terms, taker: who(step.taker), takerCost: String(price), makerCost: String(quantity * unit - price), fee: String(fees - makerFee) }),
    ...merged(step.taker, step.takerMerge),
    ...merged(step.maker, step.makerMerge),
  ];
}

function rowOf(p: ProtocolProjection, account: number) {
  const v = p.positions.get(`1:${who(account)}`);
  assert.equal(v?.merge, undefined, "every merge has its event");
  return [v?.yesShares ?? "0", v?.noShares ?? "0", v?.costMicros ?? "0", v?.refundOnlyMicros ?? "0", v?.deferredMicros ?? "0", p.makers.get(who(account))!.freeMicros];
}

const fold = (p: ProtocolProjection, events: ProtocolEvent[]) => events.reduce((q, e) => applyProtocolEvent(q, e, rules, unit), p);

test("the index holds the amounts of the reference model after every step, and pays them at the end", () => {
  assert.equal(unit, UNIT_18);
  let sales = 0;
  for (const scenario of data.scenarios) {
    let p = fold(emptyProtocolProjection(), openMarket(scenario));
    for (const [i, step] of scenario.steps.entries()) {
      if (step.error !== "") continue;
      sales += step.action;
      p = fold(p, eventsOf(step, i, p));
      const m = p.markets.get("1")!;
      assert.deepEqual([m.escrowMicros, m.feePoolMicros, m.mintedPairs], [step.escrow, step.feePool, step.openPairs], `step ${i}`);
      assert.deepEqual(rowOf(p, step.taker), step.takerAfter.slice(0, 6), `taker of step ${i}`);
      assert.deepEqual(rowOf(p, step.maker), step.makerAfter.slice(0, 6), `maker of step ${i}`);
    }
    p = fold(p, [event("MarketFinalized", { marketId: "1", outcome: String(scenario.outcome) })]);
    for (const [account, payout] of scenario.payouts.entries()) {
      const v = p.positions.get(`1:${who(account)}`);
      if (!v || !hasInterest(v)) {
        assert.equal(payout, "0");
        continue;
      }
      assert.equal(String(positionPayout(v, OUTCOMES[scenario.outcome]!, unit)), payout);
      p = fold(p, [event("PositionRedeemed", { marketId: "1", account: who(account), yes: v.yesShares, no: v.noShares, payout })]);
      assert.equal(hasInterest(p.positions.get(`1:${who(account)}`)!), false);
    }
    assert.equal(p.markets.get("1")!.escrowMicros, "0");
  }
  assert.ok(sales > 20, "the vectors sell");
});

test("an event that names another amount than the index works out is refused", () => {
  const scenario = data.scenarios[0]!;
  let p = fold(emptyProtocolProjection(), openMarket(scenario));
  const tried = new Set<string>();
  for (const [i, step] of scenario.steps.entries()) {
    if (step.error !== "") continue;
    const events = eventsOf(step, i, p);
    for (const [at, e] of events.entries()) {
      const keys = { PositionSold: ["proceeds", "costMoved", "refundOnly"], PositionMerged: ["pairs", "released", "deferred", "refundOnly"] }[e.name] ?? [];
      for (const key of keys) {
        const wrong = { ...e, args: { ...e.args, [key]: String(BigInt(e.args[key] as string) + 1n) } } as ProtocolEvent;
        assert.throws(() => fold(p, [...events.slice(0, at), wrong]), /mismatch|inconsistent/, `${e.name}.${key}`);
        tried.add(`${e.name}.${key}`);
      }
    }
    // A merge that no fill made.
    if (events.at(-1)!.name === "PositionMerged") assert.throws(() => fold(p, [...events, events.at(-1)!]), /a merge without a fill/);
    p = fold(p, events);
  }
  assert.equal(tried.size, 7);
});

test("the fees of sales count for the phase-in, except the creator's and the proposer's", () => {
  // One sale fee of 1 share is a basis of 200, above a credit unit of 100. The fill itself pays nothing here.
  const threshold = (seller: string, proposer: string) => {
    const params = { ...rules, makerFeeShareBps: 0, minTakerFee: "0", creditUnit: String(100n * unit), phaseInFinalizedMarkets: 1, roundCreditThreshold: [9, 9, 9, 9] };
    const terms = { marketId: "1", maker: who(0), side: "0", quantity: "10", priceBps: "5000" };
    const second = openMarket({ ...data.scenarios[0]!, deposits: [] }).slice(1).map((e) => ({ ...e, args: { ...e.args, marketId: "2", specHash: hash(6) } }) as ProtocolEvent);
    const p = foldProtocolEvents(
      [
        ...openMarket({ ...data.scenarios[0]!, deposits: [String(100n * unit)] }).map((e) => ({ ...e, args: { ...e.args, ...(e.name === "MarketCreated" ? { maxPairs: "1000" } : {}) } }) as ProtocolEvent),
        event("QuoteFilled", { ...terms, digest: hash(50), taker: seller, takerCost: String(5n * unit), makerCost: String(5n * unit), fee: "0" }),
        event("PositionSold", { ...terms, digest: hash(51), seller, proceeds: String(5n * unit), costMoved: String(5n * unit), refundOnly: "0", fee: String(unit) }),
        event("PositionMerged", { marketId: "1", account: who(0), pairs: "10", released: String(10n * unit), deferred: "0", refundOnly: "0" }),
        { ...event("Proposed", { id: "1", proposer, outcome: "0", bond: "1", challengeEnd: "2000", evidenceHash: hash(7), evidenceURI: "ipfs://e" }), contract: "RESOLUTION" } as ProtocolEvent,
        event("MarketFinalized", { marketId: "1", outcome: "0" }),
        ...second,
        { ...event("Proposed", { id: "2", proposer, outcome: "0", bond: "1", challengeEnd: "2000", evidenceHash: hash(7), evidenceURI: "ipfs://e" }), contract: "RESOLUTION" } as ProtocolEvent,
        { ...event("DisputeOpened", { disputeId: "1", marketId: "2", challenger: who(8), kind: "1", bond: "1", ground: "0", evidenceHash: hash(7), claim: "1" }), contract: "RESOLUTION" } as ProtocolEvent,
      ],
      params as never,
      unit,
    );
    return p.rounds.get("1:0")!.creditThreshold;
  };
  assert.equal(threshold(who(3), who(4)), 9, "an outside seller");
  assert.equal(threshold(CREATOR, who(4)), 0, "the creator");
  assert.equal(threshold(who(3), who(3)), 0, "the proposer");
});

test("the index refuses a sale or a fill that the contract could not have made", () => {
  const market = (deposit: bigint) => openMarket({ ...data.scenarios[0]!, deposits: [String(deposit * unit)] });
  const terms = { marketId: "1", maker: who(0), side: "0", priceBps: "5000" };
  const half = (quantity: bigint) => String((quantity * unit) / 2n);
  const fill = (digest: number, quantity: bigint) =>
    event("QuoteFilled", { ...terms, digest: hash(digest), taker: who(3), quantity: String(quantity), takerCost: half(quantity), makerCost: half(quantity), fee: "0" });
  const sale = (digest: number, quantity: bigint) =>
    event("PositionSold", { ...terms, digest: hash(digest), seller: who(3), quantity: String(quantity), proceeds: half(quantity), costMoved: half(quantity), refundOnly: "0", fee: "0" });
  const merge = (pairs: bigint) => event("PositionMerged", { marketId: "1", account: who(0), pairs: String(pairs), released: String(pairs * unit), deferred: "0", refundOnly: "0" });
  const p = fold(emptyProtocolProjection(), [...market(1000n), fill(50, 4n)]);
  const after = fold(p, [sale(51, 2n), merge(2n)]);
  assert.equal(after.digests.get(hash(51)), "CONSUMED");
  assert.throws(() => fold(after, [sale(51, 1n)]), /inconsistent sale/, "a used digest");
  assert.throws(() => fold(p, [sale(51, 5n)]), /inconsistent sale/, "more than the seller holds");
  assert.throws(() => fold(p, [event("MarketProposed", { marketId: "1" }), sale(51, 2n)]), /inconsistent sale/, "after the close");
  assert.throws(() => fold(p, [sale(51, 2n), sale(52, 1n)]), /a merge without its event/);
  const cap = BigInt(data.params.maxPairs);
  const empty = fold(emptyProtocolProjection(), market(cap));
  assert.equal(fold(empty, [fill(50, cap)]).markets.get("1")!.mintedPairs, String(cap));
  assert.throws(() => fold(empty, [fill(50, cap + 1n)]), /above the market's cap/);
});
