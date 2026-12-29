import {
  createPublicClient,
  encodeDeployData,
  erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode,
  ExecutionRevertedError,
  hashMessage,
  hashTypedData,
  hexToBigInt,
  hexToBool,
  http,
  concatHex,
  isAddress,
  isErc6492Signature,
  isErc8010Signature,
  isHex,
  size,
  slice,
  zeroAddress,
  type Hex,
  type PublicClient,
} from "viem";
import {
  SignatureCheckUnavailable,
  type SignatureCheck,
  type SignatureVerifier,
} from "@blink/ports";
import {
  checkedWord,
  MAX_INITCODE_BYTES,
  WALLET_CHECK_GAS,
  walletTakes,
} from "@blink/schemas";
import { fetchUntil } from "./rpc-fetch.js";

// secp256k1 n / 2: OpenZeppelin ECDSA.tryRecover rejects any larger s.
const HALF_CURVE_ORDER =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

// What OpenZeppelin ECDSA.tryRecover accepts, so an off-chain "valid" never disagrees with
// BlinkMarkets.fillQuote for an EOA: 65 bytes, low s, v of 27 or 28. viem would also recover
// from high-s and 0/1-v encodings.
function isCanonicalEcdsa(signature: Hex): boolean {
  if (!isHex(signature, { strict: true }) || size(signature) !== 65)
    return false;
  const v = hexToBigInt(slice(signature, 64, 65));
  return (
    (v === 27n || v === 28n) &&
    hexToBigInt(slice(signature, 32, 64)) <= HALF_CURVE_ORDER
  );
}

type Client = Pick<PublicClient, "getBlockNumber" | "getCode" | "call">;

// Only viem's mapping of the node's "execution reverted" answer counts as a rejection. Error data
// alone is not evidence: an RPC internal error can carry data too.
function isRevert(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (error instanceof ExecutionRevertedError) return true;
  return "cause" in error && isRevert(error.cause);
}

/**
 * Creation code that runs the creation code appended to it, which is viem's ERC-6492 validator and
 * its arguments, in a nested CREATE, and returns the word 1 or 0: the byte the validator leaves as
 * the code of the new contract, or 0 when it reverts or runs out of gas. So what the factory and the
 * wallet of a wrapped signature do is a verdict, never an error of the call.
 */
const CONTAINED: Hex = `0x${[
  "601a380380601a5f39", // n = CODESIZE - 0x1a; CODECOPY(0, 0x1a, n); 0x1a is this program's length
  "5f5ff0", // at = CREATE(0, 0, n)
  "5f5f52", // MSTORE(0, 0)
  "60015f601f833c", // EXTCODECOPY(at, 31, 0, 1): zero when there is no contract
  "60205ff3", // return that word
].join("")}`;

/**
 * One check for EOA, ERC-1271 and ERC-6492, pinned to the head block read first so the caller
 * knows which state answered. Any RPC failure becomes SignatureCheckUnavailable; what a signature
 * or a wallet does is a verdict.
 *
 * A maker with code is asked exactly what `verifySignedQuote` of `@blink/client` asks it
 * (`walletTakes`). A maker without code is checked by viem's validator. So is an ERC-6492 wrapper,
 * which wallet proofs and forecasts accept; fillQuote does not, so the quote relay refuses it first.
 */
export function viemSignatureVerifier(client: Client): SignatureVerifier {
  async function check(
    address: Hex,
    signature: Hex,
    hash: () => Hex,
  ): Promise<SignatureCheck> {
    try {
      const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
      const verdict = (valid: boolean) => ({ valid, blockNumber });
      // An ERC-8010 wrapper is meant to be unwrapped before the wallet is asked, which nothing here
      // or on chain does, so it is not taken, also from a wallet that would take the raw bytes.
      if (!isHex(signature, { strict: true }) || isErc8010Signature(signature))
        return verdict(false);
      const wrapped = isErc6492Signature(signature);
      if (!wrapped) {
        const code = await client.getCode({ address, blockNumber });
        if (code && code !== "0x") {
          // The check carries the address as bytes: a bad checksum would pass unnoticed.
          if (!isAddress(address)) throw new Error("Not an address");
          return verdict(
            await walletTakes(
              (request) => client.call({ ...request, blockNumber }),
              address,
              hash(),
              signature,
            ),
          );
        }
        // ecrecover answers zero for what it cannot recover, which viem's validator would take
        // as a signature by the zero address.
        if (address === zeroAddress || !isCanonicalEcdsa(signature))
          return verdict(false);
      }
      const data = encodeDeployData({
        abi: erc6492SignatureValidatorAbi,
        bytecode: erc6492SignatureValidatorByteCode,
        args: [address, hash(), signature],
      });
      // Call viem's validator directly: verifyHash also turns RPC failures into false.
      if (wrapped) {
        const contained = concatHex([CONTAINED, data]);
        if (size(contained) > MAX_INITCODE_BYTES) return verdict(false);
        const result = await client.call({
          data: contained,
          gas: WALLET_CHECK_GAS,
          blockNumber,
        });
        return verdict(checkedWord(result.data));
      }
      try {
        const result = await client.call({ data, blockNumber });
        return verdict(hexToBool(result.data ?? "0x0"));
      } catch (cause) {
        if (isRevert(cause)) return verdict(false);
        throw cause;
      }
    } catch (cause) {
      throw new SignatureCheckUnavailable(undefined, { cause });
    }
  }
  return {
    verifyMessage: ({ address, message, signature }) =>
      check(address as Hex, signature, () => hashMessage(message)),
    verifyTypedData: ({ address, typedData, signature }) =>
      check(address as Hex, signature, () =>
        hashTypedData(typedData as Parameters<typeof hashTypedData>[0]),
      ),
  };
}

const noRpc = async (): Promise<never> => {
  throw new SignatureCheckUnavailable("RPC_NOT_CONFIGURED");
};

const CALL_TIMEOUT_MS = 5_000;
const CHECK_TIMEOUT_MS = 10_000;

/**
 * An answer without the node's `Retry-After`: viem would wait that long before its repeat, for as long as the
 * node says, while the request that needs the check stays open.
 */
function withoutRetryAfter(response: Response): Response {
  if (!response.headers.has("retry-after")) return response;
  const headers = new Headers(response.headers);
  headers.delete("retry-after");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The client of one check: its calls end after five seconds each, and all of them at the check's deadline.
 * It asks for the block number itself: viem's `getBlockNumber` stores each client's answer for the life of the
 * process, also with `cacheTime: 0`.
 */
function checkClient(rpcUrl: string): Client {
  const deadline = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const send = fetchUntil(() => AbortSignal.any([AbortSignal.timeout(CALL_TIMEOUT_MS), deadline]));
  const client = createPublicClient({
    transport: http(rpcUrl, {
      retryCount: 1,
      timeout: 0,
      fetchFn: async (input, init) => withoutRetryAfter(await send(input, init)),
    }),
  });
  return {
    getBlockNumber: async () => hexToBigInt(await client.request({ method: "eth_blockNumber" })),
    getCode: client.getCode,
    call: client.call,
  };
}

/**
 * The verifier over a plain JSON-RPC endpoint. Without an endpoint every check is unavailable. A
 * failed call is repeated once: a check is two or three calls, so with none a node that refuses a few
 * calls fails many checks, and with viem's three a node that limits us is asked four times. Whatever
 * the node does, a check ends within about ten seconds, and its open request with it.
 */
export const rpcSignatureVerifier = (rpcUrl: string | undefined): SignatureVerifier =>
  rpcUrl
    ? {
        verifyMessage: (input) => viemSignatureVerifier(checkClient(rpcUrl)).verifyMessage(input),
        verifyTypedData: (input) => viemSignatureVerifier(checkClient(rpcUrl)).verifyTypedData(input),
      }
    : { verifyMessage: noRpc, verifyTypedData: noRpc };
