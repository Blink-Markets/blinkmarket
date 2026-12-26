import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  hashTypedData,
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
});
const typed = (
  q: QuoteFields,
  domain: { version?: string; verifyingContract?: Hex } = {},
) => ({
  domain: {
    name: "Blink RFQ",
    version: domain.version ?? "0.2",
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
  // The deployment of the context needs only the chain and the generation.
  const lean: QuoteVerificationContext = { ...ctx(), deployment: { chainId: deployment.chainId, generation: deployment.generation } };
  assert.equal(lean.unit, UNIT_6);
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

test("an ERC-6492 wrapper is refused for a contract wallet, although the node's validator takes it", async () => {
  const wallet = ("0x" + "c0de".repeat(10)) as Hex;
  const quote = { ...baseQuote, maker: wallet };
  // A node with viem's validator says yes to the wallet's signature, wrapped or not.
  const node = {
    getCode: async () => "0x60016000" as Hex,
    verifyTypedData: async () => true,
  } as unknown as QuoteVerificationContext["publicClient"];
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
/** A node that says yes to every signature of a maker with code. */
const yesNode = {
  getCode: async () => "0x60016000" as Hex,
  verifyTypedData: async () => true,
} as unknown as QuoteVerificationContext["publicClient"];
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
  // What viem's readContract throws when the node is unreachable.
  const down = new ContractFunctionExecutionError(new BaseError("HTTP request failed."), {
    abi: parseAbi(["function isValidSignature(bytes32, bytes) view returns (bytes4)"]),
    functionName: "isValidSignature",
    args: [SPEC_HASH, signature],
  });
  const fails = async () => {
    throw down;
  };
  for (const publicClient of [
    { getCode: fails, verifyTypedData: async () => true },
    { getCode: async () => undefined, verifyTypedData: fails },
    { getCode: async () => "0x60016000", verifyTypedData: async () => true, readContract: fails },
  ] as unknown as QuoteVerificationContext["publicClient"][])
    await assert.rejects(
      verifySignedQuote(baseQuote, signature, ctx({ publicClient })),
      (error: unknown) => error === down,
    );
});

// viem falls back to ECDSA recovery when a wallet refuses, so for a maker with code (an EIP-7702
// delegation) the account key's own signature passes its check. fillQuote asks the wallet only.
test("a maker with code that signed with its own key is verified only if its code accepts it", async () => {
  const signature = await sign(baseQuote);
  const abi = parseAbi(["function isValidSignature(bytes32, bytes) view returns (bytes4)"]);
  const asked: unknown[] = [];
  const wallet = (answer: () => Hex) =>
    ({
      ...yesNode,
      readContract: async (call: { address: Hex; args: unknown[] }) => {
        asked.push([call.address, ...call.args]);
        return answer();
      },
    }) as unknown as QuoteVerificationContext["publicClient"];
  assert.ok(await verifySignedQuote(baseQuote, signature, ctx({ publicClient: wallet(() => "0x1626ba7e") })));
  assert.deepEqual(asked, [[baseQuote.maker, hashTypedData(typed(baseQuote)), signature]]);
  const failure = (cause: ContractFunctionRevertedError | ContractFunctionZeroDataError) => () => {
    throw new ContractFunctionExecutionError(cause, { abi, functionName: "isValidSignature", args: [SPEC_HASH, signature] });
  };
  for (const answer of [
    () => "0xffffffff" as const,
    failure(new ContractFunctionRevertedError({ abi, functionName: "isValidSignature" })),
    failure(new ContractFunctionZeroDataError({ functionName: "isValidSignature" })),
  ])
    await refused("SIGNATURE_INVALID", baseQuote, signature, ctx({ publicClient: wallet(answer) }));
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

test("a generation without minTakerFee (p2-alpha-1) keeps the rate-only fee", () => {
  // Its contract charges 1 base unit here; a floor would make fee and maxCost too high for live quotes.
  assert.equal(minTakerFeeOf({}), 0n);
  assert.equal(minTakerFeeOf({ minTakerFee: "1000" }), 1_000n);
  assert.equal(feeOf(100n, FEE_BPS), 1n);
  assert.equal(approvalFor({ quantity: "1", priceBps: "1" }, UNIT_6, FEE_BPS), 101n);
});
