import { z } from "zod";
import { Address, Hash, PositiveUint256, Uint256 } from "./core.ts";
import {
  IndexHealth,
  JurorState,
  MarketStateName,
  OutcomeName,
  RoleName,
} from "./protocol.ts";

// The account bodies of the public read API. In a module of their own for the same reason as
// read-api-markets.ts: the website checks them in the browser.
const Index = { index: IndexHealth };

export const AccountRole = z.strictObject({
  hasRole: z.boolean(),
  stakeMicros: Uint256,
  active: z.boolean(),
  exitRequestedAt: z.number().nullable(),
  openObligations: z.number(),
  /** Stored credit decayed to `creditAt`, as BlinkRegistry.creditOf would report it. */
  credit: z.number(),
});
export const AccountResponse = z.strictObject({
  address: Address,
  registered: z.boolean(),
  /** Unix seconds the credit was decayed to: the request time, or the newest stored credit if later. */
  creditAt: z.number(),
  /** The roles the deployment has: TAKER and FORECASTER on p2-alpha-1, TRADER after it. */
  roles: z.partialRecord(RoleName, AccountRole),
  juror: JurorState.nullable(),
  ...Index,
});
export const PositionView = z.strictObject({
  marketId: PositiveUint256,
  account: Address,
  yesShares: Uint256,
  noShares: Uint256,
  takerBoughtShares: Uint256,
  redeemedPayoutMicros: Uint256,
  /** Collateral paid for the open shares, which INVALID refunds; absent in a p2-alpha-1 deployment. */
  costMicros: Uint256.optional(),
  /** Paid on INVALID only, next to the cost: what a sale or a merge left of it. Absent when there was none. */
  refundOnlyMicros: Uint256.optional(),
  /** Paid on YES or NO only: what merged pairs were worth above their cost. Absent when there was none. */
  deferredMicros: Uint256.optional(),
  /** The fees this account paid to sell shares. Absent when it sold none. */
  saleFeesMicros: Uint256.optional(),
  marketState: MarketStateName,
  finalOutcome: OutcomeName.nullable(),
  /** What redeeming would pay on each outcome. Absent on p2-alpha-1. */
  payoutsMicros: z.strictObject({ YES: Uint256, NO: Uint256, INVALID: Uint256 }).optional(),
  /** What redeeming now pays: set once the market is FINAL, null before. */
  payoutMicros: Uint256.nullable(),
});
export const PositionsPage = z.strictObject({
  items: z.array(PositionView),
  next: z.string().nullable(),
  ...Index,
});
/** One fill as one of its two sides sees it. */
export const AccountFillView = z.strictObject({
  marketId: PositiveUint256,
  /** The quote's digest; a quote is filled at most once. */
  digest: Hash,
  txHash: Hash,
  /** Decimal text, as every block number of a fill is stored. */
  blockNumber: Uint256,
  /** Unix seconds of the fill's block. */
  filledAt: z.number().int(),
  role: z.enum(["TAKER", "MAKER"]),
  counterparty: Address,
  /** The shares the account got: a maker gets the side opposite to the taker's. */
  side: z.enum(["YES", "NO"]),
  quantity: PositiveUint256,
  /** What the account paid for one share of its side, in hundredths of a percent of the unit it can pay. */
  priceBps: z.number().int().min(1).max(9999),
  /** Collateral paid for the shares, without the fee. */
  costMicros: Uint256,
  /** The fee this account paid: a maker pays none in a p2-alpha-1 deployment. */
  feeMicros: Uint256,
});
export const AccountFillsPage = z.strictObject({
  items: z.array(AccountFillView),
  next: z.string().nullable(),
  ...Index,
});
