// The proposer. After a market closes it proposes the outcome its model computes, with the evidence
// bytes archived in the content store, and posts the bond. When a dispute round goes against its
// proposal it appeals if its model says so (once per dispute). The PROPOSER role is joined by
// `onboard`.
//
// The platform only stores the evidence; it never proposes. An agent outside this repository
// imports the same names from "@blink/client".
import { OUTCOME, ROLE, resolutionAbiFor, resolutionRulesOf } from "@blink/client";
import type { AgentContext } from "../lib/env.ts";
import { confirmedHead, scanBestEffort, scanEvents, withScanBudget } from "../lib/events.ts";
import { isBackoff, logTickError, type RoleTick } from "../lib/loop.ts";
import {
  actedOn,
  approveBond,
  attempt,
  bondOf,
  canPay,
  chainSeconds,
  choiceFor,
  listAll,
  readDispute,
  resolutionAddress,
  uploadEvidence,
  viewOf,
} from "../lib/resolution.ts";
import { ensureRoleShares, ensureVaultShares } from "../lib/session.ts";

/** Market ids this proposer has proposed on, and dispute ids it has appealed (`state.acted`). */
const PROPOSED = "proposer.proposed";
const APPEALED = "proposer.appealed";
const APPEAL_INTENT = "proposer.appeal-intent";
/** The cursor of this proposer's own `Appealed` events (`state.chain.scans`); its facts are dispute ids. */
const APPEAL_SCAN = "proposer.appeals";

/** Proposes on the due markets. `aside` is what a proposal must leave: the bond of an appeal that failed this tick. */
async function proposeDue(ctx: AgentContext, now: number, aside: bigint) {
  const proposed = actedOn(ctx, PROPOSED);
  for (const item of await listAll(ctx, "OPEN")) {
    const { market } = item;
    // An OPEN market has no proposal: proposing moves it to PROPOSED.
    if (now < market.closeAt || now >= market.proposalDeadline || proposed.includes(market.marketId)) continue;
    const view = viewOf(item);
    const answer = view && (await ctx.model.outcome(view));
    if (!answer) continue;
    const choice = choiceFor(ctx, answer.outcome);
    if (choice === undefined) continue;
    const evidenceHash = await uploadEvidence(ctx, answer.evidence);
    const bond = await bondOf(ctx, ROLE.PROPOSER, ctx.deployment.params.proposerBondBps, market.maxPairs);
    if (!(await canPay(ensureRoleShares(ctx, "proposer", bond + aside)))) continue;
    await approveBond(ctx, bond);
    const fields = { marketId: market.marketId };
    const done = await attempt(
      ctx,
      "PROPOSE",
      {
        address: resolutionAddress(ctx),
        abi: resolutionAbiFor(ctx.deployment),
        functionName: "propose",
        args: [BigInt(market.marketId), choice, evidenceHash, `/v1/content/${evidenceHash}`],
      },
      ["InvalidState"],
      fields,
    );
    // Lost to another proposer or not, this market is not this agent's to propose on again.
    proposed.push(market.marketId);
    await ctx.state.save();
    if (done) ctx.log("proposed", { ...fields, outcome: answer.outcome, evidenceHash });
  }
}

/** The disputes this proposer has appealed on the chain, as far as the scan has read. */
const appealsSpec = (ctx: AgentContext) => ({
  key: APPEAL_SCAN,
  address: resolutionAddress(ctx),
  abi: resolutionAbiFor(ctx.deployment),
  eventName: "Appealed",
  args: { appellant: ctx.account.address },
  fact: (args: Record<string, unknown>) => String(args.disputeId),
});
const scanAppeals = (ctx: AgentContext, upTo: number) => scanEvents(ctx, appealsSpec(ctx), { upTo });

/**
 * Appeals a settled round that went against this agent's proposal, once per dispute, while the appeal window is open.
 * `keep.aside` holds the bond of an appeal from when it is payable until the node has it.
 */
async function appealLost(ctx: AgentContext, now: number, keep: { aside: bigint }) {
  const appealed = actedOn(ctx, APPEALED);
  const { params } = ctx.deployment;
  // Read every tick, so that the cursor stays at the head and an appeal window is never spent catching
  // up. Best effort: a failed read must not stop the proposals. The scan that gates an appeal (below) still throws.
  await scanBestEffort(ctx, appealsSpec(ctx));
  for (const item of await listAll(ctx, "DISPUTED")) {
    const { market } = item;
    const { proposal } = await ctx.client.getMarket({ marketId: market.marketId });
    if (!proposal || proposal.proposer.toLowerCase() !== ctx.account.address.toLowerCase()) continue;
    const view = viewOf(item);
    for (const dispute of (await ctx.client.listDisputes({ marketId: market.marketId }, { limit: 100 })).items) {
      if (dispute.kind !== "RESULT" || dispute.settled || appealed.includes(dispute.disputeId)) continue;
      // The appeal backs the proposal's own outcome, which the round did not lead with.
      const args =
        resolutionRulesOf(ctx.deployment) === "p2-alpha-1"
          ? [BigInt(dispute.disputeId)]
          : [BigInt(dispute.disputeId), OUTCOME[proposal.outcome]];
      const intents = actedOn(ctx, APPEAL_INTENT);
      const existing = intents.map((value) => JSON.parse(value) as { disputeId: string; nonce: number }).find((value) => value.disputeId === dispute.disputeId);
      // The nonce and the events are read as of the same confirmed block: an appeal that is mined above
      // it is in neither, so it is never taken for an intent whose slot went to another transaction.
      const upTo = await confirmedHead(ctx);
      const nonce = existing && await ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockNumber: BigInt(Math.max(0, upTo)) });
      const appeals = await scanAppeals(ctx, upTo);
      if (appeals.found.has(dispute.disputeId)) {
        appealed.push(dispute.disputeId);
        ctx.state.data.acted[APPEAL_INTENT] = intents.filter((value) => JSON.parse(value).disputeId !== dispute.disputeId);
        await ctx.state.save();
        continue;
      }
      // Whether an appeal of this dispute is on the chain is not known until the scan has reached the confirmed block.
      if (!appeals.complete) continue;
      if (existing && nonce! <= existing.nonce) {
        try {
          await ctx.walletClient.writeContract({ address: resolutionAddress(ctx), abi: resolutionAbiFor(ctx.deployment),
            functionName: "appeal", args, nonce: existing.nonce, gas: 1_000_000n });
        } catch (error) {
          if (!/already known|underpriced|nonce too low|nonce provided .* is lower/i.test(String(error))) {
            keep.aside = (await readDispute(ctx, BigInt(dispute.disputeId))).dispute.lastBond * 2n;
            throw error;
          }
        }
        continue;
      }
      if (existing) {
        ctx.state.data.acted[APPEAL_INTENT] = intents.filter((value) => JSON.parse(value).disputeId !== dispute.disputeId);
        await ctx.state.save();
      }
      const { dispute: d, round } = await readDispute(ctx, BigInt(dispute.disputeId));
      // Lost: the settled round did not lead with the proposed outcome. Restarted rounds are not settled results.
      if (!round.settled || round.restarted || round.leadingChoice === OUTCOME[proposal.outcome]) continue;
      if (now >= Number(round.appealEnd) || d.appealRound + 1 >= params.maxRounds) continue;
      // An appeal starts a round that must end, with appealSeconds left to settle it, before the market's hard deadline.
      if (now + params.commitSeconds + params.revealSeconds + params.appealSeconds >= market.hardDeadline) continue;
      if (!view || !(await ctx.model.appeal(view))) continue;
      // No role check: whoever has posted in this dispute may appeal without the role. A bond that cannot be paid
      // leaves the other appeals and the proposals of this tick to go on; it is asked again next tick.
      if (!(await canPay(ensureVaultShares(ctx, d.lastBond * 2n)))) continue;
      keep.aside = d.lastBond * 2n;
      await approveBond(ctx, d.lastBond * 2n);
      const fields = { marketId: market.marketId, disputeId: dispute.disputeId };
      // A saved intent prevents another appeal while its transaction may still be pending.
      const appealNonce = await ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockTag: "pending" });
      actedOn(ctx, APPEAL_INTENT).push(JSON.stringify({ disputeId: dispute.disputeId, nonce: appealNonce }));
      await ctx.state.save();
      const done = await attempt(
        ctx,
        "APPEAL",
        {
          address: resolutionAddress(ctx),
          abi: resolutionAbiFor(ctx.deployment),
          functionName: "appeal",
          args,
          nonce: appealNonce,
        },
        ["InvalidState", "DeadlineViolation"],
        fields,
      );
      keep.aside = 0n;
      appealed.push(dispute.disputeId);
      ctx.state.data.acted[APPEAL_INTENT] = actedOn(ctx, APPEAL_INTENT).filter((value) => JSON.parse(value).disputeId !== dispute.disputeId);
      await ctx.state.save();
      if (done) ctx.log("appealed", { ...fields, bond: (d.lastBond * 2n).toString() });
    }
  }
}

export const proposer: RoleTick = (ctx) =>
  withScanBudget(ctx, async () => {
    const now = await chainSeconds(ctx);
    // A failing appeal must not keep the due proposals from being sent: it is thrown after them. A backoff is not held.
    let failed: { error: unknown } | undefined;
    const keep = { aside: 0n };
    try {
      await appealLost(ctx, now, keep);
    } catch (error) {
      if (isBackoff(error)) throw error;
      failed = { error };
    }
    try {
      await proposeDue(ctx, now, keep.aside);
    } catch (error) {
      // Only one error goes on to the loop, so the appeal's is logged here.
      if (failed) logTickError(ctx, failed.error);
      throw error;
    }
    if (failed) throw failed.error;
  }, "proposer");
