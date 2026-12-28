import { z } from "zod";
import { MarketSpecV02 } from "./market-spec.ts";
import { IndexHealth, ProtocolMarket, ProtocolProposal } from "./protocol.ts";

// The market bodies of the public read API (the rest of it is in read-api.ts). They have a module of their
// own because the website checks them in the browser: a bundler drops a module nothing is used from, and
// read-api.ts brings the deployment and protocol parameter schemas with it.
const Index = { index: IndexHealth };

/** What parseMarketSpec made of the stored bytes, or why there is none: never absent. */
export const SpecResult = z.union([
  z.strictObject({ ok: z.literal(true), spec: MarketSpecV02 }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);
export type SpecResult = z.infer<typeof SpecResult>;
export const MarketListItem = z.strictObject({
  market: ProtocolMarket,
  spec: SpecResult,
});
export const MarketDetail = z.strictObject({
  market: ProtocolMarket,
  spec: SpecResult,
  proposal: ProtocolProposal.nullable(),
  ...Index,
});
export const MarketsPage = z.strictObject({
  items: z.array(MarketListItem),
  next: z.string().nullable(),
  ...Index,
});
