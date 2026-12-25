import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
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
  hasHouseContracts,
  presets,
  type ProtocolDeployment,
  ProtocolParams,
  VaultDeployment,
} from "@blink/schemas";
import { protocolAbi } from "./protocol-abi.js";

// Local tooling only: the CLI never broadcasts outside Anvil (31337) and Base Sepolia (84532),
// and every contract constructor refuses any chain id but 84532.
export const DEPLOY_CHAIN_IDS = [31337, 84532] as const;
export const DEPLOY_ESTIMATE_RETRY = { attempts: 30, delayMs: 1000 } as const;
const MAX_GENERATION_DEPTH = 64;
const GAS_MARGIN_NUMERATOR = 12n;
const GAS_MARGIN_DENOMINATOR = 10n;
// The anchor, the approval and the vault.
const SHARED_STEPS = 3;

// Contract names double as artifact names (contracts/artifacts/<name>.json) and manifest keys.
export const ANCHOR_CONTRACT = "BlinkAnchor";
// The vault is a contract of the shared set too: later generations reuse it, and its record is kept with the anchor's.
export const VAULT_CONTRACT = "MockYieldVault";
// The vault: 4% a year over the asset, seeded with 1 and a reserve of 100 to pay interest from. The deployer pays
// both from its own balance.
export const VAULT_PARAMS = {
  rateWad: "40000000000000000",
  seedAssets: 1_000_000n,
  reserveAssets: 100_000_000n,
} as const;
const VAULT_FUNDING = VAULT_PARAMS.seedAssets + VAULT_PARAMS.reserveAssets;
/** The vault's asset counts in 6 decimals, as USDC does; the deployer never creates it. */
export const ASSET_DECIMALS = 6;
/** Circle's USDC on Base Sepolia, from https://developers.circle.com/stablecoins/usdc-contract-addresses */
export const CIRCLE_BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
/** The one asset these parameters allow: Circle's USDC with the base-sepolia preset, any with others. */
export const requiredAssetOf = (params: ProtocolParams): Address | undefined =>
  isDeepStrictEqual(params, ProtocolParams.parse(presets.baseSepolia)) ? CIRCLE_BASE_SEPOLIA_USDC : undefined;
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
  | typeof ANCHOR_CONTRACT
  | typeof VAULT_CONTRACT
  | (typeof GENERATION_SLOT_CONTRACTS)[keyof typeof GENERATION_SLOT_CONTRACTS];

export type SharedAddresses = VaultDeployment["shared"];
export type VaultCollateral = VaultDeployment["collateral"];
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
export type PlannedCallName = "Asset.approve";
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
  ANCHOR_CONTRACT,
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
  // The generation counts in the vault's shares.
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
function constructorArgs(
  name: ProtocolArtifactName,
  plan: Pick<
    DeploymentPlan,
    "shared" | "collateral" | "treasury" | "previousRegistry" | "params"
  >,
  generation: GenerationPlanAddresses,
): readonly unknown[] {
  switch (name) {
    case "BlinkAnchor":
      return [];
    case "MockYieldVault":
      return [
        plan.collateral.asset,
        BigInt(plan.collateral.rateWad),
        VAULT_PARAMS.seedAssets,
        VAULT_PARAMS.reserveAssets,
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
  }
}

const argTypes = (name: ProtocolArtifactName): readonly AbiParameter[] => {
  switch (name) {
    case "BlinkAnchor":
      return [];
    case "MockYieldVault":
      return VAULT_ARGS;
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

// The deployer's one call: the vault takes its seed and reserve from the deployer in its constructor.
const approveData = (vault: string) =>
  encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [vault as Address, VAULT_FUNDING] });

/**
 * Pure: lists every transaction with the CREATE address it will produce (or the contract it calls) and the hash
 * of its ABI-encoded constructor arguments (or call data). Without `shared` the plan also sets up the shared
 * set ahead of the generation: the anchor, the approval of the vault's predicted address on `asset`, and the
 * vault over that asset. With `shared` the plan reuses the anchor and the vault in `collateral`; shared
 * contracts without a vault are refused, because their generations count in a token and not in shares.
 */
export function planProtocolDeployment(input: {
  deployer: Address;
  nonce: number;
  params: ProtocolParams;
  treasury: Address;
  /** The token the new vault holds; only without `shared`. */
  asset?: Address | undefined;
  previousRegistry?: Address | undefined;
  shared?: SharedAddresses | undefined;
  collateral?: VaultCollateral | undefined;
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
    throw new Error("SHARED_WITHOUT_VAULT: the shared contracts have no collateral vault");
  if (input.shared && input.asset) throw new Error("ASSET_WITH_SHARED: a reused vault keeps its asset");
  if (!input.shared && !input.asset) throw new Error("ASSET_REQUIRED: a new vault needs the address of its asset");
  const previousRegistry = input.previousRegistry
    ? checkAddress("previousRegistry", input.previousRegistry)
    : null;

  const at = (offset: number) =>
    getContractAddress({ from: deployer, nonce: BigInt(input.nonce + offset) });
  let shared: SharedAddresses;
  let collateral: VaultCollateral;
  if (input.shared) {
    shared = { anchor: getAddress(VaultDeployment.shape.shared.parse(input.shared).anchor) };
    const given = VaultDeployment.shape.collateral.parse(input.collateral);
    collateral = {
      ...given,
      vault: getAddress(given.vault),
      asset: getAddress(given.asset),
    };
  } else {
    const asset = checkAddress("asset", input.asset!);
    if (asset === zeroAddress) throw new Error("INVALID_ADDRESS: asset");
    shared = { anchor: at(0) };
    collateral = {
      vault: at(2),
      asset,
      decimals: VAULT_DECIMALS,
      rateWad: VAULT_PARAMS.rateWad,
    };
  }
  const required = requiredAssetOf(params);
  if (required && collateral.asset.toLowerCase() !== required.toLowerCase())
    throw new Error(
      "ASSET_NOT_CIRCLE_USDC: the base-sepolia parameters need Circle's USDC " + required + ", not " + collateral.asset,
    );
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
          create(ANCHOR_CONTRACT, "shared", input.nonce, shared.anchor as Address),
          call("Asset.approve", input.nonce + 1, collateral.asset as Address, approveData(collateral.vault)),
          create(VAULT_CONTRACT, "shared", input.nonce + 2, collateral.vault as Address),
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

/**
 * What the vault's asset must be before anything is sent, read from the chain: code, 6 decimals and, for a new
 * vault, the seed and reserve in the deployer's balance. The dry run makes the same checks.
 */
export async function assertProtocolAsset(client: PublicClient, plan: DeploymentPlan) {
  const asset = plan.collateral.asset as Address;
  if (!(await client.getCode({ address: asset }))) throw new Error("ASSET_NOT_DEPLOYED: " + asset);
  const assetDecimals = await client
    .readContract({ address: asset, abi: erc20Abi, functionName: "decimals" })
    .catch(() => undefined);
  if (assetDecimals !== ASSET_DECIMALS)
    throw new Error(
      "ASSET_DECIMALS_MISMATCH: the asset " + asset + " counts in " + assetDecimals + " decimals, not " + ASSET_DECIMALS,
    );
  if (!plan.sharedReused) {
    const held = await client.readContract({
      address: asset,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [plan.deployer],
    });
    if (held < VAULT_FUNDING)
      throw new Error(
        "INSUFFICIENT_ASSET: the deployer holds " + held + " base units of " + asset + ", the vault needs " + VAULT_FUNDING,
      );
  }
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
): Promise<VaultDeployment> {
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
): Promise<VaultDeployment> {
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
  if (sharedFrom && hasHouseContracts(sharedFrom))
    throw new Error("SHARED_WITHOUT_VAULT: a manifest with the house contracts cannot be reused");
  if (plan.sharedReused) {
    if (!sharedFrom) throw new Error("SHARED_MANIFEST_REQUIRED");
    if (sharedFrom.shared.anchor.toLowerCase() !== plan.shared.anchor.toLowerCase())
      throw new Error("SHARED_MISMATCH: plan and sharedFrom disagree");
    const vault = sharedFrom.collateral!;
    if (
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
    for (const address of [plan.shared.anchor, plan.collateral.vault])
      if (!(await client.getCode({ address: address as Address })))
        throw new Error("SHARED_NOT_DEPLOYED: " + address);
    // A vault with code is not yet the vault the plan names: it must hold the planned asset, count its shares in
    // 18 decimals and pay the planned rate, or a generation on it would be built over, or recorded with, a
    // different collateral.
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
      vaultAsset.toLowerCase() !== plan.collateral.asset.toLowerCase()
    )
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
  }
  await assertProtocolAsset(client, plan);
  // A previous generation must count in the same vault. It is read with this release's ABI, so the size of its
  // answer is measured first: the nine words of p2-alpha-1 would decode without an error, with its platform token
  // read as the treasury and its price source as the registry before it. That also keeps it unimportable (O-37).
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
      gas: (gas * GAS_MARGIN_NUMERATOR) / GAS_MARGIN_DENOMINATOR,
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
      await sendCall(tx.name, tx.address, approveData(plan.collateral.vault), tx.nonce);
      continue;
    }
    const sent = await send(
      tx.name,
      constructorArgs(tx.name, base, plan.generation),
      tx.nonce,
      tx.address,
    );
    await record(tx.name, tx.address, sent);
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
        ([ANCHOR_CONTRACT, VAULT_CONTRACT] as readonly string[]).includes(name),
      ),
    ),
    ...records,
  };
  return VaultDeployment.parse({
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
    collateral: plan.collateral,
    contracts,
    startBlock: Math.min(...Object.values(contracts).map((c) => c.block)),
    releaseCommit: meta.releaseCommit,
  });
}
