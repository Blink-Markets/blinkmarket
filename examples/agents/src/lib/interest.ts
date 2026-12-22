// Whether this agent has something to redeem in a market. The current contracts leave claims without shares after a sale or
// a merge, and refuse the vote of an account that holds one; p2-alpha-1 has shares only.
import { marketsAbiFor, resolutionRulesOf } from "@blink/client";
import type { Hex } from "viem";
import type { AgentContext } from "./env.ts";

export async function hasInterest(ctx: AgentContext, marketId: string): Promise<boolean> {
  const live = resolutionRulesOf(ctx.deployment) === "p2-alpha-1";
  const answer = await ctx.publicClient.readContract({
    address: ctx.deployment.generation.markets as Hex,
    abi: marketsAbiFor(ctx.deployment),
    functionName: live ? "getPosition" : "hasInterest",
    args: [BigInt(marketId), ctx.account.address],
  });
  return Array.isArray(answer) ? answer.some((shares) => shares !== 0n) : answer === true;
}
