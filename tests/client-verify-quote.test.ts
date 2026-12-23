import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hashTypedData, verifyTypedData, type Hex } from "viem";
import {
  DEFAULT_MIN_VALIDITY_SECONDS,
  QuoteVerificationError,
  minTakerFeeOf,
  approvalFor,
  takerCostOf,
  feeOf,
  quoteStruct,
  verifySignedQuote,
  type QuoteVerificationCode,
  type QuoteVerificationContext,
} from "../packages/client/src/index.js";
import { quoteTypes, type QuoteFields } from "../packages/schemas/src/index.js";
import { testAccounts } from "./helpers/protocol-fixture.js";
import { address, hash, protocolManifest } from "./helpers/protocol-index.js";
import { UNIT_18, UNIT_6 } from "./helpers/units.ts";

// Every quote here is signed offline with a public Anvil development key.
const deployment = protocolManifest("client-verify");
const MARKETS = deployment.generation.markets as Hex;
const SPEC_HASH = hash(77);
const NOW = 1010n;
const FEE_BPS = 100;
const taker = testAccounts.taker.address.toLowerCase();
const makerKey = testAccounts.maker;

const baseQuote: QuoteFields = {
  marketId: "1",
  specHash: SPEC_HASH,
  maker: makerKey.address.toLowerCase(),
  taker,
  side: "0",
  quantity: "10",
  priceBps: "4000",
  validAfter: "1000",
  expiresAt: "1030",
  nonce: "7",
  epoch: "3",
};
const messageOf = (q: QuoteFields) => ({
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
const typed = (
  q: QuoteFields,
  domain: { version?: string; verifyingContract?: Hex } = {},
) => ({
  domain: {
    name: "Blink RFQ",
    version: domain.version ?? "0.3",
    chainId: 84532,
    verifyingContract: domain.verifyingContract ?? MARKETS,
  },
  types: quoteTypes,
  primaryType: "Quote" as const,
  message: messageOf(q),
});
const sign = (q: QuoteFields, signer = makerKey, domain = {}) =>
  signer.signTypedData(typed(q, domain));

// EOAs have no code and are verified by recovery; the wallet below has code and its own rule.
const eoaClient = {
  getCode: async () => undefined,
  verifyTypedData: (args: unknown) =>
    verifyTypedData(args as Parameters<typeof verifyTypedData>[0]),
} as unknown as QuoteVerificationContext["publicClient"];

const ctx = (
  patch: Partial<QuoteVerificationContext> = {},
): QuoteVerificationContext => ({
  publicClient: eoaClient,
  deployment,
  unit: UNIT_6,
  market: { marketId: "1", specHash: SPEC_HASH, closeAt: 2000 },
  rfq: { marketId: "1", side: "YES", quantity: "10", taker },
  now: NOW,
  feeBps: FEE_BPS,
  ...patch,
});
async function refused(
  code: QuoteVerificationCode,
  quote: QuoteFields,
  signature: Hex,
  context = ctx(),
) {
  await assert.rejects(
    verifySignedQuote(quote, signature, context),
    (error: unknown) =>
      error instanceof QuoteVerificationError && error.code === code,
    code,
  );
}

test("verifySignedQuote requires fee-inclusive maxCost", async () => {
  const signature = await sign(baseQuote);
  const verified = await verifySignedQuote(baseQuote, signature, ctx());
  // 10 shares at 4000 bps cost 4_000_000; the 1% fee is charged on top, so the approval is 4_040_000.
  assert.equal(verified.takerCost, 4_000_000n);
  assert.equal(verified.fee, 40_000n);
  assert.equal(verified.maxCost, 4_040_000n);
  assert.equal(approvalFor(baseQuote, FEE_BPS, UNIT_6), 4_040_000n);
  // The digest is the EIP-712 hash BlinkMarkets records.
  assert.equal(verified.digest, hashTypedData(typed(baseQuote)));
  // The fee rounds down, as the contract does; an approval of the cost alone is never enough.
  const odd = { ...baseQuote, quantity: "3", priceBps: "3333" };
  assert.equal(approvalFor(odd, FEE_BPS, UNIT_6), 999_900n + 9_999n);
  assert.ok(approvalFor(baseQuote, 0, UNIT_6) < approvalFor(baseQuote, FEE_BPS, UNIT_6));
});

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
  test(`the cost and the approval count in the unit of the deployment, with ${label}`, async () => {
    // 10 outcome shares at 4000 bps and a 1% fee: 4 units, plus 0.04 units.
    assert.equal(takerCostOf(baseQuote, unit), 4n * unit);
    assert.equal(approvalFor(baseQuote, FEE_BPS, unit), (404n * unit) / 100n);
    if (unit === UNIT_6) assert.equal(approvalFor(baseQuote, FEE_BPS, unit), 4_040_000n);
    else assert.equal(approvalFor(baseQuote, FEE_BPS, unit), 4_040_000_000_000_000_000n);
    // The caller's unit decides the unit of a verified quote.
    const verified = await verifySignedQuote(baseQuote, await sign(baseQuote), ctx({ unit }));
    assert.deepEqual(
      [verified.takerCost, verified.fee, verified.maxCost],
      [4n * unit, (4n * unit) / 100n, (404n * unit) / 100n],
    );
  });

test("a context without a unit does not compile, so a vault deployment is never counted at 6 decimals", () => {
  const { unit: _unit, ...withoutUnit } = ctx();
  // @ts-expect-error `unit` is required: there is no default
  const missing: QuoteVerificationContext = withoutUnit;
  assert.equal(missing.unit, undefined);
  // The deployment of the context needs only the chain, the generation and the pinned ABI hashes.
  const lean: QuoteVerificationContext = { ...ctx(), deployment: { chainId: deployment.chainId, generation: deployment.generation, contracts: deployment.contracts } };
  assert.equal(lean.unit, UNIT_6);
});

test("a signed quote that would sell the taker's shares, or that names a least cost, is not an answer to a buy request", async () => {
  for (const [patch, message] of [
    [{ action: "1" }, { action: 1 }],
    [{ minCost: "1" }, { minCost: 1n }],
  ] as const) {
    const quote = { ...baseQuote, ...patch };
    const signature = await makerKey.signTypedData({ ...typed(baseQuote), message: { ...messageOf(baseQuote), ...message } });
    await refused("TERMS_MISMATCH", quote, signature);
  }
});

test("a bid is verified with what the seller receives, moves and keeps", async () => {
  const saleQuote = { ...baseQuote, action: "1" as const, minCost: "3000000" };
  const signSale = (minCost: string, patch: Partial<QuoteFields> = {}) => {
    const q = { ...saleQuote, minCost, ...patch };
    return makerKey.signTypedData({ ...typed(q), message: { ...messageOf(q), action: Number(q.action), minCost: BigInt(minCost) } });
  };
  const saleCtx = (patch: object = {}) => ({
    ...ctx(),
    minTakerFee: 1000n,
    rfq: { marketId: "1", side: "YES" as const, quantity: "10", taker, action: "SELL" as const },
    // 20 shares that cost 12 units: 10 of them cost 6.
    position: { shares: 20n, cost: 12_000_000n },
    ...patch,
  });
  const signature = await signSale("3000000");
  // At 0.40 the price is 4 units, below the cost of 6: 4 move and 2 stay as a refund-only claim.
  const sale = await verifySignedQuote(saleQuote, signature, saleCtx());
  assert.deepEqual(
    { ...sale, digest: undefined },
    { digest: undefined, proceeds: 4_000_000n, fee: 1000n, received: 3_999_000n, costMoved: 4_000_000n, refundOnly: 2_000_000n },
  );
  assert.equal(sale.digest, hashTypedData({ ...typed(saleQuote), message: { ...messageOf(saleQuote), action: 1, minCost: 3_000_000n } }));
  // The fee is the floor, never a share of the price, and never more than the price.
  assert.equal((await verifySignedQuote(saleQuote, signature, saleCtx({ feeBps: 5000 }))).fee, 1000n);
  const tiny = await verifySignedQuote(saleQuote, signature, saleCtx({ minTakerFee: 5_000_000n }));
  assert.deepEqual([tiny.fee, tiny.received], [4_000_000n, 0n]);
  // A gain moves the cost and leaves nothing.
  const gain = await verifySignedQuote(saleQuote, signature, saleCtx({ position: { shares: 10n, cost: 3_000_000n } }));
  assert.deepEqual([gain.costMoved, gain.refundOnly], [3_000_000n, 0n]);

  const code = (expected: QuoteVerificationCode) => (error: unknown) => error instanceof QuoteVerificationError && error.code === expected;
  await assert.rejects(verifySignedQuote(saleQuote, signature, saleCtx({ position: { shares: 9n, cost: 9_000_000n } })), code("INSUFFICIENT_SHARES"));
  await assert.rejects(verifySignedQuote(saleQuote, signature, saleCtx({ position: { shares: 10n, cost: 2_999_999n } })), code("COST_TOO_LOW"));
  await assert.rejects(verifySignedQuote({ ...saleQuote, minCost: "0" }, signature, saleCtx()), code("SIGNATURE_INVALID"));
  await assert.rejects(verifySignedQuote(baseQuote, await sign(baseQuote), saleCtx()), code("TERMS_MISMATCH"), "an offer to open");
  // p2-alpha-1 knows no sale.
  const p2 = JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"));
  await assert.rejects(verifySignedQuote(saleQuote, signature, saleCtx({ deployment: p2 })), code("TERMS_MISMATCH"));
});

test("a caller that leaves out part of a sale gets an error, never a check of something else", async () => {
  const sale = { ...ctx({ minTakerFee: 1000n }), rfq: { marketId: "1", side: "YES", quantity: "10", taker, action: "SELL" }, position: { shares: 10n, cost: 4_000_000n } };
  const opening = await sign(baseQuote);
  // What a JavaScript caller can do.
  const verify = (quote: QuoteFields, signature: Hex, context: object) => verifySignedQuote(quote, signature, context as unknown as QuoteVerificationContext);
  const { position: _position, ...noPosition } = sale;
  await assert.rejects(verify(baseQuote, opening, noPosition), /position/);
  const { minTakerFee: _floor, ...noFloor } = sale;
  await assert.rejects(verify(baseQuote, opening, noFloor), /minTakerFee/);
  // "Not found" is often null.
  for (const empty of [null, 0, {}]) await assert.rejects(verify(baseQuote, opening, { ...sale, position: empty }), /position/);
  await assert.rejects(verify(baseQuote, opening, { ...sale, minTakerFee: null }), /minTakerFee/);
  await assert.rejects(verify(baseQuote, opening, { ...sale, rfq: { ...sale.rfq, action: "sell" } }), /action/);
  // A bid that does not name its least cost cannot be signed or verified.
  const silent = { ...baseQuote, action: "1" as const };
  assert.throws(() => quoteStruct(silent, deployment), /minCost/);
  await assert.rejects(verify(silent, opening, sale), (error: unknown) => error instanceof QuoteVerificationError && error.code === "TERMS_MISMATCH");
});

test("the struct sent to fillQuote has the fields of the deployment's contract", () => {
  const p2 = JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"));
  assert.deepEqual(quoteStruct(baseQuote, deployment), messageOf(baseQuote));
  const { action: _action, minCost: _minCost, ...frozen } = messageOf(baseQuote);
  assert.deepEqual(quoteStruct(baseQuote, p2), frozen);
});

test("rejects domain 0.1", async () => {
  // A signature over the retired 0.1 domain, or over another contract's domain, is not a quote.
  await refused("SIGNATURE_INVALID", baseQuote, await sign(baseQuote, makerKey, { version: "0.1" }));
  await refused(
    "SIGNATURE_INVALID",
    baseQuote,
    await sign(baseQuote, makerKey, { verifyingContract: ("0x" + "22".repeat(20)) as Hex }),
  );
});

test("rejects maker mismatch", async () => {
  const signature = await sign(baseQuote);
  // The taker meant to deal with someone else.
  await refused("MAKER_MISMATCH", baseQuote, signature, ctx({ maker: testAccounts.proposer.address }));
  // The named maker did not sign it.
  await refused("SIGNATURE_INVALID", baseQuote, await sign(baseQuote, testAccounts.proposer));
  assert.ok(await verifySignedQuote(baseQuote, signature, ctx({ maker: makerKey.address })));
});

test("rejects a quote that differs from the rfq or the market", async () => {
  const check = async (code: QuoteVerificationCode, patch: Partial<QuoteFields>, c = ctx()) => {
    const quote = { ...baseQuote, ...patch };
    await refused(code, quote, await sign(quote), c);
  };
  await check("TAKER_MISMATCH", { taker: testAccounts.taker2.address.toLowerCase() });
  await check("TERMS_MISMATCH", { marketId: "2" });
  await check("TERMS_MISMATCH", { side: "1" });
  await check("TERMS_MISMATCH", { quantity: "9" });
  await check("TERMS_MISMATCH", { specHash: hash(78) });
  await check("INVALID_PRICE", { priceBps: "0" });
  await check("INVALID_PRICE", { priceBps: "10000" });
  await check("INVALID_LIFETIME", { expiresAt: "1061" });
  await check("INVALID_LIFETIME", { validAfter: "1030" });
  await check("AFTER_CLOSE", {}, ctx({ market: { marketId: "1", specHash: SPEC_HASH, closeAt: 1029 } }));
  await check("DEPLOYMENT_MISMATCH", {}, ctx({ deployment: { ...deployment, chainId: 8453 as never } }));
});

test("checks the signed window against chain time with room to act", async () => {
  const signature = await sign(baseQuote);
  await refused("NOT_YET_VALID", baseQuote, signature, ctx({ now: 999n }));
  assert.ok(await verifySignedQuote(baseQuote, signature, ctx({ now: 1000n })));
  const margin = BigInt(DEFAULT_MIN_VALIDITY_SECONDS);
  // Exactly the margin is left at 1024; one second less is not enough.
  assert.ok(await verifySignedQuote(baseQuote, signature, ctx({ now: 1030n - margin })));
  await refused("EXPIRED", baseQuote, signature, ctx({ now: 1030n - margin + 1n }));
  // With no margin the quote lives until its last second, and not beyond.
  assert.ok(await verifySignedQuote(baseQuote, signature, ctx({ now: 1029n, minValiditySeconds: 0n })));
  await refused("EXPIRED", baseQuote, signature, ctx({ now: 1030n, minValiditySeconds: 0n }));
});

test("accepts only the signatures BlinkMarkets accepts", async () => {
  const signature = await sign(baseQuote);
  // High-s and v of 0 or 1 recover the maker in viem but revert in OpenZeppelin ECDSA.
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = BigInt("0x" + signature.slice(66, 130));
  const highS = ("0x" +
    signature.slice(2, 66) +
    (n - s).toString(16).padStart(64, "0") +
    (signature.slice(130) === "1b" ? "1c" : "1b")) as Hex;
  await refused("SIGNATURE_INVALID", baseQuote, highS);
  await refused("SIGNATURE_INVALID", baseQuote, (signature.slice(0, 130) + "00") as Hex);
  await refused("SIGNATURE_INVALID", baseQuote, signature.slice(0, 130) as Hex);
  // An ERC-6492 wrapper is not accepted by the contract, so it is not accepted here.
  await refused("SIGNATURE_INVALID", baseQuote, (signature + "6492".repeat(16)) as Hex);
});

test("a contract-wallet maker verifies through the chain, not by recovery", async () => {
  const wallet = ("0x" + "c0de".repeat(10)) as Hex;
  const quote = { ...baseQuote, maker: wallet };
  // The wallet owner's signature is valid for the wallet; the node (ERC-1271) says so.
  const ownerSignature = await sign(quote, testAccounts.trader);
  const calls: unknown[] = [];
  const walletClient = {
    getCode: async () => "0x60016000" as Hex,
    verifyTypedData: async (args: { signature: Hex }) => {
      calls.push(args);
      return args.signature === ownerSignature;
    },
  } as unknown as QuoteVerificationContext["publicClient"];
  const verified = await verifySignedQuote(quote, ownerSignature, ctx({ publicClient: walletClient }));
  assert.equal(verified.maxCost, 4_040_000n);
  assert.equal(calls.length, 1);
  await refused("SIGNATURE_INVALID", quote, await sign(quote, makerKey), ctx({ publicClient: walletClient }));
});

test("verifySignedQuote is async so an un-awaited call cannot pass as verified", async () => {
  const signature = await sign(baseQuote);
  const pending = verifySignedQuote(baseQuote, signature, ctx());
  assert.ok(pending instanceof Promise);
  await pending;
});

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const) {
  // Params.minTakerFee is in base units of the collateral: 1,000 at 6 decimals.
  const FLOOR = 1_000n * (unit / UNIT_6);
  // 1 share at 1 bps: the 1% rate would be a hundredth of the cost, and the floor is above it.
  const tiny = { quantity: "1", priceBps: "1" };

  test(`the fee never falls below the generation's per-fill floor, with ${label}`, () => {
    const cost = takerCostOf(tiny, unit);
    assert.equal(cost, 100n * (unit / UNIT_6));
    assert.equal(feeOf(cost, FEE_BPS, FLOOR), FLOOR);
    assert.equal(approvalFor(tiny, FEE_BPS, unit, FLOOR), cost + FLOOR);
    // Above the floor the rate applies unchanged.
    assert.equal(feeOf(4n * unit, FEE_BPS, FLOOR), (4n * unit) / 100n);
  });

  test(`verifySignedQuote applies the floor only when the context carries one, with ${label}`, async () => {
    const tinyQuote = { ...baseQuote, ...tiny };
    const signature = await sign(tinyQuote);
    const rfq = { marketId: "1", side: "YES" as const, quantity: "1", taker };
    const cost = takerCostOf(tiny, unit);
    const old = await verifySignedQuote(tinyQuote, signature, ctx({ unit, rfq }));
    assert.equal(old.fee, cost / 100n);
    assert.equal(old.maxCost, cost + cost / 100n);
    const floored = await verifySignedQuote(tinyQuote, signature, ctx({ unit, rfq, minTakerFee: FLOOR }));
    assert.equal(floored.fee, FLOOR);
    assert.equal(floored.maxCost, cost + FLOOR);
  });
}

test("a generation without minTakerFee (p2-alpha-1) keeps the rate-only fee", () => {
  // Its contract charges 1 base unit here; a floor would make fee and maxCost too high for live quotes.
  assert.equal(minTakerFeeOf({}), 0n);
  assert.equal(minTakerFeeOf({ minTakerFee: "1000" }), 1_000n);
  assert.equal(feeOf(100n, FEE_BPS), 1n);
  assert.equal(approvalFor({ quantity: "1", priceBps: "1" }, FEE_BPS, UNIT_6), 101n);
});
