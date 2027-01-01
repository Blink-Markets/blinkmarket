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
export const quoteTypes = {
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
  "PAYLOAD_TOO_LARGE",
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
