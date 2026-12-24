import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  getContractAddress,
  isAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  size,
  toBytes,
  zeroAddress,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  assertParamsUnit,
  DeploymentId,
  governorDefaults,
  hasHouseContracts,
  MixedDeployment,
  type ProtocolDeployment,
  ProtocolParams,
  TEST_TOKEN_PRICE_MICROS,
} from "@blink/schemas";
import { protocolAbi } from "./protocol-abi.js";
import { protocolAbiFor } from "./protocol-abi-generations.js";

// Local tooling only: the CLI never broadcasts outside Anvil (31337) and Base Sepolia (84532),
// and every contract constructor refuses any chain id but 84532.
export const DEPLOY_CHAIN_IDS = [31337, 84532] as const;
export const DEPLOY_ESTIMATE_RETRY = { attempts: 30, delayMs: 1000 } as const;
const MAX_GENERATION_DEPTH = 64;
const GAS_MARGIN_NUMERATOR = 12n;
const GAS_MARGIN_DENOMINATOR = 10n;
// A faucet claim may append a token supply checkpoint when the block lands in a later second than the estimate,
// which the percentage margin does not cover (the agents' `send` adds the same for the same reason).
const CALL_GAS_EXTRA = 100_000n;
// Four shared contracts, then the claim, the approval and the vault.
const SHARED_STEPS = 7;

// Contract names double as artifact names (contracts/artifacts/<name>.json) and manifest keys.
export const SHARED_SLOT_CONTRACTS = {
  faucet: "BlinkFaucet",
  busd: "BlinkTestUSD",
  token: "BlinkToken",
  priceSource: "FixedPriceSource",
  governor: "BlinkGovernor",
  anchor: "BlinkAnchor",
} as const;
// The vault is a contract of the shared set too: later generations reuse it, and its record is kept with theirs.
export const VAULT_CONTRACT = "MockYieldVault";
// The local and testnet vault: 4% a year over the shared bUSD, seeded with 1 bUSD and a reserve of 100 bUSD to pay
// interest from. The deployer funds both with one claim of the faucet.
export const VAULT_PARAMS = {
  rateWad: "40000000000000000",
  seedAssets: 1_000_000n,
  reserveAssets: 100_000_000n,
} as const;
export const VAULT_DECIMALS = 18;
// The collateral of a planned generation is the vault's shares, new or reused: the unit its params count in.
const COLLATERAL_UNIT = 10n ** BigInt(VAULT_DECIMALS);
/** The vault's shares have this many decimals more than its asset (MockYieldVault._decimalsOffset). */
export const VAULT_DECIMALS_OFFSET = 12;
export const GENERATION_SLOT_CONTRACTS = {
  registry: "BlinkRegistry",
  jurors: "BlinkJurors",
  markets: "BlinkMarkets",
  resolution: "BlinkResolution",
} as const;
export type ProtocolArtifactName =
  | (typeof SHARED_SLOT_CONTRACTS)[keyof typeof SHARED_SLOT_CONTRACTS]
  | typeof VAULT_CONTRACT
  | (typeof GENERATION_SLOT_CONTRACTS)[keyof typeof GENERATION_SLOT_CONTRACTS];

// This deployer writes the temporary mixed shape: the house contracts and a vault (stage 2, Task 5 replaces it).
export type SharedAddresses = MixedDeployment["shared"];
export type VaultCollateral = MixedDeployment["collateral"];
export interface GenerationPlanAddresses {
  registry: Address;
  jurors: Address;
  markets: Address;
  resolution: Address;
}
/** A contract creation: `address` is the CREATE address it will produce. */
export interface PlannedCreation {
  kind: "create";
  name: ProtocolArtifactName;
  phase: "shared" | "generation";
  nonce: number;
  address: Address;
  constructorArgsHash: Hex;
}
export type PlannedCallName = "BlinkFaucet.claim" | "BlinkTestUSD.approve";
/** A call of a deployed contract, sent from the deployer: `address` is the contract it is sent to. */
export interface PlannedCall {
  kind: "call";
  name: PlannedCallName;
  phase: "shared";
  nonce: number;
  address: Address;
  /** keccak256 of the call data. */
  dataHash: Hex;
}
export type PlannedTransaction = PlannedCreation | PlannedCall;
export interface DeploymentPlan {
  chainId: 84532;
  deployer: Address;
  nonce: number;
  treasury: Address;
  params: ProtocolParams;
  previousRegistry: Address | null;
  sharedReused: boolean;
  shared: SharedAddresses;
  collateral: VaultCollateral;
  generation: GenerationPlanAddresses;
  transactions: PlannedTransaction[];
}

// ---- artifacts ----

export interface ProtocolArtifact {
  abi: Abi;
  abiHash: Hex;
  bytecode: Hex;
  creationBytecodeHash: Hex;
  deployedBytecodeTemplate: Hex;
  /** "DeclaringContract.variable" -> the runtime offsets of every occurrence of that immutable. */
  immutableReferences: Record<string, { start: number; length: number }[]>;
  compiler: string;
}
export type ProtocolArtifacts = Record<ProtocolArtifactName, ProtocolArtifact>;

const DEFAULT_ARTIFACTS_DIR = new URL(
  "../../../contracts/artifacts/",
  import.meta.url,
);
const ARTIFACT_NAMES: readonly ProtocolArtifactName[] = [
  ...Object.values(SHARED_SLOT_CONTRACTS),
  VAULT_CONTRACT,
  ...Object.values(GENERATION_SLOT_CONTRACTS),
];

// Artifacts come from scripts/check-contracts.mjs; refuse any whose recorded hashes disagree.
export async function loadProtocolArtifacts(
  dir: URL | string = DEFAULT_ARTIFACTS_DIR,
): Promise<ProtocolArtifacts> {
  const entries = await Promise.all(
    ARTIFACT_NAMES.map(async (name) => {
      const file =
        typeof dir === "string"
          ? join(dir, name + ".json")
          : new URL(name + ".json", dir);
      let artifact: ProtocolArtifact;
      try {
        artifact = JSON.parse(await readFile(file, "utf8")) as ProtocolArtifact;
      } catch {
        throw new Error(
          "ARTIFACT_MISSING: " + name + " (run pnpm check:contracts)",
        );
      }
      if (
        keccak256(toBytes(JSON.stringify(artifact.abi))) !== artifact.abiHash ||
        keccak256(artifact.bytecode) !== artifact.creationBytecodeHash ||
        typeof artifact.immutableReferences !== "object" ||
        artifact.immutableReferences === null ||
        !artifact.compiler.startsWith("0.8.30")
      )
        throw new Error(
          "ARTIFACT_MISMATCH: " + name + " (run pnpm check:contracts)",
        );
      return [name, artifact] as const;
    }),
  );
  return Object.fromEntries(entries) as ProtocolArtifacts;
}

// ---- Params and address tuples <-> chain values ----

type AbiParam = AbiParameter & { components?: readonly AbiParam[] };
const registryOutputOf = (registryAbi: Abi, name: string): AbiParam => {
  const item = registryAbi.find(
    (i): i is AbiFunction => i.type === "function" && i.name === name,
  );
  if (!item?.outputs[0])
    throw new Error("PROTOCOL_ABI_MISSING: registry." + name);
  return item.outputs[0] as AbiParam;
};
const registryAbi = protocolAbi.registry as Abi;
const outputOf = (name: string): AbiParam =>
  registryOutputOf(registryAbi, name);
export const paramsTuple = outputOf("params");
/** The params() tuple of a given registry ABI, e.g. a frozen generation's. */
export const paramsTupleOf = (registryAbi: Abi): AbiParam =>
  registryOutputOf(registryAbi, "params");
const addressesTuple = outputOf("addresses");

const arrayElement = (type: string) => type.replace(/\[\d*\]$/, "");
const intBits = (type: string) => /^u?int(\d+)$/.exec(type)?.[1];

// Manifest JSON (decimal strings for uint256, numbers up to uint64) to viem values.
export function toChain(param: AbiParam, value: unknown): unknown {
  if (param.type === "tuple") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      (param.components ?? []).map((c) => {
        // A field the current ABI has and the manifest lacks (a field a later generation added, optional in the
        // schema) must not reach BigInt(undefined).
        if (record[c.name!] === undefined)
          throw new Error("MISSING_PARAM: " + c.name);
        return [c.name, toChain(c, record[c.name!])];
      }),
    );
  }
  if (/\[\d*\]$/.test(param.type))
    return (value as unknown[]).map((v) =>
      toChain({ ...param, type: arrayElement(param.type) } as AbiParam, v),
    );
  const bits = intBits(param.type);
  return bits !== undefined && Number(bits) > 32
    ? BigInt(value as string | number)
    : value;
}

// viem values back to the manifest's JSON shape, field order following the ABI.
export function fromChain(param: AbiParam, value: unknown): unknown {
  if (param.type === "tuple") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      (param.components ?? []).map((c) => [
        c.name,
        fromChain(c, record?.[c.name!]),
      ]),
    );
  }
  if (/\[\d*\]$/.test(param.type))
    return (value as unknown[]).map((v) =>
      fromChain({ ...param, type: arrayElement(param.type) } as AbiParam, v),
    );
  const bits = intBits(param.type);
  if (bits === undefined || typeof value !== "bigint") return value;
  return Number(bits) >= 256 ? value.toString() : Number(value);
}

// ---- plan ----

const checkAddress = (label: string, value: string): Address => {
  if (!isAddress(value, { strict: false }))
    throw new Error("INVALID_ADDRESS: " + label);
  return getAddress(value);
};

// The deployer's CREATE addresses for the four generation contracts starting at `nonce`.
export function predictGeneration(
  deployer: Address,
  nonce: number,
): GenerationPlanAddresses {
  const at = (offset: number) =>
    getContractAddress({ from: deployer, nonce: BigInt(nonce + offset) });
  return { registry: at(0), jurors: at(1), markets: at(2), resolution: at(3) };
}

const generationAddresses = (
  generation: GenerationPlanAddresses,
  plan: Pick<
    DeploymentPlan,
    "shared" | "collateral" | "treasury" | "previousRegistry"
  >,
) => ({
  ...generation,
  // The generation counts in the vault's shares; the bUSD is the vault's asset.
  collateral: plan.collateral.vault as Address,
  treasury: plan.treasury,
  previousRegistry: plan.previousRegistry ?? zeroAddress,
});

// `addresses()` of this release's registry: seven static words.
const ADDRESSES_BYTES = 7 * 32;

const VAULT_READS = parseAbi([
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function rateWad() view returns (uint256)",
]);
const VAULT_ARGS = parseAbiParameters(
  "address asset, uint256 rateWad, uint256 seedAssets, uint256 reserveAssets",
);
const GOVERNOR_ARGS = parseAbiParameters(
  "address token, uint48 votingDelay, uint32 votingPeriod, uint256 proposalThreshold, uint256 quorumFraction, uint64 adoptionDelay",
);

function constructorArgs(
  name: ProtocolArtifactName,
  plan: Pick<
    DeploymentPlan,
    "shared" | "collateral" | "treasury" | "previousRegistry" | "params"
  >,
  generation: GenerationPlanAddresses,
): readonly unknown[] {
  switch (name) {
    case "BlinkFaucet":
    case "BlinkAnchor":
      return [];
    case "FixedPriceSource":
      return [BigInt(TEST_TOKEN_PRICE_MICROS)];
    case "MockYieldVault":
      return [
        plan.shared.busd,
        BigInt(plan.collateral.rateWad),
        VAULT_PARAMS.seedAssets,
        VAULT_PARAMS.reserveAssets,
      ];
    case "BlinkGovernor":
      return [
        plan.shared.token,
        governorDefaults.votingDelay,
        governorDefaults.votingPeriod,
        BigInt(governorDefaults.proposalThreshold),
        BigInt(governorDefaults.quorumFraction),
        BigInt(governorDefaults.adoptionDelay),
      ];
    case "BlinkRegistry":
      return [
        toChain(paramsTuple, plan.params),
        generationAddresses(generation, plan),
      ];
    case "BlinkJurors":
    case "BlinkMarkets":
    case "BlinkResolution":
      return [generationAddresses(generation, plan)];
    default:
      throw new Error("NOT_DEPLOYED_BY_TRANSACTION: " + name);
  }
}

const argTypes = (name: ProtocolArtifactName): readonly AbiParameter[] => {
  switch (name) {
    case "BlinkFaucet":
    case "BlinkAnchor":
      return [];
    case "FixedPriceSource":
      return [{ type: "uint256" }];
    case "MockYieldVault":
      return VAULT_ARGS;
    case "BlinkGovernor":
      return GOVERNOR_ARGS;
    case "BlinkRegistry":
      return [paramsTuple, addressesTuple];
    default:
      return [addressesTuple];
  }
};

const argsHash = (name: ProtocolArtifactName, args: readonly unknown[]): Hex =>
  keccak256(
    encodeAbiParameters(argTypes(name) as AbiParameter[], args as never),
  );

// The calls of the deployer between the shared contracts and the generation: one faucet claim pays the vault's
// seed and reserve, which the vault takes from the deployer by an approval.
const claimData = () =>
  encodeFunctionData({ abi: protocolAbi.faucet, functionName: "claim" });
const approveData = (vault: string) =>
  encodeFunctionData({
    abi: erc20Abi,
    functionName: "approve",
    args: [
      vault as Address,
      VAULT_PARAMS.seedAssets + VAULT_PARAMS.reserveAssets,
    ],
  });

/**
 * Pure: lists every transaction with the CREATE address it will produce (or the contract it calls) and the hash
 * of its ABI-encoded constructor arguments (or call data). Without `shared` the plan also sets up the shared
 * set ahead of the generation: the faucet, price source, governor and anchor; then three steps for the vault, a
 * faucet claim, an approval of the vault's predicted address and the vault itself. BlinkFaucet creates bUSD and
 * the platform token itself, so those two sit at the faucet's CREATE nonces 1 and 2. With `shared` the plan reuses
 * them and the vault in `collateral`; shared contracts without a vault are refused, because a price source of
 * the older, 6-decimal generation would make every bound 10^12 times too small.
 */
export function planProtocolDeployment(input: {
  deployer: Address;
  nonce: number;
  params: ProtocolParams;
  treasury: Address;
  previousRegistry?: Address;
  shared?: SharedAddresses;
  collateral?: VaultCollateral;
}): DeploymentPlan {
  const deployer = checkAddress("deployer", input.deployer);
  const treasury = checkAddress("treasury", input.treasury);
  if (treasury === zeroAddress) throw new Error("INVALID_ADDRESS: treasury");
  if (!Number.isSafeInteger(input.nonce) || input.nonce < 0)
    throw new Error("INVALID_NONCE");
  const params = ProtocolParams.parse(input.params);
  if (params.maxMarketDuration === undefined)
    throw new Error("INVALID_PARAMS: maxMarketDuration");
  assertParamsUnit(params, COLLATERAL_UNIT);
  if (input.previousRegistry && !input.shared)
    throw new Error("PREVIOUS_REGISTRY_REQUIRES_SHARED");
  if (input.collateral && !input.shared)
    throw new Error("COLLATERAL_REQUIRES_SHARED");
  if (input.shared && !input.collateral)
    throw new Error(
      "SHARED_WITHOUT_VAULT: the shared contracts have no collateral vault, so they count in 6 decimals and their price source would be 10^12 times too small",
    );
  const previousRegistry = input.previousRegistry
    ? checkAddress("previousRegistry", input.previousRegistry)
    : null;

  const at = (offset: number) =>
    getContractAddress({ from: deployer, nonce: BigInt(input.nonce + offset) });
  let shared: SharedAddresses;
  let collateral: VaultCollateral;
  if (input.shared) {
    shared = MixedDeployment.shape.shared.parse(input.shared);
    shared = Object.fromEntries(
      Object.entries(shared).map(([k, v]) => [k, getAddress(v)]),
    ) as SharedAddresses;
    const given = MixedDeployment.shape.collateral.parse(input.collateral);
    collateral = {
      ...given,
      vault: getAddress(given.vault),
      asset: getAddress(given.asset),
    };
  } else {
    const faucet = at(0);
    shared = {
      faucet,
      busd: getContractAddress({ from: faucet, nonce: 1n }),
      token: getContractAddress({ from: faucet, nonce: 2n }),
      priceSource: at(1),
      governor: at(2),
      anchor: at(3),
    };
    collateral = {
      vault: at(6),
      asset: shared.busd,
      decimals: VAULT_DECIMALS,
      rateWad: VAULT_PARAMS.rateWad,
    };
  }
  const sharedReused = input.shared !== undefined;
  const generationNonce = input.nonce + (sharedReused ? 0 : SHARED_STEPS);
  const generation = predictGeneration(deployer, generationNonce);

  const base = { shared, collateral, treasury, previousRegistry, params };
  const create = (
    name: ProtocolArtifactName,
    phase: PlannedCreation["phase"],
    nonce: number,
    address: Address,
  ): PlannedCreation => ({
    kind: "create",
    name,
    phase,
    nonce,
    address,
    constructorArgsHash: argsHash(
      name,
      constructorArgs(name, base, generation),
    ),
  });
  const call = (
    name: PlannedCallName,
    nonce: number,
    address: Address,
    data: Hex,
  ): PlannedCall => ({
    kind: "call",
    name,
    phase: "shared",
    nonce,
    address,
    dataHash: keccak256(data),
  });
  const transactions: PlannedTransaction[] = [
    ...(sharedReused
      ? []
      : [
          create("BlinkFaucet", "shared", input.nonce, shared.faucet as Address),
          create(
            "FixedPriceSource",
            "shared",
            input.nonce + 1,
            shared.priceSource as Address,
          ),
          create(
            "BlinkGovernor",
            "shared",
            input.nonce + 2,
            shared.governor as Address,
          ),
          create(
            "BlinkAnchor",
            "shared",
            input.nonce + 3,
            shared.anchor as Address,
          ),
          call(
            "BlinkFaucet.claim",
            input.nonce + 4,
            shared.faucet as Address,
            claimData(),
          ),
          call(
            "BlinkTestUSD.approve",
            input.nonce + 5,
            shared.busd as Address,
            approveData(collateral.vault),
          ),
          create(
            VAULT_CONTRACT,
            "shared",
            input.nonce + 6,
            collateral.vault as Address,
          ),
        ]),
    create("BlinkRegistry", "generation", generationNonce, generation.registry),
    create("BlinkJurors", "generation", generationNonce + 1, generation.jurors),
    create("BlinkMarkets", "generation", generationNonce + 2, generation.markets),
    create(
      "BlinkResolution",
      "generation",
      generationNonce + 3,
      generation.resolution,
    ),
  ];
  return {
    chainId: 84532,
    deployer,
    nonce: input.nonce,
    treasury,
    params,
    previousRegistry,
    sharedReused,
    shared,
    collateral,
    generation,
    transactions,
  };
}

// ---- chain guards ----

export async function assertProtocolDeployChain(client: PublicClient) {
  const chainId = await client.getChainId();
  if (chainId === 8453) throw new Error("MAINNET_REFUSED");
  if (!(DEPLOY_CHAIN_IDS as readonly number[]).includes(chainId))
    throw new Error(
      "WRONG_CHAIN: expected 31337 or 84532, observed " + chainId,
    );
}

/**
 * Refuses one account as both deployer and treasury: a single key would hold the gas funds and
 * the treasury share, and the treasury is immutable once deployed. Applies on every chain;
 * `allowSharedTreasury` is the only override.
 */
export function assertDeployerTreasurySeparation({
  deployer,
  treasury,
  allowSharedTreasury,
}: {
  deployer: string;
  treasury: string;
  allowSharedTreasury?: boolean;
}): void {
  if (deployer.toLowerCase() === treasury.toLowerCase() && !allowSharedTreasury)
    throw new Error("SHARED_DEPLOYER_TREASURY");
}

/**
 * Depth of a generation in its registry chain: 1 without a predecessor, 2 with one, and so on.
 * Reads `addresses().previousRegistry`, so a chain that does not end is refused.
 */
export async function generationIndexOf(
  client: PublicClient,
  previousRegistry: Address | null,
  blockNumber?: bigint,
): Promise<number> {
  let depth = 1;
  let cursor = previousRegistry;
  while (cursor) {
    if (++depth > MAX_GENERATION_DEPTH)
      throw new Error("GENERATION_CHAIN_TOO_LONG");
    const a = (await client.readContract({
      address: cursor,
      abi: registryAbi,
      functionName: "addresses",
      ...(blockNumber === undefined ? {} : { blockNumber }),
    })) as { previousRegistry: Address };
    cursor =
      a.previousRegistry === zeroAddress
        ? null
        : getAddress(a.previousRegistry);
  }
  return depth;
}

// The release commit for a manifest: HEAD of a clean tree, unless the caller opts out.
export function readReleaseCommit(cwd: string, allowDirty: boolean): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  if (!allowDirty && git("status", "--porcelain") !== "")
    throw new Error("DIRTY_TREE");
  return commit;
}

// ---- deploy ----

/** A failed deployment names what is already on chain; nothing there can be undone. */
export class ProtocolDeployError extends Error {
  constructor(
    message: string,
    readonly deployed: Readonly<Record<string, Address>>,
    options?: { cause: unknown },
  ) {
    const onChain = Object.entries(deployed)
      .map(([name, address]) => name + " " + address)
      .join(", ");
    super(
      message + (onChain ? " (already deployed: " + onChain + ")" : ""),
      options,
    );
    this.name = "ProtocolDeployError";
  }
}

export interface DeployMeta {
  deploymentId: string;
  releaseCommit: string;
  artifactsDir?: URL | string;
  /** Required when the plan reuses shared contracts: supplies their records and settings. */
  sharedFrom?: ProtocolDeployment;
}

const reason = (error: unknown) =>
  error instanceof Error
    ? ((error as { shortMessage?: string }).shortMessage ?? error.message)
    : "unknown error";

export async function deployProtocol(
  wallet: WalletClient,
  publicClient: PublicClient,
  plan: DeploymentPlan,
  meta: DeployMeta,
): Promise<MixedDeployment> {
  const deployed: Record<string, Address> = {};
  try {
    return await run(wallet, publicClient, plan, meta, deployed);
  } catch (error) {
    if (error instanceof ProtocolDeployError) throw error;
    throw new ProtocolDeployError(reason(error), deployed, { cause: error });
  }
}

async function run(
  wallet: WalletClient,
  client: PublicClient,
  plan: DeploymentPlan,
  meta: DeployMeta,
  deployed: Record<string, Address>,
): Promise<MixedDeployment> {
  await assertProtocolDeployChain(client);
  const account = wallet.account;
  if (!account) throw new Error("DEPLOYER_ACCOUNT_REQUIRED");
  if (account.address.toLowerCase() !== plan.deployer.toLowerCase())
    throw new Error("DEPLOYER_MISMATCH");
  if (!DeploymentId.safeParse(meta.deploymentId).success)
    throw new Error("INVALID_DEPLOYMENT_ID");
  if (!/^[0-9a-f]{40}$/.test(meta.releaseCommit))
    throw new Error("INVALID_RELEASE_COMMIT");
  const sharedFrom = meta.sharedFrom;
  // Its records, governor settings and token price go into the new manifest, which has the house contracts.
  if (sharedFrom && !hasHouseContracts(sharedFrom))
    throw new Error("SHARED_WITHOUT_HOUSE_CONTRACTS: this deployer cannot reuse a vault manifest");
  if (plan.sharedReused) {
    if (!sharedFrom) throw new Error("SHARED_MANIFEST_REQUIRED");
    if (
      (Object.keys(SHARED_SLOT_CONTRACTS) as (keyof SharedAddresses)[]).some(
        (slot) =>
          sharedFrom.shared[slot]?.toLowerCase() !==
          plan.shared[slot].toLowerCase(),
      )
    )
      throw new Error("SHARED_MISMATCH: plan and sharedFrom disagree");
    const vault = sharedFrom.collateral;
    if (
      !vault ||
      vault.vault.toLowerCase() !== plan.collateral.vault.toLowerCase() ||
      vault.asset.toLowerCase() !== plan.collateral.asset.toLowerCase() ||
      vault.rateWad !== plan.collateral.rateWad
    )
      throw new Error("SHARED_MISMATCH: plan and sharedFrom disagree on the vault");
  }
  const artifacts = await loadProtocolArtifacts(meta.artifactsDir);
  const pendingNonce = () =>
    client.getTransactionCount({
      address: account.address,
      blockTag: "pending",
    });
  const requireNonce = async (expected: number) => {
    const observed = await pendingNonce();
    if (observed !== expected)
      throw new Error(
        "NONCE_DRIFT: expected nonce " + expected + ", observed " + observed,
      );
    return observed;
  };
  await requireNonce(plan.nonce);

  // Everything that would fail only after gas is spent: the shared contracts and the previous
  // generation must already be what the plan assumes.
  if (plan.sharedReused) {
    for (const address of [
      ...Object.values(plan.shared),
      plan.collateral.vault,
    ])
      if (!(await client.getCode({ address: address as Address })))
        throw new Error("SHARED_NOT_DEPLOYED: " + address);
    // A vault with code is not yet the vault the plan names: it must hold the shared bUSD, which the plan must
    // name as its asset, count its shares in 18 decimals and pay the planned rate, or every generation on it
    // would be built over, or recorded with, a different collateral.
    const readVault = (functionName: "asset" | "decimals" | "rateWad") =>
      client
        .readContract({
          address: plan.collateral.vault as Address,
          abi: VAULT_READS,
          functionName,
        })
        .catch(() => undefined);
    const vaultAsset = await readVault("asset");
    if (
      typeof vaultAsset !== "string" ||
      vaultAsset.toLowerCase() !== plan.shared.busd.toLowerCase()
    )
      throw new Error(
        "VAULT_ASSET_MISMATCH: the vault " +
          plan.collateral.vault +
          " holds " +
          vaultAsset +
          ", not the shared bUSD " +
          plan.shared.busd,
      );
    if (vaultAsset.toLowerCase() !== plan.collateral.asset.toLowerCase())
      throw new Error(
        "VAULT_ASSET_MISMATCH: the vault " +
          plan.collateral.vault +
          " holds " +
          vaultAsset +
          ", not the planned asset " +
          plan.collateral.asset,
      );
    const vaultDecimals = await readVault("decimals");
    if (vaultDecimals !== VAULT_DECIMALS)
      throw new Error(
        "VAULT_DECIMALS_MISMATCH: the vault " +
          plan.collateral.vault +
          " counts in " +
          vaultDecimals +
          " decimals, not " +
          VAULT_DECIMALS,
      );
    const vaultRate = await readVault("rateWad");
    if (vaultRate !== BigInt(plan.collateral.rateWad))
      throw new Error(
        "VAULT_RATE_MISMATCH: the vault " +
          plan.collateral.vault +
          " pays the rate " +
          vaultRate +
          ", not " +
          plan.collateral.rateWad,
      );
    // The price source is immutable. No generation contract reads it, but the manifest records its price as one
    // whole unit of the vault's shares and verification compares the two. It was deployed with an earlier
    // release, so it is read with the ABI its manifest names.
    const price = await client.readContract({
      address: plan.shared.priceSource as Address,
      abi: protocolAbiFor(sharedFrom!).priceSource,
      functionName: "tokenPriceMicros",
    });
    if (price !== 10n ** BigInt(plan.collateral.decimals))
      throw new Error(
        "PRICE_SOURCE_UNIT_MISMATCH: the price source holds " +
          price +
          ", the collateral's unit is 10^" +
          plan.collateral.decimals,
      );
  }
  // A previous generation must count in the same vault. It is read with this release's ABI, so its answer is
  // measured first (which also keeps p2-alpha-1 from being imported, O-37): the nine words of an earlier shape (p2-alpha-1) would decode
  // without an error, with its platform token read as the treasury and its price source as the registry before it.
  if (plan.previousRegistry) {
    const { data } = await client.call({
      to: plan.previousRegistry,
      data: encodeFunctionData({ abi: registryAbi, functionName: "addresses" }),
    });
    const bytes = data ? size(data) : 0;
    if (bytes !== ADDRESSES_BYTES)
      throw new Error(
        "PREVIOUS_REGISTRY_SHAPE_MISMATCH: addresses() of " +
          plan.previousRegistry +
          " answers " +
          bytes +
          " bytes, not " +
          ADDRESSES_BYTES,
      );
    const previous = decodeFunctionResult({
      abi: registryAbi,
      functionName: "addresses",
      data: data!,
    }) as { collateral: Address };
    if (previous.collateral.toLowerCase() !== plan.collateral.vault.toLowerCase())
      throw new Error("PREVIOUS_REGISTRY_SHARED_MISMATCH: collateral");
  }
  const generationIndex = await generationIndexOf(
    client,
    plan.previousRegistry,
  );

  const records: ProtocolDeployment["contracts"] = {};
  // Explicit gas and nonce: the wallet makes no reads against a node that lags the last receipt.
  const estimate = async (
    name: string,
    request: { to?: Address; data: Hex },
  ) => {
    let lastError: unknown;
    for (let attempt = 0; attempt < DEPLOY_ESTIMATE_RETRY.attempts; attempt++) {
      try {
        return await client.estimateGas({
          account: account.address,
          ...request,
        });
      } catch (error) {
        lastError = error;
        await delay(DEPLOY_ESTIMATE_RETRY.delayMs);
      }
    }
    throw new Error(
      "DEPLOY_GAS_ESTIMATE_FAILED: " + name + ": " + reason(lastError),
    );
  };
  const send = async (
    name: ProtocolArtifactName,
    args: readonly unknown[],
    nonce: number,
    expected: Address,
  ) => {
    const { abi, bytecode } = artifacts[name];
    const data = encodeDeployData({ abi, bytecode, args });
    const gas = await estimate(name, { data });
    // Never retried: a repeated send could mask a transaction that was already accepted.
    const hash = await wallet.deployContract({
      abi,
      bytecode,
      args,
      account,
      chain: wallet.chain,
      nonce,
      gas: (gas * GAS_MARGIN_NUMERATOR) / GAS_MARGIN_DENOMINATOR,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success" || !receipt.contractAddress)
      throw new Error("DEPLOY_TX_REVERTED: " + name + " " + hash);
    if (getAddress(receipt.contractAddress) !== expected)
      throw new Error("DEPLOYED_ADDRESS_MISMATCH: " + name);
    deployed[name] = expected;
    return { hash, blockNumber: receipt.blockNumber };
  };
  // A call of a contract that is already deployed; waited for like a creation, and never retried.
  const sendCall = async (
    name: PlannedCallName,
    to: Address,
    data: Hex,
    nonce: number,
  ) => {
    const gas = await estimate(name, { to, data });
    const hash = await wallet.sendTransaction({
      account,
      chain: wallet.chain,
      to,
      data,
      nonce,
      gas: (gas * GAS_MARGIN_NUMERATOR) / GAS_MARGIN_DENOMINATOR + CALL_GAS_EXTRA,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success")
      throw new Error("DEPLOY_TX_REVERTED: " + name + " " + hash);
  };
  const record = async (
    name: ProtocolArtifactName,
    address: Address,
    tx: { hash: Hex; blockNumber: bigint },
  ) => {
    const code = await client.getCode({ address, blockNumber: tx.blockNumber });
    if (!code) throw new Error("DEPLOYED_CODE_MISSING: " + name);
    records[name] = {
      address,
      abiHash: artifacts[name].abiHash,
      runtimeHash: keccak256(code),
      deployTx: tx.hash,
      block: Number(tx.blockNumber),
    };
  };

  const base = {
    shared: plan.shared,
    collateral: plan.collateral,
    treasury: plan.treasury,
    previousRegistry: plan.previousRegistry,
    params: plan.params,
  };
  for (const tx of plan.transactions.filter((t) => t.phase === "shared")) {
    if (tx.kind === "call") {
      await sendCall(
        tx.name,
        tx.address,
        tx.name === "BlinkFaucet.claim"
          ? claimData()
          : approveData(plan.collateral.vault),
        tx.nonce,
      );
      continue;
    }
    const sent = await send(
      tx.name,
      constructorArgs(tx.name, base, plan.generation),
      tx.nonce,
      tx.address,
    );
    await record(tx.name, tx.address, sent);
    if (tx.name !== "BlinkFaucet") continue;
    // The faucet created bUSD and the platform token: check where, then record them with its tx.
    const read = (functionName: "busd" | "token") =>
      client.readContract({
        address: tx.address,
        abi: protocolAbi.faucet,
        functionName,
        blockNumber: sent.blockNumber,
      });
    for (const [name, slot] of [
      ["BlinkTestUSD", "busd"],
      ["BlinkToken", "token"],
    ] as const) {
      const address = getAddress(await read(slot));
      if (address !== plan.shared[slot])
        throw new Error("FAUCET_CREATED_UNEXPECTED_" + slot.toUpperCase());
      deployed[name] = address;
      await record(name, address, sent);
    }
  }

  // The generation's addresses embed the nonce each contract is sent from, so any transaction
  // that moved the deployer's nonce since the plan makes the pre-computed addresses wrong.
  const sharedCount = plan.transactions.filter(
    (t) => t.phase === "shared",
  ).length;
  const generationNonce = await requireNonce(plan.nonce + sharedCount);
  const generation = predictGeneration(account.address, generationNonce);
  const generationTxs = [
    ["BlinkRegistry", generation.registry],
    ["BlinkJurors", generation.jurors],
    ["BlinkMarkets", generation.markets],
    ["BlinkResolution", generation.resolution],
  ] as const;
  for (const [offset, [name, address]] of generationTxs.entries()) {
    const sent = await send(
      name,
      constructorArgs(name, base, generation),
      generationNonce + offset,
      address,
    );
    await record(name, address, sent);
  }

  const contracts = {
    ...Object.fromEntries(
      Object.entries(sharedFrom?.contracts ?? {}).filter(([name]) =>
        (
          [
            ...Object.values(SHARED_SLOT_CONTRACTS),
            VAULT_CONTRACT,
          ] as readonly string[]
        ).includes(name),
      ),
    ),
    ...records,
  };
  return MixedDeployment.parse({
    schema: "blink.deployment/2",
    deploymentId: meta.deploymentId,
    chainId: 84532,
    deployer: plan.deployer,
    treasury: plan.treasury,
    shared: plan.shared,
    generation: {
      index: generationIndex,
      ...generation,
      previousRegistry: plan.previousRegistry,
    },
    params: plan.params,
    governor: sharedFrom?.governor ?? governorDefaults,
    collateral: plan.collateral,
    tokenPriceMicros: sharedFrom?.tokenPriceMicros ?? TEST_TOKEN_PRICE_MICROS,
    contracts,
    startBlock: Math.min(...Object.values(contracts).map((c) => c.block)),
    releaseCommit: meta.releaseCommit,
  });
}
