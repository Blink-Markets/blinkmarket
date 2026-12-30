import { z } from "zod";
import { Address, DeploymentId, Hash, PositiveUint256, Uint256 } from "./core.ts";
import { GovernorSettings, ProtocolParams } from "./protocol-params.ts";

// Manifest v2: shared contracts plus one generation of the protocol. The v0.1 manifest
// (alpha-2) is historical and lives in deployment-v1.ts.
const NonZeroAddress = Address.refine((v) => !/^0x0{40}$/i.test(v));

const ContractRecord = z.strictObject({
  address: NonZeroAddress,
  abiHash: Hash,
  runtimeHash: Hash,
  deployTx: Hash,
  block: z.number().int().min(0),
});

// The collateral of a generation that counts in a vault's shares: the vault, the token inside it, the
// shares' decimals and the vault's yearly interest (a wad, 10^18 = 100%). A manifest without it counts in
// the 6-decimal bUSD at `shared.busd`. The shares of the testnet vault have 18 decimals, the only vault
// there is, so any other value is refused here rather than counted in the wrong unit.
const Collateral = z.strictObject({
  vault: NonZeroAddress,
  asset: NonZeroAddress,
  decimals: z.literal(18),
  rateWad: Uint256,
});

// One schema name, told apart by shape (the database accepts only blink.deployment/2). The fields of a
// shape are listed in the order the parsed manifest keeps.
const Head = {
  schema: z.literal("blink.deployment/2"),
  deploymentId: DeploymentId,
  chainId: z.literal(84532),
  deployer: NonZeroAddress,
  treasury: NonZeroAddress,
};
const HouseShared = z.strictObject({
  faucet: NonZeroAddress,
  busd: NonZeroAddress,
  token: NonZeroAddress,
  priceSource: NonZeroAddress,
  governor: NonZeroAddress,
  anchor: NonZeroAddress,
});
const Generation = z.strictObject({
  index: z.number().int().min(0),
  registry: NonZeroAddress,
  jurors: NonZeroAddress,
  markets: NonZeroAddress,
  resolution: NonZeroAddress,
  previousRegistry: NonZeroAddress.nullable(),
});
// A JSON number up to 2^53; a decimal string above it (10^18 does not fit a number).
const TokenPrice = z.union([z.number().int().positive(), PositiveUint256]);
const Tail = {
  contracts: z.record(z.string().min(1), ContractRecord),
  startBlock: z.number().int().min(0),
  releaseCommit: z.string().regex(/^[0-9a-f]{40}$/),
};

function checkAddresses(
  m: {
    shared: Record<string, string>;
    generation: z.infer<typeof Generation>;
    collateral?: z.infer<typeof Collateral> | undefined;
    contracts: Record<string, z.infer<typeof ContractRecord>>;
  },
  ctx: z.RefinementCtx,
) {
  const slots = [
    ...Object.values(m.shared),
    ...(m.collateral ? [m.collateral.vault] : []),
    m.generation.registry,
    m.generation.jurors,
    m.generation.markets,
    m.generation.resolution,
    ...(m.generation.previousRegistry ? [m.generation.previousRegistry] : []),
  ].map((v) => v.toLowerCase());
  if (new Set(slots).size !== slots.length)
    ctx.addIssue({
      code: "custom",
      message: "Duplicate contract address across slots",
    });
  // The token inside the vault may be a shared contract (the local case wraps the test bUSD), but it is
  // neither the vault nor a contract of the generation.
  if (m.collateral) {
    const asset = m.collateral.asset.toLowerCase();
    const own = [
      m.collateral.vault,
      m.generation.registry,
      m.generation.jurors,
      m.generation.markets,
      m.generation.resolution,
      ...(m.generation.previousRegistry ? [m.generation.previousRegistry] : []),
    ];
    if (own.some((v) => v.toLowerCase() === asset))
      ctx.addIssue({
        code: "custom",
        path: ["collateral", "asset"],
        message: "The asset is the vault or a contract of the generation",
      });
  }
  const recorded = Object.values(m.contracts).map((c) =>
    c.address.toLowerCase(),
  );
  if (new Set(recorded).size !== recorded.length)
    ctx.addIssue({
      code: "custom",
      path: ["contracts"],
      message: "Duplicate address in contracts",
    });
}

/** The house contracts (faucet, test bUSD, platform token, price source, governor) and no vault: p2-alpha-1. */
export const HouseDeployment = z
  .strictObject({
    ...Head,
    shared: HouseShared,
    generation: Generation,
    params: ProtocolParams,
    governor: GovernorSettings,
    collateral: z.never().optional(),
    tokenPriceMicros: TokenPrice,
    ...Tail,
  })
  .superRefine(checkAddresses);
export type HouseDeployment = z.infer<typeof HouseDeployment>;

/**
 * TEMPORARY: the house contracts and a vault, as the stage 1 deployer writes them. It was never deployed
 * and goes with that deployer (stage 2, Task 5).
 */
export const MixedDeployment = z
  .strictObject({
    ...Head,
    shared: HouseShared,
    generation: Generation,
    params: ProtocolParams,
    governor: GovernorSettings,
    collateral: Collateral,
    tokenPriceMicros: TokenPrice,
    ...Tail,
  })
  .superRefine(checkAddresses);
export type MixedDeployment = z.infer<typeof MixedDeployment>;

/** A vault and no house contract: of the shared contracts only the anchor is left. */
export const VaultDeployment = z
  .strictObject({
    ...Head,
    shared: z.strictObject({ anchor: NonZeroAddress }),
    generation: Generation,
    params: ProtocolParams,
    governor: z.never().optional(),
    collateral: Collateral,
    tokenPriceMicros: z.never().optional(),
    ...Tail,
  })
  .superRefine(checkAddresses);
export type VaultDeployment = z.infer<typeof VaultDeployment>;

export const ProtocolDeployment = z.union([
  HouseDeployment,
  MixedDeployment,
  VaultDeployment,
]);
export type ProtocolDeployment = z.infer<typeof ProtocolDeployment>;

/** Whether the deployment has the house contracts; false is the vault shape. */
export function hasHouseContracts(
  deployment: ProtocolDeployment,
): deployment is HouseDeployment | MixedDeployment {
  return "faucet" in deployment.shared;
}

// The one shape the input is meant to have, so that an error names the wrong field instead of the union.
function shapeOf(input: unknown) {
  if (typeof input !== "object" || input === null || !("collateral" in input))
    return HouseDeployment;
  const shared = "shared" in input ? input.shared : undefined;
  // TEMPORARY second test, gone with the mixed shape.
  return typeof shared === "object" && shared !== null && "faucet" in shared
    ? MixedDeployment
    : VaultDeployment;
}

/** What the deployment counts in: its address, decimals, and `unit`, the base units of one whole collateral token. */
export type CollateralInfo =
  | { address: string; decimals: 6; unit: bigint; asset?: undefined }
  | {
      address: string;
      decimals: 18;
      unit: bigint;
      /** The token inside the vault; present only when the collateral is a vault's share. */
      asset: string;
    };

/**
 * The collateral of a deployment. A manifest without `collateral` is 6-decimal bUSD (every generation
 * until the vault), so the answer for those never changes. No caller has a default unit: it comes from here.
 */
export function collateralOf(deployment: {
  shared: { anchor: string; busd?: string | undefined };
  collateral?: z.infer<typeof Collateral> | undefined;
}): CollateralInfo {
  const { collateral } = deployment;
  // A shape without a vault is the house shape, which has `shared.busd`.
  if (!collateral)
    return { address: deployment.shared.busd!, decimals: 6, unit: 10n ** 6n };
  return {
    address: collateral.vault,
    asset: collateral.asset,
    decimals: collateral.decimals,
    unit: 10n ** BigInt(collateral.decimals),
  };
}

export type ParsedProtocolDeployment =
  { ok: true; manifest: ProtocolDeployment } | { ok: false; reason: string };

/** Parses a manifest file; a v0.1 manifest (no `schema`, status DEPLOYED) is reported as historical. */
export function parseProtocolDeployment(
  input: unknown,
): ParsedProtocolDeployment {
  if (
    typeof input === "object" &&
    input !== null &&
    !("schema" in input) &&
    "status" in input &&
    "roles" in input
  )
    return { ok: false, reason: "HISTORICAL_V1_MANIFEST" };
  const parsed = shapeOf(input).safeParse(input);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  const issue = parsed.error.issues[0]!;
  return {
    ok: false,
    reason: `INVALID_MANIFEST: ${issue.path.join(".") || "(root)"}: ${issue.message}`,
  };
}
