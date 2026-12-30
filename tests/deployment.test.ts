import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toBytes,
  type PublicClient,
  type Abi,
} from "viem";
import { getAddress, getContractAddress } from "viem";
import { readFileSync } from "node:fs";
import { verifyDeploymentOnChain } from "../packages/adapters/src/deployment-verifier.js";
import {
  assertDeployerTreasurySeparation,
  planProtocolDeployment,
} from "../packages/adapters/src/protocol-deployer.js";
import {
  parseProtocolDeployment,
  type HouseDeployment,
  presets,
} from "../packages/schemas/src/index.js";

test("deployment verification rejects wrong bytecode, roles, ABI and reorg", async () => {
  const addr = (n: number) => "0x" + n.toString(16).padStart(40, "0");
  const code = "0x6000" as const;
  const roles = {
    admin: addr(1),
    resultProposer: addr(2),
    challenger: addr(3),
    arbiter: addr(4),
    maker: addr(5),
    faucetMinter: addr(6),
  };
  const hash = keccak256(toBytes("block"));
  const abiHash = keccak256(toBytes("[]"));
  const input = {
    status: "DEPLOYED",
    deploymentId: "test",
    chainId: 84532,
    deploymentBlock: "1",
    contracts: { BlinkMarket: addr(10), BlinkTestUSD: addr(11) },
    roles,
    artifacts: {
      abiHashes: { BlinkMarket: abiHash, BlinkTestUSD: abiHash },
      bytecodeHashes: {
        BlinkMarket: keccak256(code),
        BlinkTestUSD: keccak256(code),
      },
      compiler: "0.8.30",
      gitCommit: "1".repeat(40),
      dependencies: { openzeppelin: "5.6.1" },
    },
    parameters: {
      collateralDecimals: 6,
      quoteDefaultTtlSeconds: 30,
      quoteMaxTtlSeconds: 60,
      makerSpreadBps: 200,
      maxFillShares: "100",
      maxMarketPairs: "10000",
      maxTakerShares: "500",
    },
    tradingEnabled: false,
  };
  let wrongRole = false,
    wrongCode = false,
    reorg = false;
  const client = {
    async getChainId() {
      return 84532;
    },
    async getBlock(query?: unknown) {
      return {
        number: 10n,
        hash: reorg && query ? "0x" + "2".repeat(64) : hash,
      };
    },
    async getCode({ blockNumber }: { blockNumber: bigint }) {
      if (blockNumber < 1n) return "0x";
      return wrongCode ? "0x6001" : code;
    },
    async readContract({ functionName }: { functionName: string }) {
      const values: Record<string, unknown> = {
        ...roles,
        collateral: addr(11),
        minter: roles.faucetMinter,
        decimals: 6,
        symbol: "bUSD",
        name: "Blink Test USD",
        MAX_FILL_SHARES: 100n,
        MAX_MARKET_PAIRS: 10000n,
        MAX_TAKER_SHARES: 500n,
      };
      return wrongRole && functionName === "maker"
        ? addr(99)
        : values[functionName];
    },
  } as unknown as PublicClient;
  const abis = { BlinkMarket: [] as Abi, BlinkTestUSD: [] as Abi };
  assert.equal(
    (await verifyDeploymentOnChain(input, "test", client, abis)).asOfBlockHash,
    hash,
  );
  for (const deploymentBlock of ["0", "1"]) {
    await verifyDeploymentOnChain(
      { ...input, deploymentBlock },
      "test",
      client,
      abis,
    );
  }
  for (const deploymentBlock of ["2", "10"]) {
    await assert.rejects(
      verifyDeploymentOnChain(
        { ...input, deploymentBlock },
        "test",
        client,
        abis,
      ),
      /DEPLOYMENT_BLOCK_TOO_LATE/,
    );
  }
  await assert.rejects(
    verifyDeploymentOnChain(
      { ...input, deploymentBlock: "11" },
      "test",
      client,
      abis,
    ),
    /DEPLOYMENT_BLOCK_IN_FUTURE/,
  );
  // Staggered deployment: either contract existing before the bound is unsafe.
  for (const earlyContract of [
    input.contracts.BlinkMarket,
    input.contracts.BlinkTestUSD,
  ]) {
    const staggeredClient = {
      ...client,
      getCode: async ({
        address,
        blockNumber,
      }: {
        address: string;
        blockNumber: bigint;
      }) =>
        blockNumber >= (address === earlyContract ? 1n : 5n) ? code : "0x",
    } as unknown as PublicClient;
    await verifyDeploymentOnChain(input, "test", staggeredClient, abis);
    await assert.rejects(
      verifyDeploymentOnChain(
        { ...input, deploymentBlock: "5" },
        "test",
        staggeredClient,
        abis,
      ),
      /DEPLOYMENT_BLOCK_TOO_LATE/,
    );
  }
  const unavailableHistory = {
    ...client,
    getCode: async ({ blockNumber }: { blockNumber: bigint }) => {
      if (blockNumber < 10n) throw new Error("historical state unavailable");
      return code;
    },
  } as unknown as PublicClient;
  await assert.rejects(
    verifyDeploymentOnChain(input, "test", unavailableHistory, abis),
    /historical state unavailable/,
  );
  wrongRole = true;
  await assert.rejects(
    verifyDeploymentOnChain(input, "test", client, abis),
    /ROLE_OR_ASSET/,
  );
  wrongRole = false;
  wrongCode = true;
  await assert.rejects(
    verifyDeploymentOnChain(input, "test", client, abis),
    /BYTECODE/,
  );
  wrongCode = false;
  reorg = true;
  await assert.rejects(
    verifyDeploymentOnChain(input, "test", client, abis),
    /REORG/,
  );
  reorg = false;
  input.artifacts.abiHashes.BlinkMarket = keccak256(toBytes("wrong"));
  await assert.rejects(
    verifyDeploymentOnChain(input, "test", client, abis),
    /ABI_HASH/,
  );
});

const DEPLOYER = "0x" + "d".repeat(40);
const TREASURY = "0x" + "e".repeat(40);
const ASSET = ("0x" + "a".repeat(40)) as `0x${string}`;
// https://developers.circle.com/stablecoins/usdc-contract-addresses
const CIRCLE_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const planInput = {
  deployer: DEPLOYER as `0x${string}`,
  nonce: 7,
  params: presets.alpha,
  treasury: TREASURY as `0x${string}`,
  asset: ASSET,
};
const reuse = (first: ReturnType<typeof planProtocolDeployment>) => ({
  ...planInput,
  asset: undefined,
  shared: first.shared,
  collateral: first.collateral,
});

test("a protocol plan lists the anchor, the vault steps and the generation with consecutive nonces", () => {
  const plan = planProtocolDeployment(planInput);
  assert.deepEqual(
    plan.transactions.map((t) => [t.name, t.kind, t.phase, t.nonce]),
    [
      ["BlinkAnchor", "create", "shared", 7],
      ["Asset.approve", "call", "shared", 8],
      ["MockYieldVault", "create", "shared", 9],
      ["BlinkRegistry", "create", "generation", 10],
      ["BlinkJurors", "create", "generation", 11],
      ["BlinkMarkets", "create", "generation", 12],
      ["BlinkResolution", "create", "generation", 13],
    ],
  );
  // Only a creation produces an address of its own; a call names the contract it is sent to.
  for (const t of plan.transactions.filter((t) => t.kind === "create"))
    assert.equal(t.address, getContractAddress({ from: plan.deployer, nonce: BigInt(t.nonce) }), t.name);
  const call = (name: string) => plan.transactions.find((t) => t.name === name)!;
  assert.equal(call("Asset.approve").address, getAddress(ASSET));
  assert.deepEqual(plan.shared, { anchor: call("BlinkAnchor").address });
  assert.deepEqual(plan.collateral, {
    vault: call("MockYieldVault").address,
    asset: getAddress(ASSET),
    decimals: 18,
    rateWad: "40000000000000000",
  });
  assert.equal(plan.generation.registry, getContractAddress({ from: plan.deployer, nonce: 10n }));
  assert.deepEqual(planProtocolDeployment(planInput), plan);
  for (const t of plan.transactions)
    assert.match(t.kind === "create" ? t.constructorArgsHash : t.dataHash, /^0x[0-9a-f]{64}$/);
});

test("the vault is built on the asset with a seed of 1 and a reserve of 100, and the approval covers both", () => {
  const plan = planProtocolDeployment(planInput);
  const hashOf = (name: string) => {
    const row = plan.transactions.find((t) => t.name === name)!;
    return row.kind === "create" ? row.constructorArgsHash : row.dataHash;
  };
  assert.equal(
    hashOf("MockYieldVault"),
    keccak256(
      encodeAbiParameters(parseAbiParameters("address, uint256, uint256, uint256"), [
        ASSET,
        40_000_000_000_000_000n,
        1_000_000n,
        100_000_000n,
      ]),
    ),
  );
  assert.equal(
    hashOf("Asset.approve"),
    keccak256(
      encodeFunctionData({
        abi: parseAbi(["function approve(address spender, uint256 value) returns (bool)"]),
        functionName: "approve",
        args: [plan.collateral.vault as `0x${string}`, 101_000_000n],
      }),
    ),
  );
});

test("a plan that reuses shared contracts lists the generation only, and keeps the vault", () => {
  const first = planProtocolDeployment(planInput);
  const second = planProtocolDeployment({
    ...reuse(first),
    nonce: 20,
    previousRegistry: first.generation.registry,
  });
  assert.deepEqual(
    second.transactions.map((t) => [t.name, t.kind, t.nonce]),
    [
      ["BlinkRegistry", "create", 20],
      ["BlinkJurors", "create", 21],
      ["BlinkMarkets", "create", 22],
      ["BlinkResolution", "create", 23],
    ],
  );
  assert.deepEqual(second.shared, first.shared);
  assert.deepEqual(second.collateral, first.collateral);
  assert.equal(second.previousRegistry, first.generation.registry);
  // The registry hash covers the previous registry; generation 1's does not.
  const registry = (plan: typeof first) => plan.transactions.find((t) => t.name === "BlinkRegistry")!;
  assert.notEqual(
    (registry(second) as { constructorArgsHash: string }).constructorArgsHash,
    (registry(first) as { constructorArgsHash: string }).constructorArgsHash,
  );
});

test("a fresh plan needs the asset, and a plan that reuses a vault takes none", () => {
  const first = planProtocolDeployment(planInput);
  assert.throws(() => planProtocolDeployment({ ...planInput, asset: undefined }), /ASSET_REQUIRED/);
  assert.throws(() => planProtocolDeployment({ ...reuse(first), asset: ASSET }), /ASSET_WITH_SHARED/);
  assert.throws(() => planProtocolDeployment({ ...planInput, asset: "0x12" as `0x${string}` }), /INVALID_ADDRESS/);
});

test("with the base-sepolia parameters the asset is Circle's USDC and no other", () => {
  const input = { ...planInput, params: presets.baseSepolia };
  assert.throws(() => planProtocolDeployment(input), /ASSET_NOT_CIRCLE_USDC/);
  const plan = planProtocolDeployment({ ...input, asset: CIRCLE_USDC });
  assert.equal(plan.collateral.asset, CIRCLE_USDC);
  // A vault that is reused is held to the same rule.
  const test_ = planProtocolDeployment(planInput);
  assert.throws(
    () => planProtocolDeployment({ ...reuse(test_), params: presets.baseSepolia }),
    /ASSET_NOT_CIRCLE_USDC/,
  );
});

test("shared contracts without a vault are refused before anything is listed", () => {
  const first = planProtocolDeployment(planInput);
  assert.throws(
    () => planProtocolDeployment({ ...reuse(first), collateral: undefined }),
    /SHARED_WITHOUT_VAULT/,
  );
  // The committed p2-alpha-1 manifest has no collateral: its juror stake is a platform token.
  const frozen = parseProtocolDeployment(
    JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8")),
  );
  assert.ok(frozen.ok);
  assert.throws(
    () =>
      planProtocolDeployment({
        ...planInput,
        asset: undefined,
        shared: (frozen.manifest as HouseDeployment).shared,
        previousRegistry: frozen.manifest.generation.registry as `0x${string}`,
      }),
    /SHARED_WITHOUT_VAULT/,
  );
  assert.throws(
    () => planProtocolDeployment({ ...planInput, collateral: first.collateral }),
    /COLLATERAL_REQUIRES_SHARED/,
  );
});

test("a plan refuses bad input before anything is listed", () => {
  const first = planProtocolDeployment(planInput);
  assert.throws(
    () => planProtocolDeployment({ ...planInput, nonce: -1 }),
    /INVALID_NONCE/,
  );
  assert.throws(
    () =>
      planProtocolDeployment({
        ...planInput,
        treasury: ("0x" + "0".repeat(40)) as `0x${string}`,
      }),
    /INVALID_ADDRESS/,
  );
  assert.throws(
    () =>
      planProtocolDeployment({
        ...planInput,
        deployer: "0x1234" as `0x${string}`,
      }),
    /INVALID_ADDRESS/,
  );
  assert.throws(
    () =>
      planProtocolDeployment({
        ...planInput,
        previousRegistry: first.generation.registry,
      }),
    /PREVIOUS_REGISTRY_REQUIRES_SHARED/,
  );
  assert.throws(() =>
    planProtocolDeployment({
      ...planInput,
      params: { ...presets.alpha, feeBps: 1, treasuryShareBps: 1 },
    }),
  );
});

test("a plan whose params lack a field of the current ABI names the field", () => {
  // A p2-alpha-1 manifest has no keeperReward: it must not reach BigInt(undefined).
  const { keeperReward: _omitted, ...withoutReward } = presets.alpha;
  assert.throws(
    () => planProtocolDeployment({ ...planInput, params: withoutReward }),
    { message: "MISSING_PARAM: keeperReward" },
  );
});

test("a shared deployer and treasury are refused unless explicitly allowed", () => {
  // One key that both deploys and receives the treasury share is a single point of failure.
  const shared = { name: "Error", message: "SHARED_DEPLOYER_TREASURY" };
  assert.throws(
    () =>
      assertDeployerTreasurySeparation({
        deployer: DEPLOYER,
        treasury: DEPLOYER,
      }),
    shared,
  );
  assert.throws(
    () =>
      assertDeployerTreasurySeparation({
        deployer: DEPLOYER,
        treasury: DEPLOYER,
        allowSharedTreasury: false,
      }),
    shared,
  );
  // The same address in checksum and lowercase form is still the same account.
  const checksummed = getAddress("0x" + "ab12".repeat(10));
  assert.notEqual(checksummed, checksummed.toLowerCase());
  assert.throws(
    () =>
      assertDeployerTreasurySeparation({
        deployer: checksummed,
        treasury: checksummed.toLowerCase(),
      }),
    shared,
  );
  assert.throws(
    () =>
      assertDeployerTreasurySeparation({
        deployer: checksummed.toLowerCase(),
        treasury: checksummed,
      }),
    shared,
  );

  assert.doesNotThrow(() =>
    assertDeployerTreasurySeparation({
      deployer: DEPLOYER,
      treasury: TREASURY,
    }),
  );
  assert.doesNotThrow(() =>
    assertDeployerTreasurySeparation({
      deployer: checksummed,
      treasury: checksummed.toLowerCase(),
      allowSharedTreasury: true,
    }),
  );
});

test("the v2 template is not a deployable manifest", () => {
  const template = JSON.parse(
    readFileSync("deployments/base-sepolia/manifest.template.json", "utf8"),
  );
  assert.equal(template.schema, "blink.deployment/2");
  assert.equal(parseProtocolDeployment(template).ok, false);
});

test("the vault template stands next to the house one and is not a deployable manifest", () => {
  const template = JSON.parse(
    readFileSync("deployments/base-sepolia/manifest-vault.template.json", "utf8"),
  );
  assert.equal(template.schema, "blink.deployment/2");
  assert.deepEqual(Object.keys(template.shared), ["anchor"]);
  assert.deepEqual(Object.keys(template.collateral), ["vault", "asset", "decimals", "rateWad"]);
  assert.equal("tokenPriceMicros" in template || "governor" in template, false);
  assert.equal(parseProtocolDeployment(template).ok, false);
});
