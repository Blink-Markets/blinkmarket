import { presets, type ProtocolParams } from "../../packages/schemas/src/index.ts";

// The unit of a deployment: the base units of one whole collateral token (`collateralOf(...).unit`).
/** 6-decimal bUSD, the collateral of p2-alpha-1. */
export const UNIT_6 = 10n ** 6n;
/** An 18-decimal vault share. */
export const UNIT_18 = 10n ** 18n;

/**
 * The alpha preset with the four amounts of a 6-decimal deployment (the ones the presets had before the vault):
 * for fixtures that model a manifest without `collateral`, whose stakes and fees are written in micros.
 */
export const PARAMS_6: ProtocolParams = {
  ...presets.alpha,
  registrationFee: "10000000",
  minRoleStake: "100000000",
  creditUnit: "100000000",
  keeperReward: "100000",
};
