import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  toBytes,
  type Hex,
  type PublicClient,
} from "viem";
import {
  parseProtocolDeployment,
  type ProtocolDeployment,
} from "../packages/schemas/src/index.ts";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.ts";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.ts";
import { protocolAbiFor } from "../packages/adapters/src/protocol-abi-generations.ts";
import { protocolLogReader } from "../packages/adapters/src/protocol-log-reader.ts";
import { txReceiptReader } from "../packages/adapters/src/tx-receipt-reader.ts";

const SLOTS = [
  ["registry", "BlinkRegistry"],
  ["jurors", "BlinkJurors"],
  ["markets", "BlinkMarkets"],
  ["resolution", "BlinkResolution"],
] as const;
const MANIFEST_DIR = "deployments/base-sepolia/";
const abiHashOf = (abi: unknown) => keccak256(toBytes(JSON.stringify(abi)));
const artifactAbiHash = (name: string) =>
  abiHashOf(
    JSON.parse(readFileSync(`contracts/artifacts/${name}.json`, "utf8")).abi,
  );
const v2Manifests = (): [string, ProtocolDeployment][] =>
  readdirSync(MANIFEST_DIR)
    .filter((f) => f.endsWith(".manifest.json"))
    .flatMap((f) => {
      const parsed = parseProtocolDeployment(
        JSON.parse(readFileSync(MANIFEST_DIR + f, "utf8")),
      );
      return parsed.ok ? [[f, parsed.manifest] as [string, ProtocolDeployment]] : [];
    });
const p2Alpha1 = () => {
  const found = v2Manifests().find(([f]) => f === "p2-alpha-1.manifest.json");
  assert.ok(found, "p2-alpha-1 manifest parses as v2");
  return found[1];
};
const withHashes = (
  base: ProtocolDeployment,
  hashes: Record<string, string>,
): ProtocolDeployment => ({
  ...base,
  contracts: Object.fromEntries(
    Object.entries(base.contracts).map(([name, record]) => [
      name,
      { ...record, abiHash: hashes[name] ?? record.abiHash },
    ]),
  ),
});

test("the frozen p2-alpha-1 ABIs hash to the abiHash in its manifest", () => {
  const manifest = p2Alpha1();
  for (const [slot, name] of SLOTS)
    assert.equal(
      abiHashOf(p2Alpha1Abi[slot]),
      manifest.contracts[name]?.abiHash,
      name,
    );
});

test("every committed v2 manifest resolves each slot contract to a frozen or the current ABI", () => {
  for (const [file, manifest] of v2Manifests()) {
    const abi = protocolAbiFor(manifest);
    for (const [slot, name] of SLOTS) {
      const hash = manifest.contracts[name]?.abiHash;
      const frozen = hash === abiHashOf(p2Alpha1Abi[slot]);
      assert.ok(frozen || hash === artifactAbiHash(name), `${file} ${name}`);
      assert.equal(abi[slot], frozen ? p2Alpha1Abi[slot] : protocolAbi[slot]);
    }
  }
});

test("a frozen hash selects the frozen ABI, an unknown or missing hash the current one, shared contracts always the current one", () => {
  const manifest = p2Alpha1();
  const frozen = protocolAbiFor(manifest);
  const unknown = protocolAbiFor(
    withHashes(manifest, {
      BlinkRegistry: "0x" + "ab".repeat(32),
      BlinkMarkets: "0x" + "cd".repeat(32),
    }),
  );
  const missing = protocolAbiFor({ ...manifest, contracts: {} });
  for (const [slot] of SLOTS) assert.equal(frozen[slot], p2Alpha1Abi[slot]);
  assert.equal(unknown.registry, protocolAbi.registry);
  assert.equal(unknown.markets, protocolAbi.markets);
  assert.equal(unknown.jurors, p2Alpha1Abi.jurors);
  for (const [slot] of SLOTS) assert.equal(missing[slot], protocolAbi[slot]);
  for (const abi of [frozen, unknown, missing])
    for (const shared of ["faucet", "token", "governor", "anchor", "priceSource"] as const)
      assert.equal(abi[shared], protocolAbi[shared]);
});

test("the log reader decodes a p2-alpha-1 event with the manifest's ABI", async () => {
  const manifest = p2Alpha1();
  const account = "0x" + "11".repeat(20);
  const blockHash = "0x" + "22".repeat(32);
  const client = {
    getLogs: async () => [
      {
        address: manifest.generation.registry,
        removed: false,
        blockHash,
        blockNumber: 10n,
        transactionHash: "0x" + "33".repeat(32),
        transactionIndex: 0,
        logIndex: 0,
        topics: encodeEventTopics({
          abi: p2Alpha1Abi.registry,
          eventName: "Registered",
          args: { account: account as Hex },
        }),
        data: encodeAbiParameters([{ type: "uint256" }], [10n]),
      },
    ],
    getBlock: async () => ({
      number: 10n,
      hash: blockHash,
      parentHash: "0x" + "21".repeat(32),
      timestamp: 1000n,
    }),
  } as unknown as PublicClient;
  const [event] = await protocolLogReader(client, manifest).logs("", 10n, 11n);
  assert.equal(event?.contract, "REGISTRY");
  assert.deepEqual(event?.args, { account, feePaid: "10" });
  // The same log decodes with the frozen ABI directly.
  assert.equal(
    decodeEventLog({
      abi: p2Alpha1Abi.registry,
      topics: encodeEventTopics({
        abi: p2Alpha1Abi.registry,
        eventName: "Registered",
        args: { account: account as Hex },
      }) as [Hex],
      data: encodeAbiParameters([{ type: "uint256" }], [10n]),
    }).eventName,
    "Registered",
  );
});

test("the receipt reader names a p2-alpha-1 call with the manifest's ABI", async () => {
  const manifest = p2Alpha1();
  const input = encodeFunctionData({
    abi: p2Alpha1Abi.markets,
    functionName: "redeem",
    args: [7n],
  });
  assert.equal(
    decodeFunctionData({ abi: p2Alpha1Abi.markets, data: input }).functionName,
    "redeem",
  );
  const hash = "0x" + "44".repeat(32);
  const client = {
    getChainId: async () => 84532,
    getTransaction: async () => ({
      hash,
      chainId: 84532,
      from: "0x" + "55".repeat(20),
      to: manifest.generation.markets,
      input,
    }),
    getTransactionReceipt: async () => ({
      transactionHash: hash,
      blockHash: "0x" + "66".repeat(32),
      blockNumber: 10n,
      status: "success",
    }),
    getBlock: async (args: { blockNumber?: bigint }) => ({
      number: args.blockNumber ?? 12n,
      hash: "0x" + "66".repeat(32),
    }),
  } as unknown as PublicClient;
  const observed = await txReceiptReader(client).read(
    {
      id: "t",
      deploymentId: manifest.deploymentId,
      txHash: hash,
      agentId: "agent",
      wallet: "0x" + "55".repeat(20),
      action: null,
      marketId: null,
      status: "UNKNOWN",
      rejectReason: null,
      receiptBlockHash: null,
      receiptBlockNumber: null,
      version: "0",
    },
    manifest,
  );
  assert.deepEqual(
    [observed.transaction?.contract, observed.transaction?.action, observed.transaction?.marketId],
    ["markets", "redeem", "7"],
  );
});

