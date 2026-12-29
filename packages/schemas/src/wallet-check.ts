// The one off-chain check of a maker with code, used by the client's `verifySignedQuote` and by the
// service's signature verifier. It lives here because both packages may depend on this one. It is
// plain hex: this package depends on no chain library.

type Hex = `0x${string}`;

/**
 * Creation code that sends a maker with code the calldata OpenZeppelin `SignatureChecker` sends it
 * in fillQuote, and returns the word 1 or 0. It is run by `eth_call` and never deployed. Appended to it:
 * the maker as a word, then the calldata of `isValidSignature`.
 *
 * The answer is judged in the EVM as fillQuote judges it: the STATICCALL succeeds, at least 32 bytes
 * come back and the first word is the selector, left-aligned. It copies that one word only and has
 * no REVERT, so a wallet that reverts, runs out of its gas or answers at any length ends in 0, as
 * long as the node runs the check with the gas below.
 */
const WALLET_CHECK = [
  "602060305f39", // CODECOPY(0, 0x30, 32): the maker word; 0x30 is the length of this program
  "5f51", // maker
  "605038038060505f39", // n = CODESIZE - 0x50; CODECOPY(0, 0x50, n): the calldata
  "60205f825f855afa", // success = STATICCALL(GAS, maker, 0, n, 0, 32)
  "3d601f1016", // success and RETURNDATASIZE > 31
  "5f51631626ba7e60e01b1416", // and MLOAD(0) == 0x1626ba7e << 224
  "5f5260205ff3", // return that as one word
].join("");
/**
 * The gas of the check: 2^24, the most one transaction may have under EIP-7825, which Base enforces,
 * so no fill can give a wallet more. Without it `eth_call` runs at the node's own cap, and a
 * maker's code could spend that on slow work until the request timed out. A node whose cap is lower
 * runs the check with less, or refuses the call.
 */
export const WALLET_CHECK_GAS = 16_777_216n;
/** EIP-3860: a node refuses to run longer creation code. */
export const MAX_INITCODE_BYTES = 49_152;

const word = (value: number | string) => value.toString(16).padStart(64, "0");

/** The verdict in the word a check returns. Anything else means the node did not run it. */
export function checkedWord(data: string | undefined): boolean {
  if (data === `0x${word(1)}`) return true;
  if (data === `0x${word(0)}`) return false;
  throw new Error("The node did not run the wallet signature check");
}

/**
 * Whether the code of `maker` takes `signature` for `digest`, as fillQuote would read its answer.
 * `maker` is a 20-byte address the caller has validated, `digest` 32 bytes, and `call` is
 * `eth_call`. A signature no call can carry is refused without asking the node.
 */
export async function walletTakes(
  call: (request: { data: Hex; gas: bigint }) => Promise<{ data?: Hex | undefined }>,
  maker: Hex,
  digest: Hex,
  signature: Hex,
): Promise<boolean> {
  // Calldata carries whole bytes only.
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(signature)) return false;
  // As SignatureChecker sends it: the selector, the digest, the offset, the length and the
  // signature's own bytes, without the padding to a whole word that the ABI encoder adds.
  const data: Hex = `0x${WALLET_CHECK}${word(maker.slice(2))}1626ba7e${digest.slice(2)}${word(64)}${word(
    (signature.length - 2) / 2,
  )}${signature.slice(2)}`;
  // More than 48,972 bytes of signature: the relay stores at most 8,192.
  if ((data.length - 2) / 2 > MAX_INITCODE_BYTES) return false;
  // Nothing is caught: a wallet's refusal is the answer 0, so an error is the node's or the
  // transport's.
  return checkedWord((await call({ data, gas: WALLET_CHECK_GAS })).data);
}
