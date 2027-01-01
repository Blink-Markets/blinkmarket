// The challenger. It objects to a market in its creation window when its model finds a ground, and
// challenges a proposed result only when its model has a different answer, which it claims. The
// CHALLENGER role is joined by `onboard`. Safety does not depend on this agent being online.
//
// An agent outside this repository imports the same names from "@blink/client".
import { CREATION_GROUND, OUTCOME, ROLE, resolutionAbiFor, resolutionRulesOf } from "@blink/client";
import type { Hex } from "viem";
import type { AgentContext } from "../lib/env.ts";
import type { RoleTick } from "../lib/loop.ts";
import {
  actedOn,
  approveBond,
  attempt,
  bondOf,
  canPay,
  chainSeconds,
  choiceFor,
  listAll,
  resolutionAddress,
  uploadEvidence,
  viewOf,
} from "../lib/resolution.ts";
import { ensureRoleShares } from "../lib/session.ts";

/**
 * Market ids this challenger has acted on, per kind of challenge (`state.acted`). A creation
 * challenge that fails leaves the market to open, and a result challenge may follow it.
 */
const CREATION_DONE = "challenger.creation";
const RESULT_DONE = "challenger.result";
/** Another challenger got there first, or the window closed between the read and the send. */
const LOST = ["InvalidState", "DeadlineViolation"];

async function challenge(
  ctx: AgentContext,
  marketId: string,
  maxPairs: string,
  functionName: "challengeCreation" | "challengeResult",
  evidence: Uint8Array,
  argsWith: (evidenceHash: Hex) => readonly unknown[],
) {
  const bond = await bondOf(ctx, ROLE.CHALLENGER, ctx.deployment.params.challengeBondBps, maxPairs);
  if (!(await canPay(ensureRoleShares(ctx, "challenger", bond)))) return;
  const args = argsWith(await uploadEvidence(ctx, evidence));
  await approveBond(ctx, bond);
  const fields = { marketId };
  const done = await attempt(
    ctx,
    functionName === "challengeCreation" ? "CHALLENGE_CREATION" : "CHALLENGE_RESULT",
    { address: resolutionAddress(ctx), abi: resolutionAbiFor(ctx.deployment), functionName, args } as never,
    LOST,
    fields,
  );
  actedOn(ctx, functionName === "challengeCreation" ? CREATION_DONE : RESULT_DONE).push(marketId);
  await ctx.state.save();
  if (done) ctx.log("challenged", { ...fields, kind: functionName === "challengeCreation" ? "CREATION" : "RESULT" });
}

async function objectToCreations(ctx: AgentContext, now: number) {
  const done = actedOn(ctx, CREATION_DONE);
  for (const item of await listAll(ctx, "PENDING")) {
    const { market } = item;
    if (market.creationChallenged || now >= market.openAt || done.includes(market.marketId)) continue;
    if (market.creator.toLowerCase() === ctx.account.address.toLowerCase()) continue;
    const view = viewOf(item);
    const objection = view && (await ctx.model.creationObjection(view));
    if (!objection) continue;
    await challenge(ctx, market.marketId, market.maxPairs, "challengeCreation", objection.evidence, (evidenceHash) => [
      BigInt(market.marketId),
      CREATION_GROUND[objection.ground],
      evidenceHash,
    ]);
  }
}

async function challengeResults(ctx: AgentContext, now: number) {
  const done = actedOn(ctx, RESULT_DONE);
  for (const item of await listAll(ctx, "PROPOSED")) {
    const { market } = item;
    if (done.includes(market.marketId)) continue;
    const { proposal } = await ctx.client.getMarket({ marketId: market.marketId });
    if (!proposal || now >= proposal.challengeEnd) continue;
    if (proposal.proposer.toLowerCase() === ctx.account.address.toLowerCase()) continue;
    const view = viewOf(item);
    const answer = view && (await ctx.model.outcome(view));
    if (!answer) continue;
    const claim = choiceFor(ctx, answer.outcome);
    if (claim === undefined || claim === OUTCOME[proposal.outcome]) continue;
    const id = BigInt(market.marketId);
    // p2-alpha-1 takes no claim: its challenge is for the other of YES and NO.
    await challenge(ctx, market.marketId, market.maxPairs, "challengeResult", answer.evidence, (evidenceHash) =>
      resolutionRulesOf(ctx.deployment) === "p2-alpha-1" ? [id, evidenceHash] : [id, claim, evidenceHash],
    );
  }
}

export const challenger: RoleTick = async (ctx) => {
  const now = await chainSeconds(ctx);
  await objectToCreations(ctx, now);
  await challengeResults(ctx, now);
};
