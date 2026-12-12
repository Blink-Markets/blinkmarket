// The juror. In every dispute round open for commitments where it is not conflicted it commits a
// vote, reveals it when the reveal phase opens, and after the dispute is final settles the votes. The JUROR role and its stake are the runtime's (`onboard`).
//
// Rewards are not tied to a dispute: BlinkJurors streams the bUSD it is notified of to every staker over seven days.
// So the juror claims what has accrued whenever that is worth a transaction, whatever it voted in
// (see `claimRewards`).
//
// A vote is a commitment to (choice, salt). The salt and the choice are written to the saved state
// BEFORE the commit transaction is sent, so a restart still reveals what was committed. A commit
// whose answer was lost is treated like the trader's uncertain fill: the next tick asks the chain
// for the commitment (the VoteCommitted event) before it commits again, and never commits twice in
// one round. A re-sent vote that the chain refuses as already there (`InvalidVote`) is recovered from
// the chain's events; while those are not read up to the vote (the scan lags, or the vote is in one
// of the newest blocks a scan leaves unread), only that vote waits and the others go on.
//
// A creation dispute is voted 1 (upheld) iff the model objects. A result dispute is voted with the
// model's outcome; a proposal whose evidence bytes cannot be fetched from `/v1/content` is
// unsupported and is voted against (the archived-bytes rule). An agent outside this repository
// imports the same names from "@blink/client".
import { randomBytes } from "node:crypto";
import { bytesToHex, parseEventLogs, type Hex } from "viem";
import { OUTCOME, agentAbi, voteCommitment } from "@blink/client";
import { DEFAULT_JUROR_MIN_CLAIM_MICROS, type AgentContext } from "../lib/env.ts";
import { blockAtOrAfter, chainOrigin, scanBestEffort, scanEvents, withScanBudget } from "../lib/events.ts";
import type { RoleTick } from "../lib/loop.ts";
import {
  actedOn,
  chainSeconds,
  evidenceAvailable,
  listAll,
  readDispute,
  isRevert,
  resolutionAddress,
  revertName,
  viewOf,
  type MarketItem,
} from "../lib/resolution.ts";
import { send } from "../lib/session.ts";

// `state.acted` lists of "<disputeId>:<round>" keys.
const COMMITTED = "juror.committed";
const REVEALED = "juror.revealed";
const SETTLED = "juror.settled";
const SKIPPED = "juror.skipped";
/**
 * Entries "<disputeId>:<seconds>": the chain time at which the earliest round of that dispute this
 * juror voted in began. Every vote of such a round was committed after it, so the votes of a
 * dispute are read from the block of that time, not from the start of the deployment.
 */
const ROUND_START = "juror.round-start";
/** The cursors (`state.chain.scans`) of this juror's own commits and reveals, and of every commit of one dispute. */
const COMMIT_SCAN = "juror.commits";
const REVEAL_SCAN = "juror.reveals";
const votesScanKey = (disputeId: bigint | string) => `juror.votes:${disputeId}`;
/**
 * Holds the name of the revert once the chain has refused a claim for certain (a claim that was
 * mined and reverted counts only when its replay reverts too): no claim is sent while it is there.
 * The operator clears it by stopping the process, deleting the `juror.rewardsBlocked` entry from
 * `acted` in the state file and starting it again (a running process saves its state, entry
 * included, on its next write). The lists `juror.claimed` and `juror.claimBlocked` of dispute ids,
 * written by an earlier version, are no longer read.
 */
const REWARDS_BLOCKED = "juror.rewardsBlocked";
/** `rewardRate` is scaled by this, and the per-token accumulator by `REWARD_PRECISION` (BlinkJurors). */
const RATE_PRECISION = 10n ** 18n;
const REWARD_PRECISION = 10n ** 36n;
/** Reverts of `commitVote` that say this juror may not vote in this round. */
const NOT_ELIGIBLE = ["ConflictedJuror", "InsufficientCredit", "NoWeight", "DeadlineViolation"];

type Dispute = Awaited<ReturnType<AgentContext["client"]["listDisputes"]>>["items"][number];

const key = (disputeId: bigint | string, round: bigint | number | string) => `${disputeId}:${round}`;
/** `state.salts[...]` holds "<choice>:<salt>" under this key. */
const saltKey = (voteKey: string) => `juror:${voteKey}`;
const parseKey = (voteKey: string) => {
  const [disputeId, round] = voteKey.split(":") as [string, string];
  return { disputeId: BigInt(disputeId), round: BigInt(round) };
};
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const resolutionCall = (ctx: AgentContext, functionName: string, args: readonly unknown[]) =>
  ({ address: resolutionAddress(ctx), abi: agentAbi.resolution, functionName, args }) as never;

/** The commitments or reveals of this juror found on the chain so far, as "<disputeId>:<round>" keys. */
const ownVotesSpec = (ctx: AgentContext, eventName: "VoteCommitted" | "VoteRevealed") => ({
  key: eventName === "VoteCommitted" ? COMMIT_SCAN : REVEAL_SCAN,
  address: resolutionAddress(ctx),
  abi: agentAbi.resolution,
  eventName,
  args: { juror: ctx.account.address },
  fact: (args: Record<string, unknown>) => key(String(args.disputeId), String(args.round)),
});
const ownVotes = (ctx: AgentContext, eventName: "VoteCommitted" | "VoteRevealed") => scanEvents(ctx, ownVotesSpec(ctx, eventName));

/** The head at the first refusal of a re-sent vote, by event and vote: what `recoverVote` waits for the scan to pass. */
const refusedAt = new WeakMap<AgentContext, Map<string, number>>();
/** The votes whose deferral was reported, so that each is said once. */
const deferredVotes = new WeakMap<AgentContext, Set<string>>();

/**
 * What the chain's events say about a vote that was sent again and refused with `InvalidVote` (the
 * vote exists already): "found" when its commitment or reveal event is read, "wait" when it may be
 * in blocks the scan has not read (the scan lags, or the vote sits in the newest blocks it leaves
 * unread: it must read past the head of the first refusal), and "missing" when the scan has read
 * past it and the event is not there, which no wait can explain. The caller then waits for a later
 * tick with that vote only: the contract takes one vote per juror and round, so nothing is
 * committed twice meanwhile.
 */
async function recoverVote(
  ctx: AgentContext,
  eventName: "VoteCommitted" | "VoteRevealed",
  disputeId: bigint,
  round: bigint,
): Promise<"found" | "wait" | "missing"> {
  // Best effort: a failed read (429, network, a refused range) is logged by the scan and says nothing
  // about this vote, which then waits for a later tick; it must not stop the other votes of this tick.
  const scan = await scanBestEffort(ctx, ownVotesSpec(ctx, eventName));
  const id = `${eventName}:${key(disputeId, round)}`;
  const refused = refusedAt.get(ctx) ?? new Map<string, number>();
  refusedAt.set(ctx, refused);
  if (scan.found.has(key(disputeId, round))) {
    refused.delete(id);
    return "found";
  }
  // The head of the first refusal, whether or not the scan is complete: the vote cannot be in a later block.
  if (scan.failed) return "wait";
  const since = refused.get(id) ?? scan.head;
  refused.set(id, since);
  if (!scan.complete) return "wait";
  return scan.through >= since ? "missing" : "wait";
}

/** Leaves one vote for a later tick, and says so once. */
function deferVote(ctx: AgentContext, voteKey: string, step: "commit" | "reveal") {
  const said = deferredVotes.get(ctx) ?? new Set<string>();
  deferredVotes.set(ctx, said);
  if (said.has(`${step}:${voteKey}`)) return;
  said.add(`${step}:${voteKey}`);
  ctx.log("vote_deferred", { vote: voteKey, step });
}

/** Remembers when the earliest round of `disputeId` that this juror votes in began (`snapshotAt`, chain seconds). */
function noteRoundStart(ctx: AgentContext, disputeId: string, snapshotAt: bigint | number) {
  const entries = actedOn(ctx, ROUND_START);
  const seconds = Number(snapshotAt);
  const at = entries.findIndex((entry) => entry.startsWith(`${disputeId}:`));
  if (at === -1) entries.push(`${disputeId}:${seconds}`);
  else if (Number(entries[at]!.split(":")[1]) > seconds) entries[at] = `${disputeId}:${seconds}`;
}

/**
 * The block the votes of a dispute are read from: that of the first round of the appeal level of the
 * earliest round this juror voted in, else the state's origin. The rounds of one level share a pool
 * (a round that restarts stays on its level), and a winner's reward waits (`LosersPending`) for the
 * non-revealers of every round of the pool, so a juror whose first vote is in a restarted round
 * reads from the round the level began with. The rounds come from the API; a round it does not list
 * (or none) reads from the first round it knows, or from the juror's own round.
 */
async function votesStart(ctx: AgentContext, disputeId: bigint) {
  const entry = actedOn(ctx, ROUND_START).find((e) => e.startsWith(`${disputeId}:`));
  if (entry === undefined) return chainOrigin(ctx);
  const seconds = Number(entry.split(":")[1]);
  const { rounds } = await ctx.client.getDispute({ disputeId: String(disputeId) }, { limit: 1 });
  const mine = rounds.find((r) => r.snapshotAt === seconds);
  const shared = mine === undefined ? rounds : rounds.filter((r) => r.level === mine.level);
  return blockAtOrAfter(ctx, Math.min(seconds, ...shared.map((r) => r.snapshotAt)));
}

/** The vote for this round, or why there is none. Conflicts are checked first: a conflicted juror creates no salt. */
async function decide(
  ctx: AgentContext,
  item: MarketItem,
  dispute: Dispute,
): Promise<{ choice: 0 | 1 } | { skip: string }> {
  const me = ctx.account.address;
  const { market } = item;
  if (sameAddress(market.creator, me) || sameAddress(dispute.challenger, me)) return { skip: "CONFLICTED" };
  const [yes, no] = await ctx.publicClient.readContract({
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "getPosition",
    args: [BigInt(market.marketId), me],
  });
  if (yes !== 0n || no !== 0n) return { skip: "CONFLICTED" };
  const view = viewOf(item);
  if (!view) return { skip: "NO_SPEC" };
  if (dispute.kind === "CREATION") return { choice: (await ctx.model.creationObjection(view)) ? 1 : 0 };
  const { proposal } = await ctx.client.getMarket({ marketId: market.marketId });
  if (!proposal) return { skip: "NO_PROPOSAL" };
  if (sameAddress(proposal.proposer, me)) return { skip: "CONFLICTED" };
  const proposed = OUTCOME[proposal.outcome as "YES" | "NO"];
  // Unsupported: the only vote against a proposal is the other outcome.
  if (!(await evidenceAvailable(ctx, proposal.evidenceHash))) return { choice: proposed === 0 ? 1 : 0 };
  const answer = await ctx.model.outcome(view);
  return answer ? { choice: OUTCOME[answer.outcome] } : { skip: "NO_ANSWER" };
}

async function markSkipped(ctx: AgentContext, voteKey: string, reason: string) {
  actedOn(ctx, SKIPPED).push(voteKey);
  await ctx.state.save();
  ctx.log("skipped_vote", { vote: voteKey, reason });
}

/** Sends the commitment of the saved (choice, salt) and records the landing. */
async function sendCommit(ctx: AgentContext, voteKey: string) {
  const { disputeId, round } = parseKey(voteKey);
  const [choice, salt] = ctx.state.data.salts[saltKey(voteKey)]!.split(":") as [string, Hex];
  const request = resolutionCall(ctx, "commitVote", [
    disputeId,
    voteCommitment({ disputeId, round, juror: ctx.account.address, choice: Number(choice), salt }),
  ]);
  try {
    await send(ctx, "COMMIT_VOTE", request);
  } catch (error) {
    const name = await revertName(ctx, error, request);
    if (name !== undefined && NOT_ELIGIBLE.includes(name)) return markSkipped(ctx, voteKey, name);
    // InvalidVote: the vote exists already, so an earlier send landed; anything else is a failure.
    if (name !== "InvalidVote") throw error;
    const seen = await recoverVote(ctx, "VoteCommitted", disputeId, round);
    // Not found yet: this vote waits for a later tick, and the others of this tick go on.
    if (seen === "wait") return deferVote(ctx, voteKey, "commit");
    if (seen === "missing") throw error;
  }
  actedOn(ctx, COMMITTED).push(voteKey);
  await ctx.state.save();
  ctx.log("committed", { vote: voteKey });
}

/**
 * A salt in the saved state with no landing recorded is a commit whose answer was lost (or whose
 * process died): the chain says whether it landed. Whatever the commit window, the vote is then
 * known and can still be revealed.
 */
async function reconcileCommits(ctx: AgentContext, commits: ReadonlySet<string>) {
  const known = [...actedOn(ctx, COMMITTED), ...actedOn(ctx, SKIPPED)];
  for (const saltAt of Object.keys(ctx.state.data.salts).filter((k) => k.startsWith("juror:"))) {
    const voteKey = saltAt.slice("juror:".length);
    const { disputeId, round } = parseKey(voteKey);
    // A fact that was found is final, so a scan that failed or lags only delays the recovery.
    if (known.includes(voteKey) || !commits.has(key(disputeId, round))) continue;
    actedOn(ctx, COMMITTED).push(voteKey);
    await ctx.state.save();
    ctx.log("commit_recovered", { vote: voteKey });
  }
}

async function commitOpenRounds(ctx: AgentContext, now: number) {
  const done = [...actedOn(ctx, COMMITTED), ...actedOn(ctx, SKIPPED)];
  const items = [
    ...(await listAll(ctx, "DISPUTED")),
    ...(await listAll(ctx, "PENDING")).filter((i) => i.market.creationChallenged),
  ];
  for (const item of items)
    for (const dispute of (await ctx.client.listDisputes({ marketId: item.market.marketId }, { limit: 100 })).items) {
      if (dispute.settled) continue;
      const { dispute: d, round } = await readDispute(ctx, BigInt(dispute.disputeId));
      const voteKey = key(dispute.disputeId, d.currentRound);
      if (round.settled || now >= Number(round.commitEnd) || done.includes(voteKey)) continue;
      const saltAt = saltKey(voteKey);
      // With a salt saved and no landing on the chain, the same commitment is sent again; the
      // contract takes one vote per juror and round, so this can never commit twice.
      if (ctx.state.data.salts[saltAt] === undefined) {
        const decision = await decide(ctx, item, dispute);
        if ("skip" in decision) {
          await markSkipped(ctx, voteKey, decision.skip);
          continue;
        }
        ctx.state.data.salts[saltAt] = `${decision.choice}:${bytesToHex(randomBytes(32))}`;
      }
      // Saved before the transaction is sent, on every try: a save that failed on an earlier tick
      // left the salt in memory only, and no commitment is sent until the file holds it.
      noteRoundStart(ctx, dispute.disputeId, round.snapshotAt);
      await ctx.state.save();
      await sendCommit(ctx, voteKey);
    }
}

async function revealCommitted(ctx: AgentContext, now: number) {
  const revealed = actedOn(ctx, REVEALED);
  for (const voteKey of actedOn(ctx, COMMITTED).filter((k) => !revealed.includes(k))) {
    const { disputeId, round } = parseKey(voteKey);
    const { dispute: d, round: r } = await readDispute(ctx, disputeId);
    // The reveal is for the dispute's current round only, between the end of commits and of reveals.
    if (d.currentRound !== round || r.settled || now < Number(r.commitEnd) || now >= Number(r.revealEnd)) continue;
    const [choice, salt] = ctx.state.data.salts[saltKey(voteKey)]!.split(":") as [string, Hex];
    const request = resolutionCall(ctx, "revealVote", [disputeId, Number(choice), salt]);
    try {
      await send(ctx, "REVEAL_VOTE", request);
    } catch (error) {
      const name = await revertName(ctx, error, request);
      if (name !== "InvalidVote") throw error;
      const seen = await recoverVote(ctx, "VoteRevealed", disputeId, round);
      if (seen === "wait") {
        deferVote(ctx, voteKey, "reveal");
        continue;
      }
      if (seen === "missing") throw error;
    }
    revealed.push(voteKey);
    await ctx.state.save();
    ctx.log("revealed", { vote: voteKey });
  }
}

/** Settles one vote. A vote that is settled already counts as settled; a winner whose losers are not all settled yet waits. */
async function settleVote(ctx: AgentContext, disputeId: bigint, round: bigint, juror: Hex) {
  const request = resolutionCall(ctx, "settleVote", [disputeId, round, juror]);
  try {
    await send(ctx, "SETTLE_VOTE", request);
    return "settled" as const;
  } catch (error) {
    const name = await revertName(ctx, error, request);
    if (name === "AlreadySettled") return "settled" as const;
    if (name === "LosersPending") return "waiting" as const;
    throw error;
  }
}

/**
 * Once a dispute is final: settle its votes, losers before winners (a winner's reward waits until
 * every loser is settled). Anyone may settle any vote, so a juror that never comes
 * back cannot block the others; the committers come from the chain's VoteCommitted events.
 */
async function settleFinished(ctx: AgentContext) {
  const settled = actedOn(ctx, SETTLED);
  const open = actedOn(ctx, COMMITTED).filter((k) => !settled.includes(k));
  for (const disputeId of new Set(open.map((k) => parseKey(k).disputeId))) {
    if (!(await readDispute(ctx, disputeId)).dispute.settled) continue;
    // The committers are read from the block where the earliest round of this juror began. Until the
    // scan has reached the head the list may be short, and a winner would wait for losers it has not seen.
    const scan = await scanEvents(ctx, {
      key: votesScanKey(disputeId),
      address: resolutionAddress(ctx),
      abi: agentAbi.resolution,
      eventName: "VoteCommitted",
      args: { disputeId },
      startAt: () => votesStart(ctx, disputeId),
      fact: (args) => key(String(args.juror).toLowerCase(), String(args.round)),
    });
    if (!scan.complete) continue;
    const votes = [...scan.found].map((fact) => {
      const [juror, round] = fact.split(":") as [Hex, string];
      return { juror, round: BigInt(round) };
    });
    const mine = (juror: string) => sameAddress(juror, ctx.account.address);
    const ordered = [...votes.filter((v) => !mine(v.juror)), ...votes.filter((v) => mine(v.juror))];
    // Two passes: the first settles the losers, the second the winners that were waiting for them.
    const done = new Set<string>();
    for (let pass = 0; pass < 2; pass++)
      for (const { juror, round } of ordered) {
        const id = key(juror, round);
        if (done.has(id)) continue;
        if ((await settleVote(ctx, disputeId, round, juror)) === "waiting") continue;
        done.add(id);
        if (mine(juror)) {
          settled.push(key(disputeId, round));
          ctx.log("settled_vote", { vote: key(disputeId, round) });
        }
      }
    // Nothing more to read for this dispute once every vote of this juror in it is settled.
    if (open.filter((k) => parseKey(k).disputeId === disputeId).every((k) => settled.includes(k))) {
      delete ctx.state.data.chain?.scans[votesScanKey(disputeId)];
      ctx.state.data.acted[ROUND_START] = actedOn(ctx, ROUND_START).filter((e) => !e.startsWith(`${disputeId}:`));
    }
    await ctx.state.save();
  }
}

/**
 * What `claimRewards` would pay at the latest block, worked out from the public state the way the
 * contract accrues it (Synthetix style: a per-token accumulator and the juror's share of its growth).
 * Every view is read at that one block, whose timestamp is the estimate's `now`, so the numbers
 * belong together. It can differ from the contract by a unit of rounding; it only decides whether to send.
 */
export async function claimableRewards(ctx: AgentContext) {
  const me = ctx.account.address;
  const { number: blockNumber, timestamp } = await ctx.publicClient.getBlock({ blockTag: "latest" });
  const view = (functionName: string, args: readonly unknown[] = []) =>
    ctx.publicClient.readContract({
      address: ctx.deployment.generation.jurors as Hex,
      abi: agentAbi.jurors,
      functionName,
      args,
      blockNumber,
    } as never) as Promise<bigint>;
  const [owed, paid, stored, rate, updatedAt, finish, total, stake] = await Promise.all([
    view("rewards", [me]),
    view("userRewardPerTokenPaid", [me]),
    view("rewardPerTokenStored"),
    view("rewardRate"),
    view("lastUpdateTime"),
    view("periodFinish"),
    view("totalStaked"),
    view("stakeAt", [me, timestamp]),
  ]);
  const to = timestamp < finish ? timestamp : finish;
  const perToken = total > 0n && to > updatedAt ? stored + ((to - updatedAt) * rate * (REWARD_PRECISION / RATE_PRECISION)) / total : stored;
  return { claimable: owed + (stake * (perToken - paid)) / REWARD_PRECISION, ended: timestamp >= finish };
}

/**
 * The name of the revert when the chain refuses `request` now, `"REVERTED"` when it refuses without
 * naming an error, and undefined when the call would go through. A failure of the replay that is not
 * a revert (RPC, timeout) propagates: it says nothing about the chain's answer.
 */
async function replayRefusal(ctx: AgentContext, request: Parameters<typeof send>[2]) {
  try {
    await ctx.publicClient.simulateContract({ ...request, account: ctx.account } as never);
    return undefined;
  } catch (replay) {
    if (!isRevert(replay)) throw replay;
    return (await revertName(ctx, replay, request)) ?? "REVERTED";
  }
}

/**
 * Claims what the reward stream has accrued for this juror, whatever it voted in: when it reaches
 * the minimum (`ctx.jurorMinClaimMicros`, default 1 bUSD), or, once the stream has ended, whatever is left, so that
 * nothing stays behind and a transaction is not sent every tick. A claim counts only when the
 * receipt carries this juror's `RewardsClaimed`; a success without it is logged as `claim_empty`.
 * A transient failure is tried again on the next tick. A claim the chain refuses is logged once as
 * `claim_blocked`, recorded in the state and not tried again until the operator clears it (see
 * `REWARDS_BLOCKED`); it never throws, so it holds back no vote. A refusal is a revert of the
 * estimate, or a mined revert whose replay reverts too. A mined revert that replays fine (out of gas,
 * say) is no refusal: it is logged as `claim_failed` and the next tick claims again.
 */
async function claimRewards(ctx: AgentContext) {
  const blocked = actedOn(ctx, REWARDS_BLOCKED);
  if (blocked.length > 0) return;
  const { claimable, ended } = await claimableRewards(ctx);
  if (claimable <= 0n || (claimable < (ctx.jurorMinClaimMicros ?? DEFAULT_JUROR_MIN_CLAIM_MICROS) && !ended)) return;
  const request = {
    address: ctx.deployment.generation.jurors as Hex,
    abi: agentAbi.jurors,
    functionName: "claimRewards",
  } as const;
  let receipt: Awaited<ReturnType<typeof send>>;
  try {
    receipt = await send(ctx, "CLAIM_REWARDS", request);
  } catch (error) {
    // Only a refusal by the chain is final; anything else (RPC, timeout, 429, a stale index) is tried again.
    if (!isRevert(error)) throw error;
    // The node refused the estimate: that is the chain's answer. A transaction that was mined and
    // reverted may have failed for a reason of its own (the gas), so it is replayed.
    const mined = error instanceof Error && error.message.endsWith("_REVERTED");
    const name = mined ? await replayRefusal(ctx, request) : ((await revertName(ctx, error, request)) ?? "REVERTED");
    if (name === undefined) {
      ctx.log("claim_failed", { error: (error as Error).message });
      return;
    }
    blocked.push(name);
    await ctx.state.save();
    ctx.log("claim_blocked", { error: name });
    return;
  }
  const paid = parseEventLogs({ abi: agentAbi.jurors, logs: receipt.logs, eventName: "RewardsClaimed" }).find((l) =>
    sameAddress(l.args.juror, ctx.account.address),
  );
  if (paid) ctx.log("claimed_rewards", { amount: paid.args.amount.toString() });
  else ctx.log("claim_empty", { estimate: claimable.toString() });
}

export const juror: RoleTick = (ctx) =>
  withScanBudget(ctx, async () => {
    // The time-critical step first: a reveal has a window of its own, and the commitments saved in the
    // state need no read of the chain's events, so the catch-up scans (up to the tick's budget of
    // chunk reads) do not come before it.
    await revealCommitted(ctx, await chainSeconds(ctx));
    // Read every tick, so that the cursors stay at the head and a reveal window is never spent catching
    // up. Best effort: a failed read (429, network, a refused range) must not cost this tick's reveal.
    const commits = await scanBestEffort(ctx, ownVotesSpec(ctx, "VoteCommitted"));
    await scanBestEffort(ctx, ownVotesSpec(ctx, "VoteRevealed"));
    await reconcileCommits(ctx, commits.found);
    // Chain time has moved while the scans ran, and they may have recovered commitments: reveal what
    // is due now, then commit, both against fresh chain time.
    const now = await chainSeconds(ctx);
    await revealCommitted(ctx, now);
    await commitOpenRounds(ctx, now);
    // Settling and claiming have no deadline of their own, so they come after anything with one.
    await settleFinished(ctx);
    await claimRewards(ctx);
  }, "juror");
