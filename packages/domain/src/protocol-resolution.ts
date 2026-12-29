import {
  OutcomeName,
  type Choice,
  type FeeBreakdown,
  type ProtocolDispute,
  type FoldParams,
  type ProtocolMarket,
  type ProtocolProposal,
  type ProtocolRound,
  type ProtocolVote,
} from "@blink/schemas";
import {
  add,
  addr,
  fail,
  hash,
  member,
  num,
  str,
  uint,
  type ProtocolEvent,
} from "./protocol-event-args.ts";

export interface ResolutionProjection {
  markets: Map<string, ProtocolMarket>;
  proposals: Map<string, ProtocolProposal>;
  disputes: Map<string, ProtocolDispute>;
  rounds: Map<string, ProtocolRound>;
  votes: Map<string, ProtocolVote>;
  /** The fills of every market, by digest: the fees each address paid are read from them. */
  fills: Map<
    string,
    { marketId: string; maker: string; taker: string; quantity: string; fee: string }
  >;
  /** Each account's fees for sales, which are not among the fills. */
  positions: Map<string, { marketId: string; account: string; saleFeesMicros?: string }>;
}
export const roundKey = (disputeId: string, round: number) =>
  `${disputeId}:${round}`;
export const voteKey = (disputeId: string, round: number, juror: string) =>
  `${disputeId}:${round}:${juror}`;

const legacy = (rules: Pick<FoldParams, "resolutionRules">) => rules.resolutionRules === "p2-alpha-1";
const choiceOf = (e: ProtocolEvent, k: string, rules: FoldParams): Choice => {
  const n = num(e, k);
  return n === 0 || n === 1 || (n === 2 && !legacy(rules))
    ? n
    : fail(e, `invalid choice ${k}`);
};
const disputeOf = (p: ResolutionProjection, e: ProtocolEvent) =>
  p.disputes.get(uint(e, "disputeId").toString()) ??
  fail(e, "unknown dispute");
// The vote and reveal events name the round; only the dispute's current round is open.
function openRound(p: ResolutionProjection, e: ProtocolEvent) {
  const d = disputeOf(p, e),
    round = num(e, "round");
  if (d.settled || round !== d.currentRound) fail(e, "not the current round");
  return {
    d,
    round,
    r: p.rounds.get(roundKey(d.disputeId, round)) ?? fail(e, "unknown round"),
  };
}
/** BlinkMarkets.CREDIT_FEE_MULTIPLE: payout that each base unit of outside fees earns credit on. */
const CREDIT_FEE_MULTIPLE = 200n;

/**
 * Whether a FINAL market counts toward the phase-in, as BlinkMarkets.finalize decides it.
 *
 * A generation whose manifest has `minTakerFee` (the next generation) counts a market only when
 * `creditBasis(id) >= creditUnit`: the fees paid by addresses other than the creator and the proposer, times
 * 200, capped at maxPayout, must buy at least one credit point. A p2-alpha-1 manifest has no such field: its
 * contract counts every FINAL market.
 */
function finalizedCount(
  p: ResolutionProjection,
  rules: FoldParams,
  unit: bigint,
): number {
  const final = [...p.markets.values()].filter((m) => m.state === "FINAL");
  if (rules.minTakerFee === undefined) return final.length;
  const outside = new Map<string, bigint>();
  const feeBps = BigInt(rules.feeBps),
    share = BigInt(rules.makerFeeShareBps ?? 0);
  for (const f of p.fills.values()) {
    const m = p.markets.get(f.marketId);
    if (m?.state !== "FINAL") continue;
    const proposer = p.proposals.get(f.marketId)?.proposer;
    const excluded = (a: string) => a === m.creator || a === proposer;
    // fillQuote charges the maker notional * feeBps * share / 1e8, rounded down, on top of the taker fee.
    const makerFee = (BigInt(f.quantity) * unit * feeBps * share) / 100_000_000n;
    const paid =
      (excluded(f.taker) ? 0n : BigInt(f.fee)) + (excluded(f.maker) ? 0n : makerFee);
    outside.set(f.marketId, (outside.get(f.marketId) ?? 0n) + paid);
  }
  for (const v of p.positions.values()) {
    if (v.saleFeesMicros === undefined || p.markets.get(v.marketId)?.state !== "FINAL") continue;
    if (v.account === p.markets.get(v.marketId)!.creator || v.account === p.proposals.get(v.marketId)?.proposer) continue;
    outside.set(v.marketId, (outside.get(v.marketId) ?? 0n) + BigInt(v.saleFeesMicros));
  }
  // A manifest names the field creditUnit, or creditUnitMicros in p2-alpha-1: exactly one is present.
  const creditUnit = BigInt((rules.creditUnit ?? rules.creditUnitMicros)!);
  return final.filter((m) => {
    const maxPayout = BigInt(m.maxPairs) * unit;
    const fees = (outside.get(m.marketId) ?? 0n) * CREDIT_FEE_MULTIPLE;
    return (fees < maxPayout ? fees : maxPayout) >= creditUnit;
  }).length;
}

function startRound(
  p: ResolutionProjection,
  e: ProtocolEvent,
  d: ProtocolDispute,
  rules: FoldParams,
  unit: bigint,
  snapshotAt = Number(e.blockTimestamp) - 1,
) {
  const at = Number(e.blockTimestamp),
    commitEnd = at + rules.commitSeconds,
    revealEnd = commitEnd + rules.revealSeconds,
    finalized = finalizedCount(p, rules, unit);
  p.rounds.set(roundKey(d.disputeId, d.currentRound), {
    disputeId: d.disputeId,
    round: d.currentRound,
    level: d.appealRound,
    snapshotAt,
    commitEnd,
    revealEnd,
    appealEnd: revealEnd + rules.appealSeconds,
    committedWeight: "0",
    revealedWeight: legacy(rules) ? ["0", "0"] : ["0", "0", "0"],
    committers: 0,
    revealers: 0,
    leadingChoice: 0,
    restarted: false,
    settled: false,
    creditThreshold:
      finalized >= rules.phaseInFinalizedMarkets
        ? (rules.roundCreditThreshold[d.appealRound] ?? fail(e, "invalid appeal level"))
        : 0,
  });
}

/** Folds the BlinkResolution events that change a projection; UnchallengedFinalized stays journal-only. */
export function applyResolutionEvent(
  p: ResolutionProjection,
  e: ProtocolEvent,
  rules: FoldParams,
  unit: bigint,
): void {
  switch (e.name) {
    case "Proposed": {
      const marketId = uint(e, "id").toString();
      if (!p.markets.has(marketId) || p.proposals.has(marketId))
        fail(e, "unknown market or duplicate proposal");
      p.proposals.set(marketId, {
        marketId,
        proposer: addr(e, "proposer"),
        outcome: member(e, "outcome", OutcomeName.options),
        bondMicros: uint(e, "bond").toString(),
        challengeEnd: num(e, "challengeEnd"),
        evidenceHash: hash(e, "evidenceHash"),
        evidenceUri: str(e, "evidenceURI"),
        proposedAt: Number(e.blockTimestamp),
      });
      return;
    }
    case "DisputeOpened": {
      const disputeId = uint(e, "disputeId").toString(),
        marketId = uint(e, "marketId").toString();
      if (p.disputes.has(disputeId) || !p.markets.has(marketId))
        fail(e, "duplicate dispute or unknown market");
      const d: ProtocolDispute = {
        disputeId,
        marketId,
        kind: member(e, "kind", ["CREATION", "RESULT"] as const),
        ground: num(e, "ground"),
        challenger: addr(e, "challenger"),
        evidenceHash: hash(e, "evidenceHash"),
        currentRound: 0,
        appealRound: 0,
        settled: false,
        timedOut: false,
        finalChoice: null,
        ...(legacy(rules)
          ? {}
          : { claim: choiceOf(e, "claim", rules), appeals: [] }),
      };
      p.disputes.set(disputeId, d);
      startRound(p, e, d, rules, unit);
      return;
    }
    case "VoteCommitted": {
      const { d, round, r } = openRound(p, e),
        juror = addr(e, "juror"),
        key = voteKey(d.disputeId, round, juror),
        weight = uint(e, "weight");
      if (p.votes.has(key) || weight === 0n) fail(e, "duplicate or empty vote");
      p.votes.set(key, {
        disputeId: d.disputeId,
        round,
        juror,
        weight: weight.toString(),
        revealed: false,
        choice: null,
        settled: false,
        slashed: "0",
        reward: "0",
      });
      r.committedWeight = add(r.committedWeight, weight, e);
      r.committers += 1;
      return;
    }
    case "VoteRevealed": {
      const { d, round, r } = openRound(p, e),
        choice = choiceOf(e, "choice", rules),
        v =
          p.votes.get(voteKey(d.disputeId, round, addr(e, "juror"))) ??
          fail(e, "reveal without commit");
      if (v.revealed) fail(e, "duplicate reveal");
      v.revealed = true;
      v.choice = choice;
      r.revealedWeight[choice] = add(
        r.revealedWeight[choice] ?? fail(e, "unknown choice"),
        BigInt(v.weight),
        e,
      );
      r.revealers += 1;
      return;
    }
    case "RoundSettled": {
      const { r } = openRound(p, e);
      r.settled = true;
      r.leadingChoice = choiceOf(e, "choice", rules);
      r.appealEnd = num(e, "appealEnd");
      return;
    }
    case "RoundRestarted": {
      const d = disputeOf(p, e),
        next = num(e, "round");
      if (d.settled || next !== d.currentRound + 1) fail(e, "round sequence");
      const old = p.rounds.get(roundKey(d.disputeId, d.currentRound)) ?? fail(e, "unknown round");
      old.settled = true;
      old.restarted = true;
      d.currentRound = next;
      startRound(p, e, d, rules, unit, num(e, "snapshotAt"));
      return;
    }
    case "CreditGateLifted": {
      // The contract started a gated round without its gate (the stake eligible at its snapshot cannot reach the
      // level-0 quorum); startRound cannot see that stake, so the event carries it. It follows the event that
      // created the round, so the round is the dispute's current one.
      const { d, r } = openRound(p, e);
      if (num(e, "appealRound") !== d.appealRound || r.level !== d.appealRound) fail(e, "level mismatch");
      if (r.creditThreshold === 0) fail(e, "no credit gate to lift");
      r.creditThreshold = 0;
      return;
    }
    case "Appealed": {
      const d = disputeOf(p, e),
        next = num(e, "round"),
        level = num(e, "appealRound");
      if (d.settled || next !== d.currentRound + 1 || level !== d.appealRound + 1)
        fail(e, "round sequence");
      d.currentRound = next;
      d.appealRound = level;
      if (!legacy(rules))
        (d.appeals ??= []).push({
          appellant: addr(e, "appellant"),
          choice: choiceOf(e, "choice", rules),
        });
      startRound(p, e, d, rules, unit);
      return;
    }
    case "VoteSettled": {
      const d = disputeOf(p, e),
        v =
          p.votes.get(voteKey(d.disputeId, num(e, "round"), addr(e, "juror"))) ??
          fail(e, "unknown vote");
      // A final-round vote emits again, with zero amounts, when its credit is settled.
      v.settled = true;
      v.slashed = add(v.slashed, uint(e, "slash"), e);
      v.reward = add(v.reward, uint(e, "reward"), e);
      return;
    }
    case "DisputeFinalized": {
      const d = disputeOf(p, e);
      if (d.settled) fail(e, "dispute already settled");
      d.settled = true;
      d.finalChoice = choiceOf(e, "choice", rules);
      return;
    }
    case "TimeoutFinalized": {
      const marketId = uint(e, "id").toString();
      for (const d of p.disputes.values())
        if (d.marketId === marketId && !d.settled) {
          d.settled = true;
          d.timedOut = true;
        }
      return;
    }
    default:
      fail(e, "unhandled event");
  }
}

/**
 * Who BlinkResolution records as the bounty winner of a decided result dispute. p2-alpha-1 records
 * the challenger or the proposer; the current generation the first bond that backed the final answer
 * (the proposer's when the proposal stood), and nobody when no bond did.
 */
export function bountyWinnerOf(
  rules: Pick<FoldParams, "resolutionRules">,
  proposal: ProtocolProposal,
  dispute: ProtocolDispute,
): string | null {
  const proposed = OutcomeName.options.indexOf(proposal.outcome);
  if (dispute.finalChoice === null) return null;
  if (dispute.finalChoice === proposed) return proposal.proposer;
  if (legacy(rules) || dispute.claim === dispute.finalChoice)
    return dispute.challenger;
  return (
    dispute.appeals?.find((a) => a.choice === dispute.finalChoice)?.appellant ??
    null
  );
}

/**
 * BlinkMarkets.distributeFees, recomputed. All share-rounding dust belongs to the treasury (R32); the
 * resolution share goes to the proposer only when the proposal won, and the bounty to the recorded
 * winner of an overturned proposal. What an INVALID market pays to nobody goes to the treasury in the
 * current generation; p2-alpha-1 sends it, the creator share included, to jurors.
 */
export function feeBreakdown(
  rules: FoldParams,
  market: ProtocolMarket,
  proposal: ProtocolProposal | undefined,
  resultDispute: ProtocolDispute | undefined,
  pool: bigint,
  keeper: string,
  /** BlinkJurors.notifyReward sends everything to the treasury while no juror stake exists. */
  noJurorStake: boolean,
): FeeBreakdown {
  const share = (bps: number) => (pool * BigInt(bps)) / 10_000n,
    creator = share(rules.creatorShareBps),
    gross = share(rules.resolutionShareBps),
    jurors = share(rules.jurorShareBps),
    bounty = share(rules.bountyShareBps),
    treasury = pool - creator - gross - jurors - bounty,
    tip = (gross * BigInt(rules.keeperTipBps)) / 10_000n,
    invalid = market.finalOutcome === "INVALID",
    // The hard deadline ended the market with a proposal that nothing decided (TimeoutFinalized).
    undecided = !legacy(rules) && !!resultDispute?.timedOut,
    proposalWon =
      !!proposal && market.finalOutcome === proposal.outcome && !undecided;
  // BlinkResolution records the bounty winner when a result dispute finalizes (not on a timeout).
  const winner =
    resultDispute?.settled && !resultDispute.timedOut && proposal
      ? bountyWinnerOf(rules, proposal, resultDispute)
      : null;
  const bountyPaid =
    winner !== null && !proposalWon && !(legacy(rules) && invalid);
  const unpaid =
    (proposalWon ? 0n : gross - tip) + (bountyPaid ? 0n : bounty);
  let toJurors = jurors,
    toTreasury = treasury;
  if (invalid && !legacy(rules)) toTreasury += creator + unpaid;
  else toJurors += (invalid ? creator : 0n) + unpaid;
  return {
    marketId: market.marketId,
    poolMicros: pool.toString(),
    treasury: (noJurorStake ? toTreasury + toJurors : toTreasury).toString(),
    creator: (invalid ? 0n : creator).toString(),
    resolution: (proposalWon ? gross - tip : 0n).toString(),
    keeperTip: tip.toString(),
    keeper: keeper.toLowerCase(),
    jurors: (noJurorStake ? 0n : toJurors).toString(),
    bounty: (bountyPaid ? bounty : 0n).toString(),
    bountyWinner: bountyPaid ? winner : null,
  };
}
