import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  collateralOf,
  parseProtocolDeployment,
  presets,
} from "../packages/schemas/src/index.ts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const names = [
  "BlinkFaucet",
  "BlinkRegistry",
  "BlinkJurors",
  "BlinkMarkets",
  "BlinkResolution",
];
const v2 = () => ({
  schema: "blink.deployment/2",
  deploymentId: "alpha-3",
  chainId: 84532,
  deployer: address(1),
  treasury: address(2),
  shared: {
    faucet: address(10),
    busd: address(11),
    token: address(12),
    priceSource: address(13),
    governor: address(14),
    anchor: address(15),
  },
  generation: {
    index: 0,
    registry: address(20),
    jurors: address(21),
    markets: address(22),
    resolution: address(23),
    previousRegistry: null,
  },
  params: presets.alpha,
  governor: {
    votingDelay: 86_400,
    votingPeriod: 259_200,
    proposalThreshold: "10000000000000000000",
    quorumFraction: 4,
    adoptionDelay: 172_800,
  },
  tokenPriceMicros: "1000000000000000000",
  contracts: Object.fromEntries(
    names.map((name, i) => [
      name,
      {
        address: address(10 + i),
        abiHash: hash(100 + i),
        runtimeHash: hash(200 + i),
        deployTx: hash(300 + i),
        block: 1000 + i,
      },
    ]),
  ),
  startBlock: 1000,
  releaseCommit: "a".repeat(40),
});

test("a v2 fixture parses", () => {
  const result = parseProtocolDeployment(v2());
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.manifest.generation.previousRegistry, null);
  assert.equal(result.manifest.params.replayAllowed, true);
});

test("the alpha-2 manifest is a historical v1 manifest", () => {
  const v1 = JSON.parse(
    readFileSync("deployments/base-sepolia/alpha-2.manifest.json", "utf8"),
  );
  assert.deepEqual(parseProtocolDeployment(v1), {
    ok: false,
    reason: "HISTORICAL_V1_MANIFEST",
  });
});

test("duplicate addresses across slots fail", () => {
  const sharedClash = v2();
  sharedClash.shared.anchor = sharedClash.shared.faucet;
  assert.equal(parseProtocolDeployment(sharedClash).ok, false);

  const crossClash = v2();
  crossClash.generation.registry = crossClash.shared.token;
  assert.equal(parseProtocolDeployment(crossClash).ok, false);

  const caseClash = v2();
  caseClash.generation.jurors = caseClash.generation.markets
    .toUpperCase()
    .replace("0X", "0x");
  assert.equal(parseProtocolDeployment(caseClash).ok, false);

  const previousClash = v2();
  previousClash.generation.previousRegistry = previousClash.generation
    .registry as never;
  assert.equal(parseProtocolDeployment(previousClash).ok, false);
});

test("wrong chain, unknown fields and zero addresses fail", () => {
  assert.equal(parseProtocolDeployment({ ...v2(), chainId: 1 }).ok, false);
  assert.equal(parseProtocolDeployment({ ...v2(), extra: true }).ok, false);
  const zero = v2();
  zero.shared.busd = address(0);
  assert.equal(parseProtocolDeployment(zero).ok, false);
  const result = parseProtocolDeployment({ nope: 1 });
  assert.equal(result.ok, false);
});

test("the committed p2-alpha-1 manifest parses as v2 and matches the verified hash", () => {
  const bytes = readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json");
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "c69c8f91f5ac11b52438aa1a02016d2e294e04225eda2fcdd75167e78d1e31cc",
  );
  const result = parseProtocolDeployment(JSON.parse(bytes.toString("utf8")));
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.manifest.deploymentId, "p2-alpha-1");
  assert.equal(result.manifest.chainId, 84532);
  assert.equal(result.manifest.generation.index, 1);
  assert.equal(result.manifest.params.jurorUnstakeCooldown, 172800);
});

const withVault = () => {
  const { governor: _governor, tokenPriceMicros: _price, contracts: _contracts, ...rest } = v2();
  return {
    ...rest,
    shared: { anchor: address(15) },
    contracts: {},
    collateral: {
      vault: address(30),
      asset: address(31),
      decimals: 18,
      rateWad: "40000000000000000",
    },
  };
};

test("a manifest without collateral counts in 6-decimal bUSD", () => {
  const parsed = parseProtocolDeployment(v2());
  assert.ok(parsed.ok);
  assert.deepEqual(collateralOf(parsed.manifest), {
    address: address(11),
    decimals: 6,
    unit: 1_000_000n,
  });
});

test("a manifest with a vault counts in its share, with 18 decimals", () => {
  const parsed = parseProtocolDeployment(withVault());
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  assert.deepEqual(collateralOf(parsed.manifest), {
    address: address(30),
    asset: address(31),
    decimals: 18,
    unit: 10n ** 18n,
  });
});

test("a vault manifest with other than 18 decimals is refused", () => {
  // 18 is the only vault there is: a share of any other decimals would be counted in the wrong unit.
  for (const decimals of [4, 6, 17, 19])
    assert.equal(
      parseProtocolDeployment({ ...withVault(), collateral: { ...withVault().collateral, decimals } }).ok,
      false,
      `decimals ${decimals}`,
    );
});

test("the asset of a vault is not the vault or a contract of the generation", () => {
  const withAsset = (asset: string, previousRegistry: string | null = null) => {
    const manifest = withVault();
    manifest.collateral.asset = asset;
    manifest.generation.previousRegistry = previousRegistry as never;
    return parseProtocolDeployment(manifest).ok;
  };
  const { vault } = withVault().collateral;
  const { registry, jurors, markets, resolution } = v2().generation;
  assert.equal(withAsset(vault), false, "the vault itself");
  assert.equal(withAsset(vault.toUpperCase().replace("0X", "0x")), false, "the vault in another case");
  for (const [label, asset] of [["registry", registry], ["jurors", jurors], ["markets", markets], ["resolution", resolution]] as const)
    assert.equal(withAsset(asset), false, label);
  assert.equal(withAsset(address(24), address(24)), false, "the previous registry");
  assert.equal(withAsset(address(40)), true, "an address outside the manifest");
});

test("a malformed collateral is refused", () => {
  const good = withVault().collateral;
  for (const [label, collateral] of [
    ["decimals below 4", { ...good, decimals: 3 }],
    ["decimals above 18", { ...good, decimals: 19 }],
    ["fractional decimals", { ...good, decimals: 6.5 }],
    ["rate as a number", { ...good, rateWad: 4e16 }],
    ["rate with a sign", { ...good, rateWad: "-1" }],
    ["zero vault", { ...good, vault: address(0) }],
    ["a vault that is another slot", { ...good, vault: address(15) }],
    ["an unknown field", { ...good, extra: 1 }],
    ["a missing asset", { vault: good.vault, decimals: 18, rateWad: good.rateWad }],
  ] as const)
    assert.equal(parseProtocolDeployment({ ...withVault(), collateral }).ok, false, label);
});

test("tokenPriceMicros is a number or a decimal string", () => {
  const price = (tokenPriceMicros: unknown) =>
    parseProtocolDeployment({ ...v2(), tokenPriceMicros });
  const big = price("1000000000000000000");
  assert.ok(big.ok);
  assert.equal(BigInt(big.manifest.tokenPriceMicros!), 10n ** 18n);
  const small = price(1_000_000);
  assert.ok(small.ok);
  assert.equal(small.manifest.tokenPriceMicros, 1_000_000);
  for (const bad of ["0", "-1", "1.5", "abc", "", 0, -1, 1.5, "01"])
    assert.equal(price(bad).ok, false, String(bad));
});

test("the committed p2-alpha-1 manifest counts in 6-decimal bUSD, with its parse unchanged", () => {
  const raw = JSON.parse(
    readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"),
  );
  const result = parseProtocolDeployment(raw);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.deepEqual(result.manifest, raw);
  assert.equal("collateral" in result.manifest, false);
  assert.equal(result.manifest.tokenPriceMicros, 1_000_000);
  assert.deepEqual(collateralOf(result.manifest), {
    address: raw.shared.busd,
    decimals: 6,
    unit: 1_000_000n,
  });
});
