import {
  hashMessage,
  hashTypedData,
  isAddress,
  isErc6492Signature,
  parseErc6492Signature,
  recoverAddress,
  type Hex,
} from "viem";
import {
  SignatureCheckUnavailable,
  type SignatureVerifier,
} from "../../packages/ports/src/index.ts";
import type { Address } from "../../packages/schemas/src/index.ts";

const HALF_CURVE_ORDER =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

// What OpenZeppelin ECDSA accepts, on chain for an EOA and inside the mock wallet: 65 bytes, low s
// and v of 27 or 28. recoverAddress also takes high s, v of 0 or 1 and a last half byte.
const isCanonical = (signature: Hex) =>
  BigInt(`0x${signature.slice(66, 130)}`) <= HALF_CURVE_ORDER &&
  ["1b", "1c"].includes(signature.slice(130).toLowerCase());

/**
 * Local stand-in for viemSignatureVerifier. An EOA is checked by recovery; a listed contract wallet
 * (`contractWallets[wallet] = owner`, taken as deployed) accepts its owner's signature, like the
 * ERC-1271 mock, also inside an ERC-6492 wrapper. Recovery is allowed here because this is a test
 * fake; platform code goes through SignatureVerifier.
 * tests/anvil/signature-verifier-parity.test.ts holds the two to the same answers.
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
    const owner = wallets.get(address.toLowerCase());
    const expected = owner ?? address.toLowerCase();
    // Hashed outside the try: what cannot be hashed is a fault of the caller, not a bad signature.
    const digest = hash();
    // Only a wallet takes a wrapper: for an EOA it is just bytes of the wrong length.
    const wrapped =
      !!owner && typeof signature === "string" && isErc6492Signature(signature);
    let valid = false;
    try {
      const inner = wrapped
        ? parseErc6492Signature(signature).signature
        : signature;
      const signer = await recoverAddress({ hash: digest, signature: inner });
      valid = isCanonical(inner) && signer.toLowerCase() === expected;
    } catch (error) {
      // Over a good hash, viem and its curve library refuse a malformed signature with a plain
      // Error and have no class of their own for it. A subclass, such as a TypeError, is a bug,
      // except from decoding what only claims to be an ERC-6492 wrapper.
      if (!wrapped && (error as Error).constructor !== Error) throw error;
    }
    // viem cannot encode an address with a bad checksum, all upper case too, into its validator
    // call: what would pass is unavailable there.
    if (valid && !isAddress(address)) throw new SignatureCheckUnavailable();
    return { valid, blockNumber };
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
