import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { proposer } from "../examples/agents/src/roles/proposer.ts";

// BlinkResolution.appeal reverts unless the new round can end and still be settled before the hard
// deadline, so the proposer agent must not ask its model, or approve a bond, from that point on.

const ADDRESS = "0x" + "34".repeat(20);
const HARD_DEADLINE = 10_000;
const PARAMS = { commitSeconds: 30, revealSeconds: 40, appealSeconds: 50, maxRounds: 3 };
const NEEDED = PARAMS.commitSeconds + PARAMS.revealSeconds + PARAMS.appealSeconds;

/** How often the model was asked to appeal a lost round, in one tick at chain time `now`. */
async function appealsConsidered(now: number): Promise<number> {
  let asked = 0;
  await proposer({
    account: { address: ADDRESS },
    deployment: { params: PARAMS, generation: { resolution: "0x" + "56".repeat(20) }, contracts: {}, startBlock: "0" },
    state: { data: { acted: {} }, save: async () => {} },
    log: () => {},
    client: {
      listMarkets: async ({ state }: { state: string }) => ({
        items: state === "DISPUTED" ? [{ market: { marketId: "1", hardDeadline: HARD_DEADLINE }, spec: { ok: true, spec: {} } }] : [],
        next: null,
      }),
      getMarket: async () => ({ proposal: { proposer: ADDRESS, outcome: "YES" } }),
      listDisputes: async () => ({ items: [{ disputeId: "1", kind: "RESULT", settled: false }] }),
    },
    publicClient: {
      getBlock: async () => ({ timestamp: BigInt(now) }),
      getBlockNumber: async () => 1_000n,
      getContractEvents: async () => [],
      // The round settled on NO (1), against the proposal, and its appeal window is still open.
      readContract: async () => [
        { appealRound: 0, lastBond: 1n },
        { settled: true, restarted: false, leadingChoice: 1, appealEnd: BigInt(HARD_DEADLINE) },
      ],
    },
    model: { appeal: async () => (asked++, false) },
  } as unknown as AgentContext);
  return asked;
}

test("the proposer considers an appeal only while its round can still be settled before the hard deadline", async () => {
  assert.equal(await appealsConsidered(HARD_DEADLINE - NEEDED - 1), 1);
  assert.equal(await appealsConsidered(HARD_DEADLINE - NEEDED), 0);
});
