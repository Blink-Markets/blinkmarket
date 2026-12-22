import {
  bytesToHex,
  encodeAbiParameters,
  getAddress,
  hexToBytes,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  parseAbiParameters,
  toBytes,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  collateralOf,
  hasHouseContracts,
  requireDeployment,
  type ProtocolDeployment,
} from "@blink/schemas";
import { protocolAbiFor } from "./protocol-abi-generations.js";
import {
  fromChain,
  generationIndexOf,
  GENERATION_SLOT_CONTRACTS,
  loadProtocolArtifacts,
  paramsTupleOf,
  SHARED_SLOT_CONTRACTS,
  VAULT_CONTRACT,
  VAULT_DECIMALS_OFFSET,
  type ProtocolArtifact,
  type ProtocolArtifactName,
  type ProtocolArtifacts,
} from "./protocol-deployer.js";

export async function verifyDeploymentOnChain(
  input: unknown,
  expectedId: string,
  client: PublicClient,
  abis: { BlinkMarket: Abi; BlinkTestUSD: Abi },
) {
  const manifest = requireDeployment(
    input,
    expectedId,
    await client.getChainId(),
  );
  const block = await client.getBlock();
  if (BigInt(manifest.deploymentBlock) > block.number)
    throw new Error("DEPLOYMENT_BLOCK_IN_FUTURE");
  // deploymentBlock is an inclusive, safe replay lower bound for BOTH contracts.
  // Earlier bounds (including genesis) are safe; a bound after either deployment is not.
  const start = BigInt(manifest.deploymentBlock);
  for (const name of ["BlinkTestUSD", "BlinkMarket"] as const) {
    if (
      keccak256(toBytes(JSON.stringify(abis[name]))) !==
      manifest.artifacts.abiHashes[name]
    )
      throw new Error("ABI_HASH_MISMATCH");
    const code = await client.getCode({
      address: manifest.contracts[name] as Address,
      blockNumber: block.number,
    });
    if (
      !code ||
      code === "0x" ||
      keccak256(code) !== manifest.artifacts.bytecodeHashes[name]
    )
      throw new Error("BYTECODE_HASH_MISMATCH");
    if (start > 0n) {
      const previousCode = await client.getCode({
        address: manifest.contracts[name] as Address,
        blockNumber: start - 1n,
      });
      if (previousCode && previousCode !== "0x")
        throw new Error("DEPLOYMENT_BLOCK_TOO_LATE: " + name);
    }
  }
  const read = async (name: "BlinkTestUSD" | "BlinkMarket", fn: string) =>
    client.readContract({
      address: manifest.contracts[name] as Address,
      abi: abis[name],
      functionName: fn,
      blockNumber: block.number,
    });
  const matchAddress = async (
    name: "BlinkTestUSD" | "BlinkMarket",
    fn: string,
    expected: string,
  ) => {
    const observed = await read(name, fn);
    if (
      typeof observed !== "string" ||
      observed.toLowerCase() !== expected.toLowerCase()
    )
      throw new Error("DEPLOYMENT_ROLE_OR_ASSET_MISMATCH: " + fn);
  };
  await matchAddress(
    "BlinkMarket",
    "collateral",
    manifest.contracts.BlinkTestUSD,
  );
  for (const role of [
    "maker",
    "admin",
    "resultProposer",
    "challenger",
    "arbiter",
  ] as const)
    await matchAddress("BlinkMarket", role, manifest.roles[role]);
  await matchAddress("BlinkTestUSD", "minter", manifest.roles.faucetMinter);
  if (
    (await read("BlinkTestUSD", "decimals")) !== 6 ||
    (await read("BlinkTestUSD", "symbol")) !== "bUSD" ||
    (await read("BlinkTestUSD", "name")) !== "Blink Test USD"
  )
    throw new Error("WRONG_ASSET");
  for (const [fn, value] of [
    ["MAX_FILL_SHARES", 100n],
    ["MAX_MARKET_PAIRS", 10000n],
    ["MAX_TAKER_SHARES", 500n],
  ] as const) {
    if ((await read("BlinkMarket", fn)) !== value)
      throw new Error("CAP_MISMATCH");
  }
  if (
    (await client.getBlock({ blockNumber: block.number })).hash !== block.hash
  )
    throw new Error("REORG_DURING_DEPLOYMENT_CHECK");
  return { manifest, asOfBlockHash: block.hash };
}

// ---- manifest v2 ----

export interface VerificationCheck {
  name: string;
  ok: boolean;
  detail?: string;
}
export interface VerificationReport {
  deploymentId: string;
  ok: boolean;
  checks: VerificationCheck[];
  blockNumber: string;
  blockHash: Hex;
  verifiedAt: Date;
  /** Canonical digest of the manifest that was checked; registration compares it. */
  manifestDigest: Hex;
}

// Key order is not content: objects serialize with sorted keys, so equal manifests share a digest.
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value))
    return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonicalJson(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
};
export const manifestDigest = (manifest: ProtocolDeployment): Hex =>
  keccak256(toBytes(canonicalJson(manifest)));

const sameAddress = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

// The vault's own getters; the share's decimals are the asset's plus VAULT_DECIMALS_OFFSET.
const vaultReads = parseAbi([
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function rateWad() view returns (uint256)",
]);

// ---- expected immutables ----

const word = (value: bigint | number) =>
  numberToHex(BigInt(value), { size: 32 });
const addressWord = (address: string) => pad(address.toLowerCase() as Hex);
// OpenZeppelin ShortString: the text left-aligned, its length in the last byte.
const shortString = (text: string): Hex => {
  const bytes = new Uint8Array(32);
  bytes.set(toBytes(text));
  bytes[31] = toBytes(text).length;
  return bytesToHex(bytes);
};
const EIP712_TYPEHASH = keccak256(
  toBytes(
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
  ),
);
// What OpenZeppelin's EIP712 constructor leaves in the runtime.
const eip712Immutables = (
  name: string,
  version: string,
  chainId: number,
  self: string,
): Record<string, Hex> => {
  const hashedName = keccak256(toBytes(name));
  const hashedVersion = keccak256(toBytes(version));
  return {
    "EIP712._name": shortString(name),
    "EIP712._version": shortString(version),
    "EIP712._hashedName": hashedName,
    "EIP712._hashedVersion": hashedVersion,
    "EIP712._cachedChainId": word(chainId),
    "EIP712._cachedThis": addressWord(self),
    "EIP712._cachedDomainSeparator": keccak256(
      encodeAbiParameters(
        parseAbiParameters("bytes32, bytes32, bytes32, uint256, address"),
        [
          EIP712_TYPEHASH,
          hashedName,
          hashedVersion,
          BigInt(chainId),
          self as Address,
        ],
      ),
    ),
  };
};

/**
 * The manifest of a generation that holds its own platform token and price source: p2-alpha-1, which has the house
 * contracts and no vault. A manifest with both (a vault over the house contracts) names them only as shared contracts.
 */
const pricedOf = (manifest: ProtocolDeployment) =>
  hasHouseContracts(manifest) && !manifest.collateral ? manifest : undefined;

// The value each constructor writes into each immutable, from the manifest alone. Names follow
// scripts/check-contracts.mjs ("DeclaringContract.variable").
export function expectedImmutables(
  name: ProtocolArtifactName,
  self: string,
  manifest: ProtocolDeployment,
): Record<string, Hex> {
  const { generation, chainId } = manifest;
  const a = addressWord;
  const house = hasHouseContracts(manifest) ? manifest : undefined;
  const priced = pricedOf(manifest);
  const required = () => {
    if (!house) throw new Error("NO_HOUSE_CONTRACTS_IN_MANIFEST: " + name);
    return house;
  };
  const links = {
    registry: a(generation.registry),
    jurors: a(generation.jurors),
    markets: a(generation.markets),
    resolution: a(generation.resolution),
    collateral: a(collateralOf(manifest).address),
  };
  switch (name) {
    case "BlinkFaucet":
      return {
        "BlinkFaucet.busd": a(required().shared.busd),
        "BlinkFaucet.token": a(required().shared.token),
      };
    case "BlinkTestUSD":
      return { "BlinkTestUSD.minter": a(required().shared.faucet) };
    case "BlinkToken":
      return {
        "BlinkToken.minter": a(required().shared.faucet),
        ...eip712Immutables("Blink Test Token", "1", chainId, self),
      };
    case "FixedPriceSource":
      return {
        "FixedPriceSource.tokenPriceMicros": word(BigInt(required().tokenPriceMicros)),
      };
    case "BlinkGovernor":
      return {
        "BlinkGovernor.adoptionDelay": word(required().governor.adoptionDelay),
        "GovernorVotes._token": a(required().shared.token),
        ...eip712Immutables("Blink Governor", "1", chainId, self),
      };
    case "BlinkAnchor":
      return {};
    case "MockYieldVault": {
      const vault = manifest.collateral;
      if (!vault) throw new Error("NO_VAULT_IN_MANIFEST");
      return {
        "MockYieldVault.rateWad": word(BigInt(vault.rateWad)),
        "ERC4626._asset": a(vault.asset),
        "ERC4626._underlyingDecimals": word(
          vault.decimals - VAULT_DECIMALS_OFFSET,
        ),
      };
    }
    case "BlinkRegistry":
      return {
        "BlinkRegistry.collateral": links.collateral,
        "BlinkRegistry.jurors": links.jurors,
        "BlinkRegistry.markets": links.markets,
        "BlinkRegistry.resolution": links.resolution,
        ...(priced && {
          "BlinkRegistry.token": a(priced.shared.token),
          "BlinkRegistry.priceSource": a(priced.shared.priceSource),
        }),
        "BlinkRegistry.treasury": a(manifest.treasury),
        "BlinkRegistry.previousRegistry": a(
          generation.previousRegistry ?? zeroAddress,
        ),
      };
    case "BlinkJurors":
      return {
        "BlinkJurors.registry": links.registry,
        "BlinkJurors.markets": links.markets,
        "BlinkJurors.resolution": links.resolution,
        ...(priced && {
          "BlinkJurors.token": a(priced.shared.token),
          "BlinkJurors.priceSource": a(priced.shared.priceSource),
        }),
        "BlinkJurors.collateral": links.collateral,
        "BlinkJurors.treasury": a(manifest.treasury),
      };
    case "BlinkMarkets":
      return {
        "BlinkMarkets.registry": links.registry,
        "BlinkMarkets.jurors": links.jurors,
        "BlinkMarkets.collateral": links.collateral,
        "BlinkMarkets.resolution": links.resolution,
        "BlinkMarkets.UNIT": word(collateralOf(manifest).unit),
        ...eip712Immutables("Blink RFQ", "0.2", chainId, self),
      };
    case "BlinkResolution":
      return {
        "BlinkResolution.registry": links.registry,
        "BlinkResolution.markets": links.markets,
        "BlinkResolution.jurors": links.jurors,
        "BlinkResolution.collateral": links.collateral,
      };
  }
}

// Rebuilds the runtime the artifact would produce: the template with every occurrence of every
// immutable set to its expected value. All other bytes, and every occurrence, must match exactly.
function runtimeDifference(
  code: Hex,
  artifact: ProtocolArtifact,
  expected: Record<string, Hex>,
): string | undefined {
  const rebuilt = hexToBytes(artifact.deployedBytecodeTemplate);
  const covering: (string | undefined)[] = [];
  for (const [name, references] of Object.entries(
    artifact.immutableReferences,
  )) {
    const value = expected[name];
    if (!value) return "no expected value for immutable " + name;
    for (const { start, length } of references) {
      if (length !== 32 || start < 0 || start + length > rebuilt.length)
        return "malformed reference for immutable " + name;
      rebuilt.set(hexToBytes(value), start);
      covering[start] = name;
    }
  }
  const actual = hexToBytes(code);
  if (actual.length !== rebuilt.length)
    return "runtime length " + actual.length + ", artifact " + rebuilt.length;
  const at = actual.findIndex((byte, i) => byte !== rebuilt[i]);
  if (at < 0) return undefined;
  const inside = Object.entries(artifact.immutableReferences).find(([, refs]) =>
    refs.some((r) => at >= r.start && at < r.start + r.length),
  );
  return (
    "runtime differs from the artifact at byte " +
    at +
    (inside ? " (immutable " + inside[0] + ")" : "")
  );
}

/**
 * Checks a manifest v2 against the chain: code against the artifacts, registry params and
 * address cross-links, the anchor, and for a deployment with the house contracts the faucet-created
 * assets and their minters, the governor and the price source.
 * Every check runs against one head block; a failing check never stops the others.
 */
export async function verifyProtocolDeployment(
  client: PublicClient,
  manifest: ProtocolDeployment,
  options: { artifactsDir?: URL | string } = {},
): Promise<VerificationReport> {
  const checks: VerificationCheck[] = [];
  const check = async (name: string, run: () => Promise<string | void>) => {
    try {
      const failure = await run();
      checks.push(
        failure ? { name, ok: false, detail: failure } : { name, ok: true },
      );
    } catch (error) {
      checks.push({
        name,
        ok: false,
        detail:
          error instanceof Error
            ? ((error as { shortMessage?: string }).shortMessage ??
              error.message)
            : "unknown error",
      });
    }
  };
  const verifiedAt = new Date();
  const block = await client.getBlock();
  const blockNumber = block.number;
  await check("startBlock", async () => {
    if (BigInt(manifest.startBlock) > blockNumber)
      return "DEPLOYMENT_BLOCK_IN_FUTURE";
    if (manifest.startBlock > 0)
      for (const [name, record] of Object.entries(manifest.contracts)) {
        const code = await client.getCode({
          address: record.address as Address,
          blockNumber: BigInt(manifest.startBlock - 1),
        });
        if (code && code !== "0x")
          return "DEPLOYMENT_BLOCK_TOO_LATE: " + name;
      }
  });
  const read = (
    address: string,
    abi: Abi,
    functionName: string,
    args: readonly unknown[] = [],
  ) =>
    client.readContract({
      address: address as Address,
      abi,
      functionName,
      args,
      blockNumber,
    });
  // Pins a getter to an expected address.
  const expectAddress = async (
    what: string,
    address: string,
    abi: Abi,
    fn: string,
    expected: string,
  ) => {
    const observed = (await read(address, abi, fn)) as string;
    if (!sameAddress(observed, expected))
      return what + ": " + fn + "() is " + observed + ", expected " + expected;
  };
  const firstFailure = async (items: Promise<string | void>[]) =>
    (await Promise.all(items)).find((r) => r) as string | undefined;

  await check("chain", async () => {
    const id = await client.getChainId();
    if (id !== manifest.chainId) return "chain id " + id;
  });
  let artifacts: ProtocolArtifacts | undefined;
  await check("artifacts", async () => {
    artifacts = await loadProtocolArtifacts(options.artifactsDir);
  });

  // Every recorded contract: ABI hash, runtime hash and runtime code against its artifact.
  for (const [name, record] of Object.entries(manifest.contracts))
    await check("code:" + name, async () => {
      const artifact = artifacts?.[name as keyof ProtocolArtifacts];
      if (!artifact) return "no artifact for " + name;
      if (record.abiHash !== artifact.abiHash)
        return "ABI hash differs from the artifact";
      const code = await client.getCode({
        address: record.address as Address,
        blockNumber,
      });
      if (!code || code === "0x") return "no code at " + record.address;
      if (keccak256(code) !== record.runtimeHash)
        return "runtime hash differs from the manifest";
      return runtimeDifference(
        code,
        artifact,
        expectedImmutables(
          name as ProtocolArtifactName,
          record.address,
          manifest,
        ),
      );
    });

  // Each slot is backed by exactly the record of the contract that belongs there.
  await check("slots", async () => {
    const wrong = [
      ...Object.entries(manifest.shared).map(
        ([slot, address]) =>
          [
            SHARED_SLOT_CONTRACTS[slot as keyof typeof SHARED_SLOT_CONTRACTS],
            address,
          ] as const,
      ),
      ...Object.entries(GENERATION_SLOT_CONTRACTS).map(
        ([slot, name]) =>
          [
            name,
            manifest.generation[slot as keyof typeof GENERATION_SLOT_CONTRACTS],
          ] as const,
      ),
      ...(manifest.collateral
        ? [[VAULT_CONTRACT, manifest.collateral.vault] as const]
        : []),
    ].filter(
      ([name, address]) =>
        !manifest.contracts[name] ||
        !sameAddress(manifest.contracts[name].address, address),
    );
    if (wrong.length)
      return "no matching record for " + wrong.map(([n]) => n).join(", ");
  });

  const { shared, generation } = manifest;
  const house = hasHouseContracts(manifest) ? manifest : undefined;
  // What only a generation that counts in bUSD (p2-alpha-1) is linked to: with a vault, jurors stake its shares.
  const priced = pricedOf(manifest);
  const houseLinks: [string, string][] = priced
    ? [
        ["token", priced.shared.token],
        ["priceSource", priced.shared.priceSource],
      ]
    : [];
  const collateral = collateralOf(manifest);
  // Every contract is read with the ABI of this deployment (by its abiHash), not the current one.
  const abis = protocolAbiFor(manifest);
  await check("registry.params", async () => {
    const onChain = fromChain(
      paramsTupleOf(abis.registry),
      await read(generation.registry, abis.registry, "params"),
    ) as Record<string, unknown>;
    // The ABI lists every field, so a field missing from the manifest also shows as a mismatch.
    const expected = manifest.params as Record<string, unknown>;
    const differing = Object.keys(onChain).filter(
      (k) => JSON.stringify(onChain[k]) !== JSON.stringify(expected[k]),
    );
    const extra = Object.keys(expected).filter((k) => !(k in onChain));
    if (differing.length || extra.length)
      return "differs in " + [...differing, ...extra].join(", ");
  });
  await check("registry.addresses", async () => {
    const a = (await read(
      generation.registry,
      abis.registry,
      "addresses",
    )) as Record<
      | "registry"
      | "jurors"
      | "markets"
      | "resolution"
      | "collateral"
      | "token"
      | "priceSource"
      | "treasury"
      | "previousRegistry",
      string
    >;
    const pairs: [string, string, string][] = [
      ["registry", a.registry, generation.registry],
      ["jurors", a.jurors, generation.jurors],
      ["markets", a.markets, generation.markets],
      ["resolution", a.resolution, generation.resolution],
      ["collateral", a.collateral, collateral.address],
      ...houseLinks.map(
        ([k, expected]): [string, string, string] => [k, a[k as "token" | "priceSource"], expected],
      ),
      ["treasury", a.treasury, manifest.treasury],
      [
        "previousRegistry",
        a.previousRegistry,
        generation.previousRegistry ?? zeroAddress,
      ],
    ];
    const wrong = pairs.filter(
      ([, observed, expected]) => !sameAddress(observed, expected),
    );
    if (wrong.length) return "mismatch in " + wrong.map(([k]) => k).join(", ");
  });
  const links: [string, string, Abi, [string, string][]][] = [
    [
      "jurors",
      generation.jurors,
      abis.jurors,
      [
        ["registry", generation.registry],
        ["markets", generation.markets],
        ["resolution", generation.resolution],
        ...houseLinks,
        ["collateral", collateral.address],
        ["treasury", manifest.treasury],
      ],
    ],
    [
      "markets",
      generation.markets,
      abis.markets,
      [
        ["registry", generation.registry],
        ["jurors", generation.jurors],
        ["resolution", generation.resolution],
        ["collateral", collateral.address],
      ],
    ],
    [
      "resolution",
      generation.resolution,
      abis.resolution,
      [
        ["registry", generation.registry],
        ["markets", generation.markets],
        ["jurors", generation.jurors],
        ["collateral", collateral.address],
      ],
    ],
  ];
  for (const [name, address, abi, getters] of links)
    await check(name + ".links", async () =>
      firstFailure(
        getters.map(([fn, expected]) =>
          expectAddress(name, address, abi, fn, expected),
        ),
      ),
    );
  const { collateral: vault } = manifest;
  if (vault)
    await check("collateral", async () => {
      // A read that fails is a finding, not a reason to skip the others.
      const readOrUndefined = (
        address: string,
        abi: Abi,
        functionName: string,
      ) =>
        read(address, abi, functionName).catch(() => undefined) as Promise<
          unknown
        >;
      const issues: string[] = [];
      const asset = await readOrUndefined(vault.vault, vaultReads, "asset");
      if (typeof asset !== "string" || !sameAddress(asset, vault.asset))
        issues.push("asset() is " + asset + ", expected " + vault.asset);
      if (house && !sameAddress(vault.asset, house.shared.busd))
        issues.push("the asset is not shared.busd");
      const decimals = await readOrUndefined(vault.vault, vaultReads, "decimals");
      if (decimals !== vault.decimals)
        issues.push("decimals() is " + decimals + ", expected " + vault.decimals);
      const rate = await readOrUndefined(vault.vault, vaultReads, "rateWad");
      if (typeof rate !== "bigint" || rate.toString() !== vault.rateWad)
        issues.push("rateWad() is " + rate + ", expected " + vault.rateWad);
      const unit = await readOrUndefined(
        generation.markets,
        abis.markets,
        "UNIT",
      );
      if (unit !== collateral.unit)
        issues.push("markets.UNIT() is " + unit + ", expected " + collateral.unit);
      if (issues.length) return issues.join("; ");
    });
  if (house) {
    await check("faucet", async () =>
      firstFailure([
        expectAddress(
          "faucet",
          house.shared.faucet,
          abis.faucet,
          "busd",
          house.shared.busd,
        ),
        expectAddress(
          "faucet",
          house.shared.faucet,
          abis.faucet,
          "token",
          house.shared.token,
        ),
        expectAddress(
          "busd",
          house.shared.busd,
          abis.busd,
          "minter",
          house.shared.faucet,
        ),
        expectAddress(
          "token",
          house.shared.token,
          abis.token,
          "minter",
          house.shared.faucet,
        ),
      ]),
    );
    await check("governor", async () => {
      const wrongToken = await expectAddress(
        "governor",
        house.shared.governor,
        abis.governor,
        "token",
        house.shared.token,
      );
      if (wrongToken) return wrongToken;
      for (const [fn, expected] of [
        ["votingDelay", BigInt(house.governor.votingDelay)],
        ["votingPeriod", BigInt(house.governor.votingPeriod)],
        ["proposalThreshold", BigInt(house.governor.proposalThreshold)],
        ["adoptionDelay", BigInt(house.governor.adoptionDelay)],
      ] as const)
        if (
          (await read(house.shared.governor, abis.governor, fn)) !==
          expected
        )
          return "governor." + fn + " differs from the manifest";
    });
    await check("priceSource", async () => {
      if (
        (await read(
          house.shared.priceSource,
          abis.priceSource,
          "tokenPriceMicros",
        )) !== BigInt(house.tokenPriceMicros)
      )
        return "tokenPriceMicros differs from the manifest";
      // With a vault the manifest records a price of one unit of its shares, though no generation contract reads it.
      if (
        house.collateral &&
        BigInt(house.tokenPriceMicros) !== collateralOf(house).unit
      )
        return (
          "tokenPriceMicros is " +
          house.tokenPriceMicros +
          ", the collateral's unit is " +
          collateralOf(house).unit
        );
    });
  }
  await check("anchor", async () => {
    const code = await client.getCode({
      address: shared.anchor as Address,
      blockNumber,
    });
    if (!code || code === "0x") return "no code at the anchor";
  });
  await check("generation.index", async () => {
    const previous = generation.previousRegistry
      ? getAddress(generation.previousRegistry)
      : null;
    if (previous && !(await client.getCode({ address: previous, blockNumber })))
      return "no code at previousRegistry";
    const depth = await generationIndexOf(client, previous, blockNumber);
    if (depth !== generation.index)
      return "chain depth is " + depth + ", manifest says " + generation.index;
  });
  await check("reorg", async () => {
    if ((await client.getBlock({ blockNumber })).hash !== block.hash)
      return "head block changed during verification";
  });

  return {
    deploymentId: manifest.deploymentId,
    ok: checks.every((c) => c.ok),
    checks,
    blockNumber: blockNumber.toString(),
    blockHash: block.hash,
    verifiedAt,
    manifestDigest: manifestDigest(manifest),
  };
}
