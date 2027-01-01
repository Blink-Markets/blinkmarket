import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  encodeFunctionData,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type PublicClient,
  type Hex,
} from "viem";
import { createTokenBucket, transactionLookupLimits } from "../apps/api/src/rate-limit.js";
import { buildApi } from "../apps/api/src/server.js";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.js";
import { postgresIdentityStore } from "../packages/adapters/src/identity-store.js";
import { postgresMarketReadStore } from "../packages/adapters/src/market-read-store.js";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.js";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.js";
import { rpcTxLookup, viemTxLookup } from "../packages/adapters/src/tx-lookup.js";
import { txReceiptReader } from "../packages/adapters/src/tx-receipt-reader.js";
import { postgresTxTrackingStore } from "../packages/adapters/src/tx-tracking-store.js";
import { createIdentityService } from "../packages/application/src/identity.js";
import { createMarketReadService } from "../packages/application/src/market-read.js";
import {
  createTxTracker,
  createTxTrackingService,
} from "../packages/application/src/tx-tracking.js";
import { apiContracts } from "../packages/schemas/src/index.js";
import { UNIT_6 } from "./helpers/units.ts";
import type {
  TrackedTransaction,
  TxObservation,
} from "../packages/ports/src/index.js";
import { fakeProtocolReader } from "./helpers/protocol-reader.js";
import { bindWallet, createTestDatabase, inviteAgent } from "./helpers/database.js";
import { identityFixture } from "./helpers/identity-fixture.js";
import { address, hash, protocolManifest, seedProtocolDeployment } from "./helpers/protocol-index.js";

const manifest = protocolManifest("d1");
const WALLET = "0x" + "11".repeat(20);
const STRANGER = "0x" + "22".repeat(20);
const parse = (method: string, path: string, body: unknown) =>
  apiContracts.find((c) => c.method === method && c.path === path)!.response.parse(body) as any;

async function setup(lookupLimits = transactionLookupLimits()) {
  const t = await createTestDatabase();
  await seedProtocolDeployment(t.pool, "d1", manifest);
  await t.db.query(
    `INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,finalized_number,synced_at)
     VALUES ('d1',10,decode($1,'hex'),1000,10,3,blink.now())`,
    [hash(10).slice(2)],
  );
  const a = await inviteAgent(t, { name: "taker", scopes: ["forecast:write"] });
  const identity = createIdentityService(
    postgresIdentityStore(t.pool),
    identityCrypto,
    "https://blink.example",
  );
  const reader = fakeProtocolReader();
  // The node knows the transactions hash(1) to hash(999) that these tests register.
  const node = {
    lookups: 0,
    exists: async (txHash: string) => {
      node.lookups++;
      const n = BigInt(txHash);
      return n > 0n && n < 1000n;
    },
  };
  // GET /v1/transactions/:txHash is served by the read service; POST by the tracking service.
  const app = buildApi({
    services: [
      createTxTrackingService({
        store: postgresTxTrackingStore(t.pool),
        chain: { exists: (txHash) => node.exists(txHash) },
        identity,
        reader,
        deploymentId: "d1",
        lookupLimits,
      }),
      createMarketReadService({
        store: postgresMarketReadStore(t.pool),
        reader,
        content: { get: async () => null, getUpTo: async () => null },
        deployment: async () => null,
        unit: UNIT_6,
      }),
    ],
  });
  app.log.level = "silent";
  const post = (body: unknown, token = a.apiKey, ip = "127.0.0.1") =>
    app.inject({
      method: "POST",
      remoteAddress: ip,
      url: "/v1/transactions",
      headers: { authorization: "Bearer " + token },
      payload: body as object,
    });
  const get = async (txHash = hash(50)) => {
    const r = await app.inject(
      "/v1/transactions/" + txHash + "?deploymentId=d1",
    );
    assert.equal(r.statusCode, 200, r.body);
    return parse("GET", "/v1/transactions/:txHash", r.json());
  };
  return {
    ...t,
    a,
    reader,
    node,
    post,
    get,
    app,
    async close() {
      await app.close();
      await t.close();
    },
  };
}
const observation = (patch: Partial<TxObservation> = {}): TxObservation => ({
  chainId: 84532,
  transaction: null,
  receipt: null,
  previousCanonical: null,
  finalizedNumber: null,
  ...patch,
});
const included = {
  blockHash: hash(10),
  blockNumber: "10",
  success: true,
  canonical: true,
};
const sent = (patch: Record<string, unknown> = {}) => ({
  from: WALLET,
  to: manifest.generation.markets,
  contract: "markets" as const,
  action: "redeem",
  marketId: "3",
  ...patch,
});

test("transaction hints need a key and a wallet, replay by hash, and cannot set status", async () => {
  const t = await setup();
  try {
    const body = { txHash: hash(50) };
    await t.setRole("blink_api");
    assert.equal((await t.post(body, "invalid")).statusCode, 401);
    const unbound = await t.post(body);
    assert.equal(unbound.statusCode, 403);
    assert.equal(unbound.json().code, "NOT_REGISTERED");
    await bindWallet(t, t.a.agentId, WALLET);
    const first = await t.post(body);
    assert.equal(first.statusCode, 202, first.body);
    parse("POST", "/v1/transactions", first.json());
    assert.equal(first.json().status, "UNKNOWN");
    // The same hash by the same key (in any case) is the same tracking row.
    assert.deepEqual(
      (await t.post({ txHash: body.txHash.toUpperCase().replace("0X", "0x") })).json(),
      first.json(),
    );
    const another = await t.post({ txHash: hash(51) });
    assert.notEqual(another.json().trackingId, first.json().trackingId);
    // Another key cannot take over a tracked hash.
    const other = await inviteAgent(t, { name: "other", scopes: ["rfq:write"] });
    await bindWallet(t, other.agentId, STRANGER);
    const taken = await t.post(body, other.apiKey);
    assert.equal(taken.statusCode, 409);
    assert.equal(taken.json().code, "TX_ALREADY_TRACKED");
    // The caller cannot say what the transaction is or what happened to it.
    for (const bad of [
      { ...body, status: "FINALIZED" },
      { ...body, action: "FILL" },
      { txHash: "0x12" },
      {},
    ])
      assert.equal((await t.post(bad)).statusCode, 400, JSON.stringify(bad));
    assert.equal((await t.post({})).json().details.issues[0].path, "body.txHash");
    const row = await t.get();
    assert.equal(row.status, "UNKNOWN");
    assert.equal(row.rejectReason, null);
    for (const url of [
      "/v1/transactions/" + hash(99) + "?deploymentId=d1",
      "/v1/transactions/" + hash(50) + "?deploymentId=wrong",
    ])
      assert.equal((await t.app.inject(url)).statusCode, 404);
  } finally {
    await t.close();
  }
});

test("a fake or zero transaction hash is refused and stores nothing", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    await t.setRole("blink_api");
    const count = async () =>
      (await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM chain.transactions")).rows[0]!.n;
    for (const txHash of ["0x" + "cd".repeat(32), "0x" + "00".repeat(32)]) {
      const res = await t.post({ txHash });
      assert.notEqual(res.statusCode, 202, txHash + " " + res.body);
      assert.ok(
        res.statusCode === 400 || res.statusCode === 404,
        txHash + " " + res.statusCode + " " + res.body,
      );
      assert.equal(typeof res.json().code, "string");
      assert.notEqual(res.json().code, undefined);
    }
    assert.equal(await count(), 0);
  } finally {
    await t.close();
  }
});

test("a hash the node does not know yet, or cannot be asked about, is retryable; a tracked one is not asked again", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    await t.setRole("blink_api");
    const known = t.node.exists;
    // A transaction sent a moment ago may not have reached the node: the client's retry finds it.
    t.node.exists = async () => false;
    const early = await t.post({ txHash: hash(50) });
    assert.deepEqual([early.statusCode, early.json().code, early.json().retryable], [404, "NOT_FOUND", true]);
    assert.equal(early.json().details.reason, "TRANSACTION_NOT_FOUND");
    assert.equal(early.headers["retry-after"], "2");
    // No answer from the node says nothing about the hash.
    t.node.exists = async () => {
      throw new Error("https://rpc.example/secret failed");
    };
    const down = await t.post({ txHash: hash(50) });
    assert.deepEqual([down.statusCode, down.json().code, down.json().retryable], [503, "CHAIN_UNAVAILABLE", true]);
    assert.ok(!down.body.includes("rpc.example"));
    t.node.exists = known;
    const first = await t.post({ txHash: hash(50) });
    assert.equal(first.statusCode, 202, first.body);
    assert.equal(t.node.lookups, 1);
    // A dropped transaction keeps its tracking row, and its registration still replays.
    t.node.exists = async () => false;
    const again = await t.post({ txHash: hash(50) });
    assert.equal(again.statusCode, 202, again.body);
    assert.deepEqual(again.json(), first.json());
  } finally {
    await t.close();
  }
});

test("the transaction lookup takes only the node's own not-found for a no", async () => {
  const lookup = (getTransaction: () => Promise<unknown>) =>
    viemTxLookup({ getTransaction } as unknown as PublicClient);
  assert.equal(await lookup(async () => ({ blockNumber: null })).exists(hash(1)), true);
  assert.equal(
    await lookup(async () => {
      throw new TransactionNotFoundError({ hash: hash(1) as Hex });
    }).exists(hash(1)),
    false,
  );
  await assert.rejects(
    lookup(async () => {
      throw new Error("TIMEOUT");
    }).exists(hash(1)),
    /TIMEOUT/,
  );
  await assert.rejects(rpcTxLookup(undefined).exists(hash(1)), /RPC_NOT_CONFIGURED/);
});

/** A second and further keys, each with its own wallet. */
async function anotherKey(t: Awaited<ReturnType<typeof setup>>, name: string, wallet: string) {
  const agent = await inviteAgent(t, { name, scopes: ["forecast:write"] });
  await bindWallet(t, agent.agentId, wallet);
  return agent.apiKey;
}
const UNKNOWN_HASH = "0x" + "cd".repeat(32);

test("a key over its lookup limit is 429 with Retry-After and the node is not asked", async () => {
  let clock = 0;
  const t = await setup({
    perKey: createTokenBucket({ capacity: 2, refillPerSecond: 0.5, now: () => clock }),
    perIp: createTokenBucket({ capacity: 100, refillPerSecond: 1, now: () => clock }),
  });
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    const other = await anotherKey(t, "other", STRANGER);
    await t.setRole("blink_api");
    // A known hash and an unknown one both cost a lookup.
    assert.equal((await t.post({ txHash: hash(50) })).statusCode, 202);
    assert.equal((await t.post({ txHash: UNKNOWN_HASH })).statusCode, 404);
    assert.equal(t.node.lookups, 2);
    for (const txHash of [UNKNOWN_HASH, hash(51)]) {
      const limited = await t.post({ txHash });
      assert.deepEqual(
        [limited.statusCode, limited.json().code, limited.json().retryable],
        [429, "RATE_LIMITED", true],
      );
      assert.equal(limited.headers["retry-after"], "2");
    }
    assert.equal(t.node.lookups, 2);
    // A tracked hash needs no lookup, so it still replays; another key has its own allowance.
    assert.equal((await t.post({ txHash: hash(50) })).statusCode, 202);
    assert.equal(t.node.lookups, 2);
    assert.equal((await t.post({ txHash: hash(52) }, other)).statusCode, 202);
    // Waiting as long as Retry-After says is enough.
    clock += 2000;
    assert.equal((await t.post({ txHash: hash(51) })).statusCode, 202);
    assert.equal(t.node.lookups, 4);
  } finally {
    await t.close();
  }
});

test("the lookup limit is per key, not per agent: a second key of one agent has its own allowance", async () => {
  const now = () => 0;
  const t = await setup({
    perKey: createTokenBucket({ capacity: 1, refillPerSecond: 1, now }),
    perIp: createTokenBucket({ capacity: 100, refillPerSecond: 1, now }),
  });
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    const { apiKey: second } = await identityFixture(t.pool).issue(t.a.agentId, { scopes: ["forecast:write"], reason: "second key" });
    await t.setRole("blink_api");
    const statuses = [];
    for (const key of [t.a.apiKey, t.a.apiKey, second, second]) statuses.push((await t.post({ txHash: UNKNOWN_HASH }, key)).statusCode);
    assert.deepEqual(statuses, [404, 429, 404, 429]);
  } finally {
    await t.close();
  }
});

test("keys on one IP share its lookup limit, and a key over its own limit does not spend it", async () => {
  const now = () => 0;
  const t = await setup({
    perKey: createTokenBucket({ capacity: 2, refillPerSecond: 1, now }),
    perIp: createTokenBucket({ capacity: 3, refillPerSecond: 0.25, now }),
  });
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    const second = await anotherKey(t, "second", STRANGER);
    const third = await anotherKey(t, "third", "0x" + "33".repeat(20));
    await t.setRole("blink_api");
    // Five requests of one key: two lookups, and three refusals that leave the IP's allowance alone.
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await t.post({ txHash: UNKNOWN_HASH })).statusCode);
    assert.deepEqual(statuses, [404, 404, 429, 429, 429]);
    assert.equal((await t.post({ txHash: UNKNOWN_HASH }, second)).statusCode, 404);
    const limited = await t.post({ txHash: UNKNOWN_HASH }, third);
    assert.deepEqual([limited.statusCode, limited.json().code], [429, "RATE_LIMITED"]);
    assert.equal(limited.headers["retry-after"], "4");
    assert.equal(t.node.lookups, 3);
    // The same key from another address is served.
    assert.equal((await t.post({ txHash: UNKNOWN_HASH }, third, "127.0.0.2")).statusCode, 404);
  } finally {
    await t.close();
  }
});

test("the served limits are 30 lookups a minute per key and 120 per IP, each with that burst", () => {
  let clock = 0;
  const limits = transactionLookupLimits(() => clock);
  for (const [limiter, perMinute] of [
    [limits.perKey, 30],
    [limits.perIp, 120],
  ] as const) {
    const accepted = () => {
      let n = 0;
      while (limiter.take("one").allowed) n++;
      return n;
    };
    assert.equal(accepted(), perMinute);
    clock += 60_000;
    assert.equal(accepted(), perMinute);
  }
});

test("a node that refuses a lookup is asked once, not again", async () => {
  let requests = 0;
  const node = createServer((request, response) => {
    requests++;
    request.resume();
    response.writeHead(429).end();
  });
  await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
    await assert.rejects(rpcTxLookup(url).exists(hash(1)));
    assert.equal(requests, 1);
  } finally {
    node.closeAllConnections();
    await new Promise((resolve) => node.close(resolve));
  }
});

test("a lookup whose answer stops halfway fails within seconds and leaves no request open", { timeout: 14_000 }, async () => {
  let abandoned: Promise<unknown> | undefined;
  const node = createServer((request, response) => {
    request.resume();
    abandoned = once(response, "close");
    response.writeHead(200, { "content-type": "application/json" }).write('{"jsonrpc":');
  });
  await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
    await assert.rejects(rpcTxLookup(url).exists(hash(1)));
    await abandoned;
  } finally {
    node.closeAllConnections();
    await new Promise((resolve) => node.close(resolve));
  }
});

test("a transaction hint is refused while the index is stale and stores nothing", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    const count = async () =>
      (await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM chain.transactions")).rows[0]!.n;
    t.reader.set({ health: { headBlock: 100, indexedBlock: 10, lagSeconds: 31, stale: true } });
    const stale = await t.post({ txHash: hash(50) });
    assert.deepEqual([stale.statusCode, stale.json().code, stale.json().retryable], [503, "INDEX_STALE", true]);
    assert.equal(await count(), 0);
    t.reader.set({ health: { headBlock: 100, indexedBlock: 100, lagSeconds: 0, stale: false } });
    assert.equal((await t.post({ txHash: hash(50) })).statusCode, 202);
    assert.equal(await count(), 1);
  } finally {
    await t.close();
  }
});

test("tracker decodes the action and projects a fill's market id", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    await t.post({ txHash: hash(50) });
    const tracker = createTxTracker({
      store: postgresTxTrackingStore(t.pool),
      reader: {
        async read() {
          return observation({
            transaction: sent({ action: "fillQuote", marketId: "7" }),
            receipt: included,
          });
        },
      },
      async manifest() {
        return manifest;
      },
    });
    await t.setRole("blink_indexer");
    assert.equal(await tracker.trackOnce(), 1);
    await t.setRole("blink_api");
    assert.equal((await t.get()).status, "INCLUDED");
    const row = await t.db.query<{ market_id: string; action: string }>(
      "SELECT market_id::text,action FROM chain.transactions",
    );
    assert.deepEqual(row.rows[0], { market_id: "7", action: "fillQuote" });
  } finally {
    await t.close();
  }
});

test("tracker rejects sender, target and action mismatches and stops polling rejected hints", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    const cases = [
      { reason: "SENDER_MISMATCH", change: { from: STRANGER } },
      // Not the generation, faucet or anchor (for instance the bUSD token): no contract name.
      { reason: "TARGET_MISMATCH", change: { to: manifest.shared.busd, contract: null } },
      // A contract of the generation, but calldata that matches no function of its ABI.
      { reason: "ACTION_MISMATCH", change: { action: null } },
    ];
    for (const [i] of cases.entries()) await t.post({ txHash: hash(70 + i) });
    let calls = 0;
    const tracker = createTxTracker({
      store: postgresTxTrackingStore(t.pool),
      reader: {
        async read(row) {
          calls++;
          const c = cases[Number(BigInt(row.txHash)) - 70]!;
          return observation({ transaction: sent(c.change) });
        },
      },
      async manifest() {
        return manifest;
      },
    });
    await t.setRole("blink_indexer");
    await tracker.trackOnce();
    assert.equal(await tracker.trackOnce(), 0);
    assert.equal(calls, cases.length);
    await t.setRole("blink_api");
    for (const [i, c] of cases.entries()) {
      const got = await t.get(hash(70 + i));
      assert.equal(got.rejectReason, c.reason);
      assert.equal(got.status, "UNKNOWN");
      assert.equal(got.chainCursor, null);
    }
  } finally {
    await t.close();
  }
});

test("unknown, reverted, reorged and re-included receipts retain correct confirmation states", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    await t.post({ txHash: hash(50) });
    let current = observation();
    const tracker = createTxTracker({
      store: postgresTxTrackingStore(t.pool),
      reader: {
        async read() {
          return current;
        },
      },
      async manifest() {
        return manifest;
      },
    });
    const run = async (hashOf = hash(50)) => {
      await t.setRole("blink_indexer");
      await tracker.trackOnce();
      await t.setRole("blink_api");
      return t.get(hashOf);
    };
    assert.equal((await run()).status, "UNKNOWN");
    current = observation({ transaction: sent() });
    assert.equal((await run()).status, "UNKNOWN");
    current = observation({ transaction: sent(), receipt: included });
    assert.equal((await run()).status, "INCLUDED");
    current = observation({ previousCanonical: false });
    const reorged = await run();
    assert.equal(reorged.status, "REORGED");
    assert.equal(reorged.chainCursor.finality, "UNKNOWN");
    assert.equal((await run()).status, "REORGED");
    current = observation({
      transaction: sent(),
      receipt: { ...included, blockHash: hash(11), blockNumber: "11" },
      previousCanonical: false,
    });
    assert.equal((await run()).status, "INCLUDED");
    current = observation({
      transaction: sent(),
      receipt: { ...included, blockHash: hash(11), blockNumber: "11" },
      previousCanonical: true,
      finalizedNumber: "11",
    });
    const final = await run();
    assert.equal(final.status, "FINALIZED");
    assert.equal(final.chainCursor.blockHash, hash(11));
    assert.equal(final.chainCursor.finality, "FINALIZED");
    await t.setRole("blink_api");
    await t.post({ txHash: hash(51) });
    current = observation({
      transaction: sent(),
      receipt: { ...included, success: false },
    });
    assert.equal((await run(hash(51))).status, "REVERTED");
  } finally {
    await t.close();
  }
});

test("tracker refuses mainnet and wrong-chain observations without changing the hint", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    await t.post({ txHash: hash(50) });
    for (const chainId of [8453, 1]) {
      const tracker = createTxTracker({
        store: postgresTxTrackingStore(t.pool),
        reader: {
          async read() {
            return observation({ chainId });
          },
        },
        async manifest() {
          return manifest;
        },
      });
      await assert.rejects(
        tracker.trackOnce(),
        chainId === 8453 ? /MAINNET_REFUSED/ : /DEPLOYMENT_MISMATCH/,
      );
      assert.equal((await t.get()).status, "UNKNOWN");
    }
  } finally {
    await t.close();
  }
});

test("transaction table enforces least privilege and version CAS prevents stale overwrite", async () => {
  const t = await setup();
  try {
    await bindWallet(t, t.a.agentId, WALLET);
    await t.post({ txHash: hash(50) });
    const store = postgresTxTrackingStore(t.pool);
    await t.setRole("blink_api");
    await assert.rejects(
      t.db.exec("UPDATE chain.transactions SET status='FINALIZED'"),
      /permission denied/,
    );
    await assert.rejects(
      t.db.exec("DELETE FROM chain.transactions"),
      /permission denied/,
    );
    await t.setRole("blink_worker");
    assert.equal(
      (await t.db.query("SELECT * FROM chain.transactions")).rows.length,
      1,
    );
    await assert.rejects(
      t.db.exec("UPDATE chain.transactions SET status='FINALIZED'"),
      /permission denied/,
    );
    await t.setRole("blink_indexer");
    await assert.rejects(
      t.db.exec(
        "UPDATE chain.transactions SET wallet=decode('" + "44".repeat(20) + "','hex')",
      ),
      /permission denied/,
    );
    await assert.rejects(
      t.db.exec("DELETE FROM chain.transactions"),
      /permission denied/,
    );
    const row = (await store.pending(50))[0]!;
    assert.equal(
      await store.update(row, { ...row, action: "redeem", status: "INCLUDED" }),
      true,
    );
    assert.equal(
      await store.update(row, { ...row, status: "REVERTED" }),
      false,
    );
    await t.setRole("blink_api");
    assert.equal((await t.get()).status, "INCLUDED");
  } finally {
    await t.close();
  }
});

// The receipt adapter is exercised against deterministic RPC data, including real ABI bytes.
test("receipt reader decodes calldata by contract from the protocol ABI and checks canonical hashes", async () => {
  const q = {
    marketId: 123n,
    specHash: hash(1) as Hex,
    maker: address(5) as Hex,
    taker: WALLET as Hex,
    side: 0,
    quantity: 2n,
    priceBps: 5000,
    validAfter: 10n,
    expiresAt: 40n,
    nonce: 1n,
    epoch: 0n,
  };
  const row: TrackedTransaction = {
    id: "test",
    deploymentId: "d1",
    txHash: hash(50),
    agentId: "agent",
    wallet: WALLET,
    action: null,
    marketId: null,
    status: "UNKNOWN",
    rejectReason: null,
    receiptBlockHash: hash(9),
    receiptBlockNumber: "9",
    version: "0",
  };
  let to: string = manifest.generation.markets;
  let input: Hex = encodeFunctionData({
    abi: protocolAbi.markets,
    functionName: "fillQuote",
    args: [q, "0x1234"],
  });
  let missing = false;
  let chainId = 84532;
  let canonicalHash = hash(10);
  let finality = true;
  const client = {
    async getChainId() {
      return chainId;
    },
    async getTransaction() {
      if (missing)
        throw new TransactionNotFoundError({ hash: row.txHash as Hex });
      return { hash: row.txHash, chainId, from: WALLET, to, input };
    },
    async getTransactionReceipt() {
      if (missing)
        throw new TransactionReceiptNotFoundError({ hash: row.txHash as Hex });
      return {
        transactionHash: row.txHash,
        blockHash: hash(10),
        blockNumber: 10n,
        status: "success",
      };
    },
    async getBlock(args: { blockTag?: string; blockNumber?: bigint }) {
      if (args.blockTag && !finality) throw new Error("Unsupported tag");
      return { number: args.blockNumber ?? 5n, hash: canonicalHash };
    },
  } as unknown as PublicClient;
  const reader = txReceiptReader(client);
  let o = await reader.read(row, manifest);
  assert.deepEqual(
    [o.transaction!.contract, o.transaction!.action, o.transaction!.marketId],
    ["markets", "fillQuote", "123"],
  );
  assert.equal(o.receipt!.canonical, true);
  assert.equal(o.previousCanonical, false);
  assert.equal(o.finalizedNumber, "5");
  input = encodeFunctionData({ abi: protocolAbi.markets, functionName: "redeem", args: [456n] });
  o = await reader.read(row, manifest);
  assert.deepEqual([o.transaction!.action, o.transaction!.marketId], ["redeem", "456"]);
  // Every contract of the generation, the faucet and the anchor is recognized by its address...
  const cases: [string, "registry" | "faucet" | "anchor" | "resolution", Hex, string][] = [
    [
      manifest.generation.registry,
      "registry",
      encodeFunctionData({ abi: protocolAbi.registry, functionName: "joinRole", args: [2, 100n] } as never),
      "joinRole",
    ],
    [manifest.shared.faucet, "faucet", encodeFunctionData({ abi: p2Alpha1Abi.faucet, functionName: "claim" }), "claim"],
    [
      manifest.shared.anchor,
      "anchor",
      encodeFunctionData({ abi: protocolAbi.anchor, functionName: "anchor", args: [hash(3) as Hex] }),
      "anchor",
    ],
  ];
  for (const [target, contract, data, action] of cases) {
    to = target.toUpperCase().replace("0X", "0x");
    input = data;
    o = await reader.read(row, manifest);
    assert.deepEqual([o.transaction!.contract, o.transaction!.action], [contract, action]);
    assert.equal(o.transaction!.marketId, undefined);
  }
  // ...calldata of another contract's ABI matches nothing here...
  to = manifest.generation.markets;
  input = encodeFunctionData({ abi: p2Alpha1Abi.faucet, functionName: "claim" });
  assert.equal((await reader.read(row, manifest)).transaction!.action, null);
  input = "0x12345678";
  assert.equal((await reader.read(row, manifest)).transaction!.action, null);
  // ...and any other target (here bUSD) is not a tracked contract at all.
  to = manifest.shared.busd;
  o = await reader.read(row, manifest);
  assert.deepEqual([o.transaction!.contract, o.transaction!.action], [null, null]);
  to = manifest.generation.markets;
  canonicalHash = hash(99);
  finality = false;
  o = await reader.read(row, manifest);
  assert.equal(o.receipt!.canonical, false);
  assert.equal(o.finalizedNumber, null);
  missing = true;
  o = await reader.read(row, manifest);
  assert.equal(o.transaction, null);
  assert.equal(o.receipt, null);
  chainId = 8453;
  await assert.rejects(reader.read(row, manifest), /MAINNET_REFUSED/);
});
