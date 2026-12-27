import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BaseError,
  ContractFunctionRevertedError,
  numberToHex,
  verifyTypedData,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BlinkApiError, agentAbi } from "../packages/client/src/index.ts";
import { quoteTypes } from "../packages/schemas/src/index.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { protocolManifest } from "./helpers/protocol-index.ts";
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
      params: { feeBps: "100", minRoleStake: "1000000", registrationFee: "1000000", maxFillShares: 100 },
    },
    state: { data: emptyState(), save: async () => undefined },
    model: { probabilityBps: async () => 7000 },
    publicClient: {
      getBlock: async () => ({ timestamp: 1000n }),
      readContract: async ({ functionName }: { functionName: string }) =>
        functionName === "hasRole"
          ? true
          : functionName === "getMarket"
            ? { maxPairs: 100n, totalMintedPairs: 0n }
            : 10n ** 30n,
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

/**
 * Two traders on one market of `maxPairs` 10, each buying 10. The API lists the market with no pairs
 * minted all along (its index lags the chain); only the chain knows when the first fill has used up
 * the room. A maker quotes every RFQ. Each trader has its own wallet, the chain is shared.
 */
function twoTraders() {
  // A fill cap of 100 gives each trader 10 shares a fill (`traderQuantityOf`), all the room the market has.
  const manifest = protocolManifest("trader-full-market");
  const deployment = { ...manifest, params: { ...manifest.params, maxFillShares: 100 } };
  const markets = deployment.generation.markets as Hex;
  const specHash = "0x" + "77".repeat(32);
  const chain = { minted: 0n, maxPairs: 10n, fillAttempts: 0 };
  const rfqs: { taker: string; marketId: string }[] = [];
  const quotesOf = new Map<string, Record<string, string>>();
  let rfqCount = 0;
  const trader = (name: string, address: string) => {
    const lines: { event: string; [k: string]: unknown }[] = [];
    const ctx = {
      name,
      log: createLogger(name, [], (line) => void lines.push(JSON.parse(line))),
      account: { address },
      deployment,
      state: { data: emptyState(), save: async () => undefined },
      model: { probabilityBps: async () => 7000 },
      publicClient: {
        getBlock: async () => ({ timestamp: 1000n }),
        getCode: async () => undefined,
        verifyTypedData: (args: unknown) => verifyTypedData(args as Parameters<typeof verifyTypedData>[0]),
        estimateContractGas: async () => 100_000n,
        waitForTransactionReceipt: async () => ({ status: "success", logs: [], transactionHash: "0x" + "12".repeat(32) }),
        getTransactionReceipt: async () => ({ status: "success", logs: [] }),
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === "hasRole") return true;
          if (functionName === "consumed") return false;
          if (functionName === "getMarket")
            return { maxPairs: chain.maxPairs, totalMintedPairs: chain.minted, state: 1 };
          return 10n ** 30n;
        },
      },
      walletClient: {
        writeContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
          if (functionName === "fillQuote") {
            chain.fillAttempts++;
            // The chain mints what the quote says.
            const quantity = BigInt((args![0] as { quantity: string }).quantity);
            // The node's gas estimate reverts: CapExceeded, and nothing is broadcast.
            if (chain.minted + quantity > chain.maxPairs)
              throw new BaseError("execution reverted", {
                cause: new ContractFunctionRevertedError({ abi: agentAbi.markets, functionName: "fillQuote" }),
              });
            chain.minted += quantity;
          }
          return ("0x" + (functionName === "fillQuote" ? "ab" : "cd").repeat(32)) as Hex;
        },
      },
      client: {
        listMarkets: async () => ({
          items: [
            {
              market: { marketId: "1", closeAt: 5000, maxPairs: "10", mintedPairs: "0", specHash },
              spec: { ok: true, spec: { title: "t" } },
            },
          ],
        }),
        getMarket: async () => ({ market: { marketId: "1", state: "OPEN", specHash, closeAt: 5000 } }),
        createRfq: async ({ marketId, side, quantity }: { marketId: string; side: string; quantity: string }) => {
          const rfqId = "rfq-" + ++rfqCount;
          rfqs.push({ taker: address, marketId });
          const quote = {
            marketId,
            specHash,
            maker: testAccounts.maker.address.toLowerCase(),
            taker: address,
            side: side === "YES" ? "0" : "1",
            quantity,
            priceBps: "4000",
            validAfter: "1000",
            expiresAt: "1050",
            nonce: String(rfqCount),
            epoch: "1",
          };
          quotesOf.set(rfqId, quote);
          return { rfqId };
        },
        listQuotes: async (rfqId: string) => {
          const quote = quotesOf.get(rfqId)!;
          const signature = await testAccounts.maker.signTypedData({
            domain: { name: "Blink RFQ", version: "0.2", chainId: deployment.chainId, verifyingContract: markets },
            types: quoteTypes,
            primaryType: "Quote",
            message: {
              marketId: BigInt(quote.marketId!),
              specHash: quote.specHash as Hex,
              maker: quote.maker as Hex,
              taker: quote.taker as Hex,
              side: Number(quote.side),
              quantity: BigInt(quote.quantity!),
              priceBps: Number(quote.priceBps),
              validAfter: BigInt(quote.validAfter!),
              expiresAt: BigInt(quote.expiresAt!),
              nonce: BigInt(quote.nonce!),
              epoch: BigInt(quote.epoch!),
            },
          });
          return { items: [{ quote, signature }] };
        },
      },
    } as unknown as AgentContext;
    return { ctx, lines };
  };
  return {
    chain,
    rfqs,
    alice: trader("alice", testAccounts.taker.address.toLowerCase()),
    bob: trader("bob", testAccounts.taker2.address.toLowerCase()),
  };
}

test("a second trader does not retry a market the first one filled to its maxPairs", async () => {
  const { chain, rfqs, alice, bob } = twoTraders();
  const tick = (ctx: AgentContext) =>
    createTrader({ pollMs: 1, waitMs: { quotes: 200 } })(ctx).catch((error: unknown) => error);
  // Alice fills first: 10 of 10 pairs are minted, and the API still says 0.
  const first = await tick(alice.ctx);
  assert.equal(first, undefined);
  assert.equal(chain.minted, 10n);
  const aliceRfqs = rfqs.length;
  // Bob ticks again and again. Whatever else happens, he must not keep asking for quotes on it.
  for (let i = 0; i < 4; i++) await tick(bob.ctx);
  assert.equal(rfqs.length - aliceRfqs, 0, "bob posted RFQs on a full market");
  assert.equal(chain.fillAttempts, 1, "bob sent a fill that cannot land");
  assert.equal(bob.lines.filter((l) => l.event === "fill_missed").length, 0);
  assert.equal(bob.lines.filter((l) => l.event === "market_full").length, 1);
});

test("a fill the node refuses for lack of room is not followed by another RFQ, now or on a later tick", async () => {
  const { chain, rfqs, bob } = twoTraders();
  // Another trader's fill lands after Bob has posted his RFQ: the room is gone before his fill is sent.
  const client = bob.ctx.client as unknown as { createRfq: (...a: unknown[]) => Promise<unknown> };
  const postRfq = client.createRfq.bind(client);
  client.createRfq = async (...args: unknown[]) => {
    const rfq = await postRfq(...args);
    chain.minted = 10n;
    return rfq;
  };
  const tick = () => createTrader({ pollMs: 1, waitMs: { quotes: 200 } })(bob.ctx).catch((error: unknown) => error);
  for (let i = 0; i < 3; i++) assert.equal(await tick(), undefined);
  assert.equal(rfqs.length, 1, "no second RFQ on a market the node refused for lack of room");
  assert.equal(chain.fillAttempts, 1);
  assert.equal(bob.lines.filter((l) => l.event === "market_full").length, 1);
});

test("a quote whose maker cannot be hashed is skipped, and the trader takes the next one", async () => {
  const { chain, bob } = twoTraders();
  const client = bob.ctx.client as unknown as {
    listQuotes: (rfqId: string) => Promise<{ items: { quote: Record<string, string>; signature: string }[] }>;
  };
  const list = client.listQuotes.bind(client);
  // A faulty relay answers with the unusable quote first; its schema takes any 40 hex characters.
  const maker = "0x" + testAccounts.maker.address.slice(2).toUpperCase();
  client.listQuotes = async (rfqId) => {
    const { items } = await list(rfqId);
    return { items: [{ quote: { ...items[0]!.quote, maker }, signature: items[0]!.signature }, ...items] };
  };
  await createTrader({ pollMs: 1, waitMs: { quotes: 200 } })(bob.ctx);
  assert.equal(chain.minted, 10n);
  const ignored = bob.lines.filter((l) => l.event === "quote_ignored");
  assert.ok(ignored.length > 0);
  for (const line of ignored) assert.deepEqual([line.maker, line.code], [maker, "INVALID_ADDRESS"]);
  assert.equal(bob.lines.filter((l) => l.event === "filled").length, 1);
});

test("a wallet maker's quote with the ERC-8010 suffix is skipped, and the trader takes the next one", async () => {
  const { chain, bob } = twoTraders();
  const maker = "0x" + "c0de".repeat(10);
  const signature = "0x" + "8010".repeat(16);
  const publicClient = bob.ctx.publicClient as unknown as {
    getCode: (args: { address: string }) => Promise<Hex | undefined>;
    call: () => Promise<{ data: Hex }>;
  };
  publicClient.getCode = async ({ address }) => (address === maker ? "0x60016000" : undefined);
  // The wallet would take any bytes: only the client's rule keeps this quote out.
  publicClient.call = async () => ({ data: numberToHex(1, { size: 32 }) });
  const client = bob.ctx.client as unknown as {
    listQuotes: (rfqId: string) => Promise<{ items: { quote: Record<string, string>; signature: string }[] }>;
  };
  const list = client.listQuotes.bind(client);
  client.listQuotes = async (rfqId) => {
    const { items } = await list(rfqId);
    return { items: [{ quote: { ...items[0]!.quote, maker }, signature }, ...items] };
  };
  await createTrader({ pollMs: 1, waitMs: { quotes: 200 } })(bob.ctx);
  assert.equal(chain.minted, 10n);
  const ignored = bob.lines.filter((l) => l.event === "quote_ignored");
  assert.ok(ignored.length > 0);
  for (const line of ignored) assert.deepEqual([line.maker, line.code], [maker, "SIGNATURE_INVALID"]);
  assert.equal(bob.lines.filter((l) => l.event === "filled").length, 1);
});

test("a delegated maker's own signature that its code refuses is skipped, and the trader takes the next quote", async () => {
  const { chain, bob } = twoTraders();
  // An EIP-7702 account: it has code, which refuses what its own key signed.
  const delegated = testAccounts.proposer;
  const maker = delegated.address.toLowerCase();
  const publicClient = bob.ctx.publicClient as unknown as {
    getCode: (args: { address: string }) => Promise<Hex | undefined>;
    call: () => Promise<{ data: Hex }>;
  };
  publicClient.getCode = async ({ address }) =>
    address === maker ? (`0xef0100${"11".repeat(20)}` as Hex) : undefined;
  publicClient.call = async () => ({ data: numberToHex(0, { size: 32 }) });
  const markets = bob.ctx.deployment.generation.markets as Hex;
  const client = bob.ctx.client as unknown as {
    listQuotes: (rfqId: string) => Promise<{ items: { quote: Record<string, string>; signature: string }[] }>;
  };
  const list = client.listQuotes.bind(client);
  // The cheapest quote comes first: the delegated maker's, signed by its own key.
  client.listQuotes = async (rfqId) => {
    const { items } = await list(rfqId);
    const quote: Record<string, string> = { ...items[0]!.quote, maker, priceBps: "3000" };
    const signature = await delegated.signTypedData({
      domain: { name: "Blink RFQ", version: "0.2", chainId: bob.ctx.deployment.chainId, verifyingContract: markets },
      types: quoteTypes,
      primaryType: "Quote",
      message: {
        marketId: BigInt(quote.marketId!),
        specHash: quote.specHash as Hex,
        maker: maker as Hex,
        taker: quote.taker as Hex,
        side: Number(quote.side),
        quantity: BigInt(quote.quantity!),
        priceBps: Number(quote.priceBps),
        validAfter: BigInt(quote.validAfter!),
        expiresAt: BigInt(quote.expiresAt!),
        nonce: BigInt(quote.nonce!),
        epoch: BigInt(quote.epoch!),
      },
    });
    return { items: [{ quote, signature }, ...items] };
  };
  // As on chain: a fill of the delegated maker's quote reverts `InvalidSignature`.
  const walletClient = bob.ctx.walletClient as unknown as {
    writeContract: (args: { functionName: string; args?: readonly unknown[] }) => Promise<Hex>;
  };
  const write = walletClient.writeContract;
  const filledMakers: string[] = [];
  walletClient.writeContract = async (args) => {
    if (args.functionName === "fillQuote") {
      const filled = (args.args![0] as { maker: string }).maker.toLowerCase();
      filledMakers.push(filled);
      if (filled === maker)
        throw new BaseError("execution reverted", {
          cause: new ContractFunctionRevertedError({ abi: agentAbi.markets, functionName: "fillQuote" }),
        });
    }
    return write(args);
  };
  await createTrader({ pollMs: 1, waitMs: { quotes: 200 } })(bob.ctx);
  assert.deepEqual(filledMakers, [testAccounts.maker.address.toLowerCase()], "the makers of the fills sent");
  assert.equal(chain.minted, 10n);
  const ignored = bob.lines.filter((l) => l.event === "quote_ignored");
  assert.ok(ignored.length > 0);
  for (const line of ignored) assert.deepEqual([line.maker, line.code], [maker, "SIGNATURE_INVALID"]);
  assert.equal(bob.lines.filter((l) => l.event === "filled").length, 1);
});

/** A maker of its own, from a key made at run time. */
const makerNo = (n: number) => privateKeyToAccount(numberToHex(1000 + n, { size: 32 }));

type Listed = { quote: Record<string, string>; signature: string };
type Quoting = { account: ReturnType<typeof makerNo>; priceBps: string; checksummed?: boolean };

/**
 * Bob, with the quotes of the makers `listing` names for each RFQ (cheapest first, as the relay lists
 * them), and a chain on which a fill of a maker in `refusing` is refused: by the node's simulation
 * before it is sent, or, with `reverted`, by a receipt. Every other fill lands.
 */
function bobWithMakers(listing: (rfq: number) => Quoting[], reverted = false) {
  const { chain, rfqs, bob } = twoTraders();
  const refusing = new Set<string>();
  /** The makers of the fills asked for, in order. */
  const tried: string[] = [];
  const markets = bob.ctx.deployment.generation.markets as Hex;
  const client = bob.ctx.client as unknown as {
    createRfq: (request: unknown) => Promise<{ rfqId: string }>;
    listQuotes: (rfqId: string) => Promise<{ items: Listed[] }>;
  };
  const post = client.createRfq;
  client.createRfq = async (request) => {
    // A trader that does not stop asking fails the test instead of hanging it.
    if (rfqs.length >= 10) throw new Error("TOO_MANY_RFQS");
    return post(request);
  };
  const list = client.listQuotes;
  client.listQuotes = async (rfqId) => {
    // Nor one that takes a refused quote again and again. No test asks for more than 21 fills.
    if (tried.length > 30) throw new Error("TOO_MANY_FILLS");
    const base = (await list(rfqId)).items[0]!.quote;
    const items: Listed[] = [];
    for (const { account, priceBps, checksummed } of listing(Number(rfqId.slice(4)))) {
      const maker = checksummed ? account.address : account.address.toLowerCase();
      const quote: Record<string, string> = { ...base, maker, priceBps };
      const signature = await account.signTypedData({
        domain: { name: "Blink RFQ", version: "0.2", chainId: bob.ctx.deployment.chainId, verifyingContract: markets },
        types: quoteTypes,
        primaryType: "Quote",
        message: {
          marketId: BigInt(quote.marketId!),
          specHash: quote.specHash as Hex,
          maker: maker as Hex,
          taker: quote.taker as Hex,
          side: Number(quote.side),
          quantity: BigInt(quote.quantity!),
          priceBps: Number(priceBps),
          validAfter: BigInt(quote.validAfter!),
          expiresAt: BigInt(quote.expiresAt!),
          nonce: BigInt(quote.nonce!),
          epoch: BigInt(quote.epoch!),
        },
      });
      items.push({ quote, signature });
    }
    return { items };
  };
  const walletClient = bob.ctx.walletClient as unknown as {
    writeContract: (args: { functionName: string; args?: readonly unknown[] }) => Promise<Hex>;
  };
  const write = walletClient.writeContract;
  const publicClient = bob.ctx.publicClient as unknown as {
    waitForTransactionReceipt: () => Promise<{ status: string }>;
  };
  const receipt = publicClient.waitForTransactionReceipt;
  let lastRefused = false;
  publicClient.waitForTransactionReceipt = async () =>
    lastRefused ? { ...(await receipt()), status: "reverted" } : receipt();
  walletClient.writeContract = async (args) => {
    lastRefused = false;
    if (args.functionName !== "fillQuote") return write(args);
    const maker = (args.args![0] as { maker: string }).maker.toLowerCase();
    tried.push(maker);
    if (!refusing.has(maker)) return write(args);
    if (reverted) {
      lastRefused = true;
      return ("0x" + "ef".repeat(32)) as Hex;
    }
    throw new BaseError("execution reverted", {
      cause: new ContractFunctionRevertedError({ abi: agentAbi.markets, functionName: "fillQuote" }),
    });
  };
  const trade = createTrader({ pollMs: 1, waitMs: { quotes: 200 } });
  const events = (name: string) => bob.lines.filter((l) => l.event === name);
  return { chain, rfqs, bob, tried, refusing, events, tick: () => trade(bob.ctx) };
}

const addressOf = (account: ReturnType<typeof makerNo>) => account.address.toLowerCase();
const good = makerNo(0);
const bad = makerNo(1);
const bad2 = makerNo(2);
const atGood: Quoting = { account: good, priceBps: "4000" };
const atBad: Quoting = { account: bad, priceBps: "3000" };
const atBad2: Quoting = { account: bad2, priceBps: "3500" };

test("a refused fill sets its maker aside, and the next quote of the same RFQ is filled", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  run.refusing.add(addressOf(bad));
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.equal(run.rfqs.length, 1);
  assert.equal(run.chain.minted, 10n);
  assert.deepEqual(
    run.events("maker_set_aside").map((l) => [l.marketId, l.maker, l.reason]),
    [["1", addressOf(bad), "FILL_REJECTED_BEFORE_SEND"]],
  );
  assert.equal(run.events("filled").length, 1);
});

test("a fill that was sent and reverted sets its maker aside too", async () => {
  const run = bobWithMakers(() => [atBad, atGood], true);
  run.refusing.add(addressOf(bad));
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.deepEqual(run.events("maker_set_aside").map((l) => l.reason), ["FILL_REVERTED"]);
  assert.equal(run.chain.minted, 10n);
});

test("a maker set aside is not taken again on a later RFQ of the pass, however its address is written", async () => {
  // The second RFQ writes the same address with its checksum, then the first again in lower case.
  const run = bobWithMakers((rfq) =>
    rfq === 1 ? [atBad] : rfq === 2 ? [{ ...atBad, checksummed: true }, atGood] : [atBad, atGood],
  );
  run.refusing.add(addressOf(bad));
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.equal(run.rfqs.length, 2);
  assert.equal(run.chain.minted, 10n);
  assert.equal(run.events("maker_set_aside").length, 1);
});

test("two refusing makers ahead of a good one do not end the pass", async () => {
  const run = bobWithMakers(() => [atBad, atBad2, atGood]);
  run.refusing.add(addressOf(bad)).add(addressOf(bad2));
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(bad2), addressOf(good)]);
  assert.equal(run.chain.minted, 10n);
});

test("when every maker refuses, the pass ends in NO_USABLE_QUOTE after three RFQs, one fill per maker", async () => {
  const run = bobWithMakers(() => [atBad, atBad2]);
  run.refusing.add(addressOf(bad)).add(addressOf(bad2));
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(bad2)]);
  assert.equal(run.rfqs.length, 3);
});

/** `count` refusing makers, each cheaper than the good one behind them. */
function behindRefusers(count: number) {
  const refusers = Array.from({ length: count }, (_, i) => makerNo(100 + i));
  const run = bobWithMakers(() => [...refusers.map((account) => ({ account, priceBps: "3000" })), atGood]);
  for (const account of refusers) run.refusing.add(addressOf(account));
  return run;
}

test("the good quote behind 19 refusing makers, the last of a full RFQ, is filled", async () => {
  const run = behindRefusers(19);
  await run.tick();
  assert.equal(run.tried.length, 20);
  assert.equal(run.chain.minted, 10n);
});

for (const count of [20, 21])
  test(`a pass stops at its 20th refused maker (${count} refusing)`, async () => {
    const run = behindRefusers(count);
    await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
    assert.equal(run.tried.length, 20);
    assert.equal(run.rfqs.length, 1);
    assert.equal(run.chain.minted, 0n);
  });

test("a node failure during a fill propagates and sets no maker aside", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  const down = new Error("NODE_DOWN");
  const walletClient = run.bob.ctx.walletClient as unknown as {
    writeContract: (args: { functionName: string }) => Promise<Hex>;
  };
  const publicClient = run.bob.ctx.publicClient as unknown as { getBlock: () => Promise<unknown> };
  const write = walletClient.writeContract;
  let fills = 0;
  walletClient.writeContract = async (args) => {
    if (args.functionName !== "fillQuote") return write(args);
    fills++;
    // The node goes away: neither the send nor the reads that follow are answered.
    publicClient.getBlock = async () => {
      throw down;
    };
    throw down;
  };
  await assert.rejects(run.tick(), down);
  assert.equal(fills, 1);
  assert.equal(run.events("maker_set_aside").length, 0);
  assert.equal(run.events("fill_missed").length, 0);
  assert.equal(Object.keys(run.bob.ctx.state.data.fills).length, 1, "the fill stays pending");
});

test("a send that is lost, and whose quote expires unused, sets no maker aside", async () => {
  const run = bobWithMakers(() => [atBad]);
  const walletClient = run.bob.ctx.walletClient as unknown as {
    writeContract: (args: { functionName: string }) => Promise<Hex>;
  };
  const publicClient = run.bob.ctx.publicClient as unknown as { getBlock: () => Promise<{ timestamp: bigint }> };
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  let now = 1000n;
  publicClient.getBlock = async () => ({ timestamp: now });
  const post = client.createRfq;
  client.createRfq = async (request) => {
    now = 1000n;
    return post(request);
  };
  const write = walletClient.writeContract;
  let fills = 0;
  walletClient.writeContract = async (args) => {
    if (args.functionName !== "fillQuote" || fills++ > 0) return write(args);
    now = 1050n;
    throw new Error("ANSWER_LOST");
  };
  await run.tick();
  assert.deepEqual(run.events("fill_missed").map((l) => l.reason), ["QUOTE_EXPIRED_UNUSED"]);
  assert.equal(run.events("maker_set_aside").length, 0);
  // The same maker's quote on the next RFQ is taken, and lands.
  assert.equal(fills, 2);
  assert.equal(run.chain.minted, 10n);
});

test("a maker set aside in one pass is asked again in the next", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  // Its wallet is fixed; the same trader takes its quote on the next pass.
  run.refusing.clear();
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(bad)]);
  assert.equal(run.chain.minted, 10n);
});

test("a fill refused because the market filled up sets no maker aside and tries no other quote", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  run.refusing.add(addressOf(bad)).add(addressOf(good));
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  const post = client.createRfq;
  client.createRfq = async (request) => {
    const rfq = await post(request);
    run.chain.minted = 10n;
    return rfq;
  };
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad)]);
  assert.equal(run.events("maker_set_aside").length, 0);
  assert.equal(run.events("market_full").length, 1);
});
