import { z } from "zod";
import { Hash, PositiveUint256 } from "./core.ts";
import { ProtocolDeployment } from "./deployment.ts";
import {
  ClassName,
  FeeBreakdown,
  IndexHealth,
  ProtocolDispute,
  ProtocolRound,
  ProtocolVote,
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
