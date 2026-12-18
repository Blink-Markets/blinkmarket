// The schedule rules of `BlinkMarkets` (issue #61): the duration bound at `createMarket`, the hard-deadline guard of `open`,
// and what a rejected creation challenge does to a market that has lost trading time. Pure functions of the market's
// times; the ledger's part of a shift is `SecurityBound.shiftHardDeadline` (bound.ts).

import { BountyRevert } from "./errors.ts";

export interface MarketSchedule {
  readonly openAt: bigint;
  readonly closeAt: bigint;
  readonly proposalDeadline: bigint;
  readonly hardDeadline: bigint;
}

/** `createMarket`: a hard deadline more than `maxMarketDuration` of the market's class after `now` reverts `InvalidSchedule`. */
export function checkDuration(now: bigint, hardDeadline: bigint, maxMarketDuration: bigint): void {
  if (hardDeadline - now > maxMarketDuration) throw new BountyRevert("InvalidSchedule", "longer than maxMarketDuration");
}

/** `open`: from the hard deadline on, a pending market cannot open (`MarketExpired` in the contract). */
export function canOpen(now: bigint, hardDeadline: bigint): boolean {
  return now < hardDeadline;
}

export type CreationRuling =
  | { readonly kind: "open"; readonly schedule: MarketSchedule }
  | { readonly kind: "cancel" };

/**
 * `resolveCreation` with `upheld == false`. A ruling after `openAt` gives the market back the trading time the dispute took:
 * `closeAt`, `proposalDeadline` and `hardDeadline` move later by `now - openAt` and `openAt` becomes `now`. If the shifted
 * hard deadline would pass `createdAt + maxMarketDuration`, the market is cancelled instead. A ruling at or before `openAt`
 * changes nothing.
 */
export function rejectedCreationRuling(
  market: MarketSchedule,
  createdAt: bigint,
  now: bigint,
  maxMarketDuration: bigint,
): CreationRuling {
  const lost = now > market.openAt ? now - market.openAt : 0n;
  if (lost === 0n) return { kind: "open", schedule: market };
  if (market.hardDeadline + lost > createdAt + maxMarketDuration) return { kind: "cancel" };
  return {
    kind: "open",
    schedule: {
      openAt: now,
      closeAt: market.closeAt + lost,
      proposalDeadline: market.proposalDeadline + lost,
      hardDeadline: market.hardDeadline + lost,
    },
  };
}
