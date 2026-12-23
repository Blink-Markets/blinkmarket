import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeFunctionResult,
  encodeFunctionResult,
  keccak256,
  numberToHex,
  pad,
  toBytes,
  type Abi,
  type AbiFunction,
  type PublicClient,
} from "viem";
import {
  parseProtocolDeployment,
  presets,
  type HouseDeployment,
  type ProtocolDeployment,
  type VaultDeployment,
} from "../packages/schemas/src/index.ts";
import { expectedImmutables, verifyProtocolDeployment } from "../packages/adapters/src/deployment-verifier.ts";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.ts";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.ts";
import {
  paramsTuple,
  paramsTupleOf,
  toChain,
} from "../packages/adapters/src/protocol-deployer.ts";
import { vaultManifest } from "./helpers/protocol-index.ts";

const p2Alpha1 = (): HouseDeployment => {
  const parsed = parseProtocolDeployment(
    JSON.parse(
      readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"),
    ),
  );
  assert.ok(parsed.ok, "p2-alpha-1 manifest parses as v2");
  return parsed.manifest as HouseDeployment;
};

const paramsOutput = (abi: Abi) =>
  (
    abi.find(
      (i): i is AbiFunction => i.type === "function" && i.name === "params",
    ) as AbiFunction
  ).outputs[0] as never;

// A chain whose registry was built from `chainAbi`: it answers params() with the bytes that ABI
// encodes, and the verifier decodes them with whichever ABI it passes to readContract.
function clientWith(
  manifest: ProtocolDeployment,
  chainAbi: Abi,
  chainParams: unknown,
) {
  return {
    getChainId: async () => manifest.chainId,
    getBlock: async () => ({
      number: 1_000_000n,
      hash: "0x" + "11".repeat(32),
    }),
    getCode: async () => "0x",
    readContract: async ({
      abi,
      functionName,
    }: {
      abi: Abi;
      functionName: string;
    }) => {
      if (functionName !== "params") throw new Error("NOT_STUBBED");
      const data = encodeFunctionResult({
        abi: chainAbi,
        functionName: "params",
        result: toChain(paramsOutput(chainAbi), chainParams),
      } as never);
      return decodeFunctionResult({ abi, functionName: "params", data });
    },
  } as unknown as PublicClient;
}

const paramsCheck = async (
  client: PublicClient,
  manifest: ProtocolDeployment,
) =>
  (await verifyProtocolDeployment(client, manifest)).checks.find(
    (c) => c.name === "registry.params",
  );

test("a p2-alpha-1 deployment verifies its registry params with the frozen params tuple", async () => {
  const manifest = p2Alpha1();
  const result = await paramsCheck(
    clientWith(manifest, p2Alpha1Abi.registry as Abi, manifest.params),
    manifest,
  );
  assert.deepEqual(result, { name: "registry.params", ok: true });
});

test("a current-generation deployment verifies its registry params with the current tuple", async () => {
  const base = p2Alpha1();
  // creditUnitMicros is the frozen generation's name for creditUnit, which the current preset has.
  const { creditUnitMicros: _renamed, ...frozenFields } = base.params;
  const manifest: ProtocolDeployment = {
    ...base,
    // Every params() field the frozen manifest lacks comes from the current preset, so the test
    // follows the current tuple without naming its newest fields.
    params: {
      ...Object.fromEntries(
        Object.entries(presets.baseSepolia).filter(
          ([field]) => !(field in frozenFields),
        ),
      ),
      ...frozenFields,
    } as ProtocolDeployment["params"],
    contracts: Object.fromEntries(
      Object.entries(base.contracts).map(([name, record]) => [
        name,
        { ...record, abiHash: "0x" + "ee".repeat(32) },
      ]),
    ),
  };
  const result = await paramsCheck(
    clientWith(manifest, protocolAbi.registry as Abi, manifest.params),
    manifest,
  );
  assert.deepEqual(result, { name: "registry.params", ok: true });
});

test("a params value that differs from the manifest is still reported", async () => {
  const manifest = p2Alpha1();
  const result = await paramsCheck(
    clientWith(manifest, p2Alpha1Abi.registry as Abi, {
      ...manifest.params,
      feeBps: manifest.params.feeBps + 1,
    }),
    manifest,
  );
  assert.equal(result?.ok, false);
  assert.match(result?.detail ?? "", /feeBps/);
});

// The one renamed field: a params object carries one name, and the tuple it is encoded with must ask for that name.
const { creditUnit, ...presetWithoutUnit } = presets.alpha;
const oldNamed = { ...presetWithoutUnit, creditUnitMicros: creditUnit };

test("params with only the old name are refused by the current tuple, not encoded as undefined or 0", () => {
  assert.throws(() => toChain(paramsTuple, oldNamed), /MISSING_PARAM: creditUnit$/);
  assert.doesNotThrow(() => toChain(paramsTuple, presets.alpha));
});

test("params with only the new name are refused by the frozen p2-alpha-1 tuple", () => {
  const frozen = paramsTupleOf(p2Alpha1Abi.registry as Abi);
  assert.throws(() => toChain(frozen, presets.alpha), /MISSING_PARAM: creditUnitMicros$/);
  const { keeperReward: _absent, ...withoutKeeper } = oldNamed;
  assert.doesNotThrow(() => toChain(frozen, withoutKeeper));
});

test("a manifest that names the unit creditUnit does not verify against a registry built from the frozen ABI", async () => {
  const manifest = p2Alpha1();
  const { creditUnitMicros, ...rest } = manifest.params;
  const renamed = {
    ...manifest,
    params: { ...rest, creditUnit: creditUnitMicros },
  } as ProtocolDeployment;
  const result = await paramsCheck(
    clientWith(manifest, p2Alpha1Abi.registry as Abi, manifest.params),
    renamed,
  );
  assert.equal(result?.ok, false);
  assert.match(result?.detail ?? "", /creditUnitMicros/);
  assert.match(result?.detail ?? "", /creditUnit(?!Micros)/);
});

test("the verifier expects the collateral address and BlinkMarkets.UNIT of the deployment's collateral", () => {
  const frozen = p2Alpha1();
  const word = (value: bigint) => numberToHex(value, { size: 32 });
  const immutablesOf = (manifest: ProtocolDeployment) => ({
    markets: expectedImmutables("BlinkMarkets", manifest.generation.markets, manifest),
    registry: expectedImmutables("BlinkRegistry", manifest.generation.registry, manifest),
    resolution: expectedImmutables("BlinkResolution", manifest.generation.resolution, manifest),
  });
  const bUsd = immutablesOf(frozen);
  assert.equal(bUsd.markets["BlinkMarkets.UNIT"], word(10n ** 6n));
  assert.equal(bUsd.markets["BlinkMarkets.collateral"], pad(frozen.shared.busd.toLowerCase() as `0x${string}`));
  const manifest = vaultManifest();
  const { vault, asset } = manifest.collateral;
  const inShares = immutablesOf(manifest);
  assert.equal(inShares.markets["BlinkMarkets.UNIT"], word(10n ** 18n));
  for (const [what, value] of [
    [inShares.markets["BlinkMarkets.collateral"], "markets"],
    [inShares.registry["BlinkRegistry.collateral"], "registry"],
    [inShares.resolution["BlinkResolution.collateral"], "resolution"],
  ] as const)
    assert.equal(what, pad(vault as `0x${string}`), value);
  // The vault holds the asset, not its own shares.
  assert.equal(
    expectedImmutables("MockYieldVault", vault, manifest)["ERC4626._asset"],
    pad(asset as `0x${string}`),
  );
});

test("the verifier checks the collateral the registry reports against the vault of the deployment", async () => {
  const manifest = vaultManifest();
  const { generation, collateral: { vault, asset } } = manifest;
  // What registry.addresses() answers: every slot as the manifest has it, except the collateral given.
  const addressesCheck = async (collateral: string) => {
    const client = {
      getChainId: async () => manifest.chainId,
      getBlock: async () => ({ number: 1_000_000n, hash: "0x" + "11".repeat(32) }),
      getCode: async () => "0x",
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName !== "addresses") throw new Error("NOT_STUBBED");
        return {
          registry: generation.registry,
          jurors: generation.jurors,
          markets: generation.markets,
          resolution: generation.resolution,
          collateral,
          token: "0x" + "00".repeat(20),
          priceSource: "0x" + "00".repeat(20),
          treasury: manifest.treasury,
          previousRegistry: generation.previousRegistry ?? "0x" + "00".repeat(20),
        };
      },
    } as unknown as PublicClient;
    return (await verifyProtocolDeployment(client, manifest)).checks.find(
      (c) => c.name === "registry.addresses",
    );
  };
  // A registry built on the vault passes; one built on the asset the vault wraps does not.
  assert.deepEqual(await addressesCheck(vault), { name: "registry.addresses", ok: true });
  const wrong = await addressesCheck(asset);
  assert.equal(wrong?.ok, false);
  assert.match(wrong?.detail ?? "", /collateral/);
});

// The reads of the collateral check: the asset and the vault both answer decimals().
const collateralCheck = async (manifest: VaultDeployment, answers: Record<string, unknown>) => {
  const client = {
    getChainId: async () => manifest.chainId,
    getBlock: async () => ({ number: 1_000_000n, hash: "0x" + "11".repeat(32) }),
    getCode: async () => "0x",
    readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
      const name =
        functionName === "decimals" && address === manifest.collateral.asset ? "assetDecimals" : functionName;
      if (!(name in answers)) throw new Error("NOT_STUBBED");
      return answers[name];
    },
  } as unknown as PublicClient;
  return (await verifyProtocolDeployment(client, manifest)).checks.find((c) => c.name === "collateral");
};
const rightAnswers = (asset: string) => ({
  asset,
  decimals: 18,
  assetDecimals: 6,
  rateWad: 40_000_000_000_000_000n,
  UNIT: 10n ** 18n,
});

test("the verifier names a vault or an asset that does not match, and a markets contract whose UNIT does not", async () => {
  const manifest = vaultManifest();
  const right = rightAnswers(manifest.collateral.asset);
  assert.deepEqual(await collateralCheck(manifest, right), { name: "collateral", ok: true });
  for (const [change, expected] of [
    [{ asset: "0x" + "77".repeat(20) }, /asset\(\) is 0x7777/],
    [{ decimals: 6 }, /decimals\(\) is 6, expected 18/],
    [{ assetDecimals: 18 }, /the asset counts in 18 decimals, expected 6/],
    [{ rateWad: 1n }, /rateWad\(\) is 1/],
    [{ UNIT: 10n ** 6n }, /markets\.UNIT\(\) is 1000000, expected 1000000000000000000/],
  ] as const) {
    const found = await collateralCheck(manifest, { ...right, ...change });
    assert.equal(found?.ok, false, JSON.stringify(change, (_, v) => (typeof v === "bigint" ? String(v) : v)));
    assert.match(found?.detail ?? "", expected);
  }
  // A manifest without a collateral gets no such check: the report of p2-alpha-1 keeps its checks.
  const frozen = p2Alpha1();
  const withoutCollateral = await verifyProtocolDeployment(
    {
      getChainId: async () => frozen.chainId,
      getBlock: async () => ({ number: 1_000_000n, hash: "0x" + "11".repeat(32) }),
      getCode: async () => "0x",
      readContract: async () => {
        throw new Error("NOT_STUBBED");
      },
    } as unknown as PublicClient,
    frozen,
  );
  assert.equal(withoutCollateral.checks.some((c) => c.name === "collateral"), false);
});

test("with the base-sepolia parameters the verifier wants Circle's USDC as the asset", async () => {
  const circle = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  const base = { ...vaultManifest(), params: presets.baseSepolia };
  const other = await collateralCheck(base, rightAnswers(base.collateral.asset));
  assert.equal(other?.ok, false);
  assert.match(other?.detail ?? "", /not Circle's USDC 0x036CbD/);
  const withCircle = { ...base, collateral: { ...base.collateral, asset: circle } };
  assert.deepEqual(await collateralCheck(withCircle, rightAnswers(circle)), { name: "collateral", ok: true });
});

test("the verifier expects the quote domain of the deployment in the bytecode: 0.2 on p2-alpha-1, 0.3 after it", () => {
  for (const [manifest, version] of [[p2Alpha1(), "0.2"], [vaultManifest() as unknown as VaultDeployment, "0.3"]] as const) {
    const immutables = expectedImmutables("BlinkMarkets", manifest.generation.markets, manifest);
    assert.equal(immutables["EIP712._hashedVersion"], keccak256(toBytes(version)), manifest.deploymentId);
  }
});
