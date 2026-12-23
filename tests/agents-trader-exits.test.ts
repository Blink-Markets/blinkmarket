// The reference trader sells before the close and may enter again (next-generation spec O-57).
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyTypedData, type Hex } from "viem";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { createLogger } from "../examples/agents/src/lib/log.ts";
import { emptyState, type AgentState } from "../examples/agents/src/lib/state.ts";
import { createTrader, exitReason } from "../examples/agents/src/roles/trader.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { vaultManifest } from "./helpers/protocol-index.ts";
import { quoteTypes } from "../packages/schemas/src/index.ts";
import { UNIT_18 } from "./helpers/units.ts";

const LIMITS = { edgeBps: 500, gainBps: 2000 };
const exit = (cost: bigint, received: bigint, priceBps: number, worthBps: number) => exitReason({ cost, received, priceBps, worthBps }, LIMITS);

test("a gain of a fifth is taken only when less than five points of edge are left", () => {
  assert.equal(exit(1000n, 1200n, 6000, 6499), "GAIN");
  assert.equal(exit(1000n, 1199n, 6000, 6499), null, "a smaller gain");
  assert.equal(exit(1000n, 1200n, 6000, 6500), null, "five points are left");
  assert.equal(exit(1000n, 500n, 3000, 3499), null, "a loss is no gain");
});

test("a bid five points above the trader's own probability is taken, also at a loss", () => {
  assert.equal(exit(1000n, 500n, 3500, 3000), "OVERPRICED");
  assert.equal(exit(1000n, 500n, 3499, 3000), null);
});

const deployment = vaultManifest();
const markets = deployment.generation.markets as Hex;
const SPEC_HASH = ("0x" + "77".repeat(32)) as Hex;
const me = testAccounts.taker.address;

/** One market, one maker that answers every request at the prices given, and a chain that carries out what is sent. */
function world(options: { state?: AgentState; roles?: string[]; held?: bigint } = {}) {
  const chain = { now: 1000n, held: options.held ?? 0n, cost: ((options.held ?? 0n) * 3n * UNIT_18) / 10n, refundOnly: 0n, consumed: new Set<string>(), crash: false };
  const market = { state: "OPEN" as string, worthBps: 7000, askBps: 3000, bidBps: 0, room: true };
  const state = options.state ?? emptyState();
  const lines: Record<string, unknown>[] = [];
  const requests: { action: string; side: string; quantity: string }[] = [];
  const sent: { action: number; priceBps: number }[] = [];
  let modelRuns = 0;
  const ctx = {
    name: "trader",
    roles: options.roles ?? ["trader"],
    account: { address: me },
    deployment,
    state: { data: state, save: async () => undefined },
    log: createLogger("trader", [], (line) => void lines.push(JSON.parse(line))),
    model: { probabilityBps: async () => (modelRuns++, market.worthBps) },
    publicClient: {
      getBlock: async () => ({ number: 10n, timestamp: chain.now }),
      getBlockNumber: async () => 10n,
      getCode: async () => undefined,
      verifyTypedData: (args: unknown) => verifyTypedData(args as Parameters<typeof verifyTypedData>[0]),
      estimateContractGas: async () => 100_000n,
      waitForTransactionReceipt: async () => {
        if (chain.crash) throw new Error("PROCESS_DIED");
        return { status: "success", logs: [], transactionHash: "0x" + "12".repeat(32) };
      },
      getTransactionReceipt: async () => ({ status: "success", logs: [] }),
      readContract: async ({ functionName, args }: { functionName: string; args: string[] }) => {
        if (functionName === "hasRole") return true;
        if (functionName === "consumed") return chain.consumed.has(args[0]!);
        if (functionName === "getMarket") return { maxPairs: 100n, escrowMicros: market.room ? 0n : 100n * UNIT_18, state: 1 };
        if (functionName === "getPosition") return [chain.held, 0n];
        if (functionName === "positionClaims") return [chain.refundOnly, 0n];
        if (functionName === "positionCost") return chain.cost + chain.refundOnly;
        if (functionName === "hasInterest") return chain.held + chain.cost + chain.refundOnly > 0n;
        return 10n ** 30n;
      },
    },
    walletClient: {
      writeContract: async ({ functionName, args }: { functionName: string; args: [{ action: number; quantity: bigint; priceBps: number }] }) => {
        if (functionName === "fillQuote") {
          const [q] = args;
          sent.push({ action: q.action, priceBps: q.priceBps });
          const price = (q.quantity * BigInt(q.priceBps) * UNIT_18) / 10_000n;
          if (q.action === 1) {
            if (chain.cost > price) chain.refundOnly += chain.cost - price;
            chain.held -= q.quantity;
            chain.cost = 0n;
          } else {
            chain.held += q.quantity;
            chain.cost += price;
          }
        }
        return ("0x" + "ab".repeat(32)) as Hex;
      },
    },
    client: {
      listMarkets: async () => ({
        items: market.state === "OPEN" ? [{ market: { marketId: "1", closeAt: 5000, maxPairs: "100", mintedPairs: "0", specHash: SPEC_HASH }, spec: { ok: true, spec: {} } }] : [],
      }),
      getMarket: async () => ({ market: { marketId: "1", state: market.state, specHash: SPEC_HASH, closeAt: 5000, finalOutcome: null }, spec: { ok: true, spec: {} } }),
      createRfq: async (body: { side: string; quantity: string; action?: string }) => {
        requests.push({ action: body.action ?? "OPEN", side: body.side, quantity: body.quantity });
        return { rfqId: String(requests.length - 1) };
      },
      listQuotes: async (rfqId: string) => {
        const { action, side, quantity } = requests[Number(rfqId)]!;
        const priceBps = action === "SELL" ? market.bidBps : market.askBps;
        if (priceBps === 0) return { items: [] };
        const quote = {
          marketId: "1", specHash: SPEC_HASH, maker: testAccounts.maker.address.toLowerCase(), taker: me.toLowerCase(), side: side === "YES" ? "0" : "1",
          quantity, priceBps: String(priceBps), validAfter: String(chain.now), expiresAt: String(chain.now + 50n), nonce: rfqId, epoch: "0",
          action: action === "SELL" ? "1" : "0", minCost: "0",
        };
        const signature = await testAccounts.maker.signTypedData({
          domain: { name: "Blink RFQ", version: "0.3", chainId: 84532, verifyingContract: markets },
          types: quoteTypes,
          primaryType: "Quote",
          message: {
            marketId: 1n, specHash: SPEC_HASH, maker: testAccounts.maker.address, taker: me, side: Number(quote.side), quantity: BigInt(quantity), priceBps,
            validAfter: chain.now, expiresAt: chain.now + 50n, nonce: BigInt(rfqId), epoch: 0n, action: Number(quote.action), minCost: 0n,
          },
        });
        return { items: [{ quote, signature }] };
      },
    },
  } as unknown as AgentContext;
  const trader = createTrader({ quantity: "10", pollMs: 1, waitMs: { quotes: 20, receipt: 20, settle: 50, grace: 1 } });
  return {
    chain, market, state, requests, sent, ctx,
    modelRuns: () => modelRuns,
    events: (name: string) => lines.filter((l) => l["event"] === name),
    /** A tick `seconds` later: the trader asks for bids on a position once a minute. */
    async tick(seconds = 61) {
      chain.now += BigInt(seconds);
      await trader(ctx);
    },
  };
}

test("the trader buys, sells everything at a gain, and buys again when the edge is back", async () => {
  const w = world();
  await w.tick();
  assert.deepEqual(w.sent, [{ action: 0, priceBps: 3000 }]);
  // The price has moved to its probability: 0.30 became 0.66 and four points are left.
  w.market.bidBps = 6600;
  w.market.askBps = 7200;
  await w.tick();
  assert.deepEqual(w.sent.at(-1), { action: 1, priceBps: 6600 });
  assert.deepEqual(w.requests.at(-1), { action: "SELL", side: "YES", quantity: "10" });
  assert.equal(w.events("sold")[0]!["reason"], "GAIN");
  // No edge at 0.72, so it stays out; a new view brings the edge back.
  await w.tick();
  assert.equal(w.sent.length, 2);
  w.market.worthBps = 8000;
  await w.tick();
  assert.deepEqual(w.sent.at(-1), { action: 0, priceBps: 7200 });
  assert.equal(w.chain.held, 10n);
});

test("the trader keeps its position while a bid meets neither rule, and asks once a minute", async () => {
  const w = world();
  await w.tick();
  w.market.bidBps = 5000;
  await w.tick();
  assert.equal(w.requests.length, 2);
  assert.equal(w.events("kept").length, 1);
  await w.tick(5);
  assert.equal(w.requests.length, 2, "not again within the minute");
  await w.tick();
  assert.equal(w.requests.length, 3);
  assert.equal(w.sent.length, 1);
});

test("a trader that no longer believes in its side leaves at a loss, and its claim is still redeemed", async () => {
  const w = world();
  await w.tick();
  Object.assign(w.market, { worthBps: 1000, bidBps: 1500, askBps: 9900 });
  await w.tick();
  assert.equal(w.events("sold")[0]!["reason"], "OVERPRICED");
  assert.equal(w.chain.refundOnly, (15n * UNIT_18) / 10n);
  w.market.state = "FINAL";
  await w.tick();
  assert.equal(w.events("redeemed").length, 1, "the market stays on the list of those to redeem");
});

test("a sale that was sent before a crash is settled once, and never sent again", async () => {
  const w = world();
  await w.tick();
  w.market.bidBps = 6600;
  w.market.askBps = 7200;
  // The transaction lands, and the process dies before it learns so.
  const save = w.ctx.state.save;
  w.chain.crash = true;
  w.ctx.publicClient.getTransactionReceipt = (async () => { throw new Error("PROCESS_DIED"); }) as never;
  await assert.rejects(w.tick(), /TIMEOUT/);
  assert.equal(w.state.fills["1"]?.action, "SELL");
  assert.equal(w.sent.length, 2);
  void save;
  const again = world({ state: structuredClone(w.state) });
  Object.assign(again.market, { askBps: 7200 });
  await again.tick();
  assert.equal(again.events("sold").length, 1);
  assert.deepEqual(again.state.fills, {});
  assert.deepEqual(again.sent, [], "nothing is sold twice, and 0.72 is no entry");
});

test("a market that was full is traded once a merge has made room", async () => {
  const w = world();
  w.market.room = false;
  await w.tick();
  await w.tick();
  assert.equal(w.events("market_full").length, 1);
  assert.equal(w.requests.length, 0);
  w.market.room = true;
  await w.tick();
  assert.deepEqual(w.sent, [{ action: 0, priceBps: 3000 }]);
});

test("next to the forecaster the trader takes the forecast's probability and does not run the model again", async () => {
  const w = world({ roles: ["forecaster", "trader"] });
  await w.tick();
  assert.deepEqual([w.requests.length, w.modelRuns()], [0, 0], "no forecast yet");
  w.state.watch = { "1": { prior: { probabilityBps: 2000 } } } as never;
  w.market.askBps = 7000;
  await w.tick();
  assert.deepEqual(w.requests, [{ action: "OPEN", side: "NO", quantity: "10" }]);
  assert.equal(w.modelRuns(), 0);
});
