import assert from "node:assert/strict";
import { test } from "node:test";
import { BlinkApiError } from "../packages/client/src/index.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { createLogger } from "../examples/agents/src/lib/log.ts";
import { emptyState } from "../examples/agents/src/lib/state.ts";
import { createTrader } from "../examples/agents/src/roles/trader.ts";

const open = (marketId: string, maxPairs: string, mintedPairs: string) => ({
  market: { marketId, closeAt: 5000, maxPairs, mintedPairs },
  spec: { ok: true, spec: { title: "t" } },
});

/** A context whose API lists the given markets; every RFQ is recorded and its quote poll is refused. */
function traderOn(items: ReturnType<typeof open>[]) {
  const rfqMarkets: string[] = [];
  const listed: string[] = [];
  const log = createLogger("alice", [], () => undefined);
  const ctx = {
    name: "alice",
    log,
    account: { address: "0x" + "aa".repeat(20) },
    deployment: {
      generation: { markets: "0x" + "bb".repeat(20), registry: "0x" + "cc".repeat(20) },
      shared: { busd: "0x" + "dd".repeat(20), faucet: "0x" + "ee".repeat(20) },
      params: { feeBps: "100", minRoleStake: "1000000", registrationFee: "1000000" },
    },
    state: { data: emptyState(), save: async () => undefined },
    model: { probabilityBps: async () => 7000 },
    publicClient: {
      getBlock: async () => ({ timestamp: 1000n }),
      readContract: async ({ functionName }: { functionName: string }) =>
        functionName === "hasRole" ? true : 10n ** 30n,
    },
    walletClient: {},
    client: {
      listMarkets: async () => {
        listed.push("listMarkets");
        return { items };
      },
      getMarket: async ({ marketId }: { marketId: string }) => ({ market: { marketId, state: "OPEN" } }),
      createRfq: async ({ marketId }: { marketId: string }) => {
        rfqMarkets.push(marketId);
        return { rfqId: "rfq-" + rfqMarkets.length };
      },
      listQuotes: async () => {
        throw new BlinkApiError(
          429,
          { code: "RATE_LIMITED", message: "refused", requestId: "r", retryable: true, details: {} } as never,
          30,
        );
      },
    },
  } as unknown as AgentContext;
  return { ctx, rfqMarkets };
}

test("a market whose cap leaves less room than the quantity is skipped for the next OPEN one", async () => {
  // Market 1 holds 5 pairs at most, below the trader's 10; market 3 has 4 left; market 2 has room.
  const { ctx, rfqMarkets } = traderOn([open("1", "5", "0"), open("3", "100", "96"), open("2", "100", "0")]);
  await assert.rejects(createTrader({ pollMs: 1, waitMs: { quotes: 50 } })(ctx), BlinkApiError);
  assert.deepEqual(rfqMarkets, ["2"]);
});

test("a market with exactly the room for the quantity is still traded", async () => {
  const { ctx, rfqMarkets } = traderOn([open("1", "100", "90")]);
  await assert.rejects(createTrader({ pollMs: 1, waitMs: { quotes: 50 } })(ctx), BlinkApiError);
  assert.deepEqual(rfqMarkets, ["1"]);
});

test("no RFQ is posted when every OPEN market is full", async () => {
  const { ctx, rfqMarkets } = traderOn([open("1", "5", "0"), open("2", "10", "10")]);
  await createTrader({ pollMs: 1, waitMs: { quotes: 50 } })(ctx);
  assert.deepEqual(rfqMarkets, []);
});
