import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  zeroAddress,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { buildApi } from "../apps/api/src/server.js";
import {
  deployProtocol,
  planProtocolDeployment,
} from "../packages/adapters/src/protocol-deployer.js";
import { loadProtocolDeployment } from "../packages/adapters/src/deployment-registry.js";
import {
  expectedImmutables,
  manifestDigest,
  verifyProtocolDeployment,
} from "../packages/adapters/src/deployment-verifier.js";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.js";
import { protocolLogReader } from "../packages/adapters/src/protocol-log-reader.js";
import { trackedContract, txReceiptReader } from "../packages/adapters/src/tx-receipt-reader.js";
import { createMarketReadService } from "../packages/application/src/market-read.js";
import { createTxTracker } from "../packages/application/src/tx-tracking.js";
import { foldProtocolEvents } from "../packages/domain/src/protocol-reducer.js";
import {
  collateralOf,
  hasHouseContracts,
  parseProtocolDeployment,
  presets,
} from "../packages/schemas/src/index.js";
import type { TrackedTransaction, TrackedUpdate } from "../packages/ports/src/index.js";
import { createTestDatabase } from "./helpers/database.js";
import { fakeProtocolReader } from "./helpers/protocol-reader.js";
import { readerContractState } from "./helpers/protocol-reader-contract.js";
import { address, protocolManifest, seedProtocolDeployment, vaultManifest } from "./helpers/protocol-index.js";
import { UNIT_18 } from "./helpers/units.ts";

const p2Alpha1 = () =>
  JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8"));
/** The stage 1 deployer's shape: the house contracts and a vault. */
const mixedManifest = () => ({
  ...protocolManifest(),
  collateral: { ...vaultManifest().collateral, asset: protocolManifest().shared.busd },
});
const parsed = (input: unknown) => {
  const result = parseProtocolDeployment(input);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.manifest;
};
const refusal = (input: unknown) => {
  const result = parseProtocolDeployment(input);
  assert.equal(result.ok, false, JSON.stringify(input));
  return result.ok ? "" : result.reason;
};

test("the p2-alpha-1 manifest parses to the same value, with the same hash", () => {
  const manifest = parsed(p2Alpha1());
  assert.equal(JSON.stringify(manifest), JSON.stringify(p2Alpha1()), "value and key order");
  assert.equal(manifestDigest(manifest), "0x2f29c190510faefc2981a06d5cfba9370ccf17058543410c674945e68722c95f");
  assert.equal(hasHouseContracts(manifest), true);
  assert.equal(manifest.collateral, undefined);
});

test("/v1/deployment answers the same bytes for p2-alpha-1", async () => {
  const db = await createTestDatabase();
  await seedProtocolDeployment(db.pool, "p2-alpha-1", parsed(p2Alpha1()));
  const app = buildApi({
    services: [
      createMarketReadService({
        reader: fakeProtocolReader(readerContractState()),
        content: { get: async () => null },
        deployment: () => loadProtocolDeployment(db.pool, "p2-alpha-1"),
        unit: 1_000_000n,
        store: { transaction: async () => null },
      }),
    ],
  });
  try {
    const response = await app.inject("/v1/deployment");
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(createHash("sha256").update(response.body).digest("hex"), "06519fccceefa24086422481edb8eb27848ae1a85b4dcb74e262f4e9eb33bee3");
  } finally {
    await app.close();
    await db.close();
  }
});

test("a vault manifest parses, counts in the share and has no house contracts", () => {
  const manifest = parsed(vaultManifest());
  assert.deepEqual(manifest, vaultManifest());
  assert.equal(hasHouseContracts(manifest), false);
  assert.deepEqual(collateralOf(manifest), {
    address: address(30),
    asset: address(31),
    decimals: 18,
    unit: UNIT_18,
  });
});

test("a mixed manifest of the stage 1 deployer still parses", () => {
  const manifest = parsed(mixedManifest());
  assert.deepEqual(manifest, mixedManifest());
  assert.equal(hasHouseContracts(manifest), true);
  assert.equal(collateralOf(manifest).address, vaultManifest().collateral.vault);
});

const SLOTS = ["faucet", "busd", "token", "priceSource", "governor"] as const;

test("a vault manifest with one house field is refused, and the error names a field", () => {
  for (const slot of SLOTS) {
    const manifest = vaultManifest();
    const reason = refusal({ ...manifest, shared: { ...manifest.shared, [slot]: address(40) } });
    // shared.faucet selects the temporary mixed shape, which then misses the other slots.
    assert.match(reason, slot === "faucet" ? /shared\.busd/ : new RegExp(`shared: .*"${slot}"`), slot);
  }
  assert.match(refusal({ ...vaultManifest(), governor: protocolManifest().governor }), /INVALID_MANIFEST: governor:/);
  assert.match(refusal({ ...vaultManifest(), tokenPriceMicros: 1 }), /INVALID_MANIFEST: tokenPriceMicros:/);
});

test("a house manifest without one house field is refused, and the error names it", () => {
  for (const slot of [...SLOTS, "anchor"] as const) {
    const { [slot]: _omitted, ...shared } = protocolManifest().shared;
    assert.match(refusal({ ...protocolManifest(), shared }), new RegExp(`shared\\.${slot}:`), slot);
  }
  for (const field of ["governor", "tokenPriceMicros"] as const) {
    const manifest: Record<string, unknown> = { ...protocolManifest() };
    delete manifest[field];
    assert.match(refusal(manifest), new RegExp(`INVALID_MANIFEST: ${field}:`), field);
  }
});

test("a wrong field in any shape is named in the error", () => {
  for (const manifest of [protocolManifest(), mixedManifest(), vaultManifest()]) {
    assert.match(refusal({ ...manifest, treasury: "nope" }), /INVALID_MANIFEST: treasury:/);
    assert.match(
      refusal({ ...manifest, shared: { ...manifest.shared, anchor: zeroAddress } }),
      /INVALID_MANIFEST: shared\.anchor:/,
    );
    assert.match(refusal({ ...manifest, extra: 1 }), /"extra"/);
  }
  for (const manifest of [mixedManifest(), vaultManifest()])
    assert.match(
      refusal({ ...manifest, collateral: { ...manifest.collateral, decimals: 6 } }),
      /INVALID_MANIFEST: collateral\.decimals:/,
    );
  const vault = vaultManifest();
  assert.match(
    refusal({ ...vault, generation: { ...vault.generation, jurors: vault.shared.anchor } }),
    /Duplicate contract address/,
  );
});

const blockHash = "0x" + "22".repeat(32);
const account = "0x" + "11".repeat(20);
const header = { number: 10n, hash: blockHash, parentHash: "0x" + "21".repeat(32), timestamp: 1000n };
const root = ("0x" + "aa".repeat(32)) as Hex;

test("the log reader works on a vault manifest and asks for no house contract", async () => {
  const manifest = vaultManifest();
  let asked: string[] = [];
  const viewed: string[] = [];
  const client = {
    getLogs: async ({ address: from }: { address: string[] }) => {
      asked = from;
      return [
        {
          address: manifest.shared.anchor,
          removed: false,
          blockHash,
          blockNumber: 10n,
          transactionHash: "0x" + "33".repeat(32),
          transactionIndex: 0,
          logIndex: 0,
          topics: encodeEventTopics({ abi: protocolAbi.anchor, eventName: "Anchored", args: { root, by: account } } as never),
          data: encodeAbiParameters([{ type: "uint64" }], [1000n]),
        },
      ];
    },
    getBlock: async () => header,
    // The total stake is 0 and the next market id is 1.
    request: async ({ params }: { params: [{ to: string }] }) => {
      viewed.push(params[0].to);
      return encodeAbiParameters([{ type: "uint256" }], [params[0].to === manifest.generation.markets ? 1n : 0n]);
    },
  } as unknown as PublicClient;
  const reader = protocolLogReader(client, manifest);
  const events = await reader.logs("", 10n, 11n);
  assert.deepEqual(events.map((e) => [e.contract, e.name]), [["ANCHOR", "Anchored"]]);
  const { registry, jurors, markets, resolution } = manifest.generation;
  assert.deepEqual(asked, [registry, jurors, markets, resolution, manifest.shared.anchor]);
  const empty = foldProtocolEvents([], presets.alpha, UNIT_18);
  assert.equal(await reader.agrees(blockHash, empty), true);
  assert.deepEqual(viewed.sort(), [jurors, markets], "the total stake and the next market id, no governor view");
  empty.successors.set(address(50), { registry: address(50), effectiveAt: 1 } as never);
  assert.equal(await reader.agrees(blockHash, empty), false, "a successor cannot come from a vault deployment");
});

test("the tracker works on a vault manifest", async () => {
  const manifest = vaultManifest();
  assert.equal(trackedContract(manifest, manifest.generation.markets), "markets");
  assert.equal(trackedContract(manifest, protocolManifest().shared.faucet), null);
  const txHash = "0x" + "44".repeat(32);
  const client = {
    getChainId: async () => 84532,
    getTransaction: async () => ({
      hash: txHash,
      chainId: 84532,
      from: account,
      to: manifest.shared.anchor,
      input: encodeFunctionData({ abi: protocolAbi.anchor, functionName: "anchor", args: [root] }),
    }),
    getTransactionReceipt: async () => ({ transactionHash: txHash, blockHash, blockNumber: 10n, status: "success" }),
    getBlock: async (args: { blockNumber?: bigint }) => ({ number: args.blockNumber ?? 12n, hash: blockHash }),
  } as unknown as PublicClient;
  const row: TrackedTransaction = {
    id: "t",
    deploymentId: manifest.deploymentId,
    txHash,
    agentId: "agent",
    wallet: account,
    action: null,
    marketId: null,
    status: "UNKNOWN",
    rejectReason: null,
    receiptBlockHash: null,
    receiptBlockNumber: null,
    version: "0",
  };
  const updates: TrackedUpdate[] = [];
  const tracker = createTxTracker({
    store: { pending: async () => [row], update: async (_row, next) => (updates.push(next), true), tracked: async () => null, track: async () => row },
    reader: txReceiptReader(client),
    manifest: async () => manifest,
  });
  assert.equal(await tracker.trackOnce(), 1);
  assert.deepEqual(
    updates.map((u) => [u.action, u.status, u.rejectReason]),
    [["anchor", "FINALIZED", null]],
  );
});

test("the verifier runs no house check on a vault manifest", async () => {
  const base = vaultManifest();
  const manifest = { ...base, generation: { ...base.generation, index: 1 } };
  const { generation, collateral, treasury } = manifest;
  const answers: Record<string, unknown> = {
    addresses: {
      ...generation,
      collateral: collateral.vault,
      token: zeroAddress,
      priceSource: zeroAddress,
      treasury,
      previousRegistry: zeroAddress,
    },
    registry: generation.registry,
    jurors: generation.jurors,
    markets: generation.markets,
    resolution: generation.resolution,
    treasury,
    asset: collateral.asset,
    decimals: 18,
    rateWad: BigInt(collateral.rateWad),
    UNIT: UNIT_18,
  };
  const client = {
    getChainId: async () => 84532,
    getBlock: async () => ({ number: 100n, hash: blockHash }),
    getCode: async () => "0x01",
    readContract: async ({ address: at, functionName }: { address: string; functionName: string }) => {
      if (functionName === "collateral") return collateral.vault;
      const answer = answers[functionName];
      if (answer === undefined) throw new Error("NOT_STUBBED " + at + " " + functionName);
      return answer;
    },
  } as unknown as PublicClient;
  const { checks } = await verifyProtocolDeployment(client, manifest);
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const name of ["faucet", "governor", "priceSource"]) assert.equal(byName.has(name), false, name);
  for (const name of ["slots", "registry.addresses", "jurors.links", "markets.links", "resolution.links", "collateral", "anchor", "generation.index"])
    assert.deepEqual(byName.get(name), { name, ok: true });
  const immutables = expectedImmutables("BlinkRegistry", generation.registry, manifest);
  assert.equal("BlinkRegistry.token" in immutables, false);
  assert.equal("BlinkRegistry.priceSource" in immutables, false);
  assert.throws(() => expectedImmutables("BlinkFaucet", address(3), manifest), /NO_HOUSE_CONTRACTS/);
});

test("the stage 1 deployer refuses to reuse a vault manifest before it sends anything", async () => {
  const deployer = "0x" + "77".repeat(20) as `0x${string}`;
  const input = { deployer, nonce: 0, params: presets.alpha, treasury: address(2) as `0x${string}` };
  const first = planProtocolDeployment(input);
  const plan = planProtocolDeployment({ ...input, nonce: 20, shared: first.shared, collateral: first.collateral });
  await assert.rejects(
    deployProtocol(
      { account: { address: deployer } } as unknown as WalletClient,
      { getChainId: async () => 84532 } as unknown as PublicClient,
      plan,
      { deploymentId: "gen-2", releaseCommit: "0".repeat(40), sharedFrom: vaultManifest() },
    ),
    /SHARED_WITHOUT_HOUSE_CONTRACTS/,
  );
});
