import type { createBlinkClient } from "../../packages/client/src/index.ts";
import { waitFor } from "../../scripts/alpha/platform.ts";
import type { Anvil } from "./anvil.ts";

/**
 * Moves the chain clock of a local alpha platform (scripts/alpha/platform.ts) to `seconds`, and returns
 * once the API's index holds a block of that time: until then the index counts as stale and writes are
 * refused. The database clock and the host's stay where they are.
 */
export async function jumpChainTo(
  { anvil, client, pollMs = 500 }: { anvil: Anvil; client: Pick<ReturnType<typeof createBlinkClient>, "getDeployment">; pollMs?: number },
  seconds: bigint,
) {
  const head = () => anvil.publicClient.getBlock();
  // Anvil refuses a timestamp behind its head, and a heartbeat block can pass one that is near.
  if ((await head()).timestamp < seconds - 2n) {
    await anvil.setNextTimestamp(seconds);
    await anvil.mine();
  }
  await waitFor("chain time " + seconds, async () => (await head()).timestamp >= seconds, 60_000, 250);
  const { number } = await head();
  await waitFor(
    `the index at block ${number} after a chain jump`,
    async () => {
      const { index } = await client.getDeployment();
      return !index.stale && BigInt(index.indexedBlock) >= number;
    },
    120_000,
    pollMs,
  );
}
