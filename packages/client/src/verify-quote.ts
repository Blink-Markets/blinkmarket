import {
  hashTypedData,
  isAddress,
  isErc6492Signature,
  isErc8010Signature,
  isHex,
  size,
  slice,
  hexToBigInt,
  zeroAddress,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CHAIN_ID,
  isOpeningQuote,
  isSaleQuote,
  quoteStructOf,
  saleTermsOf,
  quoteTypedDataOf,
  walletTakes,
  type ProtocolDeployment,
  type ProtocolMarket,
  type QuoteFields,
} from "@blink/schemas";
import { resolutionRulesOf } from "./agent-abi.ts";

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
  | "SIGNATURE_INVALID"
  /** Sales only: the seller holds fewer shares, or the sale would move less cost than the maker asks for. */
  | "INSUFFICIENT_SHARES"
  | "COST_TOO_LOW";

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
  deployment: Pick<ProtocolDeployment, "chainId" | "generation" | "contracts">;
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
    action?: "OPEN" | undefined;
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
  /** quantity x unit: what the shares pay if the taker's side wins, and the most they can ever pay. */
  maxPayout: bigint;
  /**
   * True when `maxCost` is at or above `maxPayout`, so that no outcome returns more than the fill costs (at a 1%
   * fee: any price above 9900 bps). The quote is genuine and the contract takes it, so it is not refused here;
   * a trader should not fill it.
   */
  cannotProfit: boolean;
};
/** To check a bid for shares the taker holds. */
export type SaleVerificationContext = Omit<QuoteVerificationContext, "rfq" | "minTakerFee"> & {
  /** Params.minTakerFee, which every generation with sales has. Without it `received` would be too high, so it is required. */
  minTakerFee: bigint;
  rfq: Omit<QuoteVerificationContext["rfq"], "action"> & { action: "SELL" };
  /**
   * What the seller holds on that side, and the cost of its open shares without its claims: on chain `positionCost` less the
   * refund-only part of `positionClaims`, in the API `costMicros`.
   */
  position: { shares: bigint; cost: bigint };
};
export type VerifiedSale = {
  /** The EIP-712 digest BlinkMarkets records as consumed. */
  digest: Hex;
  /** quantity x price, which the maker pays. */
  proceeds: bigint;
  /** Params.minTakerFee, and never more than the proceeds. */
  fee: bigint;
  /** proceeds - fee: what arrives in the seller's wallet. A sale needs no allowance. */
  received: bigint;
  /** The cost that goes to the maker, and the part that stays with the seller and is paid on INVALID only. */
  costMoved: bigint;
  refundOnly: bigint;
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

/**
 * The EIP-712 typed data of a quote: what a maker signs and what BlinkMarkets hashes. The domain
 * is the deployment's BlinkMarkets on chain 84532; the one builder for both sides of a fill.
 */
export const quoteTypedData = (
  quote: QuoteFields,
  deployment: Pick<ProtocolDeployment, "generation" | "contracts">,
) => quoteTypedDataOf(quote, deployment.generation.markets, resolutionRulesOf(deployment));

/** What a sale moves, for a maker that prices a bid and for a seller that compares bids. */
export { saleTermsOf };

/** The tuple `fillQuote` and `cancelQuote` take, for the ABI of `marketsAbiFor(deployment)`. */
export const quoteStruct = (quote: QuoteFields, deployment: Pick<ProtocolDeployment, "contracts">) =>
  quoteStructOf(quote, resolutionRulesOf(deployment));

/**
 * Throws `QuoteVerificationError` with the first failed check, else returns the digest and what
 * the taker will pay. The domain and types come from this code and the trusted deployment, never
 * from the relay, and the signature is checked against chain state: of a maker without code by
 * recovery, of a maker with code (ERC-1271, EIP-7702) by asking that code alone, as fillQuote does.
 * A node or transport failure propagates as it is. It is async: a caller that forgets to await gets
 * a promise, not a quote it may use.
 */
export async function verifySignedQuote(quote: QuoteFields, signature: Hex, ctx: SaleVerificationContext): Promise<VerifiedSale>;
export async function verifySignedQuote(quote: QuoteFields, signature: Hex, ctx: QuoteVerificationContext): Promise<VerifiedQuote>;
export async function verifySignedQuote(
  quote: QuoteFields,
  signature: Hex,
  ctx: QuoteVerificationContext | SaleVerificationContext,
): Promise<VerifiedQuote | VerifiedSale> {
  const fail = (code: QuoteVerificationCode): never => {
    throw new QuoteVerificationError(code);
  };
  const { deployment, market, rfq } = ctx;
  const sellerCtx = ctx.rfq.action === "SELL" ? (ctx as SaleVerificationContext) : undefined;
  // The types say all this. A JavaScript caller that leaves a part out must not have something else checked.
  if (!sellerCtx && ctx.rfq.action !== undefined && ctx.rfq.action !== "OPEN") throw new TypeError("rfq.action is OPEN or SELL");
  if (sellerCtx && (typeof sellerCtx.position?.shares !== "bigint" || typeof sellerCtx.position.cost !== "bigint"))
    throw new TypeError("a sale needs the seller's position");
  if (sellerCtx && typeof sellerCtx.minTakerFee !== "bigint") throw new TypeError("a sale needs Params.minTakerFee");
  const selling = sellerCtx?.position;
  if (deployment.chainId !== CHAIN_ID) return fail("DEPLOYMENT_MISMATCH");
  if (ctx.maker !== undefined && lower(quote.maker) !== lower(ctx.maker))
    return fail("MAKER_MISMATCH");
  if (lower(quote.taker) !== lower(rfq.taker)) return fail("TAKER_MISMATCH");
  if (
    BigInt(quote.marketId) !== BigInt(rfq.marketId) ||
    BigInt(quote.marketId) !== BigInt(market.marketId) ||
    quote.side !== (rfq.side === "YES" ? "0" : "1") ||
    BigInt(quote.quantity) !== BigInt(rfq.quantity) ||
    lower(quote.specHash) !== lower(market.specHash) ||
    // A quote that would sell the taker's shares does not answer a request to buy, nor the other way round.
    !(sellerCtx ? isSaleQuote : isOpeningQuote)(quote, resolutionRulesOf(deployment))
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

  if (selling && selling.shares < BigInt(quote.quantity)) return fail("INSUFFICIENT_SHARES");
  const sale = selling && saleTermsOf({ held: selling.shares, cost: selling.cost }, quote, ctx.unit);
  if (sale && sale.costMoved < BigInt(quote.minCost ?? "0")) return fail("COST_TOO_LOW");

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
      (request) => ctx.publicClient.call(request),
      quote.maker as Hex,
      hashTypedData(typed),
      signature,
    );
  if (!valid) return fail("SIGNATURE_INVALID");

  if (sale) {
    const floor = sellerCtx!.minTakerFee;
    const fee = floor < sale.proceeds ? floor : sale.proceeds;
    return { digest: hashTypedData(typed), ...sale, fee, received: sale.proceeds - fee };
  }
  const takerCost = takerCostOf(quote, ctx.unit);
  const fee = feeOf(takerCost, ctx.feeBps, ctx.minTakerFee);
  const maxCost = takerCost + fee;
  const maxPayout = BigInt(quote.quantity) * ctx.unit;
  return {
    digest: hashTypedData(typed),
    takerCost,
    fee,
    maxCost,
    maxPayout,
    cannotProfit: maxCost >= maxPayout,
  };
}
