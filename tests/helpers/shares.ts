import { erc20Abi, parseAbi, type Abi, type Address } from "viem";
import { collateralOf, type HouseDeployment, type MixedDeployment } from "../../packages/schemas/src/index.ts";
import { protocolAbi } from "../../packages/adapters/src/protocol-abi.ts";

/** What one faucet claim pays in bUSD (BlinkFaucet.CLAIM_BUSD). */
export const FAUCET_CLAIM_ASSETS = 1_000n * 10n ** 6n;
const vaultAbi = parseAbi(["function deposit(uint256 assets, address receiver) returns (uint256)"]) as Abi;

export type Call = [address: string, abi: Abi, functionName: string, args: readonly unknown[]];

/**
 * The calls `holder` makes (itself, or through a contract wallet) to hold vault shares: claim the faucet's bUSD,
 * approve the vault and deposit all of the claim. The share price is above 1 within seconds, so the shares come to a
 * little less than 1,000: a test reads the balance and does not assume the figure. A deployment without a vault
 * counts in the bUSD itself, so the claim is all there is.
 */
export function claimAsSharesCalls(deployment: Pick<HouseDeployment | MixedDeployment, "shared" | "collateral">, holder: Address): Call[] {
  const claim: Call = [deployment.shared.faucet, protocolAbi.faucet as unknown as Abi, "claim", []];
  const { address, asset } = collateralOf(deployment);
  if (asset === undefined) return [claim];
  return [
    claim,
    [asset, erc20Abi as Abi, "approve", [address, 2n ** 256n - 1n]],
    [address, vaultAbi, "deposit", [FAUCET_CLAIM_ASSETS, holder]],
  ];
}

/** Shares a test juror stakes: less than one claim buys, so that the registration fee and a role stake still fit. */
export const JUROR_SHARES = 900n * 10n ** 18n;

/** The calls by which a registered holder of shares stakes `amount` of them as a juror. */
export function stakeSharesCalls(
  deployment: Pick<HouseDeployment | MixedDeployment, "shared" | "collateral" | "generation">,
  amount: bigint = JUROR_SHARES,
): Call[] {
  const jurors = deployment.generation.jurors as Address;
  return [
    [collateralOf(deployment).address, erc20Abi as Abi, "approve", [jurors, amount]],
    [jurors, protocolAbi.jurors as unknown as Abi, "stake", [amount]],
  ];
}
