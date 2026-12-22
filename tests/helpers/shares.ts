import { erc20Abi, parseAbi, type Abi, type Address } from "viem";
import { collateralOf, type VaultDeployment } from "../../packages/schemas/src/index.ts";
import { protocolAbi } from "../../packages/adapters/src/protocol-abi.ts";

/** What the local stack gives a holder of the test asset (MockUSDC): 1,000, in base units. */
export const TEST_ASSET_BALANCE = 1_000n * 10n ** 6n;
const mintAbi = parseAbi(["function mint(address to, uint256 amount)"]) as Abi;
const vaultAbi = parseAbi(["function deposit(uint256 assets, address receiver) returns (uint256)"]) as Abi;

export type Call = [address: string, abi: Abi, functionName: string, args: readonly unknown[]];

/** MockUSDC mints for anyone: the call that gives `holder` the test asset. */
export const mintAssetCall = (asset: string, holder: Address): Call => [asset, mintAbi, "mint", [holder, TEST_ASSET_BALANCE]];

/**
 * The calls `holder` makes (itself, or through a contract wallet) to hold vault shares: mint the test asset,
 * approve the vault and deposit that much. The share price is above 1 within seconds, so the shares come to a
 * little less than 1,000: a test reads the balance and does not assume the figure.
 */
export function mintSharesCalls(deployment: Pick<VaultDeployment, "collateral">, holder: Address): Call[] {
  const { vault, asset } = deployment.collateral;
  return [
    mintAssetCall(asset, holder),
    [asset, erc20Abi as Abi, "approve", [vault, 2n ** 256n - 1n]],
    [vault, vaultAbi, "deposit", [TEST_ASSET_BALANCE, holder]],
  ];
}

/** Shares a test juror stakes: less than one mint buys, so that the registration fee and a role stake still fit. */
export const JUROR_SHARES = 900n * 10n ** 18n;

/** The calls by which a registered holder of shares stakes `amount` of them as a juror. */
export function stakeSharesCalls(
  deployment: Pick<VaultDeployment, "shared" | "collateral" | "generation">,
  amount: bigint = JUROR_SHARES,
): Call[] {
  const jurors = deployment.generation.jurors as Address;
  return [
    [collateralOf(deployment).address, erc20Abi as Abi, "approve", [jurors, amount]],
    [jurors, protocolAbi.jurors as unknown as Abi, "stake", [amount]],
  ];
}
