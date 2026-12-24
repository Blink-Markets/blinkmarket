import { hashMessage, hashTypedData, recoverAddress, type Hex } from "viem";
import {
  SignatureCheckUnavailable,
  type SignatureVerifier,
} from "../../packages/ports/src/index.ts";
import type { Address } from "../../packages/schemas/src/index.ts";

/**
 * Local stand-in for viemSignatureVerifier. An EOA is checked by recovery; a listed contract wallet
 * (`contractWallets[wallet] = owner`) accepts its owner's signature, like the ERC-1271 mock. Recovery
 * is allowed here because this is a test fake; platform code goes through SignatureVerifier.
 */
export function fakeSignatureVerifier(
  opts: { contractWallets?: Record<Address, Address> } = {},
): SignatureVerifier & { setUnavailable(on: boolean): void } {
  let unavailable = false;
  const wallets = new Map(
    Object.entries(opts.contractWallets ?? {}).map(([w, o]) => [
      w.toLowerCase(),
      o.toLowerCase(),
    ]),
  );
  const blockNumber = 1n;
  const check = async (address: Address, signature: Hex, hash: () => Hex) => {
    if (unavailable) throw new SignatureCheckUnavailable();
    const expected =
      wallets.get(address.toLowerCase()) ?? address.toLowerCase();
    // Hashed outside the try: what cannot be hashed is a fault of the caller, not a bad signature.
    const digest = hash();
    try {
      const signer = await recoverAddress({ hash: digest, signature });
      return { valid: signer.toLowerCase() === expected, blockNumber };
    } catch (error) {
      // Over a good hash, viem and its curve library refuse a malformed signature with a plain
      // Error and have no class of their own for it. A subclass, such as a TypeError, is a bug.
      if ((error as Error).constructor !== Error) throw error;
      return { valid: false, blockNumber };
    }
  };
  return {
    setUnavailable(on) {
      unavailable = on;
    },
    verifyMessage: ({ address, message, signature }) =>
      check(address, signature, () => hashMessage(message)),
    verifyTypedData: ({ address, typedData, signature }) =>
      check(address, signature, () =>
        hashTypedData(typedData as Parameters<typeof hashTypedData>[0]),
      ),
  };
}
