// What an account holds in a market, and whether this agent has something to redeem there. The current contracts leave claims without shares after a sale or
// a merge, and refuse the vote of an account that holds one; p2-alpha-1 has shares only.
import { marketsAbiFor, resolutionRulesOf } from "@blink/client";
import type { Hex } from "viem";
import type { AgentContext } from "./env.ts";

/**
 * The shares an account holds on one side, and the cost of its open shares without its claims, at one block. Only the current
 * contracts have a cost.
 */
export async function holdingOf(ctx: AgentContext, marketId: string, account: string, side: "YES" | "NO") {
  const blockNumber = await ctx.publicClient.getBlockNumber({ cacheTime: 0 });
  const read = <T>(functionName: string) =>
    ctx.publicClient.readContract({
      address: ctx.deployment.generation.markets as Hex,
      abi: marketsAbiFor(ctx.deployment),
      functionName,
      args: [BigInt(marketId), account as Hex],
      blockNumber,
    }) as Promise<T>;
  const [shares, claims, refund] = await Promise.all([
    read<readonly [bigint, bigint]>("getPosition"),
    read<readonly [bigint, bigint]>("positionClaims"),
    read<bigint>("positionCost"),
  ]);
  return { held: shares[side === "YES" ? 0 : 1], cost: refund - claims[0] };
}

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
