import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeFunctionResult,
  encodeFunctionResult,
  type Abi,
  type AbiFunction,
  type PublicClient,
} from "viem";
import {
  parseProtocolDeployment,
  presets,
  type ProtocolDeployment,
} from "../packages/schemas/src/index.ts";
import { verifyProtocolDeployment } from "../packages/adapters/src/deployment-verifier.ts";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.ts";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.ts";
import { toChain } from "../packages/adapters/src/protocol-deployer.ts";

const p2Alpha1 = (): ProtocolDeployment => {
  const parsed = parseProtocolDeployment(
    JSON.parse(
      readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"),
    ),
  );
  assert.ok(parsed.ok, "p2-alpha-1 manifest parses as v2");
  return parsed.manifest;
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
  const manifest: ProtocolDeployment = {
    ...base,
    // Every params() field the frozen manifest lacks comes from the current preset, so the test
    // follows the current tuple without naming its newest fields.
    params: {
      ...Object.fromEntries(
        Object.entries(presets.baseSepolia).filter(
          ([field]) => !(field in base.params),
        ),
      ),
      ...base.params,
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
