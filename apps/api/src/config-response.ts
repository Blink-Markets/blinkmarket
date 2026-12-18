import { CHAIN_ID, type CollateralInfo, type ConfigResponse } from "@blink/schemas";

/**
 * The `GET /v1/config` answer of the deployment served: the stage, trading off, and the collateral
 * as an asset. A deployment without a vault (p2-alpha-1) gets the same answer the route always gave.
 */
export function configResponse(
  stage: ConfigResponse["stage"],
  collateral: Pick<CollateralInfo, "decimals">,
): ConfigResponse {
  return {
    chainId: CHAIN_ID,
    stage,
    tradingEnabled: false,
    deployment: null,
    asset:
      collateral.decimals === 18
        ? { name: "Blink Test USDC Vault", symbol: "tvUSDC", decimals: collateral.decimals, hasValue: false }
        : { name: "Blink Test USD", symbol: "bUSD", decimals: collateral.decimals, hasValue: false },
  };
}
