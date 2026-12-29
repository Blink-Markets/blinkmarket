// The reference trader sells before the close and may enter again (next-generation spec O-57).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyTypedData, type Hex } from "viem";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { createLogger } from "../examples/agents/src/lib/log.ts";
import { emptyState, type AgentState } from "../examples/agents/src/lib/state.ts";
import { createTrader, exitReason } from "../examples/agents/src/roles/trader.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { vaultManifest } from "./helpers/protocol-index.ts";
import { BlinkApiError, collateralOf, quoteTypedData } from "../packages/client/src/index.ts";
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

const SPEC_HASH = ("0x" + "77".repeat(32)) as Hex;
const me = testAccounts.taker.address;

/** One market, one maker that answers every request at the prices given, and a chain that carries out what is sent. */
function world(options: { state?: AgentState; roles?: string[]; old?: boolean; limits?: { tradeEdgeBps: number; tradeGainBps: number } } = {}) {
  const old = options.old ?? false;
  const deployment = old ? (JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8")) as ReturnType<typeof vaultManifest>) : vaultManifest();
  const unit = collateralOf(deployment).unit;
  const markets = deployment.generation.markets as Hex;
  const chain = { now: 1000n, held: 0n, side: 0, cost: 0n, refundOnly: 0n, consumed: new Set<string>(), crash: false };
  const market = { state: "OPEN" as string, worthBps: 7000, askBps: 3000, bidBps: 0, room: true, refuse: "", closeAt: 5000, revert: false, relayLimit: false };
  const postedAt: bigint[] = [];
  const state = options.state ?? emptyState();
  const lines: Record<string, unknown>[] = [];
  const requests: { action: string; side: string; quantity: string }[] = [];
  const sent: { action: number; priceBps: number }[] = [];
  const asked: string[] = [];
  let modelRuns = 0;
  const ctx = {
    name: "trader",
    roles: options.roles ?? ["trader"],
    account: { address: me },
    deployment,
    ...options.limits,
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
        return { status: market.revert ? "reverted" : "success", logs: [], transactionHash: "0x" + "12".repeat(32) };
      },
      getTransactionReceipt: async () => ({ status: "success", logs: [] }),
      readContract: async ({ functionName, args }: { functionName: string; args: string[] }) => {
        if (functionName === "hasRole") return true;
        if (functionName === "consumed") return chain.consumed.has(args[0]!);
        if (functionName === "getMarket") return { maxPairs: 100n, escrowMicros: market.room ? 0n : 100n * unit, state: 1 };
        if (functionName === "getPosition") return chain.side === 0 ? [chain.held, 0n] : [0n, chain.held];
        if (functionName === "positionClaims") return [chain.refundOnly, 0n];
        if (functionName === "positionCost") return chain.cost + chain.refundOnly;
        if (functionName === "hasInterest") return chain.held + chain.cost + chain.refundOnly > 0n;
        return 10n ** 30n;
      },
    },
    walletClient: {
      writeContract: async ({ functionName, args }: { functionName: string; args: [{ action?: number; side: number; quantity: bigint; priceBps: number }] }) => {
        if (functionName === "fillQuote") {
          const [q] = args;
          if (market.revert) {
            sent.push({ action: q.action ?? 0, priceBps: q.priceBps });
            return ("0x" + "ab".repeat(32)) as Hex;
          }
          sent.push({ action: q.action ?? 0, priceBps: q.priceBps });
          const price = (q.quantity * BigInt(q.priceBps) * unit) / 10_000n;
          if (q.action === 1) {
            if (chain.cost > price) chain.refundOnly += chain.cost - price;
            chain.held -= q.quantity;
            chain.cost = 0n;
          } else {
            chain.held += q.quantity;
            chain.side = q.side;
            chain.cost += price;
          }
        }
        return ("0x" + "ab".repeat(32)) as Hex;
      },
    },
    client: {
      listMarkets: async () => ({
        items: market.state === "OPEN" ? [{ market: { marketId: "1", closeAt: market.closeAt, maxPairs: "100", mintedPairs: "0", specHash: SPEC_HASH }, spec: { ok: true, spec: {} } }] : [],
      }),
      getMarket: async ({ marketId }: { marketId: string }) => ({ market: { marketId, state: market.state, specHash: SPEC_HASH, closeAt: market.closeAt, finalOutcome: null }, spec: { ok: true, spec: {} } }),
      createRfq: async (body: { marketId: string; side: string; quantity: string; action?: string }) => {
        if (market.relayLimit) {
          // The relay: five open requests an account, of 30 seconds each.
          if (postedAt.filter((at) => at > chain.now - 30n).length >= 5) throw new BlinkApiError(409, { code: "RFQ_LIMIT_REACHED", details: { maxOpen: 5 } } as never);
          postedAt.push(chain.now);
        }
        if (market.refuse) throw new BlinkApiError(400, { code: "INVALID_RFQ", details: { reason: market.refuse } } as never);
        requests.push({ action: body.action ?? "OPEN", side: body.side, quantity: body.quantity });
        asked.push(`${body.action ?? "OPEN"}:${body.marketId}`);
        return { rfqId: String(requests.length - 1) };
      },
      listQuotes: async (rfqId: string) => {
        const { action, side, quantity } = requests[Number(rfqId)]!;
        const priceBps = action === "SELL" ? market.bidBps : market.askBps;
        if (priceBps === 0) return { items: [] };
        const quote = {
          marketId: "1", specHash: SPEC_HASH, maker: testAccounts.maker.address.toLowerCase(), taker: me.toLowerCase(), side: side === "YES" ? "0" : "1",
          quantity, priceBps: String(priceBps), validAfter: String(chain.now), expiresAt: String(chain.now + 50n), nonce: rfqId, epoch: "0",
          ...(old ? {} : { action: action === "SELL" ? "1" : "0", minCost: "0" }),
        };
        const signature = await testAccounts.maker.signTypedData(quoteTypedData(quote as never, deployment));
        return { items: [{ quote, signature }] };
      },
    },
  } as unknown as AgentContext;
  const trader = createTrader({ quantity: "10", pollMs: 1, waitMs: { quotes: 20, receipt: 20, settle: 50, grace: 1 } });
  return {
    chain, market, state, requests, asked, sent, ctx,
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
  // No edge at 0.72, so it stays out and asks once a minute. The price falls back while its own view stays the same.
  await w.tick();
  const asked = w.requests.length;
  assert.equal(w.sent.length, 2);
  w.market.askBps = 6500;
  await w.tick(5);
  assert.equal(w.requests.length, asked, "not again within the minute");
  await w.tick();
  assert.deepEqual(w.sent.at(-1), { action: 0, priceBps: 6500 });
  assert.equal(w.chain.held, 10n);
  // And it can leave again.
  w.market.bidBps = 7900;
  await w.tick();
  assert.deepEqual(w.sent.at(-1), { action: 1, priceBps: 7900 });
  assert.equal(w.events("sold").length, 2);
});

test("a NO position is sold by the same rules", async () => {
  const w = world();
  Object.assign(w.market, { worthBps: 3000 });
  await w.tick();
  assert.equal(w.chain.side, 1);
  w.market.bidBps = 6600;
  await w.tick();
  assert.deepEqual(w.requests.at(-1), { action: "SELL", side: "NO", quantity: "10" });
  assert.equal(w.events("sold")[0]!["reason"], "GAIN");
});

test("an operator's limits decide both the entry and the exit", async () => {
  const w = world({ limits: { tradeEdgeBps: 100, tradeGainBps: 5000 } });
  w.market.askBps = 6900;
  await w.tick();
  assert.deepEqual(w.sent, [{ action: 0, priceBps: 6900 }], "one point is enough");
  w.market.bidBps = 7100;
  await w.tick();
  assert.equal(w.events("sold")[0]!["reason"], "OVERPRICED");
  const patient = world({ limits: { tradeEdgeBps: 500, tradeGainBps: 13_000 } });
  await patient.tick();
  patient.market.bidBps = 6600;
  await patient.tick();
  assert.equal(patient.sent.length, 1, "a gain of 118 percent is less than it wants");
});

test("a request refused before the purchase is indexed is asked again on the next tick", async () => {
  const w = world();
  await w.tick();
  w.market.bidBps = 6600;
  w.market.refuse = "NOT_ENOUGH_SHARES";
  await w.tick();
  assert.equal(w.requests.length, 1);
  w.market.refuse = "";
  await w.tick(1);
  assert.equal(w.events("sold").length, 1);
});

test("on p2-alpha-1 the trader never asks to sell, gives a market up for good, and always asks its own model", async () => {
  const w = world({ old: true, roles: ["forecaster", "trader"] });
  await w.tick();
  assert.equal(w.sent.length, 1);
  w.market.bidBps = 6900;
  await w.tick();
  assert.deepEqual(w.requests.map((r) => r.action), ["OPEN"]);
  const dear = world({ old: true });
  dear.market.askBps = 6900;
  await dear.tick();
  assert.deepEqual([dear.requests.length, dear.state.acted["trader.passed"]], [1, ["1"]]);
  dear.market.askBps = 3000;
  await dear.tick();
  assert.equal(dear.requests.length, 1);
  const full = world({ old: true });
  full.market.room = false;
  await full.tick();
  full.market.room = true;
  await full.tick();
  assert.equal(full.requests.length, 0);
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
  w.state.watch = { "1": { prior: { probabilityBps: 2000, answeredAt: Math.floor(Date.now() / 1000) } } } as never;
  w.market.askBps = 7000;
  await w.tick();
  assert.deepEqual(w.requests, [{ action: "OPEN", side: "NO", quantity: "10" }]);
  assert.equal(w.modelRuns(), 0);
});

test("a trader with many positions still enters markets, and offers every position in turn", async () => {
  const w = world();
  const held = Array.from({ length: 20 }, (_, i) => String(i + 100));
  w.state.acted["trader.filled"] = [...held];
  Object.assign(w.chain, { held: 10n, cost: 3n * UNIT_18 });
  // Every bid is kept, and market 1 has no edge.
  Object.assign(w.market, { relayLimit: true, bidBps: 5000, askBps: 6900 });
  for (let at = 0; at < 900; at += 5) await w.tick(5);
  const count = (what: string) => w.asked.filter((a) => a === what).length;
  assert.ok(count("OPEN:1") >= 12, `asked for a price ${count("OPEN:1")} times in 15 minutes`);
  for (const id of held) assert.ok(count(`SELL:${id}`) >= 3, `position ${id} was offered ${count(`SELL:${id}`)} times`);
});

test("a relay that refuses another request to sell does not keep the trader from its other work", async () => {
  const w = world();
  w.state.acted["trader.filled"] = ["100"];
  Object.assign(w.chain, { held: 10n, cost: 3n * UNIT_18 });
  const { createRfq } = w.ctx.client;
  w.ctx.client.createRfq = (async (body: { action?: string }) => {
    if (body.action === "SELL") throw new BlinkApiError(409, { code: "RFQ_LIMIT_REACHED", details: {} } as never);
    return createRfq(body as never);
  }) as never;
  await w.tick();
  assert.deepEqual(w.asked, ["OPEN:1"]);
});

test("a sale that reverted leaves the position, and it is offered again", async () => {
  const w = world();
  await w.tick();
  Object.assign(w.market, { bidBps: 6600, revert: true });
  await w.tick();
  assert.equal(w.events("sale_missed").length, 1);
  w.market.revert = false;
  await w.tick();
  assert.equal(w.events("sold").length, 1);
});

test("the gain is what is left after the fee", async () => {
  const w = world();
  // Bought for 3.00, sold for 3.60: a fifth, less the fixed fee.
  await w.tick();
  Object.assign(w.market, { bidBps: 3600, worthBps: 4000 });
  await w.tick();
  assert.deepEqual([w.events("sold").length, w.events("kept").length], [0, 1]);
  w.market.bidBps = 3700;
  await w.tick();
  assert.equal(w.events("sold").length, 1);
});

test("the trader takes the best bid that is there after the grace period, not the first one", async () => {
  const w = world();
  await w.tick();
  w.market.bidBps = 6600;
  const { listQuotes } = w.ctx.client;
  let reads = 0;
  w.ctx.client.listQuotes = (async (rfqId: string) => {
    const page = await listQuotes(rfqId);
    if (++reads === 1) w.market.bidBps = 6800;
    return page;
  }) as never;
  await w.tick();
  assert.deepEqual(w.sent.at(-1), { action: 1, priceBps: 6800 });
});

test("the trader asks for no bid once a market is closed", async () => {
  for (const closed of [{ state: "CLOSED" }, { closeAt: 1100 }]) {
    const w = world();
    await w.tick();
    Object.assign(w.market, { bidBps: 6600, ...closed });
    await w.tick();
    assert.equal(w.requests.length, 1, JSON.stringify(closed));
  }
});

test("a sale the agent did not record is found on the chain, and the market can be entered again", async () => {
  const w = world();
  await w.tick();
  Object.assign(w.chain, { held: 0n, cost: 0n });
  await w.tick();
  assert.equal(w.sent.length, 1, "one empty answer can be a node that lags");
  await w.tick();
  await w.tick();
  assert.deepEqual(w.sent.map((s) => s.action), [0, 0]);
});

test("a forecast trades while it is fresh, and the newest one counts, submitted or not", async () => {
  const now = Math.floor(Date.now() / 1000);
  const DAY = 86_400;
  const note = (checkedAt: number) => JSON.stringify({ checkedAt });
  const side = async (record: object) => {
    const w = world({ roles: ["forecaster", "trader"] });
    w.state.watch = { "1": record } as never;
    await w.tick();
    return w.requests[0]?.side;
  };
  const prior = (age: number) => ({ probabilityBps: 8000, answeredAt: now - age });
  assert.equal(await side({ prior: prior(DAY) }), "YES");
  assert.equal(await side({ prior: prior(3 * DAY) }), undefined, "too old");
  assert.equal(await side({ prior: prior(DAY), intent: { probabilityBps: 2000, noteBytes: note(now - 60) } }), "NO");
  assert.equal(await side({ prior: prior(DAY), kept: { w: { probabilityBps: 2000, noteBytes: note(now - 60) } } }), "NO");
  assert.equal(await side({ prior: prior(60), intent: { probabilityBps: 2000, noteBytes: note(now - DAY) } }), "YES", "an older one waits to be sent");
  assert.equal(await side({ intent: { probabilityBps: 2000, noteBytes: note(now - 3 * DAY) } }), undefined);
});

test("two empty answers with the shares seen in between do not end a position", async () => {
  const w = world();
  await w.tick();
  const { held, cost } = w.chain;
  for (let i = 0; i < 2; i++) {
    Object.assign(w.chain, { held: 0n, cost: 0n });
    await w.tick();
    Object.assign(w.chain, { held, cost });
    await w.tick();
  }
  assert.equal(w.events("position_gone").length, 0);
});

test("a saved note that cannot be read is passed over, and the trader goes on", async () => {
  for (const noteBytes of ["", "null", "{}", '{"checkedAt":"soon"}']) {
    const w = world({ roles: ["forecaster", "trader"] });
    w.state.watch = { "1": { prior: { probabilityBps: 8000, answeredAt: Math.floor(Date.now() / 1000) }, intent: { probabilityBps: 2000, noteBytes } } } as never;
    await w.tick();
    assert.equal(w.requests[0]?.side, "YES", noteBytes);
  }
});

test("a request limit that the trader's own sales used up ends the tick without an error", async () => {
  const w = world();
  const { createRfq } = w.ctx.client;
  w.ctx.client.createRfq = (async (body: { action?: string }) => {
    if (body.action === "SELL") return createRfq(body as never);
    throw new BlinkApiError(409, { code: "RFQ_LIMIT_REACHED", details: {} } as never);
  }) as never;
  await assert.rejects(w.tick(), BlinkApiError, "nothing was offered: the limit is not of its own making");
  w.state.acted["trader.filled"] = ["100"];
  Object.assign(w.chain, { held: 10n, cost: 3n * UNIT_18 });
  // The market that met the limit is left alone for one tick.
  await w.tick();
  Object.assign(w.market, { bidBps: 0 });
  await w.tick(15);
  assert.deepEqual(w.asked, ["SELL:100"]);
  assert.equal(w.events("market_backoff").length, 2, "the second time it met the limit without an error");
  assert.equal(w.sent.length, 0);
});
