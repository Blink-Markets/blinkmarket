// How much an agent trades, holds and claims, drawn from the deployment's parameters so that one claim of 20 USDC
// funds one role on a deployment with small amounts, while p2-alpha-1 keeps its sizes.

/** The trader's outcome shares per fill: maxFillShares / 10, at least 1 and at most 10 (10 on p2-alpha-1, 1 with a cap of 5). */
export const traderQuantityOf = (params: { maxFillShares: number }): bigint => {
  const tenth = BigInt(Math.floor(params.maxFillShares / 10));
  return tenth < 1n ? 1n : tenth > 10n ? 10n : tenth;
};

/** The maker's working balance in whole units of the collateral: 10 times the trader's quantity. */
export const makerBalanceUnitsOf = (params: { maxFillShares: number }): bigint => 10n * traderQuantityOf(params);

/** The least a juror claims by default, in base units of the collateral: minRoleStake / 100 (1 unit on p2-alpha-1). */
export const jurorMinClaimDefaultOf = (params: { minRoleStake: string }): bigint => BigInt(params.minRoleStake) / 100n;
