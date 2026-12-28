import { z } from "zod";
import { Address, PositiveUint256, Uint256 } from "./core.ts";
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
  roles: z.record(RoleName, AccountRole),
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
  marketState: MarketStateName,
  finalOutcome: OutcomeName.nullable(),
  /** What redeeming now pays: set once the market is FINAL, null before. */
  payoutMicros: Uint256.nullable(),
});
export const PositionsPage = z.strictObject({
  items: z.array(PositionView),
  next: z.string().nullable(),
  ...Index,
});
