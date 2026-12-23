// The reference maker buys shares back (next-generation spec O-57). Prices are in basis points, amounts in base units.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { createLogger } from "../examples/agents/src/lib/log.ts";
import { emptyState } from "../examples/agents/src/lib/state.ts";
import { bidFor, maker } from "../examples/agents/src/roles/maker.ts";
import { BlinkApiError } from "../packages/client/src/index.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { vaultManifest } from "./helpers/protocol-index.ts";
import { UNIT_18 } from "./helpers/units.ts";

/** Ten shares, with the costs a share in basis points; the model's probability of the side sold decides the price. */
const bid = (input: { own: number; seller: number; worthBps: number; ownHeld?: bigint; sellerHeld?: bigint }) => {
  const { ownHeld = 10n, sellerHeld = 10n } = input;
  const cost = (held: bigint, bps: number) => (held * BigInt(bps) * UNIT_18) / 10_000n;
  return bidFor({
    quantity: "10",
    worthBps: input.worthBps,
    unit: UNIT_18,
    seller: { held: sellerHeld, cost: cost(sellerHeld, input.seller) },
    own: { held: ownHeld, cost: cost(ownHeld, input.own) },
  });
};
const units = (bps: number) => (10n * BigInt(bps) * UNIT_18) / 10_000n;

test("the maker bids its probability less three points when it loses nothing on INVALID", () => {
  // Bought at 0.30 from this maker and sold back near 0.70, and bought at 0.70 and sold back near 0.30.
  assert.deepEqual(bid({ own: 7000, seller: 3000, worthBps: 7300 }), { priceBps: 7000, minCost: units(3000) });
  assert.deepEqual(bid({ own: 3000, seller: 7000, worthBps: 3300 }), { priceBps: 3000, minCost: units(3000) });
});

test("a shortfall lowers the bid by five percent of it", () => {
  // The maker opened at 0.30 and 0.50, so its NO cost 0.60 a share: 0.10 a share is lost on INVALID.
  assert.deepEqual(bid({ own: 6000, seller: 3000, worthBps: 7300 }), { priceBps: 6950, minCost: units(3000) });
  // A part of a basis point counts against the seller: 5 percent of 0.0501 is 25.05 basis points.
  assert.deepEqual(bid({ own: 1000, seller: 3000, worthBps: 3801 }), { priceBps: 3475, minCost: units(3000) });
  // The price over the cost that moves is the smaller part here: 0.05 a share, a quarter of a point, rounded against the seller.
  assert.deepEqual(bid({ own: 1000, seller: 3000, worthBps: 3800 }), { priceBps: 3475, minCost: units(3000) });
});

test("above a shortfall of 0.20 there is no bid, and at 0.20 there is one", () => {
  assert.deepEqual(bid({ own: 5000, seller: 3000, worthBps: 7300 }), { priceBps: 6900, minCost: units(3000) });
  assert.equal(bid({ own: 4999, seller: 3000, worthBps: 7300 }), "SHORTFALL");
  // Skewed shares: minted at 0.01, offered at about 0.50.
  assert.equal(bid({ own: 5000, seller: 100, worthBps: 5300 }), "SHORTFALL");
});

test("the maker bids for no more shares than it holds of the other side, or than the seller has", () => {
  assert.equal(bid({ own: 7000, seller: 3000, worthBps: 7300, ownHeld: 9n }), "NOT_HELD");
  assert.equal(bid({ own: 7000, seller: 3000, worthBps: 7300, ownHeld: 0n }), "NOT_HELD");
  assert.equal(bid({ own: 7000, seller: 3000, worthBps: 7300, sellerHeld: 9n }), "SELLER_SHARES");
  // More than the quantity on both sides: only the part sold counts.
  assert.deepEqual(bid({ own: 7000, seller: 3000, worthBps: 7300, ownHeld: 40n, sellerHeld: 30n }), { priceBps: 7000, minCost: units(3000) });
});

test("a price below one basis point is no bid", () => {
  assert.equal(bid({ own: 7000, seller: 3000, worthBps: 300 }), "NO_PRICE");
  assert.deepEqual(bid({ own: 7000, seller: 3000, worthBps: 301 }), { priceBps: 1, minCost: units(1) });
});

/** A maker with 10 NO at 0.70 in market 1, a model that gives YES 0.73, and holders with 10 YES at 0.30. */
function makerWith(options: { taker?: string; free?: bigint; refuse?: string; down?: { posts: number }; holds?: "both" } = {}) {
  const deployment = vaultManifest();
  const me = testAccounts.maker.address;
  const lines: Record<string, unknown>[] = [];
  const posted: Record<string, string>[] = [];
  let now = 1000n;
  let rfqs: object[] = [];
  const state = emptyState();
  state.acted["maker.deposited"] = ["1"];
  const ctx = {
    name: "maker",
    account: { address: me },
    deployment,
    state: { data: state, save: async () => undefined },
    log: createLogger("maker", [], (line) => void lines.push(JSON.parse(line))),
    model: { probabilityBps: async () => 7300 },
    walletClient: { signTypedData: async () => "0x11" },
    publicClient: {
      getBlock: async () => ({ number: 10n, timestamp: now }),
      getBlockNumber: async () => 10n,
      getLogs: async () => [],
      readContract: async ({ functionName, args }: { functionName: string; args: string[] }) => {
        const mine = args[1] === me;
        if (functionName === "getPosition") return options.holds === "both" ? [10n, 10n] : mine ? [0n, 10n] : [10n, 0n];
        if (functionName === "positionClaims") return [UNIT_18, 5n];
        // The refund-only claim is part of what positionCost answers, and not of the cost.
        if (functionName === "positionCost") return (mine ? 7n : 3n) * UNIT_18 + UNIT_18;
        if (functionName === "makerFree") return options.free ?? 100n * UNIT_18;
        return 0n;
      },
    },
    client: {
      listRfqs: async () => ({ items: rfqs }),
      getMarket: async () => ({ market: { closeAt: 9000 }, spec: { ok: true, spec: {} } }),
      postQuote: async (_id: string, { quote }: { quote: Record<string, string> }) => {
        if (options.down && options.down.posts-- > 0) throw new BlinkApiError(503, { code: "INDEX_STALE" } as never);
        if (options.refuse) throw new BlinkApiError(400, { code: options.refuse } as never);
        posted.push(quote);
      },
    },
  } as unknown as AgentContext;
  const ask = (rfqId: string, patch: object = {}) => ({
    rfqId, marketId: "1", specHash: "0x" + "77".repeat(32), side: "YES", action: "SELL", quantity: "10", taker: options.taker ?? testAccounts.taker.address.toLowerCase(), expiresAt: 1030, ...patch,
  });
  return {
    posted,
    ask,
    skipped: () => lines.filter((l) => l["event"] === "quote_skipped").map((l) => [l["rfqId"], l["reason"]]),
    async tick(at: bigint, ...items: object[]) {
      now = at;
      rfqs = items;
      await maker(ctx);
    },
  };
}

test("the maker signs a bid with the cost it priced, and counts its shares once over its open bids", async () => {
  const m = makerWith();
  await m.tick(1000n, m.ask("a", { quantity: "6" }), m.ask("b", { quantity: "5" }), m.ask("c", { quantity: "4" }));
  assert.deepEqual(
    m.posted.map((q) => [q["action"], q["side"], q["quantity"], q["priceBps"], q["minCost"]]),
    [["1", "0", "6", "7000", String((18n * UNIT_18) / 10n)], ["1", "0", "4", "7000", String((12n * UNIT_18) / 10n)]],
  );
  assert.deepEqual(m.skipped(), [["b", "NOT_HELD"]]);
  // The bids have run out, and the shares are free again.
  await m.tick(1030n, m.ask("d"));
  assert.equal(m.posted.length, 3);
});

test("a request to buy next to it is answered as before", async () => {
  const m = makerWith();
  await m.tick(1000n, m.ask("sale"), m.ask("open", { action: "OPEN" }));
  assert.deepEqual(m.posted.map((q) => [q["action"], q["priceBps"], "minCost" in q]), [["1", "7000", true], [undefined, "7600", false]]);
});

test("the maker passes its own request, one it cannot pay for, and one the relay refuses, and goes on", async () => {
  const own = makerWith({ taker: testAccounts.maker.address.toLowerCase() });
  await own.tick(1000n, own.ask("a"));
  assert.deepEqual(own.skipped(), [["a", "OWN_REQUEST"]]);
  const poor = makerWith({ free: 7n * UNIT_18 - 1n });
  await poor.tick(1000n, poor.ask("a"));
  assert.deepEqual(poor.skipped(), [["a", "NO_BALANCE"]]);
  const refused = makerWith({ refuse: "INVALID_QUOTE_TERMS" });
  await refused.tick(1000n, refused.ask("a", { quantity: "4" }), refused.ask("b", { quantity: "4" }));
  assert.deepEqual(refused.skipped(), [["a", "INVALID_QUOTE_TERMS"], ["b", "INVALID_QUOTE_TERMS"]]);
});

test("shares that an open quote to open would use up are not promised in a bid, in either order", async () => {
  // The maker holds 10 NO. Selling 10 NO gives it 10 YES, which merge with them.
  const first = makerWith();
  await first.tick(1000n, first.ask("open", { action: "OPEN", side: "NO" }), first.ask("sale"));
  assert.deepEqual(first.skipped(), [["sale", "NOT_HELD"]]);
  const second = makerWith();
  await second.tick(1000n, second.ask("sale"), second.ask("open", { action: "OPEN", side: "NO" }));
  assert.deepEqual(second.skipped(), [["open", "SHARES_PROMISED"]]);
  // Half of them each way fits, and so does an opening quote on the side that adds to them.
  const both = makerWith();
  await both.tick(1000n, both.ask("sale", { quantity: "5" }), both.ask("no", { action: "OPEN", side: "NO", quantity: "5" }), both.ask("yes", { action: "OPEN" }));
  assert.deepEqual([both.posted.length, both.skipped()], [3, []]);
});

test("the count of open bids is kept by market and by side", async () => {
  const m = makerWith();
  await m.tick(1000n, m.ask("a"), m.ask("b", { marketId: "2" }));
  assert.equal(m.posted.length, 2, "a bid in another market uses other shares");
  // YES is what the maker does not hold: the request to sell NO fails on that, and an open bid for YES is not what stops it.
  const flipped = makerWith({ holds: "both" });
  await flipped.tick(1000n, flipped.ask("yes"), flipped.ask("no", { side: "NO" }));
  assert.equal(flipped.posted.length, 2);
});

test("a bid whose post failed is sent again on the next tick", async () => {
  const m = makerWith({ down: { posts: 1 } });
  await assert.rejects(m.tick(1000n, m.ask("a", { quantity: "5" })), BlinkApiError);
  await m.tick(1002n, m.ask("a", { quantity: "5" }));
  assert.equal(m.posted.length, 1);
  await m.tick(1004n, m.ask("b", { quantity: "5" }), m.ask("c", { quantity: "1" }));
  assert.equal(m.posted.length, 2, "it is counted once");
  assert.deepEqual(m.skipped(), [["c", "NOT_HELD"]]);
});

test("a retry of a bid for every share the maker holds does not count against itself", async () => {
  const m = makerWith({ down: { posts: 1 } });
  await assert.rejects(m.tick(1000n, m.ask("a")), BlinkApiError);
  await m.tick(1002n, m.ask("a"));
  assert.deepEqual([m.posted.length, m.skipped()], [1, []]);
});
