// The comparison of the index with the chain for sales and merges, and what p2-alpha-1 keeps reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeFunctionData, encodeFunctionResult, type PublicClient } from "viem";
import { hasInterest } from "../examples/agents/src/lib/interest.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { protocolAbiFor, resolutionRulesOf } from "../packages/adapters/src/protocol-abi-generations.ts";
import { protocolLogReader } from "../packages/adapters/src/protocol-log-reader.ts";
import { foldProtocolEvents, type ProtocolEvent, type ProtocolProjection } from "../packages/domain/src/protocol-reducer.ts";
import { MarketStateName, ProtocolDeployment, collateralOf } from "../packages/schemas/src/index.ts";
import { vaultManifest } from "./helpers/protocol-index.ts";

const live = ProtocolDeployment.parse(JSON.parse(readFileSync(new URL("../deployments/base-sepolia/p2-alpha-1.manifest.json", import.meta.url), "utf8")));
const next = ProtocolDeployment.parse(vaultManifest());
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const MAKER = address(2), TRADER = address(3), BLOCK = hash(1);
let logIndex = 0;
const event = (name: string, args: Record<string, unknown>) =>
  ({
    contract: "MARKETS", emitter: address(9), name, args, blockNumber: 1n, blockHash: BLOCK, blockTimestamp: 1000n,
    txHash: hash(2), txIndex: 0, logIndex: logIndex++,
  }) as unknown as ProtocolEvent;

/** An open market where the trader bought 10 YES at half a unit from the maker. */
const bought = (unit: bigint) => [
  event("TemplateRegistered", { templateId: hash(3), cls: "0", parserHash: hash(4), uri: "ipfs://t" }),
  event("MarketCreated", {
    marketId: "1", creator: address(8), specHash: hash(5), specURI: "ipfs://s", templateId: hash(3), cls: "0", replay: false,
    openAt: "900", closeAt: "5000", proposalDeadline: "6000", hardDeadline: "7000", maxPairs: "100", creationBond: "0",
  }),
  event("MarketOpened", { marketId: "1", openAt: "900", closeAt: "5000", proposalDeadline: "6000", hardDeadline: "7000" }),
  event("MakerDeposited", { maker: MAKER, amount: String(100n * unit) }),
  event("QuoteFilled", {
    marketId: "1", digest: hash(50), maker: MAKER, taker: TRADER, side: "0", quantity: "10", priceBps: "5000",
    takerCost: String(5n * unit), makerCost: String(5n * unit), fee: "0",
  }),
];
/** The trader sells 4 of them at 0.3: 1.2 of the 2 units of cost move, 0.8 stay as a refund-only claim. The maker merges 4 pairs. */
const sold = (unit: bigint) => [
  event("PositionSold", {
    marketId: "1", digest: hash(51), maker: MAKER, seller: TRADER, side: "0", quantity: "4", priceBps: "3000",
    proceeds: String((12n * unit) / 10n), costMoved: String((12n * unit) / 10n), refundOnly: String((8n * unit) / 10n), fee: "0",
  }),
  event("PositionMerged", {
    marketId: "1", account: MAKER, pairs: "4", released: String((32n * unit) / 10n), deferred: String((8n * unit) / 10n), refundOnly: "0",
  }),
];
const fold = (d: ProtocolDeployment, events: ProtocolEvent[]) =>
  foldProtocolEvents(events, { ...d.params, resolutionRules: resolutionRulesOf(d) }, collateralOf(d).unit);

type Answers = Record<string, (args: readonly unknown[]) => unknown>;
/** A chain that answers from `p`, except where `answers` says otherwise. */
function chainOf(d: ProtocolDeployment, p: ProtocolProjection, answers: Answers = {}) {
  const abi = protocolAbiFor(d).markets;
  const m = p.markets.get("1")!;
  const position = (args: readonly unknown[]) => p.positions.get(`1:${String(args[1]).toLowerCase()}`)!;
  const maker = (args: readonly unknown[]) => p.makers.get(String(args[0]).toLowerCase())!;
  const amount = (value: string | undefined) => BigInt(value ?? "0");
  const all: Answers = {
    getMarket: () => ({
      creator: m.creator, cls: 0, state: MarketStateName.options.indexOf(m.state), finalOutcome: 0, replay: false, creationChallenged: false,
      feesDistributed: false, templateId: m.templateId, specHash: m.specHash, openAt: 900n, closeAt: 5000n, proposalDeadline: 6000n,
      hardDeadline: 7000n, maxPairs: 100n, totalMintedPairs: BigInt(m.mintedPairs), escrowMicros: BigInt(m.escrowMicros), creationBond: 0n, createdAt: 0n,
    }),
    feePool: () => 0n,
    nextMarketId: () => 2n,
    getPosition: (a) => [BigInt(position(a).yesShares), BigInt(position(a).noShares)],
    cumulativeTakerShares: (a) => BigInt(position(a).takerBoughtShares),
    positionClaims: (a) => [amount(position(a).refundOnlyMicros), amount(position(a).deferredMicros)],
    positionCost: (a) => amount(position(a).costMicros) + amount(position(a).refundOnlyMicros),
    makerFree: (a) => BigInt(maker(a).freeMicros),
    makerEpoch: () => 0n,
    consumed: () => true,
    cancelled: () => false,
    ...answers,
  };
  return {
    getBlock: async () => ({ number: BigInt(d.startBlock) + 1_000_000n, hash: BLOCK, parentHash: BLOCK, timestamp: 1000n }),
    request: async ({ params }: { params: [{ data: `0x${string}` }] }) => {
      const { functionName, args = [] } = decodeFunctionData({ abi, data: params[0].data }) as { functionName: string; args?: readonly unknown[] };
      return encodeFunctionResult({ abi, functionName, result: all[functionName]!(args) } as never);
    },
  } as unknown as PublicClient;
}

test("the index agrees with the chain after a sale, and not when a claim or the cost differs", async () => {
  const { unit } = collateralOf(next);
  const events = [...bought(unit), ...sold(unit)];
  const p = fold(next, events);
  const agrees = (answers?: Answers) => protocolLogReader(chainOf(next, p, answers), next).agrees(BLOCK, p, events);
  assert.equal(await agrees(), true);
  const claims = (a: readonly unknown[]) => {
    const v = p.positions.get(`1:${String(a[1]).toLowerCase()}`)!;
    return [BigInt(v.refundOnlyMicros ?? "0"), BigInt(v.deferredMicros ?? "0")] as [bigint, bigint];
  };
  const cost = (a: readonly unknown[]) => BigInt(p.positions.get(`1:${String(a[1]).toLowerCase()}`)!.costMicros!) + claims(a)[0];
  assert.equal(await agrees({ positionClaims: (a) => [claims(a)[0], claims(a)[1] + 1n] }), false, "deferred");
  // The chain's own total moves with the claim, so only the comparison of the claim itself can see this.
  assert.equal(await agrees({ positionClaims: (a) => [claims(a)[0] + 1n, claims(a)[1]], positionCost: (a) => cost(a) + 1n }), false, "refund-only");
  assert.equal(await agrees({ positionCost: (a) => cost(a) + 1n }), false, "cost");
});

test("a range with a sale compares the seller's position", async () => {
  const { unit } = collateralOf(next);
  const before = bought(unit);
  const sale = sold(unit);
  const p = fold(next, [...before, ...sale]);
  const wrong: Answers = {
    getPosition: (a) => {
      const v = p.positions.get(`1:${String(a[1]).toLowerCase()}`)!;
      return [BigInt(v.yesShares) + (v.account === TRADER ? 1n : 0n), BigInt(v.noShares)];
    },
  };
  assert.equal(await protocolLogReader(chainOf(next, p), next).agrees(BLOCK, p, sale), true);
  assert.equal(await protocolLogReader(chainOf(next, p, wrong), next).agrees(BLOCK, p, sale), false);
});

test("a range that lost its PositionMerged is not accepted, although every amount matches the chain", async () => {
  const { unit } = collateralOf(next);
  const events = [...bought(unit), ...sold(unit)];
  const chain = chainOf(next, fold(next, events));
  const lost = events.slice(0, -1);
  assert.equal(await protocolLogReader(chain, next).agrees(BLOCK, fold(next, lost), lost), false);
  assert.equal(await protocolLogReader(chain, next).agrees(BLOCK, fold(next, lost)), false, "a rebuild");
});

test("p2-alpha-1 still compares the sum of an account's fills, and reads no claim", async () => {
  const { unit } = collateralOf(live);
  const events = bought(unit);
  const p = fold(live, events);
  assert.equal(await protocolLogReader(chainOf(live, p), live).agrees(BLOCK, p, events), true);
  assert.equal(await protocolLogReader(chainOf(live, p, { cumulativeTakerShares: () => 11n }), live).agrees(BLOCK, p, events), false);
});

test("an agent asks its own contracts whether it has something to redeem", async () => {
  const asked: string[] = [];
  const ctx = (deployment: ProtocolDeployment, answer: unknown) =>
    ({
      deployment,
      account: { address: TRADER },
      publicClient: { readContract: async ({ functionName }: { functionName: string }) => (asked.push(functionName), answer) },
    }) as unknown as AgentContext;
  assert.equal(await hasInterest(ctx(live, [0n, 3n]), "1"), true);
  assert.equal(await hasInterest(ctx(live, [0n, 0n]), "1"), false);
  assert.equal(await hasInterest(ctx(next, true), "1"), true);
  assert.equal(await hasInterest(ctx(next, false), "1"), false);
  assert.deepEqual(asked, ["getPosition", "getPosition", "hasInterest", "hasInterest"]);
});
