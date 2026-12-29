import {
  createPublicClient,
  http,
  TransactionNotFoundError,
  type Hex,
  type PublicClient,
} from "viem";
import type { TxLookup } from "@blink/ports";
import { fetchUntil } from "./rpc-fetch.js";

const LOOKUP_TIMEOUT_MS = 10_000;

/** Only the node's own "no such transaction" is a no; every other failure is thrown. */
export function viemTxLookup(
  client: Pick<PublicClient, "getTransaction">,
): TxLookup {
  return {
    async exists(txHash) {
      try {
        await client.getTransaction({ hash: txHash as Hex });
        return true;
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return false;
        throw error;
      }
    },
  };
}

/**
 * The lookup over a plain JSON-RPC endpoint. Without an endpoint every lookup fails. One lookup is one
 * call: the caller gets a retryable answer, and a node that limits us must not be asked four times.
 * It ends after ten seconds, also when the node stops halfway through its answer.
 */
export const rpcTxLookup = (rpcUrl: string | undefined): TxLookup =>
  rpcUrl
    ? viemTxLookup(
        createPublicClient({
          transport: http(rpcUrl, {
            retryCount: 0,
            timeout: 0,
            fetchFn: fetchUntil(() => AbortSignal.timeout(LOOKUP_TIMEOUT_MS)),
          }),
        }),
      )
    : {
        exists: async () => {
          throw new Error("RPC_NOT_CONFIGURED");
        },
      };
