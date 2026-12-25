import { z } from "zod";
import { Uint256 } from "./core.ts";

const uint = (max: number) => z.number().int().min(0).max(max);
const u8 = uint(0xff);
const u16 = uint(0xffff);
const u32 = uint(0xffff_ffff);
// uint64 on chain; a JSON number is exact up to 2^53, far beyond any window or cap used here.
const u64 = uint(Number.MAX_SAFE_INTEGER);
const perClass = z.tuple([u64, u64, u64]);
const SHARE_DENOMINATOR = 10_000;
// Upper bound on maxMarketDuration (2^32 seconds), as in BlinkRegistry.
const MAX_MARKET_DURATION_CAP = 2 ** 32;

// Every field of Solidity `Params` (contracts/src/protocol/BlinkTypes.sol), in declaration order.
// Times are seconds; uint256 values are decimal strings.
export const ProtocolParams = z
  .strictObject({
    registrationFee: Uint256,
    minRoleStake: Uint256,
    roleExitCooldown: u64,
    feeBps: u16,
    treasuryShareBps: u16,
    creatorShareBps: u16,
    resolutionShareBps: u16,
    jurorShareBps: u16,
    bountyShareBps: u16,
    keeperTipBps: u16,
    creationBondBps: u16,
    proposerBondBps: u16,
    challengeBondBps: u16,
    jurorBondCutBps: u16,
    maxCreditDiscountBps: u16,
    creditDiscountStepBps: u16,
    creditMultiplierStepBps: u16,
    maxCreditMultiplierBps: u16,
    creatorExposureMultiple: u16,
    creationWindow: perClass,
    firstUseExtraWindow: u64,
    resultChallengeWindow: perClass,
    minResultChallengeWindow: perClass,
    challengeWindowStepSeconds: u64,
    commitSeconds: u64,
    revealSeconds: u64,
    appealSeconds: u64,
    maxRounds: u8.max(4),
    quorumBps: z.tuple([u16, u16, u16, u16]),
    nonRevealSlashBps: u16,
    incoherentSlashBps: u16,
    roleSlashBps: u16,
    jurorUnstakeCooldown: u64,
    securityMultipleBps: u16,
    maxMarketPairs: u64,
    maxTakerShares: u64,
    maxFillShares: u64,
    creditHalfLife: u64,
    // The credit unit in collateral base units. The p2-alpha-1 manifest and its contracts call it
    // creditUnitMicros; exactly one of the two names is present, and every later generation uses creditUnit.
    creditUnit: Uint256.optional(),
    creditUnitMicros: Uint256.optional(),
    creditGainCap: u32,
    creditLossMultiplier: u8,
    classCCreditThreshold: u32,
    roundCreditThreshold: z.tuple([u32, u32, u32, u32]),
    phaseInFinalizedMarkets: u32,
    importDiscountBps: u16,
    replayAllowed: z.boolean(),
    // Absent from the recorded manifest of generation p2-alpha-1, which predates the bound; every new
    // deployment sets it (the deployer refuses params without it).
    maxMarketDuration: perClass.optional(),
    // Collateral base units the creator escrows at creation, paid to the call that ends the market. Absent in the
    // p2-alpha-1 manifests, whose contracts have no such field.
    keeperReward: Uint256.optional(),
    // The fee floor per fill (collateral base units) and the maker's share of the taker rate (bps of feeBps, charged on the
    // notional). Absent in the p2-alpha-1 manifests: that generation has neither, and readers keep the old rules.
    minTakerFee: Uint256.optional(),
    makerFeeShareBps: u16.optional(),
  })
  .superRefine((p, ctx) => {
    const shares =
      p.treasuryShareBps +
      p.creatorShareBps +
      p.resolutionShareBps +
      p.jurorShareBps +
      p.bountyShareBps;
    if (shares !== SHARE_DENOMINATOR)
      ctx.addIssue({ code: "custom", message: "Fee shares must sum to 10000" });
    if ((p.creditUnit === undefined) === (p.creditUnitMicros === undefined))
      ctx.addIssue({
        code: "custom",
        message: "Params need exactly one of creditUnit and creditUnitMicros",
      });
    if (p.creditUnitMicros !== undefined && p.keeperReward !== undefined)
      ctx.addIssue({
        code: "custom",
        message:
          "creditUnitMicros is the p2-alpha-1 name and has no keeperReward: a current generation names its credit unit creditUnit",
      });
    // Mirrors BlinkRegistry._validate. Absent only in the recorded p2-alpha-1 manifest.
    p.maxMarketDuration?.forEach((duration, cls) => {
      const shortest =
        p.creationWindow[cls]! +
        p.firstUseExtraWindow +
        p.resultChallengeWindow[cls]! +
        p.maxRounds * (p.commitSeconds + p.revealSeconds + p.appealSeconds) +
        3;
      if (duration > MAX_MARKET_DURATION_CAP)
        ctx.addIssue({
          code: "custom",
          message: `maxMarketDuration[${cls}] exceeds ${MAX_MARKET_DURATION_CAP} seconds`,
        });
      else if (duration < shortest)
        ctx.addIssue({
          code: "custom",
          message: `maxMarketDuration[${cls}] is below the shortest schedule (${shortest} seconds)`,
        });
    });
    p.minResultChallengeWindow.forEach((min, cls) => {
      if (min > p.resultChallengeWindow[cls]!)
        ctx.addIssue({
          code: "custom",
          message: `minResultChallengeWindow[${cls}] exceeds resultChallengeWindow`,
        });
    });
  });
export type ProtocolParams = z.infer<typeof ProtocolParams>;

/** The credit unit in collateral base units, whichever name the generation uses (the parse accepts exactly one). */
export const creditUnitOf = (
  params: Pick<ProtocolParams, "creditUnit" | "creditUnitMicros">,
): bigint => BigInt((params.creditUnit ?? params.creditUnitMicros)!);

const PARAMS_AMOUNTS = [
  "registrationFee",
  "minRoleStake",
  "creditUnit",
  "creditUnitMicros",
  "keeperReward",
  "minTakerFee",
] as const;
const PARAMS_UNIT_RANGE = 100_000n;

/**
 * Refuses amounts written in other decimals than the collateral's. The contracts take them as raw base units and
 * cannot tell: a credit unit written for 6 decimals would give every market the full credit gain on an 18-decimal
 * collateral. Each amount must be 0 (off) or between 1/100,000 and 100,000 whole units of the collateral, whose base
 * units are `unit`; the same number read in 6 and in 18 decimals differs by 10^12, so it cannot fit both.
 */
export function assertParamsUnit(params: ProtocolParams, unit: bigint): void {
  for (const name of PARAMS_AMOUNTS) {
    const amount = BigInt(params[name] ?? "0");
    if (amount === 0n) continue;
    if (amount * PARAMS_UNIT_RANGE < unit || amount > unit * PARAMS_UNIT_RANGE)
      throw new Error(
        `PARAMS_UNIT_MISMATCH: ${name} is ${amount} base units of a collateral that has ${unit} to the whole unit`,
      );
  }
}

// The Base Sepolia generation parameters (spec O-34). The four amounts (registrationFee, minRoleStake, creditUnit and
// keeperReward) count in 18-decimal vault shares: 0.5, 5, 5 and 0.1. The caps are 500 pairs a market, 25 shares a
// taker and 5 a fill, and a creator's open payouts stay within 5 times its stake at the starting credit multiplier
// (OQ1). The rest follows ProtocolBase.defaultParams() with REPLAY off.
const baseSepolia: ProtocolParams = {
  registrationFee: "500000000000000000",
  minRoleStake: "5000000000000000000",
  roleExitCooldown: 86_400,
  feeBps: 100,
  treasuryShareBps: 3000,
  creatorShareBps: 2500,
  resolutionShareBps: 1500,
  jurorShareBps: 1500,
  bountyShareBps: 1500,
  keeperTipBps: 500,
  creationBondBps: 500,
  proposerBondBps: 500,
  challengeBondBps: 500,
  jurorBondCutBps: 2000,
  maxCreditDiscountBps: 5000,
  creditDiscountStepBps: 100,
  creditMultiplierStepBps: 500,
  maxCreditMultiplierBps: 40_000,
  creatorExposureMultiple: 5,
  creationWindow: [3600, 14_400, 86_400],
  firstUseExtraWindow: 3600,
  resultChallengeWindow: [3600, 14_400, 86_400],
  minResultChallengeWindow: [600, 1800, 3600],
  challengeWindowStepSeconds: 60,
  commitSeconds: 3600,
  revealSeconds: 3600,
  appealSeconds: 3600,
  maxRounds: 3,
  quorumBps: [2000, 3000, 4000, 5000],
  nonRevealSlashBps: 1000,
  incoherentSlashBps: 500,
  roleSlashBps: 1000,
  jurorUnstakeCooldown: 172_800,
  securityMultipleBps: 20_000,
  maxMarketPairs: 500,
  maxTakerShares: 25,
  maxFillShares: 5,
  creditHalfLife: 2_592_000,
  creditUnit: "5000000000000000000",
  creditGainCap: 50,
  creditLossMultiplier: 3,
  classCCreditThreshold: 10,
  roundCreditThreshold: [0, 5, 10, 20],
  phaseInFinalizedMarkets: 3,
  importDiscountBps: 5000,
  replayAllowed: false,
  maxMarketDuration: [2_592_000, 5_184_000, 7_776_000],
  keeperReward: "100000000000000000",
  // 0.001 share (O-34).
  minTakerFee: "1000000000000000",
  makerFeeShareBps: 2500,
};

// Same thresholds, stakes, bonds and caps; only the clocks are short so a full arbitration fits in
// a 10 minute market (R39 budget: 60 + 3 x 90 = 330 s) and REPLAY is on (spec 2.1.2, 5.0).
const alpha: ProtocolParams = {
  ...baseSepolia,
  roleExitCooldown: 60,
  jurorUnstakeCooldown: 120,
  creationWindow: [60, 60, 60],
  firstUseExtraWindow: 30,
  resultChallengeWindow: [60, 60, 60],
  minResultChallengeWindow: [30, 30, 30],
  challengeWindowStepSeconds: 1,
  commitSeconds: 30,
  revealSeconds: 30,
  appealSeconds: 30,
  replayAllowed: true,
};

export const presets = { baseSepolia, alpha } as const;

export const GovernorSettings = z.strictObject({
  votingDelay: u64,
  votingPeriod: u64,
  proposalThreshold: Uint256,
  quorumFraction: uint(100),
  adoptionDelay: u64,
});
export type GovernorSettings = z.infer<typeof GovernorSettings>;

export const governorDefaults: GovernorSettings = {
  votingDelay: 86_400,
  votingPeriod: 259_200,
  proposalThreshold: "10000000000000000000",
  quorumFraction: 4,
  adoptionDelay: 172_800,
};

/**
 * Collateral base units per whole platform token for the immutable FixedPriceSource: one token is worth one
 * whole share of the 18-decimal vault, so the security bound compares like with like. A decimal string,
 * because 10^18 does not fit a JSON number.
 */
export const TEST_TOKEN_PRICE_MICROS = "1000000000000000000";

/**
 * Which resolution and payout rules a deployment's contracts apply. p2-alpha-1 votes between two
 * choices and pays half for a share of an INVALID market; the current generation can propose and
 * vote INVALID and refunds it at cost. Absent means current.
 */
export type ResolutionRules = "p2-alpha-1" | "current";
export type FoldParams = z.infer<typeof ProtocolParams> & {
  resolutionRules?: ResolutionRules;
};
