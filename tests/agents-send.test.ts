import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { isRevert } from "../examples/agents/src/lib/resolution.ts";
import { send } from "../examples/agents/src/lib/session.ts";

// Gas is estimated for the agent with headroom; only `reverted` is the chain's final refusal.
const account = { address: "0x" + "34".repeat(20) };

const sendWith = (status: unknown) =>
  send(
    {
      account,
      walletClient: { writeContract: async (request: unknown) => {
        assert.deepEqual(request, { gas: 153_784n });
        return "0x" + "ab".repeat(32);
      } },
      publicClient: {
        estimateContractGas: async (request: unknown) => {
          assert.deepEqual(request, { account });
          return 123_027n;
        },
        waitForTransactionReceipt: async () => ({ status, logs: [] }),
      },
    } as unknown as AgentContext,
    "CLAIM_REWARDS",
    {} as never,
  );

test("claimRewards adds gas for the timestamp cliff on top of the 25 percent headroom", async () => {
  await send(
    {
      account,
      walletClient: { writeContract: async (request: unknown) => {
        assert.deepEqual(request, { functionName: "claimRewards", gas: 153_784n + 120_000n });
        return "0x" + "ab".repeat(32);
      } },
      publicClient: {
        estimateContractGas: async () => 123_027n,
        waitForTransactionReceipt: async () => ({ status: "success", logs: [] }),
      },
    } as unknown as AgentContext,
    "CLAIM_REWARDS",
    { functionName: "claimRewards" } as never,
  );
});

const sentGas = async (functionName: string) => {
  let gas: unknown;
  await send(
    {
      account,
      walletClient: { writeContract: async (request: { gas: unknown }) => {
        gas = request.gas;
        return "0x" + "ab".repeat(32);
      } },
      publicClient: {
        estimateContractGas: async () => 123_027n,
        waitForTransactionReceipt: async () => ({ status: "success", logs: [] }),
      },
    } as unknown as AgentContext,
    "SEND",
    { functionName } as never,
  );
  return gas;
};

test("a stake adds gas for the booking of the reward stream", async () => {
  assert.equal(await sentGas("stake"), 153_784n + 150_000n);
});

test("another function gets only the 25 percent headroom", async () => {
  assert.equal(await sentGas("register"), 153_784n);
});

test("a success receipt is returned", async () => {
  assert.deepEqual(await sendWith("success"), { status: "success", logs: [] });
});

test("a reverted receipt is a revert", async () => {
  await assert.rejects(sendWith("reverted"), (e) => (e as Error).message === "CLAIM_REWARDS_REVERTED" && isRevert(e));
});

test("a missing or unknown status is a distinct error that is not a revert", async () => {
  for (const status of [undefined, "pending", 0])
    await assert.rejects(
      sendWith(status),
      (e) => (e as Error).message === "CLAIM_REWARDS_RECEIPT_UNKNOWN" && !isRevert(e),
      String(status),
    );
});
