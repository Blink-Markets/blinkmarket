import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  creditUnitOf,
  ProtocolParams,
  TEST_TOKEN_PRICE_MICROS,
  assertParamsUnit,
  governorDefaults,
  presets,
} from "../packages/schemas/src/index.ts";
import { PARAMS_6, UNIT_6 } from "./helpers/units.ts";

// Copied from contracts/test/protocol/ProtocolBase.sol defaultParams(), in declaration order, with its amounts
// counted in the 6-decimal bUSD of the deployed generation (the contract suites count in the unit of their collateral).
// replayAllowed is true there and keeperReward is zero (so most suites keep exact balances); the baseSepolia preset
// turns the first off. The preset's five amounts (registrationFee, minRoleStake, creditUnit, keeperReward, minTakerFee) count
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
  maxMarketDuration: [2_592_000, 5_184_000, 7_776_000],
  keeperReward: "0",
  minTakerFee: "1000",
  makerFeeShareBps: 2500,
} as const;

const SHARE_AMOUNTS = ["registrationFee", "minRoleStake", "creditUnit", "keeperReward", "minTakerFee"];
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

test("the five amounts of the next generation are in vault shares in both presets", () => {
  for (const [name, preset] of Object.entries(presets)) {
    assert.equal(preset.registrationFee, "500000000000000000", name + " registrationFee is 0.5 share");
    assert.equal(preset.minRoleStake, "5000000000000000000", name + " minRoleStake is 5 shares");
    assert.equal(preset.creditUnit, "5000000000000000000", name + " creditUnit is 5 shares");
    assert.equal(preset.keeperReward, "100000000000000000", name + " keeperReward is 0.1 share");
    assert.equal(preset.minTakerFee, "1000000000000000", name + " minTakerFee is 0.001 share (O-34)");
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

test("maxMarketDuration is 30, 60 and 90 days and a new deployment cannot omit it", async () => {
  const { planProtocolDeployment } = await import("../packages/adapters/src/protocol-deployer.ts");
  for (const preset of [presets.baseSepolia, presets.alpha])
    assert.deepEqual(preset.maxMarketDuration, [30 * 86_400, 60 * 86_400, 90 * 86_400]);
  // The recorded p2-alpha-1 manifest predates the field, so the schema alone tolerates its absence.
  const { maxMarketDuration: _omitted, ...legacy } = presets.baseSepolia;
  assert.doesNotThrow(() => ProtocolParams.parse(legacy));
  const deployer = `0x${"11".repeat(20)}` as const;
  const treasury = `0x${"22".repeat(20)}` as const;
  assert.throws(
    () => planProtocolDeployment({ deployer, nonce: 0, params: legacy, treasury }),
    /INVALID_PARAMS: maxMarketDuration/,
  );
  assert.doesNotThrow(() =>
    planProtocolDeployment({ deployer, nonce: 0, params: presets.baseSepolia, treasury }),
  );
});

// Mirrors BlinkRegistry._validate: a market duration that is zero, shorter than the shortest schedule
// createMarket accepts, or beyond 2^32 seconds is refused.
test("maxMarketDuration must be usable: above zero, a schedule fits, and at most 2^32 seconds", () => {
  const base = presets.baseSepolia;
  const minimum = (cls: number) =>
    base.creationWindow[cls]! +
    base.firstUseExtraWindow +
    base.resultChallengeWindow[cls]! +
    base.maxRounds * (base.commitSeconds + base.revealSeconds + base.appealSeconds) +
    3;
  const withDuration = (cls: number, value: number) => {
    const durations: [number, number, number] = [...base.maxMarketDuration!] as [number, number, number];
    durations[cls] = value;
    return { ...base, maxMarketDuration: durations };
  };
  for (const cls of [0, 1, 2]) {
    assert.throws(() => ProtocolParams.parse(withDuration(cls, 0)), /maxMarketDuration/);
    assert.throws(() => ProtocolParams.parse(withDuration(cls, minimum(cls) - 1)), /maxMarketDuration/);
    assert.doesNotThrow(() => ProtocolParams.parse(withDuration(cls, minimum(cls))));
    assert.doesNotThrow(() => ProtocolParams.parse(withDuration(cls, 2 ** 32)));
    assert.throws(() => ProtocolParams.parse(withDuration(cls, 2 ** 32 + 1)), /maxMarketDuration/);
  }
});

test("keeperReward is 0.1 share in both presets and optional for a generation that has none", () => {
  assert.equal(presets.baseSepolia.keeperReward, "100000000000000000");
  assert.equal(presets.alpha.keeperReward, "100000000000000000");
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

test("the fee floor and the maker share are in both presets and optional for p2-alpha-1", () => {
  for (const preset of [presets.baseSepolia, presets.alpha]) {
    assert.equal(preset.minTakerFee, "1000000000000000");
    assert.equal(preset.makerFeeShareBps, 2500);
  }
  const { keeperReward: _k, minTakerFee: _f, makerFeeShareBps: _m, ...p2Alpha1 } = presets.baseSepolia;
  const parsed = ProtocolParams.parse(p2Alpha1);
  assert.equal(parsed.minTakerFee, undefined);
  assert.equal(parsed.makerFeeShareBps, undefined);
});

const AMOUNTS = ["registrationFee", "minRoleStake", "creditUnit", "keeperReward", "minTakerFee"] as const;
// The preset's five amounts, moved from the 18 decimals they are written in to `decimals`.
const presetAt = (decimals: number) => ({
  ...presets.baseSepolia,
  ...Object.fromEntries(
    AMOUNTS.map((name) => [
      name,
      ((BigInt(presets.baseSepolia[name]!) * 10n ** BigInt(decimals)) / 10n ** 18n).toString(),
    ]),
  ),
});

test("the amounts of the params must be written in the collateral's decimals", () => {
  const six = presetAt(6);
  const eighteen = presetAt(18);
  assert.doesNotThrow(() => assertParamsUnit(six, 10n ** 6n));
  assert.doesNotThrow(() => assertParamsUnit(eighteen, 10n ** 18n));
  // One amount in the wrong decimals is enough, in both directions, and the error names it.
  for (const name of AMOUNTS) {
    assert.throws(
      () => assertParamsUnit({ ...eighteen, [name]: six[name] }, 10n ** 18n),
      new RegExp(`PARAMS_UNIT_MISMATCH: ${name} `),
    );
    assert.throws(
      () => assertParamsUnit({ ...six, [name]: eighteen[name] }, 10n ** 6n),
      new RegExp(`PARAMS_UNIT_MISMATCH: ${name} `),
    );
  }
});

test("the unit check allows 0, which turns an amount off, and its exact bounds", () => {
  const unit = 10n ** 18n;
  const base = presetAt(18);
  assert.doesNotThrow(() => assertParamsUnit({ ...base, keeperReward: "0", minTakerFee: "0" }, unit));
  const at = (minTakerFee: bigint) => () =>
    assertParamsUnit({ ...base, minTakerFee: minTakerFee.toString() }, unit);
  assert.doesNotThrow(at(unit / 100_000n));
  assert.throws(at(unit / 100_000n - 1n), /PARAMS_UNIT_MISMATCH: minTakerFee /);
  assert.doesNotThrow(at(unit * 100_000n));
  assert.throws(at(unit * 100_000n + 1n), /PARAMS_UNIT_MISMATCH: minTakerFee /);
});

test("the 6-decimal fixture writes all its amounts in 6 decimals", () => {
  assert.doesNotThrow(() => assertParamsUnit(PARAMS_6, UNIT_6));
});

test("a plan refuses params written for another collateral", async () => {
  const { planProtocolDeployment } = await import("../packages/adapters/src/protocol-deployer.ts");
  const deployer = `0x${"11".repeat(20)}` as const;
  const treasury = `0x${"22".repeat(20)}` as const;
  // A generation counts in the vault's shares, of 18 decimals: amounts written for the 6 decimals of bUSD are refused.
  assert.throws(
    () => planProtocolDeployment({ deployer, nonce: 0, params: presetAt(6), treasury }),
    /PARAMS_UNIT_MISMATCH: registrationFee /,
  );
  assert.doesNotThrow(() => planProtocolDeployment({ deployer, nonce: 0, params: presetAt(18), treasury }));
  // The price source of a new deployment counts in the same unit: one collateral unit per whole token.
  assert.equal(BigInt(TEST_TOKEN_PRICE_MICROS), 10n ** 18n);
});
