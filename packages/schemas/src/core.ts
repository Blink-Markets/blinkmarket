import type { ResolutionRules } from "./protocol-params.ts";
import { z } from "zod";

export const CHAIN_ID = 84532 as const;
export const DecimalInteger = z
  .string()
  .max(78)
  .regex(/^(0|[1-9][0-9]*)$/);
export const Uint256 = DecimalInteger.pipe(
  z.string().refine((v) => BigInt(v) < 2n ** 256n, "uint256 overflow"),
);
export const Uint64 = DecimalInteger.pipe(
  z.string().refine((v) => BigInt(v) < 2n ** 64n, "uint64 overflow"),
);
export const PositiveUint256 = Uint256.refine((v) => v !== "0");
export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export type Address = z.infer<typeof Address>;
export const Hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export type Hash = z.infer<typeof Hash>;
export const Mode = z.enum(["LIVE", "REPLAY"]);
export const Outcome = z.enum(["YES", "NO", "INVALID"]);
export const TransactionState = z.enum([
  "CREATED",
  "SIGNED",
  "SUBMITTED",
  "PRECONFIRMED",
  "INCLUDED",
  "FINALIZED",
  "REVERTED",
  "REPLACED",
  "UNKNOWN",
  "REORGED",
]);

export const MarketSpecV01 = z
  .strictObject({
    schemaVersion: z.literal("blink.market.v0.1"),
    mode: Mode,
    templateId: z.literal("GM_LT_V1"),
    entityId: z.string().min(1),
    fiscalPeriod: z.string().min(1),
    periodStart: z.iso.date(),
    periodEnd: z.iso.date(),
    metric: z.literal("quarterly_gaap_reported_gross_margin"),
    thresholdBps: z.number().int().min(0).max(10000),
    comparator: z.literal("LT"),
    sourceAllowlist: z.array(z.url()).min(1),
    valueVersion: z.literal("FIRST_QUALIFYING_RELEASE"),
    missingValueOutcome: z.literal("INVALID"),
    invalidYesPayoutMicros: z.literal(500000),
    invalidNoPayoutMicros: z.literal(500000),
    closeAt: Uint64,
    proposalDeadline: Uint64,
    hardDeadline: Uint64,
    challengeSeconds: z.union([z.literal(86400), z.literal(120)]),
    fundingType: z.literal("PLATFORM_RESEARCH_SUBSIDY"),
    sourceEvidenceIds: z.array(z.string().min(1)).min(1),
  })
  .superRefine((s, ctx) => {
    if (
      ![s.closeAt, s.proposalDeadline, s.hardDeadline].every((v) =>
        /^(0|[1-9][0-9]*)$/.test(v),
      )
    )
      return;
    if (!(
      BigInt(s.closeAt) < BigInt(s.proposalDeadline) &&
      BigInt(s.proposalDeadline) < BigInt(s.hardDeadline) &&
      BigInt(s.hardDeadline) - BigInt(s.proposalDeadline) >
        BigInt(s.challengeSeconds)
    )) {
      ctx.addIssue({ code: "custom", message: "Invalid resolution deadlines" });
    }
    if (s.challengeSeconds !== (s.mode === "LIVE" ? 86400 : 120)) {
      ctx.addIssue({
        code: "custom",
        message: "Challenge duration must match mode",
      });
    }
    if (s.periodStart > s.periodEnd)
      ctx.addIssue({ code: "custom", message: "Invalid fiscal period" });
  });
export const ResolutionPolicy = z.strictObject({
  hardDeadlineOutcome: z.literal("INVALID"),
  unfinalizedProposalAtHardDeadline: z.literal("INVALID"),
  invalidPayoutRule: z.literal("HALF_PER_SIDE_NOT_PURCHASE_REFUND"),
  authorityModel: z.literal("TEAM_OPERATED_WHITELISTED_ROLES"),
});
export const MarketSpecV011 = z
  .strictObject({
    ...MarketSpecV01.shape,
    schemaVersion: z.literal("blink.market.v0.1.1"),
    resolutionPolicy: ResolutionPolicy,
  })
  .superRefine((s, ctx) => {
    const { resolutionPolicy: _policy, ...legacy } = s;
    const result = MarketSpecV01.safeParse({
      ...legacy,
      schemaVersion: "blink.market.v0.1",
    });
    if (!result.success)
      for (const issue of result.error.issues)
        ctx.addIssue({
          code: "custom",
          message: issue.message,
          path: issue.path,
        });
  });
export const MarketSpec = z.union([MarketSpecV01, MarketSpecV011]);
export type MarketSpec = z.infer<typeof MarketSpec>;

// This schema is the wire shape; now, approved sources, announcement contamination and the cap are validated by application policy.
export const Quote = z
  .strictObject({
    marketId: Uint256,
    specHash: Hash,
    maker: Address,
    taker: Address,
    side: z.enum(["0", "1"]),
    quantity: Uint64,
    priceBps: DecimalInteger.pipe(
      z.string().refine((v) => BigInt(v) >= 1n && BigInt(v) <= 9999n),
    ),
    validAfter: Uint64,
    expiresAt: Uint64,
    nonce: Uint256,
    epoch: Uint256,
    action: z.enum(["0", "1"]).optional(),
    minCost: Uint256.optional(),
  })
  .superRefine((q, ctx) => {
    if (
      ![q.quantity, q.validAfter, q.expiresAt].every((v) =>
        /^(0|[1-9][0-9]*)$/.test(v),
      )
    )
      return;
    if (
      BigInt(q.quantity) === 0n ||
      BigInt(q.expiresAt) <= BigInt(q.validAfter) ||
      BigInt(q.expiresAt) - BigInt(q.validAfter) > 60n
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Invalid quantity or quote lifetime",
      });
    }
  });
export type Quote = z.infer<typeof Quote>;
const p2Alpha1QuoteTypes = {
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
} as const;
/** The EIP-712 types of a quote for the current contracts. `quoteTypedDataOf` picks the types of a deployment. */
export const quoteTypes = {
  Quote: [
    ...p2Alpha1QuoteTypes.Quote,
    { name: "action", type: "uint8" },
    { name: "minCost", type: "uint256" },
  ],
} as const;
type Hex = `0x${string}`;
/**
 * A quote as the tuple `fillQuote` takes and the EIP-712 message signs. The current contracts have two more fields than
 * p2-alpha-1; a quote that leaves them out opens a position (action 0, minCost 0). A bid has to name its least cost, also when
 * it is 0: it is the maker's only protection against shares that refund almost nothing on INVALID.
 */
export function quoteStructOf(quote: Omit<Quote, "side"> & { side: string }, rules: ResolutionRules) {
  if (quote.action === "1" && quote.minCost === undefined) throw new Error("a bid needs a minCost; \"0\" accepts any cost");
  return {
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
    ...(rules === "p2-alpha-1" ? {} : { action: Number(quote.action ?? "0"), minCost: BigInt(quote.minCost ?? "0") }),
  };
}
/** The version of the "Blink RFQ" EIP-712 domain of a deployment. */
export const quoteDomainVersion = (rules: ResolutionRules) => (rules === "p2-alpha-1" ? "0.2" : "0.3");
/** What a maker signs and BlinkMarkets hashes, by the rules of the deployment: the one builder for both sides of a fill. */
export function quoteTypedDataOf(quote: Parameters<typeof quoteStructOf>[0], markets: string, rules: ResolutionRules) {
  return {
    domain: {
      name: "Blink RFQ",
      version: quoteDomainVersion(rules),
      chainId: 84532,
      verifyingContract: markets as Hex,
    },
    types: (rules === "p2-alpha-1" ? p2Alpha1QuoteTypes : quoteTypes) as typeof quoteTypes,
    primaryType: "Quote" as const,
    message: quoteStructOf(quote, rules) as ReturnType<typeof quoteStructOf> & { action: number; minCost: bigint },
  };
}
/** Whether a quote buys the taker's shares and names its least cost. p2-alpha-1 has no such quote. */
export const isSaleQuote = (quote: { action?: string | undefined; minCost?: string | undefined }, rules: ResolutionRules) =>
  rules !== "p2-alpha-1" && quote.action === "1" && quote.minCost !== undefined;
/**
 * What a sale moves, as BlinkMarkets works it out: the maker takes over the cost of the shares up to the price, and the rest
 * stays with the seller as a refund-only claim. `held` is what the seller has on that side, and has to be at least the quantity;
 * `cost` is the cost of its open shares, without its claims.
 */
export function saleTermsOf(position: { held: bigint; cost: bigint }, quote: { quantity: string; priceBps: string }, unit: bigint) {
  const quantity = BigInt(quote.quantity);
  const proceeds = quantity * BigInt(quote.priceBps) * (unit / 10_000n);
  const cost = (position.cost * quantity) / position.held;
  const costMoved = cost < proceeds ? cost : proceeds;
  return { proceeds, costMoved, refundOnly: cost - costMoved };
}
/** Whether a quote opens a position. p2-alpha-1 knows no other quote, and its quotes do not name the two later fields. */
export const isOpeningQuote = (quote: { action?: string | undefined; minCost?: string | undefined }, rules: ResolutionRules) =>
  rules === "p2-alpha-1"
    ? quote.action === undefined && quote.minCost === undefined
    : (quote.action ?? "0") === "0" && BigInt(quote.minCost ?? "0") === 0n;
export const ErrorCode = z.enum([
  "UNAUTHORIZED",
  "SCOPE_DENIED",
  "WALLET_NOT_VERIFIED",
  "INVALID_WALLET_SIGNATURE",
  "WALLET_CHALLENGE_USED",
  "WALLET_CHALLENGE_EXPIRED",
  "WALLET_ALREADY_BOUND",
  "NOT_REGISTERED",
  "INDEX_STALE",
  "SIGNATURE_CHECK_UNAVAILABLE",
  "KEY_LIMIT_REACHED",
  "REVISION_CONFLICT",
  "CANDIDATE_LOCKED",
  "EVIDENCE_NOT_ALLOWED",
  "DEPLOYMENT_NOT_VERIFIED",
  "MARKET_CAPACITY_CONFLICT",
  "INVALID_APPROVAL_INPUT",
  "INVALID_APPROVAL_CLOCK",
  "CANDIDATE_NOT_APPROVABLE",
  "LIVE_APPROVAL_DISABLED",
  "RESEARCH_BUDGET_OUT_OF_RANGE",
  "CANDIDATE_SPEC_MISMATCH",
  "CANDIDATE_EVIDENCE_MISMATCH",
  "EVIDENCE_SNAPSHOT_MISMATCH",
  "PRIVATE_APPROVAL_EVIDENCE",
  "SPEC_SOURCE_MISMATCH",
  "RATE_LIMITED",
  "IDEMPOTENCY_CONFLICT",
  "REQUEST_IN_PROGRESS",
  "INVALID_REQUEST",
  "INVALID_CURSOR",
  "SPEC_UNAVAILABLE",
  "CONTENT_UNAVAILABLE",
  "TX_ALREADY_TRACKED",
  "INVALID_SPEC",
  "DEPLOYMENT_MISMATCH",
  "DUPLICATE_CANDIDATE",
  "FORECAST_WINDOW_CLOSED",
  "FORECAST_ALREADY_SUBMITTED",
  "INVALID_FORECAST_SIGNATURE",
  "WINDOW_SEALED",
  "ROOT_PENDING",
  "LEAF_NOT_FOUND",
  "BUDGET_EXHAUSTED",
  "MARKET_CLOSED",
  "TRADING_PAUSED",
  "NO_QUOTE",
  "STALE_FORECAST",
  "INDEXER_LAG",
  "INSUFFICIENT_MAKER_BALANCE",
  "ROLE_REQUIRED",
  "MARKET_NOT_TRADABLE",
  "RFQ_LIMIT_REACHED",
  "RFQ_CLOSED",
  "RFQ_FULL",
  "QUOTE_MISMATCH",
  "MAKER_MISMATCH",
  "QUOTE_ALREADY_POSTED",
  "INVALID_QUOTE_SIGNATURE",
  "INVALID_QUOTE_TERMS",
  "STALE_EPOCH",
  "PRICE_LIMIT_EXCEEDED",
  "QUOTE_EXPIRED",
  "QUOTE_CANCELLED",
  "QUOTE_CONSUMED",
  "TX_PENDING",
  "FAUCET_PENDING",
  "FAUCET_NOT_ALLOWED",
  "CHAIN_UNAVAILABLE",
  "SERVICE_NOT_READY",
  "NOT_FOUND",
  "ALREADY_CLAIMED",
  "NOT_IMPLEMENTED",
  "INTERNAL_ERROR",
]);
export const ApiError = z.strictObject({
  code: ErrorCode,
  message: z.string(),
  requestId: z.string().min(1),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()),
});
export type ApiError = z.infer<typeof ApiError>;
export const DeploymentId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const PublicMarketRef = z.strictObject({
  deploymentId: DeploymentId,
  marketId: PositiveUint256,
  mode: Mode,
});
export type PublicMarketRef = z.infer<typeof PublicMarketRef>;
export type MarketRef = z.infer<typeof PublicMarketRef>;
export const ChainCursor = z.strictObject({
  blockNumber: Uint256,
  blockHash: Hash,
  finality: z.enum(["INCLUDED", "FINALIZED", "UNKNOWN"]),
});
export type ChainCursor = z.infer<typeof ChainCursor>;
