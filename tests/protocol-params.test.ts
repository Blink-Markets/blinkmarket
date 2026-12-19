import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  creditUnitOf,
  ProtocolParams,
  TEST_TOKEN_PRICE_MICROS,
  governorDefaults,
  presets,
} from "../packages/schemas/src/index.ts";

// Copied from contracts/test/protocol/ProtocolBase.sol defaultParams(), in declaration order, with its amounts
// counted in the 6-decimal bUSD of the deployed generation (the contract suites count in the unit of their collateral).
// replayAllowed is true there and keeperReward is zero (so most suites keep exact balances); the baseSepolia preset
// turns the first off. The preset's four amounts (registrationFee, minRoleStake, creditUnit, keeperReward) count
// in vault shares and have their own test below.
const protocolBaseDefaults = {
  registrationFee: "10000000",
  minRoleStake: "100000000",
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
  creatorExposureMultiple: 50_000,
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
  maxMarketPairs: 10_000,
  maxTakerShares: 500,
  maxFillShares: 100,
  creditHalfLife: 2_592_000,
  creditUnit: "100000000",
  creditGainCap: 50,
  creditLossMultiplier: 3,
  classCCreditThreshold: 10,
  roundCreditThreshold: [0, 5, 10, 20],
  phaseInFinalizedMarkets: 3,
  importDiscountBps: 5000,
  replayAllowed: true,
  keeperReward: "0",
} as const;

const SHARE_AMOUNTS = ["registrationFee", "minRoleStake", "creditUnit", "keeperReward"];
// The caps and the exposure limit the testnet generation sets (spec O-34, plan Task 6); the contract defaults keep the old ones.
const TESTNET_LIMITS = ["maxMarketPairs", "maxTakerShares", "maxFillShares", "creatorExposureMultiple"];

test("baseSepolia equals ProtocolBase defaults except replayAllowed", () => {
  assert.deepEqual(
    Object.keys(presets.baseSepolia),
    Object.keys(protocolBaseDefaults),
  );
  for (const [field, value] of Object.entries(protocolBaseDefaults)) {
    const actual =
      presets.baseSepolia[field as keyof typeof presets.baseSepolia];
    if (field === "replayAllowed") assert.equal(actual, false, field);
    else if (SHARE_AMOUNTS.includes(field) || TESTNET_LIMITS.includes(field)) continue;
    else assert.deepEqual(actual, value, field);
  }
  assert.deepEqual(
    ProtocolParams.parse(presets.baseSepolia),
    presets.baseSepolia,
  );
});

test("alpha differs from baseSepolia only in time fields and replayAllowed", () => {
  const diff = Object.keys(presets.alpha).filter(
    (k) =>
      JSON.stringify(presets.alpha[k as keyof typeof presets.alpha]) !==
      JSON.stringify(
        presets.baseSepolia[k as keyof typeof presets.baseSepolia],
      ),
  );
  assert.deepEqual(diff.sort(), [
    "appealSeconds",
    "challengeWindowStepSeconds",
    "commitSeconds",
    "creationWindow",
    "firstUseExtraWindow",
    "jurorUnstakeCooldown",
    "minResultChallengeWindow",
    "replayAllowed",
    "resultChallengeWindow",
    "revealSeconds",
    "roleExitCooldown",
  ]);
  assert.deepEqual(
    {
      roleExitCooldown: presets.alpha.roleExitCooldown,
      jurorUnstakeCooldown: presets.alpha.jurorUnstakeCooldown,
      creationWindow: presets.alpha.creationWindow,
      firstUseExtraWindow: presets.alpha.firstUseExtraWindow,
      resultChallengeWindow: presets.alpha.resultChallengeWindow,
      minResultChallengeWindow: presets.alpha.minResultChallengeWindow,
      challengeWindowStepSeconds: presets.alpha.challengeWindowStepSeconds,
      commitSeconds: presets.alpha.commitSeconds,
      revealSeconds: presets.alpha.revealSeconds,
      appealSeconds: presets.alpha.appealSeconds,
      replayAllowed: presets.alpha.replayAllowed,
    },
    {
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
    },
  );
  // Thresholds, stakes, bonds and caps are untouched (spec 2.1.2): the diff above is the whole story.
  assert.equal(presets.alpha.minRoleStake, presets.baseSepolia.minRoleStake);
  assert.doesNotThrow(() => ProtocolParams.parse(presets.alpha));
});

test("alpha satisfies the R39 arbitration budget", () => {
  const a = presets.alpha;
  const maxGap = 600;
  for (const cls of [0, 1, 2]) {
    const needed =
      a.resultChallengeWindow[cls]! +
      a.maxRounds * (a.commitSeconds + a.revealSeconds + a.appealSeconds);
    // hardDeadline - proposalDeadline must exceed `needed`; some gap <= 600 s must work.
    assert.ok(needed + 1 <= maxGap, `class ${cls}: needs ${needed}s`);
  }
});

test("ProtocolParams rejects an invalid preset", () => {
  assert.equal(
    ProtocolParams.safeParse({ ...presets.alpha, jurorShareBps: 0 }).success,
    false,
    "shares must sum to 10000",
  );
  assert.equal(
    ProtocolParams.safeParse({ ...presets.alpha, maxRounds: 5 }).success,
    false,
  );
  assert.equal(
    ProtocolParams.safeParse({ ...presets.alpha, minRoleStake: "-1" }).success,
    false,
  );
});

test("governor defaults and test token price are fixed", () => {
  assert.deepEqual(governorDefaults, {
    votingDelay: 86_400,
    votingPeriod: 259_200,
    proposalThreshold: "10000000000000000000",
    quorumFraction: 4,
    adoptionDelay: 172_800,
  });
  // One whole platform token is worth one unit of an 18-decimal collateral (a decimal string: it exceeds 2^53).
  assert.equal(TEST_TOKEN_PRICE_MICROS, "1000000000000000000");
});

test("the four amounts of the next generation are in vault shares in both presets", () => {
  for (const [name, preset] of Object.entries(presets)) {
    assert.equal(preset.registrationFee, "500000000000000000", name + " registrationFee is 0.5 share");
    assert.equal(preset.minRoleStake, "5000000000000000000", name + " minRoleStake is 5 shares");
    assert.equal(preset.creditUnit, "5000000000000000000", name + " creditUnit is 5 shares");
    assert.equal(preset.keeperReward, "100000000000000000", name + " keeperReward is 0.1 share");
  }
});

test("both presets carry the caps and the exposure limit of the testnet generation", () => {
  for (const [name, preset] of Object.entries(presets)) {
    assert.equal(preset.maxMarketPairs, 500, name + " maxMarketPairs");
    assert.equal(preset.maxTakerShares, 25, name + " maxTakerShares");
    assert.equal(preset.maxFillShares, 5, name + " maxFillShares");
    // Open payouts up to 5 times the stake at the starting credit multiplier (plan OQ1).
    assert.equal(preset.creatorExposureMultiple, 5, name + " creatorExposureMultiple");
  }
});

test("the committed p2-alpha-1 manifest keeps its caps and exposure limit", () => {
  const manifest = JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"));
  const params = ProtocolParams.parse(manifest.params);
  assert.equal(params.maxMarketPairs, 10_000);
  assert.equal(params.maxTakerShares, 500);
  assert.equal(params.maxFillShares, 100);
  assert.equal(params.creatorExposureMultiple, 50_000);
  assert.equal(params.registrationFee, "10000000");
  assert.equal(params.minRoleStake, "100000000");
});

test("keeperReward is optional for a generation that has none", () => {
  const { keeperReward: _omitted, ...p2Alpha1 } = presets.baseSepolia;
  assert.equal(ProtocolParams.parse(p2Alpha1).keeperReward, undefined);
});

test("Params take exactly one of creditUnit and creditUnitMicros", () => {
  const { creditUnit, keeperReward: _none, ...withoutUnit } = presets.alpha;
  assert.equal(creditUnit, "5000000000000000000");
  const oldName = { ...withoutUnit, creditUnitMicros: "100000000" };
  assert.deepEqual(ProtocolParams.parse(oldName).creditUnitMicros, "100000000");
  assert.equal(ProtocolParams.parse(oldName).creditUnit, undefined);
  assert.equal(ProtocolParams.parse(presets.alpha).creditUnitMicros, undefined);
  for (const [label, params] of [
    ["both", { ...presets.alpha, creditUnitMicros: "100000000" }],
    ["neither", withoutUnit],
  ] as const) {
    const result = ProtocolParams.safeParse(params);
    assert.equal(result.success, false, label);
    assert.match(
      result.error?.issues.map((i) => i.message).join() ?? "",
      /exactly one of creditUnit and creditUnitMicros/,
      label,
    );
  }
});

test("the committed p2-alpha-1 manifest keeps its creditUnitMicros", () => {
  const manifest = JSON.parse(
    readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"),
  );
  const params = ProtocolParams.parse(manifest.params);
  assert.equal(params.creditUnitMicros, "100000000");
  assert.equal(params.creditUnit, undefined);
});

test("creditUnitOf reads the credit unit under either name", () => {
  const { creditUnit, keeperReward: _none, ...withoutUnit } = presets.alpha;
  const oldName = ProtocolParams.parse({ ...withoutUnit, creditUnitMicros: "100000000" });
  assert.equal(oldName.creditUnit, undefined);
  assert.equal(creditUnitOf(oldName), 100_000_000n);
  assert.equal(creditUnitOf(ProtocolParams.parse(presets.alpha)), BigInt(creditUnit!));
  assert.equal(
    creditUnitOf(ProtocolParams.parse({ ...presets.alpha, creditUnit: "5000000000000000000" })),
    5_000_000_000_000_000_000n,
  );
});

test("a manifest that names creditUnitMicros has no keeperReward", () => {
  const { creditUnit, ...withoutUnit } = presets.alpha;
  const result = ProtocolParams.safeParse({ ...withoutUnit, creditUnitMicros: creditUnit });
  assert.equal(result.success, false);
  assert.match(
    result.error?.issues.map((i) => i.message).join() ?? "",
    /creditUnitMicros.*keeperReward/,
  );
  const { keeperReward: _omitted, ...frozen } = withoutUnit;
  assert.equal(ProtocolParams.safeParse({ ...frozen, creditUnitMicros: creditUnit }).success, true);
});
