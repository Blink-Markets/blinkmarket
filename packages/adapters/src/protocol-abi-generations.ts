import type { Abi } from "viem";
import type { ProtocolDeployment, ResolutionRules } from "@blink/schemas";
import { protocolAbi, type ProtocolContractName } from "./protocol-abi.js";
import { p2Alpha1Abi } from "./protocol-abi-p2-alpha-1.js";

// The four contracts a generation redeploys, by their manifest name. Shared contracts keep one ABI.
const slotContracts = {
  registry: "BlinkRegistry",
  jurors: "BlinkJurors",
  markets: "BlinkMarkets",
  resolution: "BlinkResolution",
} as const;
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
};

/** The ABIs of one deployment: its generation contracts by their manifest abiHash, the rest current. */
export function protocolAbiFor(
  deployment: Pick<ProtocolDeployment, "contracts">,
): Record<ProtocolContractName, Abi> {
  const abi: Record<string, Abi> = { ...(protocolAbi as Record<string, Abi>) };
  for (const [slot, name] of Object.entries(slotContracts)) {
    const hash = deployment.contracts[name]?.abiHash.toLowerCase();
    const pinned = hash === undefined ? undefined : frozen[hash];
    if (pinned) abi[slot] = pinned;
  }
  return abi as Record<ProtocolContractName, Abi>;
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
