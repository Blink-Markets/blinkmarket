import {
  concatHex,
  encodeFunctionData,
  hashTypedData,
  isAddress,
  isErc6492Signature,
  isErc8010Signature,
  isHex,
  numberToHex,
  padHex,
  parseAbi,
  size,
  slice,
  hexToBigInt,
  zeroAddress,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CHAIN_ID,
  quoteTypes,
  type ProtocolDeployment,
  type ProtocolMarket,
  type QuoteFields,
} from "@blink/schemas";

export type QuoteVerificationCode =
  | "DEPLOYMENT_MISMATCH"
  | "MAKER_MISMATCH"
  | "TAKER_MISMATCH"
  | "TERMS_MISMATCH"
  | "INVALID_PRICE"
  | "INVALID_LIFETIME"
  | "NOT_YET_VALID"
  | "EXPIRED"
  | "AFTER_CLOSE"
  | "INVALID_ADDRESS"
  | "SIGNATURE_INVALID";

export class QuoteVerificationError extends Error {
  constructor(public readonly code: QuoteVerificationCode) {
    super(code);
    this.name = "QuoteVerificationError";
  }
}

/**
 * Seconds a quote must still have left (unless the caller says otherwise): room for the approval,
 * the fill and some slack. A margin, not a measured block time; Base Sepolia's blocks are well
 * under a second apart, so it is ample there. A slower chain needs a larger value.
 */
export const DEFAULT_MIN_VALIDITY_SECONDS = 6n;
/** BlinkMarkets refuses a quote that lives longer than this. */
const MAX_LIFETIME_SECONDS = 60n;
// OpenZeppelin ECDSA.tryRecover, which fillQuote uses for a maker without code, refuses s above half
// the curve order.
const HALF_CURVE_ORDER =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const lower = (value: string) => value.toLowerCase();

export type QuoteVerificationContext = {
  /**
   * The node the taker trusts (chain 84532). `getCode` reads the maker's code; the signature of a
   * maker without code is checked with `verifyTypedData`, that of a maker with code with `call`.
   */
  publicClient: Pick<PublicClient, "getCode" | "verifyTypedData" | "call">;
  /** The generation the taker trusts: from `getDeployment()`, never from the quote itself. */
  deployment: Pick<ProtocolDeployment, "chainId" | "generation">;
  /**
   * The base units of one whole collateral token of that deployment: `collateralOf(deployment).unit`.
   * Required, with no default, so that a vault deployment is never counted at 6 decimals.
   */
  unit: bigint;
  /** The market as the indexer reports it; the quote must name its spec hash and end before it closes. */
  market: Pick<ProtocolMarket, "marketId" | "specHash" | "closeAt">;
  /** What the taker asked for, and its own address, the only account the quote may name. */
  rfq: {
    marketId: string;
    side: "YES" | "NO";
    quantity: string;
    taker: string;
  };
  /** Chain time in seconds (the latest block's timestamp), never the host clock. */
  now: bigint;
  /** Params.feeBps of the generation. */
  feeBps: number;
  /**
   * Params.minTakerFee of the generation, in collateral base units. Omit it (0) for a generation whose manifest has no such
   * field (p2-alpha-1): its contract charges no floor, and a floor here would overstate `fee` and `maxCost`.
   */
  minTakerFee?: bigint | undefined;
  /** The maker the taker means to deal with, if it picked one. */
  maker?: string | undefined;
  /** Default `DEFAULT_MIN_VALIDITY_SECONDS`; 0 accepts a quote until its last second. */
  minValiditySeconds?: bigint | undefined;
};
export type VerifiedQuote = {
  /** The EIP-712 digest BlinkMarkets records as consumed. */
  digest: Hex;
  takerCost: bigint;
  fee: bigint;
  /** takerCost + fee: what the taker's allowance must cover. */
  maxCost: bigint;
};

/**
 * takerCost = quantity x priceBps x (unit / 10,000) base units, as fillQuote charges it. `unit` is the
 * base units of one whole collateral token, `collateralOf(deployment).unit`; there is no default.
 */
export const takerCostOf = (
  quote: Pick<QuoteFields, "quantity" | "priceBps">,
  unit: bigint,
) => BigInt(quote.quantity) * BigInt(quote.priceBps) * (unit / 10_000n);
/**
 * The manifest's Params.minTakerFee in collateral base units: 0 when the generation has none (p2-alpha-1), so its
 * quotes keep the old fee. Pass `deployment.params.minTakerFee`.
 */
export const minTakerFeeOf = (params: { minTakerFee?: string | undefined }) => BigInt(params.minTakerFee ?? "0");
/**
 * The fee is charged on top of the taker cost, rounded down and never below the generation's floor, as fillQuote
 * does. The floor defaults to 0, the p2-alpha-1 rule.
 */
export const feeOf = (takerCost: bigint, feeBps: number, minTakerFee = 0n) => {
  const fee = (takerCost * BigInt(feeBps)) / 10_000n;
  return fee > minTakerFee ? fee : minTakerFee;
};

/** What a taker must approve for this quote: the cost plus the fee, never less. */
export function approvalFor(
  quote: Pick<QuoteFields, "quantity" | "priceBps">,
  unit: bigint,
  feeBps: number,
  minTakerFee = 0n,
): bigint {
  const takerCost = takerCostOf(quote, unit);
  return takerCost + feeOf(takerCost, feeBps, minTakerFee);
}

// What fillQuote accepts from a maker without code: 65 bytes, low s, v of 27 or 28.
function isCanonicalEcdsa(signature: Hex): boolean {
  if (!isHex(signature, { strict: true }) || size(signature) !== 65)
    return false;
  const v = hexToBigInt(slice(signature, 64, 65));
  return (
    (v === 27n || v === 28n) &&
    hexToBigInt(slice(signature, 32, 64)) <= HALF_CURVE_ORDER
  );
}

const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);
/**
 * Creation code that sends a maker with code the calldata OpenZeppelin `SignatureChecker` sends it
 * in fillQuote, and returns the word 1 or 0. It is run by `eth_call` and never deployed. Appended to it:
 * the maker as a word, then the calldata of `isValidSignature`.
 *
 * The answer is judged in the EVM as fillQuote judges it: the STATICCALL succeeds, at least 32 bytes
 * come back and the first word is the selector, left-aligned. It copies that one word only and has
 * no REVERT, so a wallet that reverts, runs out of its gas or answers at any length ends in 0, as
 * long as the node runs the check with the gas below.
 */
const WALLET_CHECK: Hex = `0x${[
  "602060305f39", // CODECOPY(0, 0x30, 32): the maker word; 0x30 is the length of this program
  "5f51", // maker
  "605038038060505f39", // n = CODESIZE - 0x50; CODECOPY(0, 0x50, n): the calldata
  "60205f825f855afa", // success = STATICCALL(GAS, maker, 0, n, 0, 32)
  "3d601f1016", // success and RETURNDATASIZE > 31
  "5f51631626ba7e60e01b1416", // and MLOAD(0) == 0x1626ba7e << 224
  "5f5260205ff3", // return that as one word
].join("")}`;
/**
 * The gas of the check: 2^24, the most one transaction may have under EIP-7825, which Base enforces,
 * so no fill can give a wallet more. Without it `eth_call` runs at the node's own cap, and a
 * maker's code could spend that on slow work until the request timed out. A node whose cap is lower
 * runs the check with less, or refuses the call.
 */
const WALLET_CHECK_GAS = 16_777_216n;
/** EIP-3860: a node refuses to run longer creation code. */
const MAX_INITCODE_BYTES = 49_152;

/** Whether the code of `maker` takes `signature` for `digest`, as fillQuote would read its answer. */
async function walletTakes(
  publicClient: QuoteVerificationContext["publicClient"],
  maker: Hex,
  digest: Hex,
  signature: Hex,
): Promise<boolean> {
  // Calldata carries whole bytes only.
  if (!isHex(signature, { strict: true }) || signature.length % 2 !== 0)
    return false;
  const encoded = encodeFunctionData({
    abi: erc1271Abi,
    functionName: "isValidSignature",
    args: [digest, signature],
  });
  // As SignatureChecker sends it: the selector, the digest, the offset, the length and the
  // signature's own bytes, without the padding to a whole word that the ABI encoder adds.
  const data = concatHex([
    WALLET_CHECK,
    padHex(maker),
    slice(encoded, 0, 100 + size(signature)),
  ]);
  // More than 48,972 bytes of signature: the relay stores at most 8,192.
  if (size(data) > MAX_INITCODE_BYTES) return false;
  // Nothing is caught: a wallet's refusal is the answer 0, so an error is the node's or the
  // transport's.
  const answer = (await publicClient.call({ data, gas: WALLET_CHECK_GAS }))
    .data;
  if (answer === numberToHex(1, { size: 32 })) return true;
  if (answer === numberToHex(0, { size: 32 })) return false;
  throw new Error("The node did not run the wallet signature check");
}

/**
 * The EIP-712 typed data of a quote: what a maker signs and what BlinkMarkets hashes. The domain
 * is the deployment's BlinkMarkets on chain 84532; the one builder for both sides of a fill.
 */
export function quoteTypedData(
  quote: QuoteFields,
  deployment: Pick<ProtocolDeployment, "generation">,
) {
  return {
    domain: {
      name: "Blink RFQ",
      version: "0.2",
      chainId: CHAIN_ID,
      verifyingContract: deployment.generation.markets as Hex,
    },
    types: quoteTypes,
    primaryType: "Quote" as const,
    message: {
      marketId: BigInt(quote.marketId),
      specHash: quote.specHash as Hex,
      maker: quote.maker as Hex,
      taker: quote.taker as Hex,
      side: Number(quote.side),
      quantity: BigInt(quote.quantity),
      priceBps: Number(quote.priceBps),
      validAfter: BigInt(quote.validAfter),
      expiresAt: BigInt(quote.expiresAt),
      nonce: BigInt(quote.nonce),
      epoch: BigInt(quote.epoch),
    },
  };
}

/**
 * Throws `QuoteVerificationError` with the first failed check, else returns the digest and what
 * the taker will pay. The domain and types come from this code and the trusted deployment, never
 * from the relay, and the signature is checked against chain state: of a maker without code by
 * recovery, of a maker with code (ERC-1271, EIP-7702) by asking that code alone, as fillQuote does.
 * A node or transport failure propagates as it is. It is async: a caller that forgets to await gets
 * a promise, not a quote it may use.
 */
export async function verifySignedQuote(
  quote: QuoteFields,
  signature: Hex,
  ctx: QuoteVerificationContext,
): Promise<VerifiedQuote> {
  const fail = (code: QuoteVerificationCode): never => {
    throw new QuoteVerificationError(code);
  };
  const { deployment, market, rfq } = ctx;
  if (deployment.chainId !== CHAIN_ID) return fail("DEPLOYMENT_MISMATCH");
  if (ctx.maker !== undefined && lower(quote.maker) !== lower(ctx.maker))
    return fail("MAKER_MISMATCH");
  if (lower(quote.taker) !== lower(rfq.taker)) return fail("TAKER_MISMATCH");
  if (
    BigInt(quote.marketId) !== BigInt(rfq.marketId) ||
    BigInt(quote.marketId) !== BigInt(market.marketId) ||
    quote.side !== (rfq.side === "YES" ? "0" : "1") ||
    BigInt(quote.quantity) !== BigInt(rfq.quantity) ||
    lower(quote.specHash) !== lower(market.specHash)
  )
    return fail("TERMS_MISMATCH");
  const price = BigInt(quote.priceBps);
  if (price < 1n || price > 9999n) return fail("INVALID_PRICE");
  const validAfter = BigInt(quote.validAfter);
  const expiresAt = BigInt(quote.expiresAt);
  if (
    expiresAt <= validAfter ||
    expiresAt - validAfter > MAX_LIFETIME_SECONDS
  )
    return fail("INVALID_LIFETIME");
  if (expiresAt > BigInt(market.closeAt)) return fail("AFTER_CLOSE");
  // The contract needs validAfter <= now < expiresAt, and the taker needs room to approve and fill.
  if (ctx.now < validAfter) return fail("NOT_YET_VALID");
  const left = expiresAt - ctx.now;
  if (left <= 0n || left < (ctx.minValiditySeconds ?? DEFAULT_MIN_VALIDITY_SECONDS))
    return fail("EXPIRED");
  // The typed data cannot be hashed with an address in upper case or with a wrong EIP-55 checksum,
  // and the comparisons above ignore case. The quote is refused, never rewritten.
  if (!isAddress(quote.maker) || !isAddress(quote.taker))
    return fail("INVALID_ADDRESS");

  const typed = quoteTypedData(quote, deployment);
  // BlinkMarkets takes ECDSA (no code) or ERC-1271 (code) over the signature bytes as they are.
  // A wrapper is meant to be unwrapped before the wallet is asked, which fillQuote does not do, so
  // neither is taken, also from a wallet that would take the raw bytes.
  if (isErc6492Signature(signature) || isErc8010Signature(signature))
    return fail("SIGNATURE_INVALID");
  const code = await ctx.publicClient.getCode({
    address: quote.maker as Hex,
  });
  let valid: boolean;
  if (!code || code === "0x") {
    // ecrecover answers zero for what it cannot recover, which viem's validator would take as a
    // signature by the zero address.
    if (quote.maker === zeroAddress || !isCanonicalEcdsa(signature))
      return fail("SIGNATURE_INVALID");
    valid = await ctx.publicClient.verifyTypedData({
      address: quote.maker as Hex,
      ...typed,
      signature,
    });
  } else
    // Not `verifyTypedData`: it recovers the maker's key when the wallet refuses, and reads only the
    // first four bytes of the answer.
    valid = await walletTakes(
      ctx.publicClient,
      quote.maker as Hex,
      hashTypedData(typed),
      signature,
    );
  if (!valid) return fail("SIGNATURE_INVALID");

  const takerCost = takerCostOf(quote, ctx.unit);
  const fee = feeOf(takerCost, ctx.feeBps, ctx.minTakerFee);
  return {
    digest: hashTypedData(typed),
    takerCost,
    fee,
    maxCost: takerCost + fee,
  };
}
