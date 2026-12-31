// The chain indexer reads block headers and contract views a few at a time, and only what a range names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import {
  decodeFunctionData, encodeAbiParameters, encodeEventTopics, toHex, type Abi, type AbiEvent, type Hex, type PublicClient,
} from "viem";
import { protocolAbiFor } from "../packages/adapters/src/protocol-abi-generations.ts";
import { protocolLogReader } from "../packages/adapters/src/protocol-log-reader.ts";
import { postgresProtocolIndexStore } from "../packages/adapters/src/protocol-index-store.ts";
import { createChainIndexer } from "../packages/application/src/chain-indexer.ts";
import { mapInParallel } from "../packages/domain/src/parallel.ts";
import { emptyProtocolProjection, foldProtocolEvents, type ProtocolEvent } from "../packages/domain/src/protocol-reducer.ts";
import { presets } from "../packages/schemas/src/index.ts";
import { createTestDatabase } from "./helpers/database.ts";
import { FakeChain, MARKET_ADDRESS, makerDeposited } from "./helpers/fake-chain.ts";
import { address, protocolManifest, seedProtocolDeployment } from "./helpers/protocol-index.ts";
import { UNIT_6 } from "./helpers/units.ts";

const hash = (n: number | bigint) => toHex(n, { size: 32 });
/** How many calls run at once. */
function gauge() {
  let active = 0;
  const g = { peak: 0, calls: 0, async around<T>(answer: () => T | Promise<T>) {
    g.calls++;
    g.peak = Math.max(g.peak, ++active);
    try {
      await turn();
      return await answer();
    } finally {
      active--;
    }
  } };
  return g;
}

test("a parallel map keeps the order and its limit", async () => {
  const g = gauge();
  const items = Array.from({ length: 30 }, (_, i) => i);
  assert.deepEqual(await mapInParallel(items, 4, (n) => g.around(() => n * 2)), items.map((n) => n * 2));
  assert.equal(g.peak, 4);
  assert.deepEqual(await mapInParallel([], 4, () => assert.fail()), []);
});
test("a parallel map that fails starts nothing more, and has nothing running when it throws", async () => {
  let started = 0, running = 0;
  await assert.rejects(
    mapInParallel(Array.from({ length: 30 }, (_, i) => i), 4, async (n) => {
      started++;
      running++;
      try {
        if (n !== 1) await turn();
        if (n === 1) throw new Error("refused");
        await turn();
      } finally {
        running--;
      }
    }),
    /refused/,
  );
  assert.equal(running, 0);
  assert.equal(started, 4);
});

test("the headers of a range are read up to eight at a time, and again only after all of them", async () => {
  const t = await createTestDatabase();
  try {
    await seedProtocolDeployment(t.pool);
    const chain = new FakeChain(9n);
    for (let i = 0; i < 20; i++) chain.mine([makerDeposited(1n)]);
    const g = gauge(), order: bigint[] = [];
    const reader = chain.reader();
    const block = reader.block.bind(reader);
    const indexer = createChainIndexer({
      store: postgresProtocolIndexStore(t.pool),
      reader: Object.assign(reader, { block: (n: bigint) => (order.push(n), g.around(() => block(n))) }),
      deploymentId: "d1", marketAddress: MARKET_ADDRESS, deploymentBlock: 10n, workerId: "parallel",
    });
    assert.equal((await indexer.syncOnce()).advancedTo, 29n);
    assert.equal(g.peak, 8);
    // Every height of the range twice, and no second read before the last first one.
    const heights = Array.from({ length: 20 }, (_, i) => BigInt(10 + i));
    for (const n of heights) assert.equal(order.filter((m) => m === n).length, 2, `block ${n}`);
    const lastFirst = Math.max(...heights.map((n) => order.indexOf(n)));
    const firstSecond = Math.min(...heights.map((n) => order.lastIndexOf(n)));
    assert.ok(lastFirst < firstSecond);
  } finally {
    await t.close();
  }
});

test("the timestamps of logs are read up to eight at a time, once for each block", async () => {
  const d = protocolManifest(), g = gauge();
  const item = (protocolAbiFor(d).markets as AbiEvent[]).find((e) => e.type === "event" && e.name === "MakerEpochIncremented")!;
  const log = (block: number, index: number) => ({
    address: d.generation.markets, blockNumber: BigInt(block), blockHash: hash(block), transactionHash: hash(1000 + block * 2 + index),
    transactionIndex: index, logIndex: index, removed: false,
    topics: encodeEventTopics({ abi: [item], eventName: item.name, args: { maker: address(50) } } as never),
    data: encodeAbiParameters(item.inputs.filter((i) => !i.indexed), [BigInt(block * 2 + index)]),
  });
  const client = {
    getLogs: async () => Array.from({ length: 20 }, (_, i) => [log(10 + i, 0), log(10 + i, 1)]).flat(),
    getBlock: ({ blockHash }: { blockHash: Hex }) => g.around(() => ({
      number: BigInt(blockHash), hash: blockHash, parentHash: hash(BigInt(blockHash) - 1n), timestamp: BigInt(blockHash) * 2n,
    })),
  } as unknown as PublicClient;
  const events = await protocolLogReader(client, d).logs("", 10n, 29n);
  assert.equal(events.length, 40);
  assert.ok(events.every((e) => e.blockTimestamp === e.blockNumber * 2n));
  assert.deepEqual([g.calls, g.peak], [20, 8]);
});

/** A map that answers for one key and cannot be walked. */
class LookupOnly<V> extends Map<string, V> {
  override values(): never { throw new Error("every entry was walked"); }
  override entries(): never { throw new Error("every entry was walked"); }
  override [Symbol.iterator](): never { throw new Error("every entry was walked"); }
}
test("the contracts are read for the entries a range names, without a walk through all entries", async () => {
  const d = protocolManifest(), abi = protocolAbiFor(d);
  const A = address(61), B = address(62), C = address(63);
  const event = (contract: ProtocolEvent["contract"], name: string, args: ProtocolEvent["args"]): ProtocolEvent => ({
    contract, name, args, emitter: address(1), blockNumber: 100n, blockHash: hash(100), blockTimestamp: 1000n, txHash: hash(1), txIndex: 0, logIndex: 0,
  });
  const cases: [string, ProtocolEvent[], string[]][] = [
    ["a fill", [event("MARKETS", "QuoteFilled", { marketId: "1", digest: hash(7), maker: A, taker: B })],
      [`consumed ${hash(7)}`, "getMarket 1", `getPosition 1,${A}`, `getPosition 1,${B}`, `makerFree ${A}`]],
    ["a redemption", [event("MARKETS", "PositionRedeemed", { marketId: "2", account: C })], ["getMarket 2", `getPosition 2,${C}`]],
    ["a role", [event("REGISTRY", "RoleJoined", { account: B })], [`isRegistered ${B}`]],
    ["an anchor", [event("ANCHOR", "Anchored", { root: hash(8) })], [`anchoredAt ${hash(8)}`]],
    ["a proposal", [event("RESOLUTION", "Proposed", { id: "1" })], ["proposerOf 1"]],
    ["a vote", [event("RESOLUTION", "VoteCommitted", { disputeId: "5" })], ["getDispute 5"]],
    ["a timeout", [event("RESOLUTION", "TimeoutFinalized", { id: "2" })], ["getDispute 6", "proposerOf 2"]],
    ["a stake", [event("JURORS", "Staked", { juror: C })], [`pendingUnstake ${C}`, "totalStaked "]],
    ["nothing", [], []],
  ];
  for (const [name, events, expected] of cases) {
    const timeout = events.some((e) => e.name === "TimeoutFinalized");
    const entries: Record<string, [string, unknown][]> = {
      markets: ["1", "2", "3"].map((id) => [id, { marketId: id }]),
      positions: ["1", "2"].flatMap((id) => [A, B, C].map((who): [string, unknown] => [`${id}:${who}`, { marketId: id, account: who }])),
      makers: [A, B].map((who) => [who, { address: who }]),
      digests: [[hash(7), "CONSUMED"], [hash(9), "CONSUMED"]],
      accounts: [A, B, C].map((who) => [who, { address: who }]),
      anchors: [hash(8), hash(9)].map((root) => [root, { root }]),
      proposals: ["1", "2"].map((id) => [id, { marketId: id }]),
      disputes: [["5", { disputeId: "5", marketId: "1" }], ["6", { disputeId: "6", marketId: "2" }]],
      jurors: [A, C].map((who) => [who, { address: who }]),
    };
    const p = emptyProtocolProjection() as unknown as Record<string, Map<string, unknown>>;
    for (const [kind, list] of Object.entries(entries)) {
      // A timeout names a market and not its disputes, so those are searched.
      p[kind] = timeout && kind === "disputes" ? new Map() : new LookupOnly();
      for (const [key, value] of list) p[kind]!.set(key, value);
    }
    const calls: string[] = [];
    const client = {
      getBlock: async () => ({ number: 100n, hash: hash(100), parentHash: hash(99), timestamp: 1000n }),
      request: async ({ params }: any) => {
        const to = params[0].to;
        const slot = Object.entries({ ...d.generation, ...d.shared }).find(([, a]) => a === to)![0];
        const { functionName, args = [] } = decodeFunctionData({ abi: (abi as unknown as Record<string, Abi>)[slot]!, data: params[0].data });
        calls.push(`${functionName} ${args.map((a) => String(a).toLowerCase())}`);
        await turn();
        throw new Error("first call only");
      },
    } as unknown as PublicClient;
    const agreed = protocolLogReader(client, d).agrees(hash(100), p as never, events);
    if (expected.length) await assert.rejects(agreed, /first call only/, name);
    else assert.equal(await agreed, true);
    assert.deepEqual(calls.sort(), expected.sort(), name);
  }
});
test("without events, every entry is read", async () => {
  const d = protocolManifest(), seen = new Set<string>();
  const p = foldProtocolEvents([1, 2, 3].map((n) => ({
    contract: "MARKETS", emitter: address(1), ...makerDeposited(1n), args: { maker: address(60 + n), amount: "1" },
    blockNumber: 100n, blockHash: hash(100), blockTimestamp: 1000n, txHash: hash(n), txIndex: n, logIndex: n,
  })) as ProtocolEvent[], presets.alpha, UNIT_6);
  const client = {
    getBlock: async () => ({ number: 100n, hash: hash(100), parentHash: hash(99), timestamp: 1000n }),
    request: async ({ params }: any) => {
      const { functionName, args = [] } = decodeFunctionData({ abi: protocolAbiFor(d).markets, data: params[0].data }) as { functionName: string; args?: readonly unknown[] };
      if (functionName === "makerFree") seen.add(String(args[0]).toLowerCase());
      await turn();
      throw new Error("first call only");
    },
  } as unknown as PublicClient;
  await assert.rejects(protocolLogReader(client, d).agrees(hash(100), p));
  assert.deepEqual([...seen].sort(), [61, 62, 63].map((n) => address(n)));
});
