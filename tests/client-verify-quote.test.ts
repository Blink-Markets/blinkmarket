import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import {
  createPublicClient,
  decodeFunctionData,
  hashTypedData,
  http,
  numberToHex,
  padHex,
  parseAbi,
  serializeErc6492Signature,
  serializeErc8010Signature,
  verifyTypedData,
  zeroAddress,
  type Hex,
} from "viem";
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
import { mockNode, WORDINGS, type Reply } from "./helpers/mock-node.ts";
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

// EOAs have no code and are verified by recovery; the wallets below have code and their own rule.
const eoaClient = {
  getCode: async () => undefined,
  verifyTypedData: (args: unknown) =>
    verifyTypedData(args as Parameters<typeof verifyTypedData>[0]),
  call: async () => assert.fail("a maker without code was asked as a wallet"),
} as unknown as QuoteVerificationContext["publicClient"];

// What a maker with code is asked: the creation code of 0x30 bytes that runs the check, the maker as
// a word, then the calldata of `isValidSignature`.
const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);
const questionOf = (data: Hex) => {
  const [digest, signature] = decodeFunctionData({
    abi: erc1271Abi,
    data: `0x${data.slice(2 + 2 * 80)}`,
  }).args;
  return { maker: `0x${data.slice(2 + 2 * 48, 2 + 2 * 80)}` as Hex, digest, signature };
};
const YES = numberToHex(1, { size: 32 });
const NO = numberToHex(0, { size: 32 });
/**
 * A node on which every maker has code that takes the signatures `takes` says. Its
 * `verifyTypedData` says yes to everything, as viem's does for a maker's own key when the code
 * refuses: it must not be asked about a maker with code.
 */
const walletNode = (takes: (signature: Hex) => boolean, calls: unknown[] = []) =>
  ({
    getCode: async () => "0x60016000" as Hex,
    verifyTypedData: async () => true,
    call: async (args: { data: Hex }) => {
      calls.push(args);
      return { data: takes(questionOf(args.data).signature) ? YES : NO };
    },
  }) as unknown as QuoteVerificationContext["publicClient"];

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
  assert.equal(approvalFor(baseQuote, UNIT_6, FEE_BPS), 4_040_000n);
  // The digest is the EIP-712 hash BlinkMarkets records.
  assert.equal(verified.digest, hashTypedData(typed(baseQuote)));
  // The fee rounds down, as the contract does; an approval of the cost alone is never enough.
  const odd = { ...baseQuote, quantity: "3", priceBps: "3333" };
  assert.equal(approvalFor(odd, UNIT_6, FEE_BPS), 999_900n + 9_999n);
  assert.ok(approvalFor(baseQuote, UNIT_6, 0) < approvalFor(baseQuote, UNIT_6, FEE_BPS));
});

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
  test(`the cost and the approval count in the unit of the deployment, with ${label}`, async () => {
    // 10 outcome shares at 4000 bps and a 1% fee: 4 units, plus 0.04 units.
    assert.equal(takerCostOf(baseQuote, unit), 4n * unit);
    assert.equal(approvalFor(baseQuote, unit, FEE_BPS), (404n * unit) / 100n);
    if (unit === UNIT_6) assert.equal(approvalFor(baseQuote, unit, FEE_BPS), 4_040_000n);
    else assert.equal(approvalFor(baseQuote, unit, FEE_BPS), 4_040_000_000_000_000_000n);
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

test("approvalFor takes the unit before the fee, so the old argument order does not compile", () => {
  // Never called: it would throw at run time, and the point is that it does not type-check.
  const oldOrder = () =>
    // @ts-expect-error the old order (quote, feeBps, unit) put a number where the unit goes
    approvalFor(baseQuote, FEE_BPS, UNIT_6);
  assert.equal(typeof oldOrder, "function");
  assert.equal(approvalFor(baseQuote, UNIT_6, FEE_BPS), 4_040_000n);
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

test("the zero address as maker is refused: nothing signs for it", async () => {
  const quote = { ...baseQuote, maker: zeroAddress };
  // r = 0 recovers nothing. ecrecover answers zero for that, so a node says "valid" for the zero
  // address (shown on a real one in tests/anvil/client-verify-quote.test.ts).
  const unrecoverable = ("0x" + "00".repeat(32) + "00".repeat(31) + "011b") as Hex;
  const node = {
    getCode: async () => undefined,
    verifyTypedData: async () => true,
  } as unknown as QuoteVerificationContext["publicClient"];
  for (const signature of [unrecoverable, await sign(quote)])
    await refused("SIGNATURE_INVALID", quote, signature, ctx({ publicClient: node }));
});

test("a contract-wallet maker verifies through the chain, not by recovery", async () => {
  const wallet = ("0x" + "c0de".repeat(10)) as Hex;
  const quote = { ...baseQuote, maker: wallet };
  // The wallet owner's signature is valid for the wallet; the node (ERC-1271) says so.
  const ownerSignature = await sign(quote, testAccounts.trader);
  const calls: { data: Hex }[] = [];
  const walletClient = walletNode((signature) => signature === ownerSignature, calls);
  const verified = await verifySignedQuote(quote, ownerSignature, ctx({ publicClient: walletClient }));
  assert.equal(verified.maxCost, 4_040_000n);
  // One `eth_call` of the latest block, with no target: the check runs as creation code.
  assert.equal(calls.length, 1);
  // The gas is bounded, so that no maker's code decides how long the node works: 2^24, the most one
  // transaction may have under EIP-7825, so a fill cannot give a wallet more.
  assert.deepEqual(Object.keys(calls[0]!), ["data", "gas"]);
  assert.equal((calls[0] as { gas?: bigint }).gas, 16_777_216n);
  assert.deepEqual(questionOf(calls[0]!.data), {
    maker: padHex(wallet),
    digest: hashTypedData(typed(quote)),
    signature: ownerSignature,
  });
  await refused("SIGNATURE_INVALID", quote, await sign(quote, makerKey), ctx({ publicClient: walletClient }));
});

test("an ERC-6492 wrapper is refused for a contract wallet, although the wallet would take it", async () => {
  const wallet = ("0x" + "c0de".repeat(10)) as Hex;
  const quote = { ...baseQuote, maker: wallet };
  const node = walletNode(() => true);
  const inner = await sign(quote, testAccounts.trader);
  await refused(
    "SIGNATURE_INVALID",
    quote,
    serializeErc6492Signature({ address: testAccounts.admin.address, data: "0x1234", signature: inner }),
    ctx({ publicClient: node }),
  );
  // Only the wrapper is refused: a contract wallet's own signature may be long (two owners here).
  const long = (inner + inner.slice(2)) as Hex;
  assert.ok(await verifySignedQuote(quote, long, ctx({ publicClient: node })));
});

// The relay's response schema takes any 40 hex characters; the typed data can only be hashed with an
// address in lower case or with a correct EIP-55 checksum.
const upperCase = (address: string) => "0x" + address.slice(2).toUpperCase();
const badChecksum = (address: string) =>
  // Swaps the case of the first letter of the checksummed form.
  address.replace(/(?<=^0x[0-9]*)[a-fA-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

for (const field of ["maker", "taker"] as const)
  test(`a ${field} address that cannot be hashed is a refused quote, not another error`, async () => {
    const { address } = testAccounts[field];
    const signature = await sign(baseQuote);
    // The node is not asked about such a quote.
    const node = {
      getCode: async () => assert.fail("the node was asked"),
      verifyTypedData: async () => assert.fail("the node was asked"),
    } as unknown as QuoteVerificationContext["publicClient"];
    for (const bad of [upperCase(address), badChecksum(address), "0x12"]) {
      // The same account in another case passes the mismatch check, which ignores case.
      // A short address matches only an RFQ that names the same text.
      const rfq = { ...ctx().rfq, taker: field === "taker" && bad === "0x12" ? bad : taker };
      await refused("INVALID_ADDRESS", { ...baseQuote, [field]: bad }, signature, ctx({ publicClient: node, rfq }));
    }
    // A correct checksum is accepted as it is written.
    const checksummed = { ...baseQuote, [field]: address };
    assert.ok(await verifySignedQuote(checksummed, await sign(checksummed), ctx()));
  });

const WALLET = ("0x" + "c0de".repeat(10)) as Hex;
const MAGIC_8010 = "8010".repeat(16);
/** A node on which every maker has code that takes every signature. */
const yesNode = walletNode(() => true);
const erc8010Wrap = async (signature: Hex) => {
  const { r, s, yParity } = await testAccounts.admin.signAuthorization!({
    contractAddress: testAccounts.admin.address,
    chainId: 84532,
    nonce: 0,
  });
  return serializeErc8010Signature({
    authorization: { address: testAccounts.admin.address, chainId: 84532, nonce: 0, r, s, yParity: yParity! },
    signature,
  });
};

test("an ERC-8010 suffix is refused, as the contract is given the raw bytes", async () => {
  const quote = { ...baseQuote, maker: WALLET };
  const inner = await sign(quote, testAccounts.trader);
  // The bare suffix, a full wrapper and a good signature followed by the suffix.
  for (const signature of [`0x${MAGIC_8010}`, await erc8010Wrap(inner), inner + MAGIC_8010] as Hex[])
    await refused("SIGNATURE_INVALID", quote, signature, ctx({ publicClient: yesNode }));
  await refused("SIGNATURE_INVALID", baseQuote, `0x${MAGIC_8010}`);
  await refused("SIGNATURE_INVALID", baseQuote, await erc8010Wrap(await sign(baseQuote)));
  // The same bytes anywhere but at the end mean nothing.
  const inside = ("0x" + MAGIC_8010 + inner.slice(2)) as Hex;
  assert.ok(await verifySignedQuote(quote, inside, ctx({ publicClient: yesNode })));
});

test("a node failure is not a verdict on the signature: it propagates", async () => {
  const signature = await sign(baseQuote);
  const down = new Error("RPC is down");
  const fails = async () => {
    throw down;
  };
  for (const publicClient of [
    { getCode: fails, verifyTypedData: async () => true },
    { getCode: async () => undefined, verifyTypedData: fails },
    { getCode: async () => "0x60016000", verifyTypedData: async () => true, call: fails },
  ] as unknown as QuoteVerificationContext["publicClient"][])
    await assert.rejects(
      verifySignedQuote(baseQuote, signature, ctx({ publicClient })),
      (error: unknown) => error === down,
    );
});

const walletQuote = { ...baseQuote, maker: WALLET };
const refusedQuote = (error: unknown) =>
  error instanceof QuoteVerificationError && error.code === "SIGNATURE_INVALID";

test("the code of a maker is the only judge of its signature, by the whole word it answers with", async () => {
  // Signed by the maker's own key, for a maker that has code (an EIP-7702 delegation) which refuses.
  const own = await sign(baseQuote);
  await refused("SIGNATURE_INVALID", baseQuote, own, ctx({ publicClient: walletNode(() => false) }));
  // Any answer but the two words the check returns means the node did not run it: not a verdict.
  for (const data of [undefined, "0x", "0x01", numberToHex(2, { size: 32 }), `${YES}00`]) {
    const node = {
      getCode: async () => "0x60016000",
      verifyTypedData: async () => true,
      call: async () => ({ data }),
    } as unknown as QuoteVerificationContext["publicClient"];
    await assert.rejects(
      verifySignedQuote(walletQuote, own, ctx({ publicClient: node })),
      (error: unknown) =>
        error instanceof Error && !(error instanceof QuoteVerificationError),
      String(data),
    );
  }
});

test("a signature that no call can carry is refused without asking the node", async () => {
  const node = {
    getCode: async () => "0x60016000",
    verifyTypedData: async () => assert.fail("viem's validator was asked"),
    call: async () => assert.fail("the node was asked"),
  } as unknown as QuoteVerificationContext["publicClient"];
  // Half a byte, no hex at all (also of an even length), and one byte more than a node runs as
  // creation code: 49,152 bytes less the check's 48, the maker's 32 and 100 around the signature.
  for (const signature of ["0x123", "not a signature", "0xzz", `0x${"11".repeat(48_973)}`] as Hex[])
    await refused("SIGNATURE_INVALID", walletQuote, signature, ctx({ publicClient: node }));
  // The longest that fits is asked, as is the relay's longest, 8,192 bytes.
  for (const bytes of [8192, 48_972])
    assert.ok(await verifySignedQuote(walletQuote, `0x${"11".repeat(bytes)}`, ctx({ publicClient: yesNode })), String(bytes));
});

test("a wallet's refusal is SIGNATURE_INVALID, however the node words a failing wallet", async () => {
  const signature = await sign(baseQuote);
  for (const error of WORDINGS) {
    // Asked directly, the wallet fails in the node's words; asked inside the check, the answer is 0.
    const node = await mockNode(({ to }) => (to ? { error } : { result: NO }));
    try {
      await assert.rejects(
        verifySignedQuote(walletQuote, signature, ctx({ publicClient: node.publicClient })),
        refusedQuote,
        error.message,
      );
      assert.deepEqual(node.calls.map(({ to }) => to), [undefined], error.message);
    } finally {
      await node.close();
    }
  }
});

test("a node or transport failure propagates and is never read as a refusal", async () => {
  const signature = await sign(baseQuote);
  const failures: [string, Reply][] = [
    ["HTTP 500", { status: 500 }],
    ["HTTP 503", { status: 503 }],
    ["HTTP 429", { status: 429 }],
    ["timeout", "silence"],
    ["internal error", { error: { code: -32603, message: "Internal error" } }],
    ["header not found", { error: { code: -32000, message: "header not found" } }],
    ["rate limited", { error: { code: -32005, message: "limit exceeded" } }],
    // The check has no REVERT and catches what the wallet does, so an error that speaks of one is
    // the node's own, such as a gas cap too low to run it.
    ...WORDINGS.map((error): [string, Reply] => [`${error.code} ${error.message}`, { error }]),
  ];
  for (const [label, reply] of failures) {
    const node = await mockNode(() => reply);
    try {
      await assert.rejects(
        verifySignedQuote(walletQuote, signature, ctx({ publicClient: node.publicClient })),
        (error: unknown) => (error as Error).name === "CallExecutionError",
        label,
      );
    } finally {
      await node.close();
    }
  }
  // Nothing listens at all.
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const nobody = createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }) });
  await assert.rejects(
    verifySignedQuote(walletQuote, signature, ctx({ publicClient: nobody })),
    (error: unknown) => !(error instanceof QuoteVerificationError),
  );
});

// The code of a refused quote is that of the first check that fails.
test("an unhashable address does not hide an earlier failed check, and hides a later one", async () => {
  const maker = upperCase(makerKey.address);
  const signature = await sign(baseQuote);
  const earlier: [QuoteVerificationCode, Partial<QuoteFields>, Partial<QuoteVerificationContext>][] = [
    ["DEPLOYMENT_MISMATCH", {}, { deployment: { ...deployment, chainId: 8453 as never } }],
    ["MAKER_MISMATCH", {}, { maker: testAccounts.proposer.address }],
    ["TAKER_MISMATCH", { taker: testAccounts.taker2.address.toLowerCase() }, {}],
    ["TERMS_MISMATCH", { quantity: "9" }, {}],
    ["INVALID_PRICE", { priceBps: "0" }, {}],
    ["INVALID_LIFETIME", { expiresAt: "1061" }, {}],
    ["AFTER_CLOSE", {}, { market: { marketId: "1", specHash: SPEC_HASH, closeAt: 1029 } }],
    ["NOT_YET_VALID", {}, { now: 999n }],
    ["EXPIRED", {}, { now: 1030n }],
  ];
  for (const [code, patch, context] of earlier)
    await refused(code, { ...baseQuote, maker, ...patch }, signature, ctx(context));
  for (const later of [
    serializeErc6492Signature({ address: testAccounts.admin.address, data: "0x", signature }),
    await erc8010Wrap(signature),
    "0x12" as Hex,
  ])
    await refused("INVALID_ADDRESS", { ...baseQuote, maker }, later);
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
    assert.equal(approvalFor(tiny, unit, FEE_BPS, FLOOR), cost + FLOOR);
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

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
  test(`a quote whose cost and fee reach the most it can pay out is marked cannotProfit, with ${label}`, async () => {
    const check = async (quantity: string, priceBps: string, patch: Partial<QuoteVerificationContext> = {}) => {
      const quote = { ...baseQuote, quantity, priceBps };
      const rfq = { marketId: "1", side: "YES" as const, quantity, taker };
      return verifySignedQuote(quote, await sign(quote), ctx({ unit, rfq, ...patch }));
    };
    // The tester's quote: 0.9999 a share plus the 1% fee costs 1.009899 for a payout of at most 1.
    const tester = await check("1", "9999");
    assert.equal(tester.maxCost, (1_009_899n * unit) / UNIT_6);
    assert.equal(tester.maxPayout, unit);
    assert.equal(tester.cannotProfit, true);
    // At a 1% fee the boundary lies between 9900 and 9901 bps, at any size.
    for (const quantity of ["1", "10", "100"]) {
      assert.equal((await check(quantity, "9900")).cannotProfit, false);
      assert.equal((await check(quantity, "9901")).cannotProfit, true);
      assert.equal((await check(quantity, "9901")).maxPayout, BigInt(quantity) * unit);
    }
    // Without a fee every valid price leaves something; a cost equal to the payout leaves nothing.
    assert.equal((await check("1", "9999", { feeBps: 0 })).cannotProfit, false);
    assert.equal((await check("1", "9999", { feeBps: 0, minTakerFee: unit / 10_000n })).cannotProfit, true);
    // The per-fill floor counts too.
    assert.equal((await check("1", "9000", { minTakerFee: unit / 5n })).cannotProfit, true);
  });

test("a generation without minTakerFee (p2-alpha-1) keeps the rate-only fee", () => {
  // Its contract charges 1 base unit here; a floor would make fee and maxCost too high for live quotes.
  assert.equal(minTakerFeeOf({}), 0n);
  assert.equal(minTakerFeeOf({ minTakerFee: "1000" }), 1_000n);
  assert.equal(feeOf(100n, FEE_BPS), 1n);
  assert.equal(approvalFor({ quantity: "1", priceBps: "1" }, UNIT_6, FEE_BPS), 101n);
});
