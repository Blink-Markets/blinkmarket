import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RpcRequestError, numberToHex, toFunctionSelector, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getContractError } from "viem/utils";
import {
  BlinkApiError,
  agentAbi,
  approvalFor,
  collateralOf,
  minTakerFeeOf,
} from "../packages/client/src/index.ts";
import { MAX_OPEN_RFQS, RFQ_TTL_SECONDS, quoteTypes } from "../packages/schemas/src/index.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { protocolManifest } from "./helpers/protocol-index.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { createLogger } from "../examples/agents/src/lib/log.ts";
import { emptyState } from "../examples/agents/src/lib/state.ts";
import { MAX_FILL_GAS, createTrader } from "../examples/agents/src/roles/trader.ts";

/**
 * The error viem raises when the node answers a `fillQuote` call with `code`: its own wrapping, which
 * calls a `-32603` a revert too. `data` is the revert data, when the answer has any.
 */
const nodeError = (code: number, data?: Hex, message = code === 3 ? "execution reverted" : "Internal error") =>
  getContractError(
    new RpcRequestError({
      body: {},
      url: "http://node.test",
      error: { code, message, data },
    }),
    { abi: agentAbi.markets, functionName: "fillQuote", args: [] },
  );
/** A call the chain reverts. */
const revert = () => nodeError(3, toFunctionSelector("InvalidSignature()"));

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
      contracts: {},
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
            ? { maxPairs: 100n, escrowMicros: 0n }
            : 10n ** 30n,
    },
    walletClient: {},
    client: {
      listMarkets: async () => {
        listed.push("listMarkets");
        return { items, next: null };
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
  const { unit } = collateralOf(deployment);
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
        estimateContractGas: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
          if (functionName === "fillQuote") {
            chain.fillAttempts++;
            const quantity = BigInt((args![0] as { quantity: string }).quantity);
            // CapExceeded: the node's gas estimate reverts, and nothing is broadcast.
            if (chain.minted + quantity > chain.maxPairs) throw revert();
          }
          return 100_000n;
        },
        waitForTransactionReceipt: async () => ({ status: "success", logs: [], transactionHash: "0x" + "12".repeat(32) }),
        getTransactionReceipt: async () => ({ status: "success", logs: [] }),
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === "hasRole") return true;
          if (functionName === "consumed") return false;
          if (functionName === "getMarket")
            return { maxPairs: chain.maxPairs, escrowMicros: chain.minted * unit, state: 1 };
          return 10n ** 30n;
        },
      },
      walletClient: {
        writeContract: async (request: { functionName: string; args?: readonly unknown[]; gas?: bigint }) => {
          // viem estimates a write that names no gas, and raises the estimate's error from here.
          if (request.gas === undefined) await estimate(request);
          // The chain mints what the quote says.
          if (request.functionName === "fillQuote")
            chain.minted += BigInt((request.args![0] as { quantity: string }).quantity);
          return ("0x" + (request.functionName === "fillQuote" ? "ab" : "cd").repeat(32)) as Hex;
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
          next: null,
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
            domain: { name: "Blink RFQ", version: "0.3", chainId: deployment.chainId, verifyingContract: markets },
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
              action: 0,
              minCost: 0n,
            },
          });
          return { items: [{ quote, signature }] };
        },
      },
    } as unknown as AgentContext;
    // Read through the context, so that a test that replaces the estimate is heard here too.
    const estimate = (request: unknown) =>
      (ctx.publicClient.estimateContractGas as unknown as (r: unknown) => Promise<bigint>)(request);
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
      domain: { name: "Blink RFQ", version: "0.3", chainId: bob.ctx.deployment.chainId, verifyingContract: markets },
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
        action: 0,
        minCost: 0n,
      },
    });
    return { items: [{ quote, signature }, ...items] };
  };
  // As on chain: a fill of the delegated maker's quote reverts `InvalidSignature`.
  const chainClient = bob.ctx.publicClient as unknown as {
    estimateContractGas: (args: { functionName: string; args?: readonly unknown[] }) => Promise<bigint>;
  };
  const estimate = chainClient.estimateContractGas;
  const filledMakers: string[] = [];
  chainClient.estimateContractGas = async (args) => {
    if (args.functionName === "fillQuote") {
      const filled = (args.args![0] as { maker: string }).maker.toLowerCase();
      filledMakers.push(filled);
      if (filled === maker) throw revert();
    }
    return estimate(args);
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
type Quoting = {
  account: ReturnType<typeof makerNo>;
  priceBps: string;
  checksummed?: boolean;
  /** Chain time the quote expires at; the chain starts at 1000. */
  expiresAt?: string;
  /** Chain time the quote starts at; 1000 when absent. */
  validAfter?: string;
};

/**
 * Bob, with the quotes of the makers `listing` names for each RFQ (cheapest first, as the relay lists
 * them), and a chain on which a fill of a maker in `refusing` is refused: by the node's simulation
 * before it is sent, or, with `reverted`, by a receipt. Every other fill lands.
 */
type Request = { functionName: string; args?: readonly unknown[]; gas?: bigint };
type Write = (request: Request) => Promise<Hex>;

function bobWithMakers(listing: (rfq: number) => Quoting[], reverted = false) {
  const { chain, rfqs, bob } = twoTraders();
  const refusing = new Set<string>();
  /** A trader that does not stop asking fails the test instead of hanging it. */
  const guard = { rfqs: 10 };
  /** The makers of the fills asked for, in order. */
  const tried: string[] = [];
  const markets = bob.ctx.deployment.generation.markets as Hex;
  const client = bob.ctx.client as unknown as {
    createRfq: (request: unknown) => Promise<{ rfqId: string }>;
    listQuotes: (rfqId: string) => Promise<{ items: Listed[] }>;
  };
  const post = client.createRfq;
  client.createRfq = async (request) => {
    if (rfqs.length >= guard.rfqs) throw new Error("TOO_MANY_RFQS");
    return post(request);
  };
  const list = client.listQuotes;
  client.listQuotes = async (rfqId) => {
    // Nor one that takes a refused quote again and again. No test asks for more than 22 approvals.
    if (approved.length > 30) throw new Error("TOO_MANY_APPROVALS");
    const base = (await list(rfqId)).items[0]!.quote;
    const items: Listed[] = [];
    for (const { account, priceBps, checksummed, expiresAt, validAfter } of listing(Number(rfqId.slice(4)))) {
      const maker = checksummed ? account.address : account.address.toLowerCase();
      const quote: Record<string, string> = { ...base, maker, priceBps, ...(expiresAt ? { expiresAt } : {}), ...(validAfter ? { validAfter } : {}) };
      const signature = await account.signTypedData({
        domain: { name: "Blink RFQ", version: "0.3", chainId: bob.ctx.deployment.chainId, verifyingContract: markets },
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
          action: 0,
          minCost: 0n,
        },
      });
      items.push({ quote, signature });
    }
    return { items };
  };
  const walletClient = bob.ctx.walletClient as unknown as { writeContract: Write };
  const write = walletClient.writeContract;
  const publicClient = bob.ctx.publicClient as unknown as {
    estimateContractGas: (request: Request) => Promise<bigint>;
    waitForTransactionReceipt: () => Promise<{ status: string }>;
    getBlock: () => Promise<{ timestamp: bigint }>;
  };
  const estimate = publicClient.estimateContractGas;
  const receipt = publicClient.waitForTransactionReceipt;
  /** The allowance each approval asked for, in order. */
  const approved: bigint[] = [];
  let lastRefused = false;
  publicClient.waitForTransactionReceipt = async () =>
    lastRefused ? { ...(await receipt()), status: "reverted" } : receipt();
  publicClient.estimateContractGas = async (request) => {
    if (request.functionName !== "fillQuote") return estimate(request);
    const maker = (request.args![0] as { maker: string }).maker.toLowerCase();
    tried.push(maker);
    if (refusing.has(maker) && !reverted) throw revert();
    return estimate(request);
  };
  walletClient.writeContract = async (request) => {
    lastRefused = false;
    if (request.functionName === "approve") approved.push(request.args![1] as bigint);
    if (request.functionName !== "fillQuote") return write(request);
    const maker = (request.args![0] as { maker: string }).maker.toLowerCase();
    if (!refusing.has(maker) || !reverted) return write(request);
    if (request.gas === undefined) await publicClient.estimateContractGas(request);
    lastRefused = true;
    return ("0x" + "ef".repeat(32)) as Hex;
  };
  // Chain time stands still unless a test moves it; a new RFQ is posted at the start again.
  const time = { now: 1000n };
  publicClient.getBlock = async () => ({ timestamp: time.now });
  const posting = client.createRfq;
  client.createRfq = async (request) => {
    time.now = 1000n;
    return posting(request);
  };
  const trade = createTrader({ pollMs: 1, waitMs: { quotes: 200, settle: 200 } });
  const events = (name: string) => bob.lines.filter((l) => l.event === name);
  return {
    chain, rfqs, bob, tried, refusing, guard, approved, time, events,
    publicClient, walletClient, tick: () => trade(bob.ctx),
  };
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
  const write = run.walletClient.writeContract;
  let fills = 0;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName !== "fillQuote") return write(request);
    fills++;
    // The node goes away: neither the send nor the reads that follow are answered.
    run.publicClient.getBlock = async () => {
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
  const write = run.walletClient.writeContract;
  let fills = 0;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName !== "fillQuote" || fills++ > 0) return write(request);
    run.time.now = 1050n;
    throw new Error("ANSWER_LOST");
  };
  await run.tick();
  assert.deepEqual(run.events("fill_missed").map((l) => l.reason), ["QUOTE_EXPIRED_UNUSED"]);
  assert.equal(run.events("maker_set_aside").length, 0);
  // The same maker's quote on the next RFQ is taken, and lands.
  assert.equal(fills, 2);
  assert.equal(run.chain.minted, 10n);
});

/** The node's `consumed` answer, read from `consumed` from now on. */
function consumedFrom(run: ReturnType<typeof bobWithMakers>, consumed: () => boolean) {
  const chainClient = run.bob.ctx.publicClient as unknown as { readContract: (r: Request) => Promise<unknown> };
  const read = chainClient.readContract;
  chainClient.readContract = async (request) => (request.functionName === "consumed" ? consumed() : read(request));
}

/** Replaces the send of the first fill: the transaction is `accepted` or not, and the answer is `error`. */
function sendAnswers(run: ReturnType<typeof bobWithMakers>, error: Error, accepted: boolean) {
  const write = run.walletClient.writeContract;
  const sent = { fills: 0 };
  let landed = false;
  consumedFrom(run, () => landed);
  // A trader that can pay for the gas ceiling: only for an estimate does "out of gas" blame the maker.
  Object.assign(run.publicClient, { getBalance: async () => 10n ** 18n, getGasPrice: async () => 10n ** 9n });
  run.walletClient.writeContract = async (request) => {
    if (request.functionName !== "fillQuote" || sent.fills++ > 0) return write(request);
    if (accepted) {
      await write(request);
      landed = true;
    }
    throw error;
  };
  return sent;
}

for (const [answer, error] of [
  ["-32603", nodeError(-32603)],
  ["a revert", revert()],
  ["out of gas", nodeError(-32000, undefined, "out of gas")],
] as const) {
  test(`${answer} answered to a send that was accepted is not a refusal: one fill, no second send`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    run.chain.maxPairs = 1000n;
    const sent = sendAnswers(run, error, true);
    await run.tick();
    assert.equal(sent.fills, 1);
    assert.equal(run.chain.minted, 10n);
    assert.equal(run.events("maker_set_aside").length, 0);
    assert.equal(run.events("filled").length, 1);
  });

  test(`${answer} answered to a send, with the outcome still open, keeps the fill pending`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    const sent = sendAnswers(run, error, false);
    await assert.rejects(run.tick(), /TIMEOUT waiting for the fill's outcome/);
    assert.equal(sent.fills, 1);
    assert.equal(run.events("maker_set_aside").length, 0);
    assert.equal(Object.keys(run.bob.ctx.state.data.fills).length, 1);
  });
}

test("-32603 at the estimate, without revert data, is not a refusal", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  const estimate = run.publicClient.estimateContractGas;
  let failed = false;
  run.publicClient.estimateContractGas = async (request) => {
    if (request.functionName !== "fillQuote" || failed) return estimate(request);
    failed = true;
    run.time.now = 1050n;
    throw nodeError(-32603);
  };
  await run.tick();
  assert.equal(run.events("maker_set_aside").length, 0);
  assert.deepEqual(run.events("fill_missed").map((l) => l.reason), ["QUOTE_EXPIRED_UNUSED"]);
  // Not the other maker on the same RFQ: the same cheapest one, on the next.
  assert.deepEqual(run.tried, [addressOf(bad)]);
  assert.equal(run.rfqs.length, 2);
  assert.equal(run.chain.minted, 10n);
});

for (const [answer, error] of [
  ["-32603 that carries revert data", nodeError(-32603, toFunctionSelector("InvalidSignature()"))],
  ["error code 3 without revert data", nodeError(3)],
] as const)
  test(`${answer}, at the estimate, is a refusal`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    const estimate = run.publicClient.estimateContractGas;
    run.publicClient.estimateContractGas = async (request) => {
      if ((request.args?.[0] as { maker?: string } | undefined)?.maker?.toLowerCase() === addressOf(bad)) throw error;
      return estimate(request);
    };
    await run.tick();
    assert.deepEqual(run.events("maker_set_aside").map((l) => l.reason), ["FILL_REJECTED_BEFORE_SEND"]);
    assert.equal(run.chain.minted, 10n);
  });

const dear: Quoting = { account: good, priceBps: "6800" };

test("after a refusal, a next quote with no edge is declined without passing on the market", async () => {
  const run = bobWithMakers(() => [atBad, dear]);
  run.refusing.add(addressOf(bad));
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad)]);
  assert.equal(run.approved.length, 1);
  assert.deepEqual(
    run.events("no_edge_after_refusal").map((l) => [l.marketId, l.priceBps, l.makersSetAside]),
    [["1", "6800", 1]],
  );
  assert.equal(run.events("no_edge").length, 0);
  assert.equal(run.bob.ctx.state.data.acted["trader.passed"]?.length ?? 0, 0);
  // The next pass asks the maker again, and its fill now lands. The market is backed off for one tick.
  run.refusing.clear();
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(bad)]);
  assert.equal(run.chain.minted, 10n);
});

/** The dear quote, made at `now`. */
const at = (now: bigint): Quoting => ({ ...dear, validAfter: String(now), expiresAt: String(now + 50n) });

// On p2-alpha-1 it is passed on for good (tests/agents-trader-exits.test.ts).
test("with no maker set aside, a best price with no edge leaves the market alone for a minute of chain time", async () => {
  let now = 1000n;
  const run = bobWithMakers(() => [at(now)]);
  run.publicClient.getBlock = async () => ({ timestamp: now });
  await run.tick();
  now += 59n;
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  now += 1n;
  await run.tick();
  assert.equal(run.rfqs.length, 2);
  assert.equal(run.events("no_edge").length, 2);
  assert.deepEqual(run.bob.ctx.state.data.acted["trader.passed"] ?? [], []);
  assert.deepEqual(run.events("market_backoff"), [], "no edge is no failed pass");
});

test("each quote is approved for exactly its own cost and fee", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  run.refusing.add(addressOf(bad));
  await run.tick();
  const { params } = run.bob.ctx.deployment;
  const unit = collateralOf(run.bob.ctx.deployment).unit;
  assert.deepEqual(
    run.approved,
    ["3000", "4000"].map((priceBps) =>
      approvalFor({ quantity: "10", priceBps } as never, unit, params.feeBps, minTakerFeeOf(params)),
    ),
  );
});

test("a fill that lands after a refusal ends the pass, although the market has room for another", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  run.chain.maxPairs = 20n;
  run.refusing.add(addressOf(bad));
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.equal(run.chain.minted, 10n);
});

test("the most approvals a pass sends is 22: 20 refused fills and two quotes lost to expiry", async () => {
  const run = behindRefusers(21);
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    // On the first two RFQs the quotes expire while the first approval is mined.
    if (request.functionName === "approve" && run.rfqs.length < 3) run.time.now = 1050n;
    return write(request);
  };
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.equal(run.approved.length, 22);
  assert.equal(run.tried.length, 20);
  assert.equal(run.rfqs.length, 3);
});

test("a maker set aside in one pass is asked again in the next", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  // Its wallet is fixed; the same trader takes its quote on the next pass, after one tick of back-off.
  run.refusing.clear();
  await run.tick();
  assert.equal(run.rfqs.length, 3);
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

/**
 * Makes `accounts` contract wallets that accept every signature until an approval lands and refuse the
 * check that follows, as one that reads the taker's allowance does. With `once`, only that one check is
 * refused: whatever keeps such a maker out afterwards is the trader's doing, not the wallet's.
 */
function walletsRefusingAfterApproval(
  run: ReturnType<typeof bobWithMakers>,
  quoting: Quoting[],
  once = false,
) {
  // By price: each wallet knows its own quote's cost.
  const wallets = new Map(quoting.map(({ account, priceBps }) => [addressOf(account), priceBps]));
  /** Approvals each wallet has already refused after. */
  const refusedAfter = new Map<string, number>();
  const publicClient = run.bob.ctx.publicClient as unknown as {
    getCode: (args: { address: string }) => Promise<Hex | undefined>;
    call: (request: { data: Hex }) => Promise<{ data: Hex }>;
  };
  publicClient.getCode = async ({ address }) => (wallets.has(address.toLowerCase()) ? "0x60016000" : undefined);
  publicClient.call = async ({ data }) => {
    const [wallet, priceBps] = [...wallets].find(([address]) => data.toLowerCase().includes(address.slice(2)))!;
    const allowance = run.approved.at(-1) ?? 0n;
    // Its own quote's cost is approved: the taker is about to fill it.
    const ownCost = costAt(run, priceBps) === allowance;
    const refuses = ownCost && !(once && refusedAfter.has(wallet));
    if (refuses) refusedAfter.set(wallet, run.approved.length);
    return { data: numberToHex(refuses ? 0 : 1, { size: 32 }) };
  };
}
const costAt = (run: ReturnType<typeof bobWithMakers>, priceBps: string) =>
  approvalFor(
    { quantity: "10", priceBps } as never,
    collateralOf(run.bob.ctx.deployment).unit,
    run.bob.ctx.deployment.params.feeBps,
    minTakerFeeOf(run.bob.ctx.deployment.params),
  );
const setAsideLines = (run: ReturnType<typeof bobWithMakers>) =>
  run.events("maker_set_aside").map((l) => [l.marketId, l.maker, l.reason]);
const REFUSED = "SIGNATURE_INVALID_AFTER_APPROVAL";
const passedOn = (run: ReturnType<typeof bobWithMakers>) => run.bob.ctx.state.data.acted["trader.passed"] ?? [];

test("a wallet that stops accepting after the approval is set aside, and the next quote of the same RFQ is filled", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  walletsRefusingAfterApproval(run, [atBad]);
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.equal(run.chain.minted, 10n);
  assert.deepEqual(setAsideLines(run), [["1", addressOf(bad), REFUSED]]);
  // Each approval is exactly one quote's cost and overwrites the one before it.
  assert.deepEqual(run.approved, [costAt(run, "3000"), costAt(run, "4000")]);
});

test("a maker set aside after the approval stays out of the later RFQs of the pass, however its address is written", async () => {
  const run = bobWithMakers((rfq) =>
    rfq === 1 ? [atBad] : rfq === 2 ? [{ ...atBad, checksummed: true }] : [atBad, atGood],
  );
  walletsRefusingAfterApproval(run, [atBad], true);
  await run.tick();
  assert.equal(run.rfqs.length, 3);
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.equal(run.approved.length, 2);
  assert.equal(setAsideLines(run).length, 1);
});

test("a maker whose quote is consumed by the time of the approval is set aside", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  consumedFrom(run, () => run.approved.length === 1);
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.deepEqual(setAsideLines(run), [["1", addressOf(bad), "QUOTE_CONSUMED_AFTER_APPROVAL"]]);
});

test("a next quote that no longer verifies after its approval is set aside too", async () => {
  const run = bobWithMakers(() => [atBad, atBad2, atGood]);
  run.refusing.add(addressOf(bad));
  walletsRefusingAfterApproval(run, [atBad2]);
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.deepEqual(setAsideLines(run), [
    ["1", addressOf(bad), "FILL_REJECTED_BEFORE_SEND"],
    ["1", addressOf(bad2), REFUSED],
  ]);
});

test("two wallets that stop accepting after the approval, ahead of a good maker, do not end the pass", async () => {
  const run = bobWithMakers(() => [atBad, atBad2, atGood]);
  walletsRefusingAfterApproval(run, [atBad, atBad2]);
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.equal(run.approved.length, 3);
  assert.equal(run.chain.minted, 10n);
});

test("when every wallet stops accepting after the approval, the pass ends after one approval each", async () => {
  const run = bobWithMakers(() => [atBad, atBad2]);
  walletsRefusingAfterApproval(run, [atBad, atBad2], true);
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.equal(run.rfqs.length, 3);
  assert.equal(run.approved.length, 2);
  assert.deepEqual(run.tried, []);
});

test("after a maker is set aside at the approval, a next quote with no edge leaves only that approval and passes on nothing", async () => {
  const run = bobWithMakers(() => [atBad, dear]);
  walletsRefusingAfterApproval(run, [atBad], true);
  await run.tick();
  // The allowance left standing is one quote's cost.
  assert.deepEqual(run.approved, [costAt(run, "3000")]);
  assert.equal(run.events("no_edge_after_refusal").length, 1);
  assert.equal(run.events("no_edge").length, 0);
  assert.deepEqual(passedOn(run), []);
  // The next pass asks the maker again, and its fill lands, after one tick of back-off.
  await run.tick();
  assert.equal(run.rfqs.length, 1);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad)]);
  assert.equal(run.chain.minted, 10n);
});

for (const read of ["the signature check", "the block read", "the consumed read"] as const)
  test(`a node failure in ${read} after the approval propagates and sets no maker aside`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    const down = new Error("NODE_DOWN");
    // Wallets, so that the signature check is a node call.
    const publicClient = run.bob.ctx.publicClient as unknown as {
      getCode: () => Promise<Hex>;
      call: () => Promise<{ data: Hex }>;
      readContract: (r: Request) => Promise<unknown>;
      getBlock: () => Promise<{ timestamp: bigint }>;
    };
    publicClient.getCode = async () => "0x60016000";
    const failing = (what: typeof read) => read === what && run.approved.length === 1;
    publicClient.call = async () => {
      if (failing("the signature check")) throw down;
      return { data: numberToHex(1, { size: 32 }) };
    };
    const getBlock = publicClient.getBlock;
    publicClient.getBlock = async () => {
      if (failing("the block read")) throw down;
      return getBlock();
    };
    consumedFrom(run, () => {
      if (failing("the consumed read")) throw down;
      return false;
    });
    await assert.rejects(run.tick(), down);
    assert.equal(run.approved.length, 1);
    assert.deepEqual(run.tried, []);
    assert.equal(run.events("maker_set_aside").length, 0);
    assert.equal(run.rfqs.length, 1);
  });

/** Moves chain time to `at` while the first approval is mined. */
function slowFirstApproval(run: ReturnType<typeof bobWithMakers>, at: bigint) {
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName === "approve" && run.approved.length === 0) run.time.now = at;
    return write(request);
  };
}

// 999: the node's latest block is behind the one the quote was first checked at.
for (const [what, at] of [
  ["ran out while the approval was mined", 1050n],
  ["is not yet valid by an older block", 999n],
] as const)
  test(`a quote that ${what} sets no maker aside: the same maker is asked again`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    slowFirstApproval(run, at);
    await run.tick();
    assert.equal(run.events("maker_set_aside").length, 0);
    assert.equal(run.rfqs.length, 2);
    assert.deepEqual(run.tried, [addressOf(bad)]);
    assert.equal(run.chain.minted, 10n);
  });

test("a quote with less than 6 seconds left is passed over for the next one", async () => {
  const run = bobWithMakers(() => [{ ...atBad, expiresAt: "1005" }, atGood]);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.deepEqual(run.approved, [costAt(run, "4000")]);
  assert.deepEqual([...new Set(run.events("quote_ignored").map((l) => l.code))], ["EXPIRED"]);
});

/** Every approval takes `seconds` of chain time. */
function slowApprovals(run: ReturnType<typeof bobWithMakers>, seconds: bigint) {
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName === "approve") run.time.now += seconds;
    return write(request);
  };
}

test("a maker whose quotes run out under a slow approval does not keep the next quote from being filled", async () => {
  const run = bobWithMakers(() => [{ ...atBad, expiresAt: "1006" }, atGood]);
  slowApprovals(run, 6n);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.deepEqual(run.approved, [costAt(run, "3000"), costAt(run, "4000")]);
  assert.equal(run.rfqs.length, 2);
  assert.equal(run.events("maker_set_aside").length, 0);
});

test("a maker whose quotes run out before each sent fill is mined does not keep the next quote from being filled", async () => {
  const run = bobWithMakers(() => [{ ...atBad, expiresAt: "1010" }, atGood]);
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName !== "fillQuote" || run.tried.at(-1) !== addressOf(bad)) return write(request);
    // The fill is not mined before the quote runs out, and its hash is lost.
    run.time.now = 1010n;
    throw new Error("ANSWER_LOST");
  };
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.equal(run.events("maker_set_aside").length, 0);
  assert.equal(run.chain.minted, 10n);
});

test("one slow approval passes over every maker of a short quote at once", async () => {
  const run = bobWithMakers(() => [
    ...[100, 101, 102, 103].map((n) => ({ account: makerNo(n), priceBps: "3000", expiresAt: "1012" })),
    atGood,
  ]);
  slowApprovals(run, 12n);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(good)]);
  assert.equal(run.approved.length, 2);
});

test("after a slow approval a quote needs that long and 6 seconds more, and the cheapest that has it is taken", async () => {
  // The approval takes 10 seconds: 16 are needed. The first quote has 10, the second 15, the third exactly 16.
  const run = bobWithMakers(() => [
    { ...atBad, expiresAt: "1010" },
    { ...atBad2, expiresAt: "1015" },
    { ...atGood, expiresAt: "1016" },
    { account: makerNo(3), priceBps: "4500" },
  ]);
  slowApprovals(run, 10n);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(good)]);
});

test("when no quote outlasts a slow approval, the one that lasts longest is tried", async () => {
  const run = bobWithMakers(() => [{ ...atBad, expiresAt: "1010" }, { ...atGood, expiresAt: "1015" }]);
  slowApprovals(run, 14n);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(good)]);
  // A maker alone is asked again too: a slow approval sets nobody aside.
  const alone = bobWithMakers(() => [{ ...atGood, expiresAt: "1010" }]);
  slowFirstApproval(alone, 1010n);
  await alone.tick();
  assert.deepEqual(alone.tried, [addressOf(good)]);
});

test("a maker whose new quote lasts is taken again after a slow approval of its last one", async () => {
  const run = bobWithMakers((rfq) => [{ ...atBad, expiresAt: rfq === 1 ? "1010" : "1030" }, atGood]);
  slowFirstApproval(run, 1010n);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad)]);
});

test("the longest wait of the pass counts, not the last one", async () => {
  // The first approval takes 20 seconds, the second 6: the third RFQ asks for 26, not for 12.
  const run = bobWithMakers((rfq) => [
    { ...atBad, expiresAt: rfq === 1 ? "1020" : rfq === 2 ? "1006" : "1015" },
    ...(rfq === 3 ? [atGood] : []),
  ]);
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName === "approve" && run.rfqs.length < 3) run.time.now += run.rfqs.length === 1 ? 20n : 6n;
    return write(request);
  };
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(good)]);
});

test("a sent fill counts the whole wait for its outcome, not the life of its quote", async () => {
  const lives = ["1010", "1020", "1030", "1050"];
  const run = bobWithMakers(() =>
    lives.map((expiresAt, i) => ({ account: makerNo(300 + i), priceBps: String(3000 + i), expiresAt })),
  );
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName !== "fillQuote" || run.rfqs.length > 1) return write(request);
    run.time.now = 1040n;
    throw new Error("ANSWER_LOST");
  };
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(makerNo(300)), addressOf(makerNo(303))]);
});

test("no edge after an expiry backs the market off, also when the only quote left is the cheapest", async () => {
  const run = bobWithMakers((rfq) => (rfq === 1 ? [{ ...atBad, expiresAt: "1006" }] : [dear]));
  slowApprovals(run, 6n);
  await run.tick();
  assert.deepEqual(backOffs(run), [["1", "no_edge_after_expiry", 1]]);
  assert.deepEqual(passedOn(run), []);
});

test("a dearer quote without the edge, taken for its time, backs the market off and passes on nothing", async () => {
  const run = bobWithMakers(() => [{ ...atBad, expiresAt: "1006" }, dear]);
  slowApprovals(run, 6n);
  await run.tick();
  assert.equal(run.approved.length, 1);
  assert.equal(run.events("no_edge_after_expiry").length, 1);
  assert.deepEqual(backOffs(run), [["1", "no_edge_after_expiry", 1]]);
  assert.deepEqual(passedOn(run), []);
});

for (const [left, rfqs] of [
  [1n, 1],
  [0n, 2],
] as const)
  test(`a quote with ${left} s left after its approval is ${left > 0n ? "filled" : "not sent, and a new RFQ is posted"}`, async () => {
    const run = bobWithMakers(() => [atGood]);
    slowFirstApproval(run, 1050n - left);
    await run.tick();
    assert.equal(run.rfqs.length, rfqs);
    assert.equal(run.approved.length, rfqs);
    assert.deepEqual(run.tried, [addressOf(good)]);
  });

/** `count` wallets that stop accepting after the approval, each cheaper than the good maker behind them. */
function behindLateRefusers(count: number) {
  const refusers = Array.from({ length: count }, (_, i) => ({ account: makerNo(100 + i), priceBps: String(3000 + i) }));
  const run = bobWithMakers(() => [...refusers, atGood]);
  walletsRefusingAfterApproval(run, refusers);
  return run;
}

test("a pass stops at its 20th maker set aside after the approval", async () => {
  const run = behindLateRefusers(21);
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.equal(run.approved.length, 20);
  assert.equal(run.rfqs.length, 1);
});

test("the good quote behind 19 makers set aside after the approval is filled", async () => {
  const run = behindLateRefusers(19);
  await run.tick();
  assert.equal(run.approved.length, 20);
  assert.equal(run.chain.minted, 10n);
});

test("makers set aside after the approval and at the fill count toward one cap", async () => {
  const late = Array.from({ length: 10 }, (_, i) => ({ account: makerNo(100 + i), priceBps: String(3000 + i) }));
  const atFill = Array.from({ length: 10 }, (_, i) => makerNo(200 + i));
  const run = bobWithMakers(() => [
    ...late,
    ...atFill.map((account) => ({ account, priceBps: "3200" })),
    atGood,
  ]);
  walletsRefusingAfterApproval(run, late);
  for (const account of atFill) run.refusing.add(addressOf(account));
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.equal(run.approved.length, 20);
  assert.equal(run.tried.length, 10);
});

test("with makers set aside after the approval too, a pass sends at most 22 approvals", async () => {
  const run = behindLateRefusers(21);
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    // On the first two RFQs the quotes expire while the first approval is mined.
    if (request.functionName === "approve" && run.rfqs.length < 3) run.time.now = 1050n;
    return write(request);
  };
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.equal(run.approved.length, 22);
  assert.equal(run.rfqs.length, 3);
});

/**
 * Lists the markets `ids` in that order, each OPEN with plenty of room. `quoting` gives the quotes of an
 * RFQ by its market; `refuses` says which fills the estimate refuses, by market and maker.
 */
function onMarkets(
  ids: string[],
  quoting: (marketId: string) => Quoting[],
  refuses: (marketId: string, maker: string) => boolean,
) {
  let marketOf: (rfq: number) => string;
  const run = bobWithMakers((rfq) => quoting(marketOf(rfq)));
  marketOf = (rfq) => run.rfqs[rfq - 1]!.marketId;
  run.chain.maxPairs = 1000n;
  const specHash = "0x" + "77".repeat(32);
  const client = run.bob.ctx.client as unknown as {
    listMarkets: () => Promise<unknown>;
    getMarket: (request: { marketId: string }) => Promise<unknown>;
  };
  client.listMarkets = async () => ({
    items: ids.map((marketId) => ({
      market: { marketId, closeAt: 5000, maxPairs: "1000", mintedPairs: "0", specHash },
      spec: { ok: true, spec: { title: "t" } },
    })),
    next: null,
  });
  // No spec, so that no bids are asked for on what was bought: tests/agents-trader-exits.test.ts covers the sales.
  client.getMarket = async ({ marketId }) => ({ market: { marketId, state: "OPEN", specHash, closeAt: 5000 }, spec: { ok: false } });
  const estimate = run.publicClient.estimateContractGas;
  run.publicClient.estimateContractGas = async (request) => {
    if (request.functionName === "fillQuote") {
      const quote = request.args![0] as { marketId: bigint; maker: string };
      if (refuses(String(quote.marketId), quote.maker.toLowerCase())) throw revert();
    }
    return estimate(request);
  };
  const markets = () => run.rfqs.map((r) => r.marketId);
  const filledMarkets = () => run.bob.ctx.state.data.acted["trader.filled"] ?? [];
  return { ...run, markets, filledMarkets };
}

/** Runs one tick; the error it failed with, or undefined. */
const tickError = (run: { tick: () => Promise<void> }) =>
  run.tick().then(
    () => undefined,
    (error: Error) => error.message,
  );
const backOffs = (run: ReturnType<typeof bobWithMakers>) =>
  run.events("market_backoff").map((l) => [l.marketId, l.reason, l.skipTicks]);

test("a market whose every quoter refuses does not keep the next market from being traded", async () => {
  const run = onMarkets(["1", "2"], (id) => (id === "1" ? [atBad] : [atGood]), (id) => id === "1");
  // The tick of the refusing market still fails as before; the next one goes to the next market.
  assert.equal(await tickError(run), "NO_USABLE_QUOTE");
  assert.equal(await tickError(run), undefined);
  assert.deepEqual(run.markets(), ["1", "1", "1", "2"]);
  assert.deepEqual(run.filledMarkets(), ["2"]);
  assert.deepEqual(backOffs(run), [["1", "NO_USABLE_QUOTE", 1]]);
  assert.deepEqual(passedOn(run), []);
});

test("a market left with no edge after a refusal does not keep the next market from being traded", async () => {
  const run = onMarkets(["1", "2"], (id) => (id === "1" ? [atBad, dear] : [atGood]), (id, maker) => maker === addressOf(bad));
  await run.tick();
  await run.tick();
  assert.deepEqual(run.markets(), ["1", "2"]);
  assert.deepEqual(run.filledMarkets(), ["2"]);
  assert.deepEqual(backOffs(run), [["1", "no_edge_after_refusal", 1]]);
  assert.deepEqual(passedOn(run), []);
});

test("behind two refusing markets, the third is traded too", async () => {
  // One RFQ a pass on each refusing market: the harness stops a trader at ten.
  const run = onMarkets(
    ["1", "2", "3"],
    (id) => (id === "3" ? [atGood] : [atBad, dear]),
    (id, maker) => maker === addressOf(bad),
  );
  for (let i = 0; i < 5; i++) await tickError(run);
  assert.deepEqual(run.filledMarkets(), ["3"]);
});

/** The ticks, of `count`, on which the trader posted an RFQ. */
async function ticksWithRfqs(run: ReturnType<typeof bobWithMakers>, count: number) {
  const ticks: number[] = [];
  for (let tick = 1; tick <= count; tick++) {
    const before = run.rfqs.length;
    await tickError(run);
    if (run.rfqs.length > before) ticks.push(tick);
  }
  return ticks;
}

test("over 20 ticks, a cheap maker that always refuses costs 5 approvals, not 20", async () => {
  const run = bobWithMakers(() => [atBad, dear]);
  run.refusing.add(addressOf(bad));
  assert.deepEqual(await ticksWithRfqs(run, 20), [1, 3, 6, 11, 20]);
  assert.equal(run.approved.length, 5);
  assert.deepEqual(
    backOffs(run),
    [1, 2, 4, 8, 16].map((skip) => ["1", "no_edge_after_refusal", skip]),
  );
  assert.deepEqual(passedOn(run), []);
});

test("a back-off doubles up to 64 ticks and stays there", async () => {
  const run = bobWithMakers(() => [atBad, dear]);
  run.refusing.add(addressOf(bad));
  assert.deepEqual(await ticksWithRfqs(run, 200), [1, 3, 6, 11, 20, 37, 70, 135, 200]);
  assert.deepEqual(
    run.events("market_backoff").map((l) => l.skipTicks),
    [1, 2, 4, 8, 16, 32, 64, 64, 64],
  );
});

test("over 20 ticks, 20 refusing makers cost 100 approvals, not 400", async () => {
  const refusers = Array.from({ length: 20 }, (_, i) => makerNo(100 + i));
  const run = bobWithMakers(() => refusers.map((account) => ({ account, priceBps: "3000" })));
  for (const account of refusers) run.refusing.add(addressOf(account));
  // The harness stops a trader that approves more than 30 times; this one is counted over many ticks.
  const approvals: number[] = [];
  for (let tick = 1; tick <= 20; tick++) {
    const before = run.approved.length;
    await tickError(run);
    if (run.approved.length > before) approvals.push(run.approved.length - before);
    run.approved.length = 0;
  }
  assert.deepEqual(approvals, [20, 20, 20, 20, 20]);
});

test("a backed-off market is looked at again when due, and filled if its maker now accepts", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  assert.equal(await tickError(run), "NO_USABLE_QUOTE");
  run.refusing.clear();
  await run.tick();
  assert.equal(run.rfqs.length, 3, "no RFQ on the skipped tick");
  assert.equal(run.chain.minted, 0n);
  await run.tick();
  assert.equal(run.chain.minted, 10n);
  assert.deepEqual(passedOn(run), []);
});

test("a restart forgets the back-off, which is not in the saved state", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  assert.deepEqual(Object.values(run.bob.ctx.state.data.acted).flat(), []);
  run.refusing.clear();
  await createTrader({ pollMs: 1, waitMs: { quotes: 200 } })(run.bob.ctx);
  assert.equal(run.chain.minted, 10n);
});

const limitReached = () => new BlinkApiError(409, { code: "RFQ_LIMIT_REACHED" } as never, undefined);
/** What `createRfq` can answer that says nothing about the market. */
const PASSING_FAILURES = {
  "a node failure": () => new Error("NODE_DOWN"),
  "a role the index has not seen yet": () => new BlinkApiError(403, { code: "ROLE_REQUIRED" } as never, undefined),
  "a rate limit": () => new BlinkApiError(429, { code: "RATE_LIMITED" } as never, 30),
};
/** The next `createRfq` fails with `error`; the ones after it are answered again. */
function nextRfqFails(run: ReturnType<typeof bobWithMakers>, error: Error) {
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  const post = client.createRfq;
  client.createRfq = async () => {
    client.createRfq = post;
    throw error;
  };
}

for (const [what, failure] of Object.entries(PASSING_FAILURES))
  test(`a pass that ends on ${what} keeps the market's back-off count`, async () => {
    const run = bobWithMakers(() => [atBad]);
    run.refusing.add(addressOf(bad));
    // Fails on ticks 1 and 3: the next look is on tick 6.
    assert.deepEqual(await ticksWithRfqs(run, 5), [1, 3]);
    nextRfqFails(run, failure());
    await tickError(run);
    assert.equal(await tickError(run), "NO_USABLE_QUOTE", "it backs nothing off: the same market is next");
    assert.deepEqual(
      run.events("market_backoff").map((l) => l.skipTicks),
      [1, 2, 4],
    );
  });

test("an RFQ limit before any refusal leaves the next tick to another market and counts nothing", async () => {
  const run = onMarkets(["1", "2"], () => [atGood], () => false);
  nextRfqFails(run, limitReached());
  assert.equal((await tickError(run)) !== undefined, true);
  await run.tick();
  assert.deepEqual(run.filledMarkets(), ["2"]);
  assert.equal(run.events("maker_set_aside").length, 0);
  assert.deepEqual(
    run.events("market_backoff").map((l) => [l.marketId, l.reason, l.failures, l.skipTicks]),
    [["1", "RFQ_LIMIT_REACHED", 0, 1]],
  );
  await run.tick();
  assert.deepEqual(run.filledMarkets(), ["2", "1"]);
});

test("an RFQ limit on a market that failed before skips one tick and does not raise its count", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  assert.deepEqual(await ticksWithRfqs(run, 2), [1]);
  nextRfqFails(run, limitReached());
  // Tick 3 meets the limit, tick 4 is skipped, tick 5 fails as the second failed pass.
  assert.deepEqual(await ticksWithRfqs(run, 3), [3]);
  assert.deepEqual(
    run.events("market_backoff").map((l) => [l.reason, l.failures, l.skipTicks]),
    [
      ["NO_USABLE_QUOTE", 1, 1],
      ["RFQ_LIMIT_REACHED", 1, 1],
      ["NO_USABLE_QUOTE", 2, 2],
    ],
  );
});

test("an RFQ limit after a maker refused in the pass counts as a failed pass", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  const post = client.createRfq;
  let asked = 0;
  // Every second RFQ is over the limit: the one that follows the refusal in its pass.
  client.createRfq = async (request) => {
    if (++asked % 2 === 0) throw limitReached();
    return post(request);
  };
  assert.deepEqual(await ticksWithRfqs(run, 11), [1, 3, 6, 11]);
  assert.deepEqual(
    run.events("market_backoff").map((l) => [l.reason, l.skipTicks]),
    [1, 2, 4, 8].map((skip) => ["RFQ_LIMIT_REACHED", skip]),
  );
});

/**
 * The relay's limit on a taker's RFQs, as `createRfqService` applies it: `MAX_OPEN_RFQS` open ones,
 * each open for `RFQ_TTL_SECONDS`. Each tick takes `tickSeconds` of the relay's time, the loop's pause.
 */
function withRelayLimit(run: ReturnType<typeof bobWithMakers>, tickSeconds = 2) {
  let now = 0;
  const open: number[] = [];
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  const post = client.createRfq;
  const refused = { count: 0 };
  client.createRfq = async (request) => {
    while (open.length > 0 && open[0]! <= now) open.shift();
    if (open.length >= MAX_OPEN_RFQS) {
      refused.count++;
      throw limitReached();
    }
    open.push(now + RFQ_TTL_SECONDS);
    return post(request);
  };
  /** Ticks until a fill in `marketId` or `ticks` are used up; the tick it was filled on. */
  const fillsBy = async (filled: () => string[], marketId: string, ticks: number) => {
    for (let tick = 1; tick <= ticks; tick++) {
      await tickError(run);
      run.approved.length = 0;
      now += tickSeconds;
      if (filled().includes(marketId)) return tick;
    }
    return undefined;
  };
  return { fillsBy, refused };
}
const skipsOf = (run: ReturnType<typeof bobWithMakers>, marketId: string) =>
  run.events("market_backoff").filter((l) => l.marketId === marketId).map((l) => l.skipTicks as number);

test("under the relay's RFQ limit, a good market behind two that three wallets refuse in turn is filled", async () => {
  const wallets = [makerNo(100), makerNo(101), makerNo(102)];
  let rfq = 0;
  // Each RFQ of a refusing market gets the next wallet's quote, so a pass posts three at once.
  const run = onMarkets(
    ["1", "2", "3"],
    (id) => (id === "3" ? [atGood] : [{ account: wallets[rfq++ % 3]!, priceBps: "3000" }]),
    (id) => id !== "3",
  );
  run.guard.rfqs = 200;
  const relay = withRelayLimit(run);
  const tick = await relay.fillsBy(run.filledMarkets, "3", 20);
  assert.ok(relay.refused.count > 0, "the limit was never reached");
  assert.ok(tick !== undefined, "market 3 was not filled within 20 ticks");
  // Ticks on: the hostile markets keep their counts through the limit.
  await relay.fillsBy(run.filledMarkets, "none", 60);
  assert.ok(Math.max(...skipsOf(run, "1")) > 1, "market 1's back-off did not grow");
  assert.ok(Math.max(...skipsOf(run, "2")) > 1, "market 2's back-off did not grow");
});

test("under the relay's RFQ limit, a good market behind six with no edge after a refusal is filled", async () => {
  const ids = ["1", "2", "3", "4", "5", "6", "7"];
  const run = onMarkets(
    ids,
    (id) => (id === "7" ? [atGood] : [atBad, dear]),
    (id, maker) => maker === addressOf(bad),
  );
  run.guard.rfqs = 200;
  const relay = withRelayLimit(run);
  const tick = await relay.fillsBy(run.filledMarkets, "7", 20);
  assert.ok(relay.refused.count > 0, "the limit was never reached");
  assert.ok(tick !== undefined, "market 7 was not filled within 20 ticks");
  await relay.fillsBy(run.filledMarkets, "none", 60);
  assert.ok(Math.max(...skipsOf(run, "1")) > 1, "market 1's back-off did not grow");
});

test("a market that had no edge a minute ago does not keep the others from their turn", async () => {
  let now = 1000n;
  const run = onMarkets(["1", "2"], () => [at(now)], () => false);
  run.publicClient.getBlock = async () => ({ timestamp: now });
  // By the third tick both could be asked for again: the one asked for longest ago goes first.
  for (; now < 1300n; now += 61n) await run.tick();
  assert.deepEqual(run.markets(), ["1", "2", "1", "2", "1"]);
});

test("a market that never failed is asked before one that failed and is due again", async () => {
  const run = onMarkets(["1", "2", "3"], (id) => (id === "3" ? [atGood] : [atBad, dear]), (id, maker) => maker === addressOf(bad));
  for (let i = 0; i < 4; i++) await run.tick();
  // Market 1 is due again on tick 3, but markets that never failed go first.
  assert.deepEqual(run.markets(), ["1", "2", "3", "1"]);
});

test("of two failed markets that are both due, the one with fewer failed passes is asked first", async () => {
  const run = onMarkets(["1", "2"], () => [atBad, dear], (id, maker) => maker === addressOf(bad));
  const client = run.bob.ctx.client as unknown as {
    listMarkets: () => Promise<{ items: { market: { marketId: string } }[]; next: null }>;
  };
  const list = client.listMarkets;
  // Market 2 opens after market 1 has failed twice, on ticks 1 and 3.
  let open = ["1"];
  client.listMarkets = async () => ({ items: (await list()).items.filter((i) => open.includes(i.market.marketId)), next: null });
  for (let i = 0; i < 3; i++) await run.tick();
  open = ["1", "2"];
  // Market 2 fails once, on tick 4. Both are due on tick 6.
  for (let i = 0; i < 3; i++) await run.tick();
  assert.deepEqual(run.markets(), ["1", "1", "2", "2"]);
});

test("a good market behind ten that always fail is filled on the eleventh tick", async () => {
  const ids = Array.from({ length: 11 }, (_, i) => String(i + 1));
  const run = onMarkets(ids, (id) => (id === "11" ? [atGood] : [atBad, dear]), (id, maker) => maker === addressOf(bad));
  run.guard.rfqs = 100;
  const relay = withRelayLimit(run, RFQ_TTL_SECONDS);
  assert.equal(await relay.fillsBy(run.filledMarkets, "11", 60), 11);
});

test("a node failure at the RFQ that follows a refusal backs nothing off", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  const post = client.createRfq;
  client.createRfq = async (request) => {
    if (run.approved.length > 0) throw new Error("NODE_DOWN");
    return post(request);
  };
  assert.equal(await tickError(run), "NODE_DOWN");
  assert.equal(run.events("maker_set_aside").length, 1);
  assert.deepEqual(backOffs(run), []);
});

for (const [read, signature] of [
  ["the role read", "MissingRole()"],
  ["the room read", "InvalidSignature()"],
] as const)
  test(`a node failure in ${read} after a refused estimate fails the tick: nobody set aside, nothing backed off`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    estimateReverts(run, signature, addressOf(bad));
    const down = new Error("NODE_DOWN");
    const chainClient = run.bob.ctx.publicClient as unknown as { readContract: (r: Request) => Promise<unknown> };
    const reading = chainClient.readContract;
    const failing = read === "the role read" ? "hasRole" : "getMarket";
    chainClient.readContract = async (request) => {
      if (request.functionName === failing && run.approved.length > 0) throw down;
      return reading(request);
    };
    await assert.rejects(run.tick(), down);
    assert.equal(run.events("fill_missed").length, 1);
    assert.deepEqual(run.bob.ctx.state.data.fills, {}, "the fill record is closed first");
    assert.equal(run.events("maker_set_aside").length, 0);
    assert.equal(run.events("fill_blocked").length, 0);
    assert.deepEqual(backOffs(run), []);
  });

test("a market that became FINAL is redeemed while another is backed off", async () => {
  const run = bobWithMakers(() => [atBad]);
  run.refusing.add(addressOf(bad));
  await assert.rejects(run.tick(), { message: "NO_USABLE_QUOTE" });
  run.bob.ctx.state.data.acted["trader.filled"] = ["9"];
  const client = run.bob.ctx.client as unknown as { getMarket: (r: { marketId: string }) => Promise<unknown> };
  client.getMarket = async ({ marketId }) => ({ market: { marketId, state: "FINAL" } });
  const chainClient = run.bob.ctx.publicClient as unknown as { readContract: (r: Request) => Promise<unknown> };
  const read = chainClient.readContract;
  // An empty position: the redemption is recorded without a send.
  chainClient.readContract = async (request) =>
    request.functionName === "hasInterest" ? false : read(request);
  await run.tick();
  assert.equal(run.rfqs.length, 3, "the backed-off market was not asked");
  assert.deepEqual(run.bob.ctx.state.data.acted["trader.redeemed"], ["9"]);
});

test("a node failure backs no market off: the same one is tried on the next tick", async () => {
  const run = onMarkets(["1", "2"], () => [atGood], () => false);
  const list = run.bob.ctx.client.listQuotes;
  run.bob.ctx.client.listQuotes = async () => {
    throw new Error("NODE_DOWN");
  };
  assert.equal(await tickError(run), "NODE_DOWN");
  assert.equal(await tickError(run), "NODE_DOWN");
  run.bob.ctx.client.listQuotes = list;
  await run.tick();
  assert.deepEqual(run.markets(), ["1", "1", "1"]);
  assert.deepEqual(backOffs(run), []);
});

test("a pending fill backs no market off and is settled before another market is looked at", async () => {
  const run = onMarkets(["1", "2"], () => [atGood], () => false);
  const sent = sendAnswers(run, nodeError(-32603), false);
  await assert.rejects(run.tick(), /TIMEOUT waiting for the fill's outcome/);
  await assert.rejects(run.tick(), /TIMEOUT waiting for the fill's outcome/);
  assert.deepEqual(run.markets(), ["1"]);
  assert.equal(sent.fills, 1);
  assert.deepEqual(backOffs(run), []);
});

/** The estimate of every fill of `maker` (of any maker without one) reverts with the error `signature`. */
function estimateReverts(run: ReturnType<typeof bobWithMakers>, signature: string, maker?: string) {
  const estimate = run.publicClient.estimateContractGas;
  const selector = toFunctionSelector(signature);
  // An error with arguments carries them after the selector.
  const data = (selector + "0".repeat(signature.endsWith("()") ? 0 : 192)) as Hex;
  run.publicClient.estimateContractGas = async (request) => {
    const filling = (request.args?.[0] as { maker?: string } | undefined)?.maker?.toLowerCase();
    if (request.functionName === "fillQuote" && (maker === undefined || filling === maker))
      throw nodeError(3, data);
    return estimate(request);
  };
}
const errorName = (signature: string) => signature.slice(0, signature.indexOf("("));

/** Every error `fillQuote` can revert with whose cause every quote on the market shares. */
const TAKER_SIDE = [
  "CapExceeded()",
  "MarketNotFound()",
  "MarketNotOpen()",
  "MarketClosed()",
  "InvalidQuantity()",
  "ERC20InsufficientAllowance(address,uint256,uint256)",
  "ERC20InsufficientBalance(address,uint256,uint256)",
];
/** Those that come from one quote or its maker. */
const MAKER_SIDE = [
  "InvalidTaker()",
  "InvalidSpec()",
  "InvalidSide()",
  "InvalidPrice()",
  "InvalidQuoteTime()",
  "EpochMismatch()",
  "QuoteAlreadyConsumed()",
  "QuoteAlreadyCancelled()",
  "InvalidSignature()",
  "InsufficientMakerBalance()",
  "InvalidAction()",
  // Raised for a sale only: `sellOne` does not read the table.
  "NoPosition()",
  "CostTooLow()",
];

test("the errors the tests name are the ones fillQuote reverts with", () => {
  const source = readFileSync("contracts/src/protocol/BlinkMarkets.sol", "utf8");
  const from = source.indexOf("function fillQuote(");
  const body = source.slice(from, source.indexOf("function cancelQuote(", from));
  // `MarketNotFound` is reverted by `_market`; `MissingRole` has tests of its own; the ERC-20 errors are the token's.
  const reverted = [...body.matchAll(/revert (\w+)\(\)/g)].map((m) => m[1]!).concat("MarketNotFound");
  const named = [...TAKER_SIDE, ...MAKER_SIDE].map(errorName).filter((n) => !n.startsWith("ERC20"));
  assert.deepEqual([...new Set(reverted)].sort(), [...named, "MissingRole"].sort());
});

for (const signature of TAKER_SIDE)
  test(`${errorName(signature)} at the estimate sets nobody aside, ends the pass and backs the market off`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    estimateReverts(run, signature);
    await run.tick();
    assert.equal(run.approved.length, 1);
    assert.equal(run.rfqs.length, 1);
    assert.equal(run.events("maker_set_aside").length, 0);
    assert.deepEqual(
      run.events("fill_blocked").map((l) => [l.marketId, l.error]),
      [["1", errorName(signature)]],
    );
    assert.deepEqual(backOffs(run), [["1", errorName(signature), 1]]);
    assert.deepEqual(passedOn(run), []);
    assert.deepEqual(run.bob.ctx.state.data.fills, {});
    await run.tick();
    assert.equal(run.rfqs.length, 1, "no RFQ on the skipped tick");
  });

for (const signature of [...MAKER_SIDE, "SomethingElse()"])
  test(`${errorName(signature)} at the estimate sets the maker aside`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    estimateReverts(run, signature, addressOf(bad));
    await run.tick();
    assert.deepEqual(run.events("maker_set_aside").map((l) => l.maker), [addressOf(bad)]);
    assert.equal(run.events("fill_blocked").length, 0);
    assert.equal(run.chain.minted, 10n);
  });

test("a taker-side cause found after a maker was set aside stops the pass there", async () => {
  const run = bobWithMakers(() => [atBad, atBad2, atGood]);
  estimateReverts(run, "CapExceeded()", addressOf(bad2));
  run.refusing.add(addressOf(bad));
  await run.tick();
  assert.equal(run.approved.length, 2);
  assert.deepEqual(run.events("maker_set_aside").map((l) => l.maker), [addressOf(bad)]);
  assert.deepEqual(backOffs(run), [["1", "CapExceeded", 1]]);
});

test("CapExceeded on a full market is still remembered as full, not backed off", async () => {
  const run = bobWithMakers(() => [atBad]);
  estimateReverts(run, "CapExceeded()");
  const client = run.bob.ctx.client as unknown as { createRfq: (request: unknown) => Promise<unknown> };
  const post = client.createRfq;
  client.createRfq = async (request) => {
    const rfq = await post(request);
    run.chain.minted = 10n;
    return rfq;
  };
  await run.tick();
  assert.equal(run.events("market_full").length, 1);
  assert.equal(run.events("fill_blocked").length, 0);
  assert.deepEqual(backOffs(run), []);
});

for (const [who, holds] of [
  ["the maker", true],
  ["the trader", false],
] as const)
  test(`MissingRole when ${who} lacks the role`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    estimateReverts(run, "MissingRole()", addressOf(bad));
    const chainClient = run.bob.ctx.publicClient as unknown as { readContract: (r: Request) => Promise<unknown> };
    const read = chainClient.readContract;
    // The trader held TAKER when the pass began; `holds` says whether it still does.
    chainClient.readContract = async (request) =>
      request.functionName === "hasRole" && run.approved.length > 0 ? holds : read(request);
    await run.tick();
    assert.equal(run.events("maker_set_aside").length, holds ? 1 : 0);
    assert.equal(run.events("fill_blocked").length, holds ? 0 : 1);
    assert.equal(run.chain.minted, holds ? 10n : 0n);
  });

/** The gas limits of the fills that were sent, and an estimate of `gas` for the fills of `maker`. */
function fillGas(run: ReturnType<typeof bobWithMakers>, maker: string, gas: bigint) {
  const estimate = run.publicClient.estimateContractGas;
  run.publicClient.estimateContractGas = async (request) => {
    const plain = await estimate(request);
    return request.functionName === "fillQuote" && (request.args![0] as { maker: string }).maker.toLowerCase() === maker
      ? gas
      : plain;
  };
  const sent: bigint[] = [];
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    if (request.functionName === "fillQuote") sent.push(request.gas!);
    return write(request);
  };
  return sent;
}

test("a wallet that inflates the gas of its fill is set aside, and nothing is sent to it", async () => {
  const run = bobWithMakers(() => [atBad, atGood]);
  const sent = fillGas(run, addressOf(bad), 16_000_000n);
  await run.tick();
  assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
  assert.deepEqual(sent, [125_000n]);
  assert.deepEqual(run.events("maker_set_aside").map((l) => [l.maker, l.reason]), [[addressOf(bad), "FILL_GAS_TOO_HIGH"]]);
  assert.deepEqual(run.bob.ctx.state.data.fills, {});
  assert.equal(run.chain.minted, 10n);
});

test("a fill is sent with the ceiling's gas at most, headroom included", async () => {
  // 25% headroom: 1,200,000 is sent with exactly the ceiling, one more would pass it.
  const at = bobWithMakers(() => [atGood]);
  const sent = fillGas(at, addressOf(good), 1_200_000n);
  await at.tick();
  assert.deepEqual(sent, [MAX_FILL_GAS]);
  const above = bobWithMakers(() => [atGood]);
  const none = fillGas(above, addressOf(good), 1_200_001n);
  await assert.rejects(above.tick(), { message: "NO_USABLE_QUOTE" });
  assert.deepEqual(none, []);
});

test("a market past the first page of the listing is traded", async () => {
  // 100 full markets, then one with room, on the second page.
  const items = [...Array.from({ length: 100 }, (_, i) => open(String(i + 1), "5", "0")), open("101", "100", "0")];
  const { ctx, rfqMarkets } = traderOn([]);
  const asked: unknown[] = [];
  (ctx.client as unknown as { listMarkets: (q: { after?: string; limit: number }) => Promise<unknown> }).listMarkets = async (q) => {
    asked.push(q);
    const rest = items.filter((i) => Number(i.market.marketId) > Number(q.after ?? 0));
    const page = rest.slice(0, q.limit);
    return { items: page, next: rest.length > q.limit ? page.at(-1)!.market.marketId : null };
  };
  await assert.rejects(createTrader({ pollMs: 1, waitMs: { quotes: 50 } })(ctx), BlinkApiError);
  assert.deepEqual(rfqMarkets, ["101"]);
  assert.deepEqual(asked, [{ state: "OPEN", limit: 100 }, { state: "OPEN", limit: 100, after: "100" }]);
});

/** The estimate of a fill of `maker` fails as the node says `error`; the trader holds `balance` wei at 1 gwei a gas. */
function gasRunsOut(run: ReturnType<typeof bobWithMakers>, maker: string, error: Error, balance: bigint) {
  Object.assign(run.publicClient, { getBalance: async () => balance, getGasPrice: async () => 10n ** 9n });
  const estimate = run.publicClient.estimateContractGas;
  run.publicClient.estimateContractGas = async (request) => {
    if (request.functionName === "fillQuote" && (request.args![0] as { maker: string }).maker.toLowerCase() === maker) {
      run.tried.push(maker);
      throw error;
    }
    return estimate(request);
  };
}

// What Base's node and geth answer to an estimate that no gas up to their own limit is enough for.
for (const [code, message] of [
  [-32003, "out of gas: gas required exceeds: 16777216"],
  [-32000, "gas required exceeds allowance (50000000)"],
] as const)
  test(`a wallet that uses up all the gas of an estimate (${code}) is set aside without a wait`, async () => {
    const run = bobWithMakers(() => [atBad, atGood]);
    gasRunsOut(run, addressOf(bad), nodeError(code, undefined, message), 10n ** 18n);
    await run.tick();
    assert.deepEqual(run.tried, [addressOf(bad), addressOf(good)]);
    assert.deepEqual(run.events("maker_set_aside").map((l) => [l.maker, l.reason]), [[addressOf(bad), "FILL_GAS_TOO_HIGH"]]);
    assert.equal(run.events("fill_outcome_unknown").length, 0);
    assert.equal(run.rfqs.length, 1);
    assert.equal(run.chain.minted, 10n);
  });

test("a node limit that the trader's own balance can have set blames no maker", async () => {
  const run = bobWithMakers(() => [atBad]);
  // 1,500,000 gas at twice 1 gwei is 0.003 ETH; the trader holds one wei less.
  gasRunsOut(run, addressOf(bad), nodeError(-32000, undefined, "gas required exceeds allowance (900000)"), 3n * 10n ** 15n - 1n);
  await assert.rejects(run.tick(), /TIMEOUT waiting for the fill's outcome/);
  assert.equal(run.events("maker_set_aside").length, 0);
});

test("the last market of the tenth page is traded, and no eleventh page is asked for", async () => {
  const { ctx, rfqMarkets } = traderOn([]);
  let pages = 0;
  (ctx.client as unknown as { listMarkets: () => Promise<unknown> }).listMarkets = async () => {
    pages++;
    const items = Array.from({ length: 100 }, (_, i) => {
      const id = (pages - 1) * 100 + i + 1;
      return open(String(id), id < 1000 ? "5" : "100", "0");
    });
    return { items, next: String(pages * 100) };
  };
  await assert.rejects(createTrader({ pollMs: 1, waitMs: { quotes: 50 } })(ctx), BlinkApiError);
  assert.deepEqual(rfqMarkets, ["1000"]);
  assert.equal(pages, 10);
});

/** The registry's record of this trader's TAKER role, which a test changes, and what the trader sends for it. */
function withRole(run: ReturnType<typeof bobWithMakers>, role: { held: boolean; stake: bigint }) {
  const chainClient = run.bob.ctx.publicClient as unknown as { readContract: (r: Request) => Promise<unknown> };
  const read = chainClient.readContract;
  chainClient.readContract = async (request) =>
    request.functionName === "hasRole" ? role.held : request.functionName === "roleStake" ? role.stake : read(request);
  const sent: string[] = [];
  const write = run.walletClient.writeContract;
  run.walletClient.writeContract = async (request) => {
    sent.push(request.functionName);
    if (request.functionName === "joinRole") Object.assign(role, { held: true, stake: request.args![1] });
    return write(request);
  };
  return sent;
}
const minStake = (run: ReturnType<typeof bobWithMakers>) => BigInt(run.bob.ctx.deployment.params.minRoleStake);

for (const [what, code, stakeOf] of [
  ["exiting", "ROLE_EXITING", (min: bigint) => min],
  ["slashed below the minimum", "ROLE_STAKE_TOO_LOW", (min: bigint) => min - 1n],
] as const)
  test(`a trader whose role is ${what} sends nothing, says so once, and trades again once it can`, async () => {
    const run = bobWithMakers(() => [atGood]);
    const min = minStake(run);
    const role = { held: false, stake: stakeOf(min) };
    const sent = withRole(run, role);
    for (let i = 0; i < 3; i++) await run.tick();
    assert.deepEqual(sent, []);
    assert.equal(run.rfqs.length, 0);
    assert.deepEqual(
      run.events("role_not_joinable").map((l) => [l.role, l.code, l.stake]),
      [["trader", code, role.stake.toString()]],
    );
    // An exit is withdrawn, and the role joined afresh; a slashed stake is topped up, and the role held again.
    const exiting = code === "ROLE_EXITING";
    Object.assign(role, exiting ? { stake: 0n } : { held: true, stake: min });
    await run.tick();
    assert.deepEqual(sent, [...(exiting ? ["approve", "joinRole"] : []), "approve", "fillQuote"]);
  });

test("a role lost a second time is logged a second time", async () => {
  const run = bobWithMakers(() => [atBad, dear]);
  const role = { held: false, stake: minStake(run) };
  withRole(run, role);
  run.refusing.add(addressOf(bad));
  for (const held of [false, true, false, false]) {
    role.held = held;
    await run.tick();
  }
  assert.deepEqual(run.events("role_not_joinable").map((l) => l.code), ["ROLE_EXITING", "ROLE_EXITING"]);
});

test("a trader that never joined joins once, before its first trade", async () => {
  const run = bobWithMakers(() => [atGood]);
  const sent = withRole(run, { held: false, stake: 0n });
  await run.tick();
  assert.deepEqual(sent, ["approve", "joinRole", "approve", "fillQuote"]);
  assert.equal(run.events("role_not_joinable").length, 0);
});

test("a trader without its role still redeems what it holds", async () => {
  const run = bobWithMakers(() => [atGood]);
  const sent = withRole(run, { held: false, stake: 1n });
  run.bob.ctx.state.data.acted["trader.filled"] = ["7"];
  const client = run.bob.ctx.client as unknown as { getMarket: () => Promise<unknown> };
  client.getMarket = async () => ({ market: { marketId: "7", state: "FINAL", finalOutcome: "YES" } });
  const chainClient = run.bob.ctx.publicClient as unknown as { readContract: (r: Request) => Promise<unknown> };
  const read = chainClient.readContract;
  chainClient.readContract = async (request) => (request.functionName === "hasInterest" ? true : read(request));
  await run.tick();
  assert.deepEqual(sent, ["redeem"]);
});
