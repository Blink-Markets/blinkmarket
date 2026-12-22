import type { Abi } from "viem";
import type { ProtocolDeployment, ResolutionRules } from "@blink/schemas";
import { protocolAbi, type ProtocolContractName } from "./protocol-abi.js";
import { p2Alpha1Abi } from "./protocol-abi-p2-alpha-1.js";

// The contracts whose ABI is picked by the manifest's abiHash, by their manifest name: the four a
// generation redeploys, p2-alpha-1's house contracts (faucet, test bUSD, token, price source,
// governor) and the anchor. Any other slot has one ABI.
const slotContracts = {
  registry: "BlinkRegistry",
  jurors: "BlinkJurors",
  markets: "BlinkMarkets",
  resolution: "BlinkResolution",
  faucet: "BlinkFaucet",
  busd: "BlinkTestUSD",
  token: "BlinkToken",
  priceSource: "FixedPriceSource",
  governor: "BlinkGovernor",
  anchor: "BlinkAnchor",
} as const;
export type ManifestContractName = keyof typeof slotContracts;
// The house contracts have no current source: their frozen ABIs are the only ones.
const house = {
  faucet: p2Alpha1Abi.faucet,
  busd: p2Alpha1Abi.busd,
  token: p2Alpha1Abi.token,
  priceSource: p2Alpha1Abi.priceSource,
  governor: p2Alpha1Abi.governor,
} satisfies Record<Exclude<ManifestContractName, ProtocolContractName>, Abi>;
// Frozen ABIs by manifest abiHash (keccak256 of the JSON ABI). A hash that is not listed here is
// the current generation: registration already checks it against the compiled artifact.
const frozen: Record<string, Abi> = {
  "0xc09ad7060df3ddf6db89ca573dbe25735855f27e08f78f6a7df84523e297d92a":
    p2Alpha1Abi.registry,
  "0xdc9fdabfdfee5f6c44e9b270659bde442ee19da2a92436a80ba8ca3892e39f25":
    p2Alpha1Abi.jurors,
  "0x661dab7b2d16058241cd7ccdf911b69ac4524617b3e534b6ec3420640eea4f61":
    p2Alpha1Abi.markets,
  "0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e":
    p2Alpha1Abi.resolution,
  "0xc9ae63700eab1f4eaabf02e362204e3644894bc74379142faf4fe9a3964303eb":
    p2Alpha1Abi.faucet,
  "0x7466eed0b98302f1fdc5e7c40a6c097cdb0b197eb64999b57f60504b2800e4aa":
    p2Alpha1Abi.busd,
  "0x0a4caf56b350e1c1a8ba63beebf205c158881e5e76d11424f9866d29e9cd4a39":
    p2Alpha1Abi.token,
  "0x939ab65f5143c7021acf51e20b42b43cbeec77172eafff0449cc4e0840403acf":
    p2Alpha1Abi.priceSource,
  "0x2470094d2cbb6d18440a2ee09f30b8cb0d9c7ea0a0053b140d3d9296c1321eb0":
    p2Alpha1Abi.governor,
  "0x7a28fd296a32b64255797875b5f310ad3e07659e2ca989d81abd6c5e68061e8a":
    p2Alpha1Abi.anchor,
};

/**
 * The ABIs of one deployment: each contract by its manifest abiHash. A hash that no frozen entry lists is
 * the current ABI; a house contract has only its frozen one.
 */
export function protocolAbiFor(
  deployment: Pick<ProtocolDeployment, "contracts">,
): Record<ManifestContractName, Abi> {
  const abi: Record<string, Abi> = { ...(protocolAbi as Record<string, Abi>), ...(house as Record<string, Abi>) };
  for (const [slot, name] of Object.entries(slotContracts)) {
    const hash = deployment.contracts[name]?.abiHash.toLowerCase();
    const pinned = hash === undefined ? undefined : frozen[hash];
    if (pinned) abi[slot] = pinned;
  }
  return abi as Record<ManifestContractName, Abi>;
}

/** The rules one deployment's contracts apply: p2-alpha-1 by its pinned abiHash, the rest current. */
export function resolutionRulesOf(
  deployment: Pick<ProtocolDeployment, "contracts">,
): ResolutionRules {
  const hash = deployment.contracts.BlinkResolution?.abiHash.toLowerCase();
  return hash !== undefined && frozen[hash] === p2Alpha1Abi.resolution
    ? "p2-alpha-1"
    : "current";
}
