import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, hashTypedData, serializeErc6492Signature, type Hex } from "viem";
import { createTokenBucket, signatureCheckLimits } from "../apps/api/src/rate-limit.js";
import { buildApi } from "../apps/api/src/server.js";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.js";
import { postgresIdentityStore } from "../packages/adapters/src/identity-store.js";
import { postgresRfqStore } from "../packages/adapters/src/rfq-store.js";
import { createIdentityService } from "../packages/application/src/identity.js";
import { createRfqService } from "../packages/application/src/rfq-relay.js";
import {
  apiContracts,
  presets,
  quoteTypes,
  type ProtocolAccount,
  type ProtocolMarket,
  type RoleName,
} from "../packages/schemas/src/index.js";
import { bindWallet, createTestDatabase, inviteAgent } from "./helpers/database.js";
import { identityFixture } from "./helpers/identity-fixture.js";
import { fakeProtocolReader } from "./helpers/protocol-reader.js";
import { testAccounts } from "./helpers/protocol-fixture.js";
import { hash, seedProtocolDeployment } from "./helpers/protocol-index.js";
import { fakeSignatureVerifier } from "./helpers/signature-verifier.js";
import { UNIT_18, UNIT_6 } from "./helpers/units.ts";

const NOW = 1_000_000;
const CLOSE_AT = NOW + 600;
const MARKETS = "0x" + "11".repeat(20);
const SPEC_HASH = hash(77);
const WALLET_MAKER = "0x00000000000000000000000000000000000c0de1";
const ERC6492_MAGIC = "6492".repeat(16);

const roleHolder = (address: string, roles: RoleName[]): ProtocolAccount => ({
  address: address.toLowerCase(),
  registered: true,
  roles: Object.fromEntries(
    roles.map((role) => [
      role,
      {
        stakeMicros: presets.alpha.minRoleStake,
        active: true,
        exitRequestedAt: null,
        openObligations: 0,
      },
    ]),
  ) as ProtocolAccount["roles"],
  credit: {} as ProtocolAccount["credit"],
});
const market = (patch: Partial<ProtocolMarket> = {}): ProtocolMarket => ({
  marketId: "1",
  creator: "0x" + "c1".repeat(20),
  class: "A",
  state: "OPEN",
  templateId: hash(5),
  specHash: SPEC_HASH,
  specUri: "https://blink.example/v1/content/" + SPEC_HASH,
  replay: false,
  openAt: NOW - 100,
  closeAt: CLOSE_AT,
  proposalDeadline: CLOSE_AT + 100,
  hardDeadline: CLOSE_AT + 200,
  maxPairs: "1000",
  mintedPairs: "0",
  escrowMicros: "0",
  feePoolMicros: "0",
  finalOutcome: null,
  feesDistributed: false,
  creationChallenged: false,
  ...patch,
});

async function fixture(
  unit: bigint = UNIT_6,
  feeRules: { feeBps?: number; makerFeeShareBps?: number } = {},
  rules: "current" | "p2-alpha-1" = "current",
  signatureLimits = signatureCheckLimits(),
) {
  const t = await createTestDatabase();
  const { taker, taker2, maker, proposer, trader } = testAccounts;
  const keyed = async (name: string, address: string, scopes = ["rfq:write"]) => {
    const agent = await inviteAgent(t, { name, scopes });
    await bindWallet(t, agent.agentId, address);
    return agent;
  };
  await seedProtocolDeployment(t.pool, "d1");
  const agents = {
    taker: await keyed("taker", taker.address),
    taker2: await keyed("taker2", taker2.address),
    maker: await keyed("maker", maker.address),
    maker2: await keyed("maker2", proposer.address),
    wallet: await keyed("wallet", WALLET_MAKER),
    // Holds both roles but only a forecast key.
    scopeless: await keyed("scopeless", "0x" + "dd".repeat(20), ["forecast:write"]),
  };
  await t.setRole("blink_api");
  const reader = fakeProtocolReader({
    accounts: [
      roleHolder(taker.address, ["TRADER"]),
      roleHolder(taker2.address, ["TRADER"]),
      roleHolder(maker.address, ["MAKER"]),
      roleHolder(proposer.address, ["MAKER"]),
      roleHolder(WALLET_MAKER, ["MAKER"]),
      roleHolder("0x" + "dd".repeat(20), ["TRADER", "MAKER"]),
    ],
    markets: [market()],
    makers: [maker.address, proposer.address, WALLET_MAKER].map((address) => ({
      address: address.toLowerCase(),
      freeMicros: "100000000",
      epoch: "0",
    })),
  });
  const verifier = fakeSignatureVerifier({
    contractWallets: { [WALLET_MAKER]: trader.address },
  });
  let clock = NOW;
  // The signature check is the slow step: this runs while it is pending, as time and the index move on.
  const hooks: { whileVerifying?: () => void; storeSkew: number } = { storeSkew: 0 };
  const checks = { asked: 0 };
  const slowVerifier = {
    ...verifier,
    verifyTypedData: async (args: Parameters<typeof verifier.verifyTypedData>[0]) => {
      checks.asked++;
      const result = await verifier.verifyTypedData(args);
      hooks.whileVerifying?.();
      return result;
    },
  };
  const app = buildApi({
    services: [
      createRfqService({
        store: postgresRfqStore(t.pool, "d1", () => clock + hooks.storeSkew),
        identity: createIdentityService(
          postgresIdentityStore(t.pool),
          identityCrypto,
          "https://blink.example",
        ),
        reader,
        verifier: slowVerifier,
        signatureLimits,
        deployment: { markets: MARKETS, rules, maxFillShares: 100, unit, tradeRole: "TRADER", ...feeRules },
        now: () => clock,
      }),
    ],
  });
  app.log.level = "silent";
  const as = (agent: { apiKey: string }) => ({
    authorization: "Bearer " + agent.apiKey,
  });
  const call = (
    method: "GET" | "POST",
    url: string,
    agent: { apiKey: string } | null,
    payload?: unknown,
  ) =>
    app.inject({
      method,
      url,
      headers: agent ? as(agent) : {},
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const rfqBody = { marketId: "1", side: "YES", quantity: "10" };
  const openRfq = async (body: object = rfqBody, agent = agents.taker) => {
    const res = await call("POST", "/v1/rfqs", agent, body);
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { rfqId: string; expiresAt: number };
  };
  const quoteFields = (
    maker: string,
    patch: Record<string, string> = {},
    taker = testAccounts.taker.address,
  ) => ({
    marketId: "1",
    specHash: SPEC_HASH,
    maker,
    taker,
    side: "0",
    quantity: "10",
    priceBps: "6000",
    validAfter: String(clock),
    expiresAt: String(clock + 30),
    nonce: "1",
    epoch: "0",
    ...patch,
  });
  const messageOf = (q: ReturnType<typeof quoteFields>) => ({
    marketId: BigInt(q.marketId),
    specHash: q.specHash as Hex,
    maker: q.maker as Hex,
    taker: q.taker as Hex,
    side: Number(q.side),
    quantity: BigInt(q.quantity),
    priceBps: Number(q.priceBps),
    validAfter: BigInt(q.validAfter),
    expiresAt: BigInt(q.expiresAt),
    nonce: BigInt(q.nonce),
    epoch: BigInt(q.epoch),
    action: 0,
    minCost: 0n,
  });
  const domain = (version = "0.3") => ({
    name: "Blink RFQ",
    version,
    chainId: 84532,
    verifyingContract: MARKETS as Hex,
  });
  const digestOf = (q: ReturnType<typeof quoteFields>) =>
    hashTypedData({
      domain: domain(),
      types: quoteTypes,
      primaryType: "Quote",
      message: messageOf(q),
    });
  const sign = (
    signer: { signTypedData: (a: never) => Promise<Hex> },
    q: ReturnType<typeof quoteFields>,
  ) =>
    signer.signTypedData({
      domain: domain(),
      types: quoteTypes,
      primaryType: "Quote",
      message: messageOf(q),
    } as never);
  const post = async (
    rfqId: string,
    agent: { apiKey: string },
    q: ReturnType<typeof quoteFields>,
    signer: { signTypedData: (a: never) => Promise<Hex> },
  ) =>
    call("POST", `/v1/rfqs/${rfqId}/quotes`, agent, {
      quote: q,
      signature: await sign(signer, q),
    });
  const stored = async () => ({
    rfqs: (await t.db.query("SELECT count(*)::int AS n FROM rfq.requests")).rows[0] as { n: number },
    quotes: (await t.db.query("SELECT count(*)::int AS n FROM rfq.quotes")).rows[0] as { n: number },
  });
  return {
    t,
    app,
    reader,
    verifier,
    agents,
    call,
    openRfq,
    quoteFields,
    digestOf,
    sign,
    post,
    stored,
    hooks,
    checks,
    setClock: (seconds: number) => {
      clock = seconds;
    },
    async close() {
      await app.close();
      await t.close();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const { maker, taker, taker2, proposer, trader } = testAccounts;
const contract = (method: string, path: string) =>
  apiContracts.find((c) => c.method === method && c.path === path)!;
const nothingStored = async (f: Fixture, rfqs = 1, quotes = 0) => {
  const s = await f.stored();
  assert.deepEqual([s.rfqs.n, s.quotes.n], [rfqs, quotes]);
};

test("rfq refuses non-OPEN market", async () => {
  const f = await fixture();
  try {
    for (const patch of [
      { state: "PENDING" },
      { state: "PROPOSED" },
      { state: "CANCELLED" },
      { closeAt: NOW }, // closed: now < closeAt no longer holds
    ] as const) {
      f.reader.set({ markets: [market(patch)] });
      const res = await f.call("POST", "/v1/rfqs", f.agents.taker, {
        marketId: "1",
        side: "YES",
        quantity: "10",
      });
      assert.equal(res.statusCode, 409, JSON.stringify(patch));
      assert.equal(res.json().code, "MARKET_NOT_TRADABLE");
    }
    f.reader.set({ markets: [] });
    const missing = await f.call("POST", "/v1/rfqs", f.agents.taker, rfqBody());
    assert.equal(missing.statusCode, 404);
    await nothingStored(f, 0);
    f.reader.set({ markets: [market()] });
    const ok = await f.call("POST", "/v1/rfqs", f.agents.taker, rfqBody());
    assert.equal(ok.statusCode, 201, ok.body);
    contract("POST", "/v1/rfqs").response.parse(ok.json());
    assert.equal(ok.json().expiresAt, NOW + 30);
  } finally {
    await f.close();
  }
});
const rfqBody = () => ({ marketId: "1", side: "YES", quantity: "10" });

test("rfq enforces scope, role and quantity", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.call("POST", "/v1/rfqs", null, rfqBody())).statusCode, 401);
    const noScope = await f.call("POST", "/v1/rfqs", f.agents.scopeless, rfqBody());
    assert.deepEqual([noScope.statusCode, noScope.json().code], [403, "SCOPE_DENIED"]);
    // A maker without the TRADER role cannot request.
    const wrongRole = await f.call("POST", "/v1/rfqs", f.agents.maker, rfqBody());
    assert.deepEqual([wrongRole.statusCode, wrongRole.json().code], [403, "ROLE_REQUIRED"]);
    for (const quantity of ["0", "101", "-1", "1.5"]) {
      const res = await f.call("POST", "/v1/rfqs", f.agents.taker, { ...rfqBody(), quantity });
      assert.equal(res.statusCode, 400, quantity);
    }
    const noSide = await f.call("POST", "/v1/rfqs", f.agents.taker, { ...rfqBody(), side: undefined });
    assert.equal(noSide.json().details.issues[0].path, "body.side");
    const noQuote = await f.call("POST", `/v1/rfqs/${crypto.randomUUID()}/quotes`, f.agents.maker, {});
    assert.equal(noQuote.json().details.issues[0].path, "body.quote");
    assert.equal(
      (await f.call("POST", "/v1/rfqs", f.agents.taker, { ...rfqBody(), quantity: "100" })).statusCode,
      201,
    );
    // Makers see RFQs; takers do not.
    assert.equal((await f.call("GET", "/v1/rfqs", f.agents.taker)).json().code, "ROLE_REQUIRED");
    const listed = await f.call("GET", "/v1/rfqs", f.agents.maker);
    assert.equal(listed.statusCode, 200, listed.body);
    contract("GET", "/v1/rfqs").response.parse(listed.json());
    assert.equal(listed.json().items[0].taker, taker.address.toLowerCase());
    assert.equal(listed.json().items[0].specHash, SPEC_HASH);
  } finally {
    await f.close();
  }
});

test("a taker holds at most five open rfqs, and an rfq closes after 30 seconds", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 5; i++) await f.openRfq();
    const sixth = await f.call("POST", "/v1/rfqs", f.agents.taker, rfqBody());
    assert.deepEqual([sixth.statusCode, sixth.json().code], [409, "RFQ_LIMIT_REACHED"]);
    await nothingStored(f, 5);
    // Another taker is unaffected.
    await f.openRfq(rfqBody(), f.agents.taker2);
    // The open list pages, oldest first.
    const page = await f.call("GET", "/v1/rfqs?limit=4", f.agents.maker);
    assert.equal(page.json().items.length, 4);
    assert.ok(page.json().next);
    const rest = await f.call("GET", `/v1/rfqs?limit=4&after=${page.json().next}`, f.agents.maker);
    assert.equal(rest.json().items.length, 2);
    assert.equal(rest.json().next, null);
    // After 30 seconds they are closed and no longer listed or counted.
    f.setClock(NOW + 30);
    assert.equal((await f.call("GET", "/v1/rfqs", f.agents.maker)).json().items.length, 0);
    assert.equal((await f.call("POST", "/v1/rfqs", f.agents.taker, rfqBody())).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("a valid quote is accepted and stored for the rfq", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    const res = await f.post(rfqId, f.agents.maker, q, maker);
    assert.equal(res.statusCode, 201, res.body);
    contract("POST", "/v1/rfqs/:id/quotes").response.parse(res.json());
    assert.equal(res.json().digest, f.digestOf(q));
    // A closed RFQ takes no quote; an unknown one is not found.
    f.setClock(NOW + 30);
    const late = await f.post(rfqId, f.agents.maker2, f.quoteFields(proposer.address), proposer);
    assert.deepEqual([late.statusCode, late.json().code], [409, "RFQ_CLOSED"]);
    const unknown = await f.post(crypto.randomUUID(), f.agents.maker, q, maker);
    assert.equal(unknown.statusCode, 404);
  } finally {
    await f.close();
  }
});

test("on p2-alpha-1 the relay takes the quote of 11 fields under domain 0.2, and no other", async () => {
  const f = await fixture(UNIT_6, {}, "p2-alpha-1");
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    // Written out: the deployed contract hashes these fields and no more.
    const signature = await maker.signTypedData({
      domain: { name: "Blink RFQ", version: "0.2", chainId: 84532, verifyingContract: MARKETS as Hex },
      types: {
        Quote: [
          { name: "marketId", type: "uint256" },
          { name: "specHash", type: "bytes32" },
          { name: "maker", type: "address" },
          { name: "taker", type: "address" },
          { name: "side", type: "uint8" },
          { name: "quantity", type: "uint64" },
          { name: "priceBps", type: "uint16" },
          { name: "validAfter", type: "uint64" },
          { name: "expiresAt", type: "uint64" },
          { name: "nonce", type: "uint256" },
          { name: "epoch", type: "uint256" },
        ],
      },
      primaryType: "Quote",
      message: {
        marketId: 1n, specHash: SPEC_HASH as Hex, maker: maker.address, taker: taker.address, side: 0,
        quantity: 10n, priceBps: 6000, validAfter: BigInt(NOW), expiresAt: BigInt(NOW + 30), nonce: 1n, epoch: 0n,
      },
    });
    const post = (quote: object, signed: Hex) => f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote, signature: signed });
    // The digest cannot hold the later fields, so a quote that names them is refused, even with their opening values.
    for (const patch of [{ action: "0" }, { minCost: "0" }]) {
      const named = await post({ ...q, ...patch }, signature);
      assert.deepEqual([named.json().code, named.json().details], ["QUOTE_MISMATCH", { field: "action" }]);
    }
    const later = await post(q, await f.sign(maker as never, q));
    assert.equal(later.json().code, "INVALID_QUOTE_SIGNATURE", "signed for the current contracts");
    const accepted = await post(q, signature);
    assert.equal(accepted.statusCode, 201, accepted.body);
  } finally {
    await f.close();
  }
});

/** A seller that holds no role that fills quotes: 10 YES that cost 7 units, and a claim that no sale moves. */
const seller = (patch: Record<string, string> = {}) => ({
  marketId: "1",
  account: proposer.address.toLowerCase(),
  yesShares: "10",
  noShares: "0",
  takerBoughtShares: "0",
  redeemedPayoutMicros: "0",
  costMicros: "7000000",
  refundOnlyMicros: "9000000",
  ...patch,
});
const signSale = (q: Record<string, string>) =>
  maker.signTypedData({
    domain: { name: "Blink RFQ", version: "0.3", chainId: 84532, verifyingContract: MARKETS as Hex },
    types: quoteTypes,
    primaryType: "Quote",
    message: {
      marketId: 1n, specHash: SPEC_HASH as Hex, maker: maker.address, taker: proposer.address, side: Number(q.side), quantity: BigInt(q.quantity!),
      priceBps: Number(q.priceBps), validAfter: BigInt(q.validAfter!), expiresAt: BigInt(q.expiresAt!), nonce: BigInt(q.nonce!), epoch: 0n,
      action: Number(q.action), minCost: BigInt(q.minCost!),
    },
  });
const saleBody = (patch: Record<string, string> = {}) => ({ marketId: "1", side: "YES", quantity: "10", action: "SELL", ...patch });

test("a holder without a role asks to sell what it holds, and makers see that it is a sale", async () => {
  const f = await fixture();
  try {
    f.reader.set({ positions: [seller()] });
    const ask = (body: object) => f.call("POST", "/v1/rfqs", f.agents.maker2, body);
    for (const patch of [{ quantity: "11" }, { side: "NO" }, { side: "NO", quantity: "1" }]) {
      const res = await ask(saleBody(patch));
      assert.deepEqual([res.statusCode, res.json().code, res.json().details.reason], [400, "INVALID_REQUEST", "NOT_ENOUGH_SHARES"]);
    }
    assert.equal((await ask(saleBody({ quantity: "0" }))).statusCode, 400);
    // To open a position it still needs the role.
    const { action: _action, ...open } = saleBody();
    assert.equal((await ask(open)).json().code, "ROLE_REQUIRED");
    await nothingStored(f, 0);
    const { rfqId } = await f.openRfq(saleBody(), f.agents.maker2);
    const opened = await f.openRfq();
    const listed = (await f.call("GET", "/v1/rfqs", f.agents.maker)).json();
    contract("GET", "/v1/rfqs").response.parse(listed);
    assert.deepEqual(
      listed.items.map((r: { rfqId: string; action: string }) => [r.rfqId, r.action]),
      [[rfqId, "SELL"], [opened.rfqId, "OPEN"]],
    );
  } finally {
    await f.close();
  }
});

test("the cap on one fill is for opening: a holder can ask to sell more", async () => {
  const f = await fixture();
  try {
    f.reader.set({ positions: [seller({ yesShares: "101" })] });
    await f.openRfq(saleBody({ quantity: "101" }), f.agents.maker2);
    const open = await f.call("POST", "/v1/rfqs", f.agents.taker, { marketId: "1", side: "YES", quantity: "101" });
    assert.equal(open.json().details.reason, "QUANTITY_RANGE");
  } finally {
    await f.close();
  }
});

test("a bid is checked against the seller's cost and the maker's balance", async () => {
  const f = await fixture();
  try {
    f.reader.set({ positions: [seller()] });
    const { rfqId } = await f.openRfq(saleBody(), f.agents.maker2);
    const bid = async (patch: Record<string, string>) => {
      const q = { ...f.quoteFields(maker.address, {}, proposer.address), action: "1", minCost: "0", ...patch };
      const res = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: q, signature: await signSale(q) });
      return [res.statusCode, res.json().code, res.json().details];
    };
    assert.deepEqual(await bid({ action: "0" }), [400, "QUOTE_MISMATCH", { field: "action" }]);
    // At 0.60 the sale moves 6 of the 7 units: the price is the limit. At 0.90 it moves all 7: the cost is.
    for (const [priceBps, moved] of [["6000", 6_000_000], ["9000", 7_000_000]] as const)
      assert.deepEqual(await bid({ priceBps, minCost: String(moved + 1) }), [400, "INVALID_QUOTE_TERMS", { reason: "MIN_COST", costMoved: String(moved) }]);
    // The maker pays the whole price, 6 units, and no fee. The cover of an opening fill, 4 units, is not enough.
    const free = (freeMicros: string) => f.reader.set({ makers: [{ address: maker.address.toLowerCase(), freeMicros, epoch: "0" }] });
    free("5999999");
    assert.equal((await bid({ minCost: "6000000" }))[1], "INSUFFICIENT_MAKER_BALANCE");
    free("6000000");
    // The holder sold some of its shares elsewhere since it asked.
    f.reader.set({ positions: [seller({ yesShares: "9" })] });
    assert.deepEqual(await bid({}), [409, "RFQ_CLOSED", { reason: "NOT_ENOUGH_SHARES", held: "9" }]);
    f.reader.set({ positions: [seller()] });
    await nothingStored(f, 1, 0);
    assert.equal((await bid({ minCost: "6000000" }))[0], 201);
  } finally {
    await f.close();
  }
});

test("a holder sells in the market it asked for, whatever it holds in others", async () => {
  const f = await fixture();
  try {
    f.reader.set({ markets: [market(), market({ marketId: "2" })], positions: [seller({ marketId: "2" })] });
    const ask = (body: object) => f.call("POST", "/v1/rfqs", f.agents.maker2, body);
    assert.equal((await ask(saleBody())).json().details.reason, "NOT_ENOUGH_SHARES", "shares of market 2 do not sell in market 1");
    f.reader.set({ positions: [seller({ yesShares: "1" }), seller({ marketId: "2" })] });
    assert.equal((await ask(saleBody({ marketId: "2" }))).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("a bid is checked again after a slow signature check, rounds the cost down, and names its least cost", async () => {
  const f = await fixture();
  try {
    f.reader.set({ positions: [seller({ costMicros: "7000001" })] });
    const { rfqId } = await f.openRfq(saleBody({ quantity: "3" }), f.agents.maker2);
    const bid = async (patch: Record<string, string>, agent = f.agents.maker) => {
      const q = { ...f.quoteFields(maker.address, { quantity: "3", priceBps: "9000" }, proposer.address), action: "1", minCost: "0", ...patch };
      return f.call("POST", `/v1/rfqs/${rfqId}/quotes`, agent, { quote: q, signature: await signSale(q) });
    };
    // 3 of 10 shares that cost 7,000,001 cost 2,100,000.3, and the contract rounds down.
    assert.deepEqual((await bid({ minCost: "2100001" })).json().details, { reason: "MIN_COST", costMoved: "2100000" });
    // Without a least cost the maker has no protection against shares that refund nothing: it has to say so.
    const { minCost: _minCost, ...unsaid } = { ...f.quoteFields(maker.address, { quantity: "3" }, proposer.address), action: "1", minCost: "0" };
    const silent = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: unsaid, signature: await signSale({ ...unsaid, minCost: "0" }) });
    assert.deepEqual([silent.statusCode, silent.json().code], [400, "INVALID_REQUEST"]);
    // BlinkMarkets refuses a seller that is the maker.
    const own = await bid({ maker: proposer.address }, f.agents.maker2);
    assert.deepEqual([own.json().code, own.json().details], ["INVALID_QUOTE_TERMS", { reason: "OWN_REQUEST" }]);
    f.hooks.whileVerifying = () => f.reader.set({ positions: [seller({ yesShares: "2" })] });
    assert.deepEqual((await bid({})).json().details, { reason: "NOT_ENOUGH_SHARES", held: "2" });
    await nothingStored(f, 1, 0);
    delete f.hooks.whileVerifying;
    f.reader.set({ positions: [seller({ costMicros: "7000001" })] });
    assert.equal((await bid({ minCost: "2100000" })).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("a maker fee does not lower what a maker can bid", async () => {
  const f = await fixture(UNIT_6, { feeBps: 100, makerFeeShareBps: 2500 });
  try {
    f.reader.set({ positions: [seller()], makers: [{ address: maker.address.toLowerCase(), freeMicros: "6000000", epoch: "0" }] });
    const { rfqId } = await f.openRfq(saleBody(), f.agents.maker2);
    const q = { ...f.quoteFields(maker.address, {}, proposer.address), action: "1", minCost: "0" };
    const res = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: q, signature: await signSale(q) });
    assert.equal(res.statusCode, 201, res.body);
  } finally {
    await f.close();
  }
});

test("p2-alpha-1 refuses a request to sell and says why, and its open list keeps its fields", async () => {
  const f = await fixture(UNIT_6, {}, "p2-alpha-1");
  try {
    f.reader.set({ positions: [seller()] });
    const res = await f.call("POST", "/v1/rfqs", f.agents.maker2, saleBody());
    assert.deepEqual([res.statusCode, res.json().code, res.json().details], [400, "INVALID_REQUEST", { reason: "ACTION_UNSUPPORTED", generation: "p2-alpha-1" }]);
    // The field itself is unknown there, as it was before.
    assert.equal((await f.call("POST", "/v1/rfqs", f.agents.taker, { marketId: "1", side: "YES", quantity: "10", action: "OPEN" })).statusCode, 400);
    await f.openRfq();
    const [item] = (await f.call("GET", "/v1/rfqs", f.agents.maker)).json().items;
    assert.deepEqual(Object.keys(item).sort(), ["expiresAt", "marketId", "quantity", "rfqId", "side", "specHash", "taker"]);
  } finally {
    await f.close();
  }
});

test("bids for a sale are listed highest first, then by arrival", async () => {
  const f = await fixture();
  try {
    const store = postgresRfqStore(f.t.pool, "d1", () => NOW);
    const id = crypto.randomUUID();
    await store.create({ id, marketId: "1", specHash: SPEC_HASH, side: "YES", action: "SELL", quantity: "10", taker: taker.address.toLowerCase(), createdAt: NOW, expiresAt: NOW + 30 }, 5);
    for (const [n, priceBps] of [[1, 5500], [2, 6000], [3, 6000], [4, 100]] as const)
      await store.addQuote({ rfqId: id, maker: "0x" + String(n).repeat(40), digest: hash(n), priceBps, expiresAt: NOW + 30, quote: JSON.stringify({ n }), signature: "0x1111" }, 20);
    assert.deepEqual((await store.quotes(id)).map((q) => JSON.parse(q.quote).n), [2, 3, 1, 4]);
    assert.equal((await store.get(id))?.action, "SELL");
  } finally {
    await f.close();
  }
});

test("quote with modified field rejected", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    // Terms that differ from the RFQ: refused whatever the signature says.
    const other = "0x" + "ee".repeat(20);
    const changes: [string, Record<string, string>][] = [
      ["taker", { taker: taker2.address }],
      ["marketId", { marketId: "2" }],
      ["side", { side: "1" }],
      ["quantity", { quantity: "9" }],
      ["specHash", { specHash: hash(78) }],
    ];
    for (const [field, patch] of changes) {
      const q = f.quoteFields(maker.address, patch);
      const res = await f.post(rfqId, f.agents.maker, q, maker);
      assert.equal(res.statusCode, 400, field);
      assert.equal(res.json().code, "QUOTE_MISMATCH", field);
      assert.equal(res.json().details.field, field);
    }
    // A quote that names someone else as maker is not the caller's.
    const named = f.quoteFields(other);
    const stolen = await f.post(rfqId, f.agents.maker, named, maker);
    assert.deepEqual([stolen.statusCode, stolen.json().code], [403, "MAKER_MISMATCH"]);
    // A field changed after signing breaks the signature.
    const q = f.quoteFields(maker.address);
    const signature = await f.sign(maker, q);
    const tampered = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, {
      quote: { ...q, priceBps: "1" },
      signature,
    });
    assert.deepEqual([tampered.statusCode, tampered.json().code], [400, "INVALID_QUOTE_SIGNATURE"]);
    // Unknown fields and a signature of the wrong shape are not quotes.
    for (const bad of [
      { quote: { ...q, extra: "1" }, signature },
      { quote: q, signature: "0x" + "g".repeat(130) },
      { quote: { ...q, side: "2" }, signature },
      { quote: q },
    ])
      assert.equal(
        (await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, bad)).statusCode,
        400,
      );
    await nothingStored(f);
  } finally {
    await f.close();
  }
});

test("quote signed by another maker rejected", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    // The right fields, signed by a key that is not the maker's.
    const res = await f.post(rfqId, f.agents.maker, q, proposer);
    assert.deepEqual([res.statusCode, res.json().code], [400, "INVALID_QUOTE_SIGNATURE"]);
    // Signed under the retired 0.1 domain.
    const old = await maker.signTypedData({
      domain: { name: "Blink RFQ", version: "0.1", chainId: 84532, verifyingContract: MARKETS as Hex },
      types: quoteTypes,
      primaryType: "Quote",
      message: {
        marketId: 1n, specHash: SPEC_HASH as Hex, maker: maker.address, taker: taker.address, side: 0,
        quantity: 10n, priceBps: 6000, validAfter: BigInt(NOW), expiresAt: BigInt(NOW + 30), nonce: 1n, epoch: 0n, action: 0, minCost: 0n,
      },
    });
    // A quote that would sell the taker's shares, or that names a least cost, does not answer a request to open.
    for (const patch of [{ action: "1", minCost: "0" }, { action: "0", minCost: "1" }]) {
      const other = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: { ...q, ...patch }, signature: old });
      assert.deepEqual([other.json().code, other.json().details], ["QUOTE_MISMATCH", { field: "action" }]);
    }
    const retired = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: q, signature: old });
    assert.equal(retired.json().code, "INVALID_QUOTE_SIGNATURE");
    // The taker has no MAKER role, so it cannot post at all.
    const asTaker = await f.post(rfqId, f.agents.taker, f.quoteFields(taker.address), taker);
    assert.deepEqual([asTaker.statusCode, asTaker.json().code], [403, "ROLE_REQUIRED"]);
    const noScope = await f.post(rfqId, f.agents.scopeless, f.quoteFields("0x" + "dd".repeat(20)), maker);
    assert.equal(noScope.json().code, "SCOPE_DENIED");
    await nothingStored(f);
  } finally {
    await f.close();
  }
});

test("contract wallet maker quote accepted", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(WALLET_MAKER);
    // The wallet's owner signs for the wallet (ERC-1271 in the fake).
    const accepted = await f.post(rfqId, f.agents.wallet, q, trader);
    assert.equal(accepted.statusCode, 201, accepted.body);
    // Anyone else's signature for the wallet is refused, exactly as BlinkMarkets would.
    const second = await f.openRfq();
    const refused = await f.post(second.rfqId, f.agents.wallet, f.quoteFields(WALLET_MAKER, { nonce: "2" }), maker);
    assert.deepEqual([refused.statusCode, refused.json().code], [400, "INVALID_QUOTE_SIGNATURE"]);
    // An ERC-6492 wrapped signature is not something BlinkMarkets accepts, so the relay refuses it.
    const wrapped = (await f.sign(trader, f.quoteFields(WALLET_MAKER, { nonce: "3" }))) + ERC6492_MAGIC;
    const res6492 = await f.call("POST", `/v1/rfqs/${second.rfqId}/quotes`, f.agents.wallet, {
      quote: f.quoteFields(WALLET_MAKER, { nonce: "3" }),
      signature: wrapped,
    });
    assert.deepEqual([res6492.statusCode, res6492.json().code], [400, "INVALID_QUOTE_SIGNATURE"]);
    // A real wrapper around the owner's good signature: the verifier takes it, so only the relay's
    // own rule keeps it out.
    const real = f.quoteFields(WALLET_MAKER, { nonce: "4" });
    const resReal = await f.call("POST", `/v1/rfqs/${second.rfqId}/quotes`, f.agents.wallet, {
      quote: real,
      signature: serializeErc6492Signature({
        address: ("0x" + "fa".repeat(20)) as Hex,
        data: "0x1234",
        signature: await f.sign(trader, real),
      }),
    });
    assert.deepEqual(
      [resReal.statusCode, resReal.json().code, resReal.json().details?.reason],
      [400, "INVALID_QUOTE_SIGNATURE", "ERC6492_UNSUPPORTED"],
      resReal.body,
    );
    await nothingStored(f, 2, 1);
  } finally {
    await f.close();
  }
});

test("an ERC-8010 suffix is refused by name, before the verifier is asked", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    // A verifier that would take anything: only the relay's own rule can keep the quote out.
    let asked = 0;
    f.verifier.verifyTypedData = async () => {
      asked++;
      return { valid: true, blockNumber: 1n };
    };
    const q = f.quoteFields(WALLET_MAKER);
    const owned = await f.sign(trader, q);
    for (const signature of [`0x${"8010".repeat(16)}`, `${owned}${"8010".repeat(16)}`]) {
      const res = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.wallet, { quote: q, signature });
      assert.deepEqual(
        [res.statusCode, res.json().code, res.json().details?.reason],
        [400, "INVALID_QUOTE_SIGNATURE", "ERC8010_UNSUPPORTED"],
        res.body,
      );
    }
    assert.equal(asked, 0);
    await nothingStored(f);
  } finally {
    await f.close();
  }
});

test("signature check outage fails closed", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    f.verifier.setUnavailable(true);
    const res = await f.post(rfqId, f.agents.maker, q, maker);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "SIGNATURE_CHECK_UNAVAILABLE");
    assert.equal(res.json().retryable, true);
    await nothingStored(f);
    f.verifier.setUnavailable(false);
    assert.equal((await f.post(rfqId, f.agents.maker, q, maker)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("a key over its signature-check limit is 429 with Retry-After and the node is not asked", async () => {
  let clock = 0;
  const now = () => clock;
  const f = await fixture(UNIT_6, {}, "current", {
    perKey: createTokenBucket({ capacity: 2, refillPerSecond: 0.5, now }),
    perIp: createTokenBucket({ capacity: 4, refillPerSecond: 0.25, now }),
  });
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    // Signed by someone else: refused after the check, and nothing remembers it.
    const forge = (agent: { apiKey: string } = f.agents.maker) => f.post(rfqId, agent, q, trader);
    for (let i = 0; i < 2; i++) assert.equal((await forge()).json().code, "INVALID_QUOTE_SIGNATURE");
    assert.equal(f.checks.asked, 2);
    for (const signer of [trader, maker]) {
      const limited = await f.post(rfqId, f.agents.maker, q, signer);
      assert.deepEqual(
        [limited.statusCode, limited.json().code, limited.json().retryable],
        [429, "RATE_LIMITED", true],
      );
      assert.equal(limited.headers["retry-after"], "2");
    }
    // A quote that is refused before the check costs nothing and keeps its own answer.
    const early = await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address, { priceBps: "0" }), maker);
    assert.equal(early.json().code, "INVALID_QUOTE_TERMS");
    assert.equal(f.checks.asked, 2);
    await nothingStored(f);
    // The limit is the key's: a second key of the same agent has its own.
    await f.t.setRole(null);
    const second = await identityFixture(f.t.pool).issue(f.agents.maker.agentId, { scopes: ["rfq:write"], reason: "test" });
    await f.t.setRole("blink_api");
    assert.equal((await forge(second)).statusCode, 400);
    // Another maker still posts; that was the IP's fourth check, so the next key is refused.
    const other = f.quoteFields(proposer.address);
    assert.equal((await f.post(rfqId, f.agents.maker2, other, proposer)).statusCode, 201);
    const byIp = await f.post(rfqId, f.agents.wallet, f.quoteFields(WALLET_MAKER), trader);
    assert.deepEqual([byIp.statusCode, byIp.headers["retry-after"]], [429, "4"]);
    assert.equal(f.checks.asked, 4);
    clock += 4000;
    assert.equal((await f.post(rfqId, f.agents.maker, q, maker)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("the served limits are 60 signature checks a minute per key and 240 per IP, each with that burst", () => {
  let clock = 0;
  const limits = signatureCheckLimits(() => clock);
  for (const [limiter, perMinute] of [
    [limits.perKey, 60],
    [limits.perIp, 240],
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

test("stale epoch rejected", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    f.reader.set({
      makers: [{ address: maker.address.toLowerCase(), freeMicros: "100000000", epoch: "2" }],
    });
    const stale = await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address, { epoch: "1" }), maker);
    assert.deepEqual([stale.statusCode, stale.json().code], [409, "STALE_EPOCH"]);
    await nothingStored(f);
    const current = await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address, { epoch: "2" }), maker);
    assert.equal(current.statusCode, 201, current.body);
  } finally {
    await f.close();
  }
});

test("a consumed or cancelled digest is refused", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    for (const [status, code] of [
      ["CONSUMED", "QUOTE_CONSUMED"],
      ["CANCELLED", "QUOTE_CANCELLED"],
    ] as const) {
      f.reader.set({ digests: { [f.digestOf(q)]: status } });
      const res = await f.post(rfqId, f.agents.maker, q, maker);
      assert.deepEqual([res.statusCode, res.json().code], [409, code]);
    }
    await nothingStored(f);
  } finally {
    await f.close();
  }
});

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const) {
  test(`a generation with a maker fee needs the fee in the free balance too, with ${label}`, async () => {
    // 10 outcome shares at 6000 bps, a 100 bps fee and a 2,500 bps maker share: the maker fee is
    // 10 x unit x 100 x 2500 / 1e8, which is 25,000 base units at 6 decimals.
    const f = await fixture(unit, { feeBps: 100, makerFeeShareBps: 2500 });
    try {
      const { rfqId } = await f.openRfq();
      const makerFee = 25_000n * (unit / UNIT_6);
      const need = 10n * unit - 10n * 6000n * (unit / 10_000n) + makerFee;
      const free = (base: bigint) =>
        f.reader.set({
          makers: [{ address: maker.address.toLowerCase(), freeMicros: base.toString(), epoch: "0" }],
        });
      free(need - 1n);
      const short = await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address), maker);
      assert.deepEqual([short.statusCode, short.json().code], [409, "INSUFFICIENT_MAKER_BALANCE"]);
      await nothingStored(f);
      free(need);
      assert.equal((await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address), maker)).statusCode, 201);
    } finally {
      await f.close();
    }
  });

  test(`insufficient maker free balance rejected, with ${label}`, async () => {
    const f = await fixture(unit);
    try {
      const { rfqId } = await f.openRfq();
      // 10 shares at 6000 bps: the maker covers 10 units less the taker's 6 units.
      const need = 10n * unit - 10n * 6000n * (unit / 10_000n);
      assert.equal(need, 4n * unit);
      const free = (base: bigint) =>
        f.reader.set({
          makers: [{ address: maker.address.toLowerCase(), freeMicros: base.toString(), epoch: "0" }],
        });
      free(need - 1n);
      const short = await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address), maker);
      assert.deepEqual([short.statusCode, short.json().code], [409, "INSUFFICIENT_MAKER_BALANCE"]);
      await nothingStored(f);
      free(need);
      assert.equal((await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address), maker)).statusCode, 201);
    } finally {
      await f.close();
    }
  });
}

test("lifetime over 60s rejected", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const refused = async (patch: Record<string, string>, reason: string) => {
      const res = await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address, patch), maker);
      assert.deepEqual([res.statusCode, res.json().code], [400, "INVALID_QUOTE_TERMS"], reason);
      assert.equal(res.json().details.reason, reason);
    };
    await refused({ validAfter: String(NOW), expiresAt: String(NOW + 61) }, "LIFETIME");
    await refused({ validAfter: String(NOW + 30), expiresAt: String(NOW + 30) }, "LIFETIME");
    await refused({ validAfter: String(NOW - 60), expiresAt: String(NOW) }, "EXPIRED");
    await refused({ validAfter: String(CLOSE_AT - 50), expiresAt: String(CLOSE_AT + 1) }, "AFTER_CLOSE");
    await refused({ priceBps: "0" }, "PRICE");
    await refused({ priceBps: "10000" }, "PRICE");
    await nothingStored(f);
    // Exactly 60 seconds is the longest a quote may live.
    const sixty = f.quoteFields(maker.address, { validAfter: String(NOW), expiresAt: String(NOW + 60) });
    assert.equal((await f.post(rfqId, f.agents.maker, sixty, maker)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("a quote price that is not an integer or is over uint16 is a 400 naming the field", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const signature = await f.sign(maker, f.quoteFields(maker.address));
    for (const priceBps of ["0.55", "abc", "", "-1", "65536"]) {
      const quote = f.quoteFields(maker.address, { priceBps });
      const res = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote, signature });
      assert.deepEqual([res.statusCode, res.json().code], [400, "INVALID_REQUEST"], priceBps);
      assert.equal(res.json().details.issues[0].path, "body.quote.priceBps", priceBps);
    }
    await nothingStored(f);
  } finally {
    await f.close();
  }
});

test("relay refuses when index is stale", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    const signature = await f.sign(maker, q);
    f.reader.set({ health: { headBlock: 100, indexedBlock: 10, lagSeconds: 31, stale: true } });
    const writes = [
      await f.call("POST", "/v1/rfqs", f.agents.taker, rfqBody()),
      await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: q, signature }),
      await f.call("GET", "/v1/rfqs", f.agents.maker),
    ];
    for (const res of writes) {
      assert.deepEqual([res.statusCode, res.json().code], [503, "INDEX_STALE"]);
      assert.equal(res.json().retryable, true);
    }
    await nothingStored(f);
    f.reader.set({ health: { headBlock: 100, indexedBlock: 100, lagSeconds: 0, stale: false } });
    assert.equal(
      (await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: q, signature })).statusCode,
      201,
    );
  } finally {
    await f.close();
  }
});

test("a quote with an address that cannot be hashed is a 400 naming the field, never a 500", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    // quoteFields types its taker as the checksummed test account, so the lower case goes in the patch.
    const q = f.quoteFields(maker.address.toLowerCase(), { taker: taker.address.toLowerCase() });
    // The same 20 bytes in every case, so this one signature is over all the spellings below.
    const signature = await f.sign(maker, q);
    const upper = (address: string) => "0x" + address.slice(2).toUpperCase();
    // One letter of the checksummed form in the other case: mixed case, wrong checksum.
    const badChecksum = (address: string) => {
      const good = getAddress(address).slice(2);
      const at = good.search(/[a-fA-F]/);
      const letter = good[at]!;
      const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase();
      return "0x" + good.slice(0, at) + flipped + good.slice(at + 1);
    };
    for (const field of ["maker", "taker"] as const)
      for (const [label, spell] of [
        ["all upper case", upper],
        ["a bad checksum", badChecksum],
      ] as const) {
        const res = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, {
          quote: { ...q, [field]: spell(q[field]) },
          signature,
        });
        const what = `${field} in ${label}: ${res.body}`;
        assert.deepEqual([res.statusCode, res.json().code], [400, "INVALID_REQUEST"], what);
        assert.deepEqual(
          res.json().details.issues.map((i: { path: string }) => i.path),
          [`body.quote.${field}`],
          what,
        );
      }
    await nothingStored(f);
    // Lower case is accepted; a correct checksum is what "quotes returned byte-identical" posts.
    const res = await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, { quote: q, signature });
    assert.equal(res.statusCode, 201, res.body);
  } finally {
    await f.close();
  }
});

test("quotes returned byte-identical", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    // Mixed-case addresses and an upper-case signature are kept as the maker sent them.
    const q = f.quoteFields(getAddress(maker.address), {}, getAddress(taker.address));
    const signature = ("0x" + (await f.sign(maker, q)).slice(2).toUpperCase()) as Hex;
    const body = { quote: q, signature };
    assert.equal((await f.call("POST", `/v1/rfqs/${rfqId}/quotes`, f.agents.maker, body)).statusCode, 201);
    const got = await f.call("GET", `/v1/rfqs/${rfqId}/quotes`, f.agents.taker);
    assert.equal(got.statusCode, 200, got.body);
    contract("GET", "/v1/rfqs/:id/quotes").response.parse(got.json());
    assert.equal(JSON.stringify(got.json().items[0]), JSON.stringify(body));
    assert.equal(got.json().items[0].signature, signature);
  } finally {
    await f.close();
  }
});

test("quotes are ordered by price, then arrival", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const prices: [typeof maker, { apiKey: string }, string][] = [
      [maker, f.agents.maker, "6000"],
      [proposer, f.agents.maker2, "5500"],
      [trader, f.agents.wallet, "5500"],
    ];
    // The wallet maker signs through its owner; the fake treats the wallet address as the maker.
    for (const [signer, agent, priceBps] of prices) {
      const address = agent === f.agents.wallet ? WALLET_MAKER : signer.address;
      assert.equal(
        (await f.post(rfqId, agent, f.quoteFields(address, { priceBps }), signer)).statusCode,
        201,
      );
    }
    const got = (await f.call("GET", `/v1/rfqs/${rfqId}/quotes`, f.agents.taker)).json();
    assert.deepEqual(
      got.items.map((i: { quote: { priceBps: string; maker: string } }) => [i.quote.priceBps, i.quote.maker]),
      [
        ["5500", proposer.address],
        ["5500", WALLET_MAKER],
        ["6000", maker.address],
      ],
    );
  } finally {
    await f.close();
  }
});

test("only the taker reads quotes", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address), maker);
    for (const agent of [f.agents.taker2, f.agents.maker]) {
      const res = await f.call("GET", `/v1/rfqs/${rfqId}/quotes`, agent);
      assert.deepEqual([res.statusCode, res.json().code], [404, "NOT_FOUND"]);
    }
    assert.equal((await f.call("GET", `/v1/rfqs/${rfqId}/quotes`, null)).statusCode, 401);
    assert.equal((await f.call("GET", `/v1/rfqs/${rfqId}/quotes`, f.agents.scopeless)).json().code, "SCOPE_DENIED");
    assert.equal((await f.call("GET", `/v1/rfqs/${rfqId}/quotes`, f.agents.taker)).json().items.length, 1);
  } finally {
    await f.close();
  }
});

test("one quote per maker per rfq", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    assert.equal((await f.post(rfqId, f.agents.maker, f.quoteFields(maker.address), maker)).statusCode, 201);
    // A second, different quote from the same maker is refused, however good.
    const again = await f.post(
      rfqId,
      f.agents.maker,
      f.quoteFields(maker.address, { nonce: "2", priceBps: "5000" }),
      maker,
    );
    assert.deepEqual([again.statusCode, again.json().code], [409, "QUOTE_ALREADY_POSTED"]);
    await nothingStored(f, 1, 1);
    // The 21st maker finds the RFQ full: 19 more makers fill it, then one is turned away.
    const crowd = await fixture();
    try {
      const rfq = await crowd.openRfq();
      for (let i = 0; i < 20; i++) {
        // Rows are what the relay would write after its checks; the cap is the store's own.
        await crowd.t.db.query("RESET ROLE");
        await crowd.t.db.query(
          `INSERT INTO rfq.quotes(rfq_id,deployment_id,maker,digest,price_bps,expires_at,quote,signature,received_at)
           VALUES ($1,'d1',decode($2,'hex'),decode($3,'hex'),5000,${NOW + 30},'{}','0x1234',${NOW})`,
          [rfq.rfqId, (i + 100).toString(16).padStart(40, "0"), (i + 1).toString(16).padStart(64, "0")],
        );
        await crowd.t.setRole("blink_api");
      }
      const full = await crowd.post(rfq.rfqId, crowd.agents.maker, crowd.quoteFields(maker.address), maker);
      assert.deepEqual([full.statusCode, full.json().code], [409, "RFQ_FULL"]);
      assert.equal((await crowd.stored()).quotes.n, 20);
    } finally {
      await crowd.close();
    }
  } finally {
    await f.close();
  }
});

test("maker stats count fills and early cancels", async () => {
  const f = await fixture();
  try {
    const digests: string[] = [];
    for (let nonce = 1; nonce <= 4; nonce++) {
      const { rfqId } = await f.openRfq();
      const q = f.quoteFields(maker.address, { nonce: String(nonce) });
      const res = await f.post(rfqId, f.agents.maker, q, maker);
      assert.equal(res.statusCode, 201, res.body);
      digests.push(res.json().digest);
    }
    // Quotes by another maker never count for this one.
    const other = await f.openRfq(rfqBody(), f.agents.taker2);
    await f.post(
      other.rfqId,
      f.agents.maker2,
      f.quoteFields(proposer.address, { nonce: "9" }, taker2.address),
      proposer,
    );
    const empty = await f.call("GET", `/v1/makers/${maker.address}/stats`, null);
    assert.equal(empty.statusCode, 200, empty.body);
    contract("GET", "/v1/makers/:address/stats").response.parse(empty.json());
    assert.deepEqual(empty.json(), { quotesRelayed: 4, quotesFilled: 0, quotesCancelledBeforeExpiry: 0 });

    // Chain facts, written as the indexer would: digest 0 filled, 1 cancelled before it expired,
    // 2 cancelled after it expired, 3 untouched. A non-canonical fill (reorged out) does not count.
    await f.t.db.query("RESET ROLE");
    const block = async (n: number, timestamp: number, canonical = true) => {
      await f.t.db.query(
        `INSERT INTO chain.blocks(deployment_id,number,hash,parent_hash,timestamp,canonical)
         VALUES ('d1',$1,decode($2,'hex'),decode($3,'hex'),$4,$5)`,
        [n, hash(1000 + n).slice(2), hash(999 + n).slice(2), timestamp, canonical],
      );
    };
    const event = async (n: number, name: string, digest: string, canonical = true) => {
      await f.t.db.query(
        `INSERT INTO protocol.events(deployment_id,block_hash,block_number,tx_hash,tx_index,log_index,emitter,contract,name,args,canonical)
         VALUES ('d1',decode($1,'hex'),$2,decode($3,'hex'),0,0,decode($4,'hex'),'MARKETS',$5,$6,$7)`,
        [hash(1000 + n).slice(2), n, hash(2000 + n).slice(2), MARKETS.slice(2), name, { digest }, canonical],
      );
    };
    await block(1, NOW + 5);
    await event(1, "QuoteFilled", digests[0]!);
    await block(2, NOW + 10);
    await event(2, "QuoteCancelled", digests[1]!);
    await block(3, NOW + 31); // expiresAt is NOW + 30: too late to count
    await event(3, "QuoteCancelled", digests[2]!);
    await block(4, NOW + 6, false);
    await event(4, "QuoteFilled", digests[3]!, false);
    await f.t.setRole("blink_api");
    const counted = await f.call("GET", `/v1/makers/${maker.address}/stats`, null);
    assert.deepEqual(counted.json(), { quotesRelayed: 4, quotesFilled: 1, quotesCancelledBeforeExpiry: 1 });
    // A bid that a holder sold to is a filled quote too.
    await f.t.db.query("RESET ROLE");
    await block(5, NOW + 7);
    await event(5, "PositionSold", digests[3]!);
    await f.t.setRole("blink_api");
    const sold = await f.call("GET", `/v1/makers/${maker.address}/stats`, null);
    assert.deepEqual(sold.json(), { quotesRelayed: 4, quotesFilled: 2, quotesCancelledBeforeExpiry: 1 });
    const none = await f.call("GET", `/v1/makers/0x${"ab".repeat(20)}/stats`, null);
    assert.deepEqual(none.json(), { quotesRelayed: 0, quotesFilled: 0, quotesCancelledBeforeExpiry: 0 });
  } finally {
    await f.close();
  }
});

test("a quote is checked again after a slow signature check", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    const refused = async (code: string, status: number) => {
      const res = await f.post(rfqId, f.agents.maker, q, maker);
      assert.deepEqual([res.statusCode, res.json().code], [status, code]);
      await nothingStored(f);
    };
    // The RFQ closes while the check is pending.
    f.hooks.whileVerifying = () => f.setClock(NOW + 31);
    await refused("RFQ_CLOSED", 409);
    // The quote itself expires while the check is pending (the RFQ is still open: 30s long).
    f.setClock(NOW);
    f.hooks.whileVerifying = () => f.setClock(NOW + 29);
    const short = f.quoteFields(maker.address, { expiresAt: String(NOW + 20) });
    const res = await f.post(rfqId, f.agents.maker, short, maker);
    assert.deepEqual([res.statusCode, res.json().code], [400, "INVALID_QUOTE_TERMS"]);
    await nothingStored(f);
    // The market closes while the check is pending.
    f.setClock(NOW);
    f.hooks.whileVerifying = () => f.reader.set({ markets: [market({ state: "PROPOSED" })] });
    await refused("MARKET_NOT_TRADABLE", 409);
    f.reader.set({ markets: [market()] });
    // The index goes stale while the check is pending.
    f.hooks.whileVerifying = () =>
      f.reader.set({ health: { headBlock: 100, indexedBlock: 10, lagSeconds: 31, stale: true } });
    await refused("INDEX_STALE", 503);
    f.reader.set({ health: { headBlock: 100, indexedBlock: 100, lagSeconds: 0, stale: false } });
    // The maker's epoch moves on while the check is pending.
    f.hooks.whileVerifying = () =>
      f.reader.set({ makers: [{ address: maker.address.toLowerCase(), freeMicros: "100000000", epoch: "1" }] });
    await refused("STALE_EPOCH", 409);
    f.reader.set({ makers: [{ address: maker.address.toLowerCase(), freeMicros: "100000000", epoch: "0" }] });
    // Nothing changed: the same quote is accepted.
    f.hooks.whileVerifying = undefined as never;
    assert.equal((await f.post(rfqId, f.agents.maker, q, maker)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test("the store decides openness by its own clock, read when the insert runs", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    const q = f.quoteFields(maker.address);
    // Every look of the relay says the RFQ is open; by the time the insert holds the lock it is not.
    f.hooks.storeSkew = 31;
    const res = await f.post(rfqId, f.agents.maker, q, maker);
    assert.deepEqual([res.statusCode, res.json().code], [409, "RFQ_CLOSED"]);
    await nothingStored(f);
    f.hooks.storeSkew = 29;
    assert.equal((await f.post(rfqId, f.agents.maker, q, maker)).statusCode, 201);
    await nothingStored(f, 1, 1);
  } finally {
    await f.close();
  }
});

test("the store refuses a quote for an rfq that is no longer open", async () => {
  const f = await fixture();
  try {
    const { rfqId } = await f.openRfq();
    let now = NOW + 30;
    const store = postgresRfqStore(f.t.pool, "d1", () => now);
    const input = {
      rfqId,
      maker: maker.address.toLowerCase(),
      digest: hash(77),
      priceBps: 6000,
      expiresAt: NOW + 30,
      quote: "{}",
      signature: "0x" + "11".repeat(65),
    };
    assert.equal(await store.addQuote(input, 20), "CLOSED");
    await nothingStored(f);
    now = NOW + 29;
    assert.equal(await store.addQuote(input, 20), "OK");
  } finally {
    await f.close();
  }
});
