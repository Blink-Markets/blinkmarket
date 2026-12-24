import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  foldProtocolEvents,
  type ProtocolEvent,
  type ProtocolProjection,
} from "../packages/domain/src/protocol-reducer.ts";
import { presets } from "../packages/schemas/src/index.ts";
import { UNIT_6 } from "./helpers/units.ts";

const a = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const h = (n: number) => "0x" + n.toString(16).padStart(64, "0");
let logIndex = 0;
const event = (
  name: string,
  args: ProtocolEvent["args"],
  contract: ProtocolEvent["contract"] = "MARKETS",
  block = 1n,
): ProtocolEvent => ({
  contract,
  emitter: a(99),
  name,
  args,
  blockNumber: block,
  blockHash: h(1),
  blockTimestamp: 1000n + block,
  txHash: h(2),
  txIndex: 0,
  logIndex: logIndex++,
});

// A fixed p2-alpha-1 journal in 6-decimal bUSD: registry roles and credit, one template, three
// markets that end YES, NO and INVALID with two fills each, a withdrawal, a cancelled quote, fees
// and every redemption. The projection it folds to was recorded with the reducer before the unit
// became an argument; the digest below must never change for a deployment without a `collateral`.
const journal = (): ProtocolEvent[] => {
  const events: ProtocolEvent[] = [
    event("Registered", { account: a(1), feePaid: "1" }, "REGISTRY"),
    event("RoleJoined", { account: a(1), role: "0", amount: "100000000" }, "REGISTRY"),
    event("CreditGained", { account: a(1), role: "0", amount: "5", credit: "5" }, "REGISTRY"),
    event("TemplateRegistered", { templateId: h(4), cls: "0", parserHash: h(6), uri: "ipfs://template" }),
    event("MakerDeposited", { maker: a(2), amount: "20000000" }),
    event("MakerDeposited", { maker: a(3), amount: "20000000" }),
    event("MakerWithdrawn", { maker: a(3), amount: "1000000" }),
    event("MakerEpochIncremented", { maker: a(2), epoch: "1" }),
    event("QuoteCancelled", { digest: h(90) }),
  ];
  for (const [id, outcome] of [["1", "0"], ["2", "1"], ["3", "2"]] as const) {
    const n = Number(id);
    const fill = (maker: string, digest: number) =>
      event("QuoteFilled", {
        marketId: id, digest: h(digest), maker, taker: a(4), side: "0", quantity: "10",
        priceBps: "6000", takerCost: "6000000", makerCost: "4000000", fee: "60000",
      });
    const redeem = (account: string, yes: string, no: string, payout: string) =>
      event("PositionRedeemed", { marketId: id, account, yes, no, payout });
    const taker = outcome === "0" ? "20000000" : outcome === "2" ? "10000000" : "0";
    const maker = outcome === "1" ? "10000000" : outcome === "2" ? "5000000" : "0";
    events.push(
      event("MarketCreated", {
        marketId: id, creator: a(1), specHash: h(3), specURI: "ipfs://spec", templateId: h(4), cls: "0",
        replay: true, openAt: "1000", closeAt: "2000", proposalDeadline: "3000", hardDeadline: "4000",
        maxPairs: "100", creationBond: "1000000",
      }),
      event("MarketOpened", { marketId: id, openAt: "1001" }),
      fill(a(2), 10 * n),
      fill(a(3), 10 * n + 1),
      event("MarketProposed", { marketId: id }),
      event("MarketFinalized", { marketId: id, outcome }),
      event("FeesDistributed", { marketId: id, amount: "120000", keeper: a(5), keeperTip: "900" }),
      redeem(a(4), "20", "0", taker),
      redeem(a(2), "0", "10", maker),
      redeem(a(3), "0", "10", maker),
    );
  }
  return events;
};

const canonical = (value: unknown): unknown =>
  value instanceof Map
    ? Object.fromEntries([...value.entries()].sort(([x], [y]) => String(x).localeCompare(String(y))).map(([k, v]) => [k, canonical(v)]))
    : Array.isArray(value)
      ? value.map(canonical)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, canonical(v)]))
        : value;
const digestOf = (p: ProtocolProjection) =>
  createHash("sha256").update(JSON.stringify(canonical(p))).digest("hex");

test("a replay of a p2-alpha-1 journal folds to the projection recorded before the unit became an argument", () => {
  // A p2-alpha-1 deployment folds with its own resolution rules: INVALID pays half a unit a share.
  const rules = { ...presets.baseSepolia, resolutionRules: "p2-alpha-1" as const };
  const p = foldProtocolEvents(journal(), rules, UNIT_6);
  assert.equal(p.markets.size, 3);
  assert.equal(p.fills.size, 6);
  assert.deepEqual([...p.markets.values()].map((m) => [m.finalOutcome, m.escrowMicros, m.feePoolMicros]), [
    ["YES", "0", "0"],
    ["NO", "0", "0"],
    ["INVALID", "0", "0"],
  ]);
  assert.equal(digestOf(p), "3abff400cc2f771564eff83413060672f93a8f0ff02718d17957c39078cadd5c");
});
