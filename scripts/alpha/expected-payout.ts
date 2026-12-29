/** One `QuoteFilled` event of a market, as the autonomous drill reads it from the chain. */
export interface FilledQuote {
  readonly taker: string;
  readonly maker: string;
  readonly takerCost: bigint;
  readonly makerCost: bigint;
}

/**
 * What `BlinkMarkets.redeem` pays an account for a final market, worked out from the chain's events
 * and not from the API. A YES market pays a unit a YES share and a NO market a unit a NO share, where
 * `unit` is the base units of one whole collateral token (`collateralOf(deployment).unit`, no default). An
 * INVALID market refunds the account's `Position.cost`: for every fill, `takerCost` where it is the
 * taker plus `makerCost` where it is the maker (fees are not refunded), and `moved`, what sales and merges
 * added to that cost or took from it. YES and NO also pay `deferred`, what the account's merges left for later. `yes` and `no` are the shares
 * the `PositionRedeemed` event reports.
 */
export function expectedRedeemPayout(input: {
  readonly outcome: "YES" | "NO" | "INVALID";
  readonly account: string;
  readonly yes: bigint;
  readonly no: bigint;
  readonly unit: bigint;
  readonly fills: readonly FilledQuote[];
  readonly moved?: bigint;
  readonly deferred?: bigint;
}): bigint {
  if (input.outcome === "YES") return input.yes * input.unit + (input.deferred ?? 0n);
  if (input.outcome === "NO") return input.no * input.unit + (input.deferred ?? 0n);
  const account = input.account.toLowerCase();
  let cost = input.moved ?? 0n;
  for (const fill of input.fills) {
    if (fill.taker.toLowerCase() === account) cost += fill.takerCost;
    if (fill.maker.toLowerCase() === account) cost += fill.makerCost;
  }
  return cost;
}
