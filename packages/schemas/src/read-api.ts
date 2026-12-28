import { z } from "zod";
import { Address, Hash, PositiveUint256, Uint256 } from "./core.ts";
import { ProtocolDeployment } from "./deployment.ts";
import {
  ClassName,
  FeeBreakdown,
  IndexHealth,
  JurorState,
  MarketStateName,
  OutcomeName,
  ProtocolDispute,
  ProtocolRound,
  ProtocolVote,
  RoleName,
} from "./protocol.ts";

// Public, key-less read API over the protocol index (Task 7). Every body carries the index health the
// answer was read at; a client decides for itself whether a stale index is good enough.
const Index = { index: IndexHealth };
const Next = z.string().nullable();

/** Keyset paging: `after` is the `next` of the previous page. */
export const ReadPageQuery = z.strictObject({
  after: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const PAGE_MAX = 100;

export const DeploymentResponse = z.strictObject({
  deployment: ProtocolDeployment,
  ...Index,
});
export const DisputesPage = z.strictObject({
  items: z.array(ProtocolDispute),
  next: Next,
  ...Index,
});
export const DisputeDetail = z.strictObject({
  dispute: ProtocolDispute,
  rounds: z.array(ProtocolRound),
  votes: z.array(ProtocolVote),
  next: Next,
  ...Index,
});
export const FeesResponse = z.strictObject({
  marketId: PositiveUint256,
  fees: FeeBreakdown.nullable(),
  ...Index,
});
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
  next: Next,
  ...Index,
});
export const TemplateView = z.strictObject({
  templateId: Hash,
  class: ClassName,
  parserHash: Hash,
  uri: z.string(),
});
export const TemplatesPage = z.strictObject({
  items: z.array(TemplateView),
  next: Next,
  ...Index,
});
