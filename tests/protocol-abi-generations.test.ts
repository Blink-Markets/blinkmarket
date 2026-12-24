import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  decodeAbiParameters,
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  keccak256,
  toBytes,
  type Abi,
  type Hex,
  type PublicClient,
} from "viem";
import {
  parseProtocolDeployment,
  presets,
  type HouseDeployment,
  type ProtocolDeployment,
} from "../packages/schemas/src/index.ts";
import { foldProtocolEvents } from "../packages/domain/src/protocol-reducer.ts";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.ts";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.ts";
import { protocolAbiFor } from "../packages/adapters/src/protocol-abi-generations.ts";
import { verifyProtocolDeployment } from "../packages/adapters/src/deployment-verifier.ts";
import { protocolLogReader } from "../packages/adapters/src/protocol-log-reader.ts";
import { txReceiptReader } from "../packages/adapters/src/tx-receipt-reader.ts";
import { UNIT_6 } from "./helpers/units.ts";

const SLOTS = [
  ["registry", "BlinkRegistry"],
  ["jurors", "BlinkJurors"],
  ["markets", "BlinkMarkets"],
  ["resolution", "BlinkResolution"],
] as const;
// The house contracts: ABI slot, manifest name. BlinkTestUSD has its own slot.
const HOUSE = [
  ["faucet", "BlinkFaucet"],
  ["busd", "BlinkTestUSD"],
  ["token", "BlinkToken"],
  ["priceSource", "FixedPriceSource"],
  ["governor", "BlinkGovernor"],
  ["anchor", "BlinkAnchor"],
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
  return found[1] as HouseDeployment;
};
const withHashes = <T extends ProtocolDeployment>(
  base: T,
  hashes: Record<string, string>,
): T => ({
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
  for (const [slot, name] of [...SLOTS, ...HOUSE])
    assert.equal(
      abiHashOf(p2Alpha1Abi[slot]),
      manifest.contracts[name]?.abiHash,
      name,
    );
});

test("every committed v2 manifest resolves each slot contract to a frozen or the current ABI", () => {
  for (const [file, manifest] of v2Manifests()) {
    const abi = protocolAbiFor(manifest);
    for (const [slot, name] of [...SLOTS, ...HOUSE]) {
      const hash = manifest.contracts[name]?.abiHash;
      const frozen = hash === abiHashOf(p2Alpha1Abi[slot]);
      assert.ok(frozen || hash === artifactAbiHash(name), `${file} ${name}`);
      assert.equal(abi[slot], frozen ? p2Alpha1Abi[slot] : protocolAbi[slot]);
    }
  }
});

test("every contract in the p2-alpha-1 manifest resolves to an ABI whose hash equals the manifest's", () => {
  const manifest = p2Alpha1();
  const abi = protocolAbiFor(manifest);
  const names = Object.keys(manifest.contracts).filter((n) =>
    [...SLOTS, ...HOUSE].some(([, name]) => name === n),
  );
  assert.equal(names.length, SLOTS.length + HOUSE.length);
  for (const [slot, name] of [...SLOTS, ...HOUSE])
    assert.equal(abiHashOf(abi[slot]), manifest.contracts[name]?.abiHash, name);
});

test("a frozen hash selects the frozen ABI, an unknown or missing hash the current one", () => {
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
  for (const [slot] of HOUSE) {
    assert.equal(frozen[slot], p2Alpha1Abi[slot]);
    assert.equal(missing[slot], protocolAbi[slot]);
  }
  const house = protocolAbiFor(
    withHashes(manifest, {
      BlinkFaucet: "0x" + "ab".repeat(32),
      BlinkTestUSD: "0x" + "ab".repeat(32),
    }),
  );
  assert.equal(house.faucet, protocolAbi.faucet);
  assert.equal(house.busd, protocolAbi.busd);
  assert.equal(house.token, p2Alpha1Abi.token);
});

test("the log reader decodes p2-alpha-1 market events the reducer then projects", async () => {
  // The logs are encoded with the frozen ABI, so they only decode and fold while the reader
  // selects it and the reducer accepts the p2-alpha-1 event shapes.
  const manifest = p2Alpha1();
  const blockHash = "0x" + "22".repeat(32);
  const creator = "0x" + "11".repeat(20);
  const specHash = "0x" + "aa".repeat(32);
  const templateId = ("0x" + "bb".repeat(32)) as Hex;
  const log = (logIndex: number, eventName: string, args: object, data: Hex) => ({
    address: manifest.generation.markets,
    removed: false,
    blockHash,
    blockNumber: 10n,
    transactionHash: "0x" + "33".repeat(32),
    transactionIndex: 0,
    logIndex,
    topics: encodeEventTopics({ abi: p2Alpha1Abi.markets, eventName, args } as never),
    data,
  });
  const client = {
    getLogs: async () => [
      log(
        0,
        "MarketCreated",
        { marketId: 1n, creator, specHash },
        encodeAbiParameters(
          [
            { type: "string" },
            { type: "bytes32" },
            { type: "uint8" },
            { type: "bool" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint256" },
          ],
          ["ipfs://spec", templateId, 0, true, 1000n, 2000n, 3000n, 4000n, 100n, 1000000n],
        ),
      ),
      log(
        1,
        "MarketOpened",
        { marketId: 1n },
        encodeAbiParameters([{ type: "uint64" }], [1001n]),
      ),
    ],
    getBlock: async () => ({
      number: 10n,
      hash: blockHash,
      parentHash: "0x" + "21".repeat(32),
      timestamp: 1000n,
    }),
  } as unknown as PublicClient;
  const events = await protocolLogReader(client, manifest).logs("", 10n, 11n);
  assert.deepEqual(
    events.map((e) => [e.contract, e.name]),
    [
      ["MARKETS", "MarketCreated"],
      ["MARKETS", "MarketOpened"],
    ],
  );
  assert.deepEqual(events[1]?.args, { marketId: "1", openAt: "1001" });
  assert.equal(foldProtocolEvents(events, presets.baseSepolia, UNIT_6).markets.get("1")?.state, "OPEN");
});

// Takes the house entries out of the current module while `run` works, then puts them back.
async function withoutCurrentHouseEntries<T>(run: () => Promise<T>): Promise<T> {
  const current = protocolAbi as unknown as Record<string, unknown>;
  const saved = Object.fromEntries(HOUSE.map(([slot]) => [slot, current[slot]]));
  for (const [slot] of HOUSE) delete current[slot];
  try {
    return await run();
  } finally {
    Object.assign(current, saved);
  }
}
const chainHeader = {
  number: 10n,
  hash: "0x" + "22".repeat(32),
  parentHash: "0x" + "21".repeat(32),
  timestamp: 1000n,
};

test("without the current house ABIs the log reader decodes p2-alpha-1 faucet, anchor and governor events", async () => {
  const manifest = p2Alpha1();
  const account = "0x" + "11".repeat(20);
  const root = ("0x" + "aa".repeat(32)) as Hex;
  const log = (logIndex: number, address: string, topics: Hex[], data: Hex) => ({
    address,
    removed: false,
    blockHash: chainHeader.hash,
    blockNumber: 10n,
    transactionHash: "0x" + "33".repeat(32),
    transactionIndex: 0,
    logIndex,
    topics,
    data,
  });
  const client = {
    getLogs: async () => [
      log(
        0,
        manifest.shared.faucet,
        encodeEventTopics({ abi: p2Alpha1Abi.faucet, eventName: "Claimed", args: { account } } as never) as Hex[],
        encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [100n, 5n]),
      ),
      log(
        1,
        manifest.shared.anchor,
        encodeEventTopics({ abi: p2Alpha1Abi.anchor, eventName: "Anchored", args: { root, by: account } } as never) as Hex[],
        encodeAbiParameters([{ type: "uint64" }], [1000n]),
      ),
      log(
        2,
        manifest.shared.governor,
        encodeEventTopics({ abi: p2Alpha1Abi.governor, eventName: "SuccessorAdopted", args: { registry: account } } as never) as Hex[],
        encodeAbiParameters([{ type: "uint64" }], [2000n]),
      ),
    ],
    getBlock: async () => chainHeader,
  } as unknown as PublicClient;
  const events = await withoutCurrentHouseEntries(() =>
    protocolLogReader(client, manifest).logs("", 10n, 11n),
  );
  assert.deepEqual(
    events.map((e) => [e.contract, e.name]),
    [
      ["FAUCET", "Claimed"],
      ["ANCHOR", "Anchored"],
      ["GOVERNOR", "SuccessorAdopted"],
    ],
  );
});

test("without the current house ABIs the receipt reader names p2-alpha-1 faucet and anchor calls", async () => {
  const manifest = p2Alpha1();
  const hash = "0x" + "44".repeat(32);
  const observe = async (to: string, input: Hex) => {
    const client = {
      getChainId: async () => 84532,
      getTransaction: async () => ({ hash, chainId: 84532, from: "0x" + "55".repeat(20), to, input }),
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
    const observed = await withoutCurrentHouseEntries(() =>
      txReceiptReader(client).read(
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
      ),
    );
    return [observed.transaction?.contract, observed.transaction?.action];
  };
  assert.deepEqual(
    await observe(
      manifest.shared.faucet,
      encodeFunctionData({ abi: p2Alpha1Abi.faucet, functionName: "claim" }),
    ),
    ["faucet", "claim"],
  );
  assert.deepEqual(
    await observe(
      manifest.shared.anchor,
      encodeFunctionData({ abi: p2Alpha1Abi.anchor, functionName: "anchor", args: ["0x" + "aa".repeat(32) as Hex] }),
    ),
    ["anchor", "anchor"],
  );
});

// A chain of p2-alpha-1 house contracts: the answers are encoded with the frozen ABIs and decoded
// with whichever ABI the verifier passes, so a missing or wrong ABI fails the read.
function houseChain(manifest: HouseDeployment, overrides: Record<string, unknown> = {}) {
  const { shared, governor } = manifest;
  const abiAt = new Map<string, Abi>(
    [
      [shared.faucet, p2Alpha1Abi.faucet],
      [shared.busd, p2Alpha1Abi.busd],
      [shared.token, p2Alpha1Abi.token],
      [shared.governor, p2Alpha1Abi.governor],
      [shared.priceSource, p2Alpha1Abi.priceSource],
    ].map(([address, abi]) => [(address as string).toLowerCase(), abi as Abi]),
  );
  const answers: Record<string, unknown> = {
    [`${shared.faucet}:busd`]: shared.busd,
    [`${shared.faucet}:token`]: shared.token,
    [`${shared.busd}:minter`]: shared.faucet,
    [`${shared.token}:minter`]: shared.faucet,
    [`${shared.governor}:token`]: shared.token,
    [`${shared.governor}:votingDelay`]: BigInt(governor.votingDelay),
    [`${shared.governor}:votingPeriod`]: BigInt(governor.votingPeriod),
    [`${shared.governor}:proposalThreshold`]: BigInt(governor.proposalThreshold),
    [`${shared.governor}:adoptionDelay`]: BigInt(governor.adoptionDelay),
    [`${shared.priceSource}:tokenPriceMicros`]: BigInt(manifest.tokenPriceMicros),
    ...overrides,
  };
  return {
    getChainId: async () => manifest.chainId,
    getBlock: async () => ({ number: 1_000_000n, hash: "0x" + "11".repeat(32) }),
    getCode: async () => "0x",
    readContract: async ({ address, abi, functionName }: { address: string; abi: Abi; functionName: string }) => {
      const frozen = abiAt.get(address.toLowerCase());
      const answer = answers[`${address}:${functionName}`];
      if (!frozen || answer === undefined) throw new Error("NOT_STUBBED");
      const data = encodeFunctionResult({ abi: frozen, functionName, result: answer } as never);
      return decodeFunctionResult({ abi, functionName, data } as never);
    },
  } as unknown as PublicClient;
}
const houseChecks = async (client: PublicClient, manifest: HouseDeployment) =>
  (await withoutCurrentHouseEntries(() => verifyProtocolDeployment(client, manifest))).checks.filter(
    (c) => ["faucet", "governor", "priceSource"].includes(c.name),
  );

test("without the current house ABIs the verifier's faucet, governor and price source checks pass for p2-alpha-1", async () => {
  const manifest = p2Alpha1();
  assert.deepEqual(await houseChecks(houseChain(manifest), manifest), [
    { name: "faucet", ok: true },
    { name: "governor", ok: true },
    { name: "priceSource", ok: true },
  ]);
});

test("without the current house ABIs the verifier still reports a wrong link of p2-alpha-1", async () => {
  const manifest = p2Alpha1();
  const checks = await houseChecks(
    houseChain(manifest, { [`${manifest.shared.busd}:minter`]: "0x" + "99".repeat(20) }),
    manifest,
  );
  assert.equal(checks.find((c) => c.name === "faucet")?.ok, false);
  assert.match(checks.find((c) => c.name === "faucet")?.detail ?? "", /minter\(\)/);
});

test("the log reader decodes EligibilityChanged on a current-generation deployment and the reducer ignores it", async () => {
  // A hash that is not frozen selects the current ABI, which has the event; the reducer then
  // accepts it with no projection effect.
  const manifest = withHashes(p2Alpha1(), { BlinkJurors: "0x" + "00".repeat(32) });
  const blockHash = "0x" + "22".repeat(32);
  const juror = "0x" + "11".repeat(20);
  const client = {
    getLogs: async () => [
      {
        address: manifest.generation.jurors,
        removed: false,
        blockHash,
        blockNumber: 10n,
        transactionHash: "0x" + "33".repeat(32),
        transactionIndex: 0,
        logIndex: 0,
        topics: encodeEventTopics({
          abi: protocolAbi.jurors,
          eventName: "EligibilityChanged",
          args: { juror },
        } as never),
        data: encodeAbiParameters([{ type: "uint8" }], [3]),
      },
    ],
    getBlock: async () => ({
      number: 10n,
      hash: blockHash,
      parentHash: "0x" + "21".repeat(32),
      timestamp: 1000n,
    }),
  } as unknown as PublicClient;
  const events = await protocolLogReader(client, manifest).logs("", 10n, 11n);
  assert.deepEqual(
    events.map((e) => [e.contract, e.name, e.args]),
    [["JURORS", "EligibilityChanged", { juror, mask: "3" }]],
  );
  assert.equal(foldProtocolEvents(events, presets.baseSepolia, UNIT_6).jurors.size, 0);
});

test("the log reader decodes RewardNotified by generation: p2-alpha-1 without the stream fields, the current ABI with them", async () => {
  const frozenManifest = p2Alpha1();
  const currentManifest = withHashes(frozenManifest, { BlinkJurors: "0x" + "00".repeat(32) });
  const blockHash = "0x" + "22".repeat(32);
  const from = "0x" + "11".repeat(20);
  const readWith = async (manifest: ProtocolDeployment, abi: Abi, data: Hex) => {
    const client = {
      getLogs: async () => [
        {
          address: manifest.generation.jurors,
          removed: false,
          blockHash,
          blockNumber: 10n,
          transactionHash: "0x" + "33".repeat(32),
          transactionIndex: 0,
          logIndex: 0,
          topics: encodeEventTopics({ abi, eventName: "RewardNotified", args: { from } } as never),
          data,
        },
      ],
      getBlock: async () => ({
        number: 10n,
        hash: blockHash,
        parentHash: "0x" + "21".repeat(32),
        timestamp: 1000n,
      }),
    } as unknown as PublicClient;
    return protocolLogReader(client, manifest).logs("", 10n, 11n);
  };
  const u = { type: "uint256" } as const;
  const old = await readWith(
    frozenManifest,
    p2Alpha1Abi.jurors,
    encodeAbiParameters([u, u], [604800n, 0n]),
  );
  assert.deepEqual(old.map((e) => [e.name, e.args]), [
    ["RewardNotified", { from, amount: "604800", rewardPerToken: "0" }],
  ]);
  const current = await readWith(
    currentManifest,
    protocolAbi.jurors,
    encodeAbiParameters(
      [u, u, u, u],
      [604800n, 0n, 10n ** 18n, 605900n],
    ),
  );
  assert.deepEqual(current.map((e) => [e.name, e.args]), [
    [
      "RewardNotified",
      { from, amount: "604800", rewardPerToken: "0", rewardRate: "1000000000000000000", periodFinish: "605900" },
    ],
  ]);
});

test("the log reader decodes CreditGateLifted on a current-generation deployment and the reducer sets that round's threshold to 0", async () => {
  // The round the event names must exist when it folds, so the logs hold the dispute's whole path to it.
  const manifest = withHashes(p2Alpha1(), { BlinkResolution: "0x" + "00".repeat(32) });
  const blockHash = "0x" + "22".repeat(32);
  const addr = (n: number) => "0x" + n.toString(16).padStart(40, "0");
  const word = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  const specHash = word(0xaa) as Hex;
  const templateId = word(0xbb) as Hex;
  const log = (logIndex: number, address: string, topics: readonly unknown[], data: Hex) => ({
    address,
    removed: false,
    blockHash,
    blockNumber: 10n,
    transactionHash: "0x" + "33".repeat(32),
    transactionIndex: 0,
    logIndex,
    topics: topics as Hex[],
    data,
  });
  const resolution = (
    logIndex: number,
    eventName: "Proposed" | "DisputeOpened" | "RoundSettled" | "Appealed" | "CreditGateLifted",
    args: Record<string, unknown>,
    data: Hex,
  ) =>
    log(
      logIndex,
      manifest.generation.resolution,
      encodeEventTopics({ abi: protocolAbi.resolution, eventName, args } as never),
      data,
    );
  const client = {
    getLogs: async () => [
      log(
        0,
        manifest.generation.markets,
        encodeEventTopics({ abi: p2Alpha1Abi.markets, eventName: "MarketCreated", args: { marketId: 1n, creator: addr(1), specHash } } as never),
        encodeAbiParameters(
          [
            { type: "string" },
            { type: "bytes32" },
            { type: "uint8" },
            { type: "bool" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "uint256" },
          ],
          ["ipfs://spec", templateId, 0, true, 1000n, 2000n, 3000n, 4000n, 100n, 1000000n],
        ),
      ),
      resolution(
        1,
        "Proposed",
        { id: 1n, proposer: addr(5) },
        encodeAbiParameters(
          [{ type: "uint8" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }, { type: "string" }],
          [0, 5000000n, 2160n, specHash, "ipfs://evidence"],
        ),
      ),
      resolution(
        2,
        "DisputeOpened",
        { disputeId: 1n, marketId: 1n, challenger: addr(6) },
        encodeAbiParameters(
          [{ type: "uint8" }, { type: "uint256" }, { type: "uint8" }, { type: "bytes32" }, { type: "uint8" }],
          [1, 5000000n, 0, specHash, 1],
        ),
      ),
      resolution(
        3,
        "RoundSettled",
        { disputeId: 1n, round: 0n },
        encodeAbiParameters(
          [{ type: "uint8" }, { type: "uint8" }, { type: "uint256" }],
          [0, 1, 1100n],
        ),
      ),
      resolution(
        4,
        "Appealed",
        { disputeId: 1n, round: 1n, appellant: addr(5) },
        encodeAbiParameters([{ type: "uint8" }, { type: "uint256" }, { type: "uint8" }], [1, 10000000n, 0]),
      ),
      resolution(
        5,
        "CreditGateLifted",
        { disputeId: 1n, round: 1n },
        encodeAbiParameters([{ type: "uint8" }], [1]),
      ),
    ],
    getBlock: async () => ({
      number: 10n,
      hash: blockHash,
      parentHash: "0x" + "21".repeat(32),
      timestamp: 1000n,
    }),
  } as unknown as PublicClient;
  const events = await protocolLogReader(client, manifest).logs("", 10n, 11n);
  assert.deepEqual(events.at(-1)?.args, { disputeId: "1", round: "1", appealRound: "1" });
  assert.equal(events.at(-1)?.name, "CreditGateLifted");
  const rules = { ...presets.alpha, phaseInFinalizedMarkets: 0 };
  assert.equal(foldProtocolEvents(events.slice(0, -1), rules, UNIT_6).rounds.get("1:1")?.creditThreshold, 5);
  assert.equal(foldProtocolEvents(events, rules, UNIT_6).rounds.get("1:1")?.creditThreshold, 0);
});

test("the current ABI adds the credit record read, the eligibility reads and CreditGateLifted; the frozen p2-alpha-1 ABI is unchanged", () => {
  const names = (abi: readonly { type: string; name?: string }[]) =>
    abi.flatMap((item) =>
      (item.type === "function" || item.type === "event") && item.name ? [item.name] : [],
    );
  const added = {
    registry: ["creditRecord"],
    jurors: ["eligibleAt", "eligibleStakeAt", "syncEligibility", "EligibilityChanged"],
    resolution: ["CreditGateLifted"],
  } as const;
  for (const [slot, items] of Object.entries(added)) {
    const key = slot as keyof typeof added;
    for (const name of items) {
      assert.ok(names(protocolAbi[key]).includes(name), `current ${slot} has ${name}`);
      assert.ok(!names(p2Alpha1Abi[key]).includes(name), `frozen ${slot} lacks ${name}`);
    }
  }
});

test("the current ABI has no UNIT() on the resolution and the error InvalidCollateral on the markets; the frozen ABIs keep theirs", () => {
  const names = (abi: readonly { type: string; name?: string }[], type: string) =>
    abi.flatMap((item) => (item.type === type && item.name ? [item.name] : []));
  assert.ok(!names(protocolAbi.resolution, "function").includes("UNIT"));
  assert.ok(names(p2Alpha1Abi.resolution, "function").includes("UNIT"));
  assert.ok(names(protocolAbi.markets, "function").includes("UNIT"));
  assert.ok(names(protocolAbi.markets, "error").includes("InvalidCollateral"));
  assert.ok(!names(p2Alpha1Abi.markets, "error").includes("InvalidCollateral"));
});

test("the p2-alpha-1 params() tuple is a prefix of the current one, so an older decode reads a newer generation's params", () => {
  type Component = { name: string; type: string; components?: Component[] };
  const paramsOf = (abi: readonly unknown[]) => {
    const fn = (abi as { type: string; name?: string; outputs?: { components: Component[] }[] }[]).find(
      (item) => item.type === "function" && item.name === "params",
    );
    assert.ok(fn?.outputs?.[0], "registry.params()");
    return fn.outputs[0] as unknown as { type: "tuple"; components: Component[] };
  };
  const frozen = paramsOf(p2Alpha1Abi.registry);
  const current = paramsOf(protocolAbi.registry);
  // The one rename: creditUnitMicros became creditUnit, in the same position and with the same type.
  const renamed: Record<string, string> = { creditUnitMicros: "creditUnit" };
  const nameInCurrent = (frozenName: string) => renamed[frozenName] ?? frozenName;
  assert.deepEqual(
    current.components.slice(0, frozen.components.length).map((c) => [c.name, c.type]),
    frozen.components.map((c) => [nameInCurrent(c.name), c.type]),
    "new Params fields go after the last field of the frozen generation",
  );
  assert.deepEqual(
    frozen.components.map((c) => c.name).filter((name) => name in renamed),
    ["creditUnitMicros"],
  );
  assert.deepEqual(
    current.components.slice(frozen.components.length).map((c) => c.name),
    ["maxMarketDuration", "keeperReward", "minTakerFee", "makerFeeShareBps"],
  );
  // The bytes of a current params() decode with the frozen tuple to the same values of the shared fields.
  const value = Object.fromEntries(
    current.components.map((c) => [c.name, (presets.alpha as Record<string, unknown>)[c.name]]),
  );
  const chain = (c: Component, v: unknown): unknown =>
    c.type.endsWith("]")
      ? (v as unknown[]).map((e) => chain({ ...c, type: c.type.replace(/\[\d*\]$/, "") }, e))
      : /^uint(\d+)$/.test(c.type) && Number(/^uint(\d+)$/.exec(c.type)![1]) > 32
        ? BigInt(v as string | number)
        : v;
  const tuple = Object.fromEntries(current.components.map((c) => [c.name, chain(c, value[c.name])]));
  const encoded = encodeAbiParameters([current as never], [tuple] as never);
  const [decoded] = decodeAbiParameters([frozen as never], encoded) as [Record<string, unknown>];
  for (const c of frozen.components)
    assert.deepEqual(decoded[c.name], tuple[nameInCurrent(c.name)], `${c.name} decodes the same`);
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

