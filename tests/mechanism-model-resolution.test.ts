import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ClockWentBackwards,
  InsufficientShares,
  IntegerAlgebra,
  ShareLedger,
  IntegerBounty,
  IntegerShareLedger,
  ModelClock,
  SecurityBound,
  SimpleEnvironment,
  SimpleJurorStakes,
  SimpleResolutionHost,
  StylisedResolution,
  P2_ALPHA_1_TIMEOUT_RULES,
  TODAYS_RESOLUTION,
  creditedQuorumWeight,
  distributeFees,
  quorumWeight,
  type Outcome,
  type ResolutionParams,
} from "../packages/mechanism-model/src/index.ts";
import { DAY, FUNDS, MARKET, PARAMS, S, START, T0, addr, commitTime, saltOf, units, xMin } from "./mechanism-model-fixtures.ts";

// Q13 plan, section 2.7 and Task 4: the stylised resolution rounds (BlinkResolution.sol, spec 4.6, OQ-14, OQ-29): bonds sized
// on maxPayout or on the bound shares, a quorum of the snapshot stake that grows with the appeal level, a slash for a vote that
// is never revealed, a timeout to INVALID, and the destination of the fee shares an INVALID market hands out.

const RESOLUTION = addr(0x7001);
const JURORS = addr(0x7002);
const KEEPER_ESCROW = addr(0x7003);
const KEEPER = addr(0x7004);
const KEEPER_REWARD = 100_000n;
const CREATOR = addr(0xc0);
const PROPOSER = addr(0xa0a0);
const CHALLENGER = addr(0xa0a1);
const APPELLANT = addr(0xa0a2);
const APPELLANT_2 = addr(0xa0a3);
const juror = (i: number): string => addr(0x5000 + i);

const CLOSE_AT = T0 + DAY;
const PROPOSAL_DEADLINE = T0 + 2n * DAY;
const HARD_DEADLINE = T0 + 10n * DAY;
const MAX_PAYOUT = units("10000");
const BOUND_SHARES = units("50000");

interface Fixture {
  res: StylisedResolution;
  host: SimpleResolutionHost;
  /** What the host's two required callbacks read; a test changes it to change the market's neighbours. */
  state: { boundShares: bigint; hasStake: (marketId: bigint, account: string) => boolean };
  stakes: SimpleJurorStakes;
  ledger: ShareLedger<bigint>;
}

/** Ten jurors with a stake of 100 each (total 1,000), a market open for proposals, and funds for every party. */
function fixture(overrides: Partial<ResolutionParams> = {}, jurorCount = 10, market: { hardDeadline?: bigint; maxPayout?: bigint } = {}): Fixture {
  const algebra = new IntegerAlgebra();
  const ledger = new ShareLedger<bigint>(algebra);
  for (const who of [PROPOSER, CHALLENGER, APPELLANT, APPELLANT_2, CREATOR]) ledger.mint(who, units("1000000"));
  const state = { boundShares: BOUND_SHARES, hasStake: (_marketId: bigint, _account: string): boolean => false };
  const host = new SimpleResolutionHost({ hasStakeOf: (m, a) => state.hasStake(m, a), boundSharesOf: () => state.boundShares });
  host.addMarket({ marketId: MARKET, creator: CREATOR, maxPayout: market.maxPayout ?? MAX_PAYOUT, closeAt: CLOSE_AT, proposalDeadline: PROPOSAL_DEADLINE, hardDeadline: market.hardDeadline ?? HARD_DEADLINE });
  const stakes = new SimpleJurorStakes();
  for (let i = 0; i < jurorCount; i++) stakes.setStake(juror(i), 100n, 0n);
  ledger.mint(KEEPER_ESCROW, units("1"));
  const res = new StylisedResolution({ ...TODAYS_RESOLUTION, ...overrides }, host, stakes, ledger, { resolutionAccount: RESOLUTION, jurorsAccount: JURORS, keeperEscrowAccount: KEEPER_ESCROW });
  res.register(MARKET);
  return { res, host, state, stakes, ledger };
}

/** Proposes YES at the close and challenges it; returns the dispute id and the time of the challenge. */
function dispute(f: Fixture): { disputeId: bigint; at: bigint } {
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT + 10n });
  const at = CLOSE_AT + 20n;
  const { disputeId } = f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: at });
  return { disputeId, at };
}

function expectRevert(run: () => void, error: string): void {
  assert.throws(run, (thrown: unknown) => thrown instanceof Error && (thrown as { error?: string }).error === error, error);
}

/** Commits and reveals each listed juror's vote in the current round, and returns the time the round can be settled. */
function vote(f: Fixture, disputeId: bigint, votes: readonly (readonly [number, Outcome])[]): bigint {
  const round = f.res.roundOf(disputeId);
  for (const [i, choice] of votes) f.res.commitVote({ disputeId, juror: juror(i), choice, now: round.commitEnd - 5n });
  for (const [i] of votes) f.res.revealVote({ disputeId, juror: juror(i), now: round.commitEnd + 5n });
  return round.revealEnd;
}

// ------------------------------------------------------------------------------------------------ bonds (OQ-14)

test("today's bond is 5% of maxPayout; OQ-14 (b) sizes it on the market's bound shares at that moment", () => {
  const today = fixture();
  const proposed = today.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT + 1n });
  assert.equal(proposed.bond, units("500"));
  const { bond: challengeBond } = today.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: CLOSE_AT + 2n });
  assert.equal(challengeBond, units("500"));
  assert.equal(today.ledger.balanceOf(RESOLUTION), units("1000"), "both bonds are held");

  const larger = fixture({ bondBasis: "boundShares" });
  assert.equal(larger.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT + 1n }).bond, units("2500"));
  assert.equal(larger.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: CLOSE_AT + 2n }).bond, units("2500"));
});

test("a bond is floor(base x bps / 10,000) as BlinkResolution computes it, and the bound shares are read at the moment of the call", () => {
  const f = fixture({ bondBasis: "boundShares" });
  f.state.boundShares = 1_999n;
  assert.equal(f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "NO", now: CLOSE_AT + 1n }).bond, 99n, "1,999 x 500 / 10,000 = 99.95 rounds down");
  f.state.boundShares = units("1000000");
  assert.equal(f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: CLOSE_AT + 2n }).bond, units("50000"));
});

test("a proposal needs the market open for proposals, and a new proposer; a challenge needs another account within the challenge window", () => {
  const f = fixture();
  expectRevert(() => f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT - 1n }), "DeadlineViolation");
  expectRevert(() => f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: PROPOSAL_DEADLINE }), "DeadlineViolation");
  const proposed = f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  expectRevert(() => f.res.propose({ marketId: MARKET, proposer: CHALLENGER, outcome: "NO", now: CLOSE_AT + 1n }), "InvalidState");
  expectRevert(() => f.res.challengeResult({ marketId: MARKET, challenger: PROPOSER, now: CLOSE_AT + 1n }), "SelfChallenge");
  expectRevert(() => f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: proposed.challengeEnd }), "DeadlineViolation");
  assert.equal(f.res.phaseOf(MARKET), "PROPOSED");
  f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: CLOSE_AT + 1n });
  assert.equal(f.res.phaseOf(MARKET), "DISPUTED");
});

test("an unchallenged proposal finalizes after its challenge window, returns the bond, and finalizes the market", () => {
  const f = fixture();
  const proposed = f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "NO", now: CLOSE_AT });
  expectRevert(() => f.res.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd - 1n, keeper: KEEPER }), "DeadlineViolation");
  const before = f.ledger.balanceOf(PROPOSER);
  f.res.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd, keeper: KEEPER });
  assert.equal(f.ledger.balanceOf(PROPOSER), before + proposed.bond);
  assert.equal(f.host.finalOf(MARKET), "NO");
  assert.equal(f.res.phaseOf(MARKET), "FINAL");
});

// ------------------------------------------------------------------------------------------------ quorum rounds (section 2.7)

test("the quorum of each level is 20%, 30%, 40% and 50% of the stake at the round's snapshot, rounded down", () => {
  assert.deepEqual([0, 1, 2, 3].map((level) => quorumWeight(TODAYS_RESOLUTION, level, 1_000n)), [200n, 300n, 400n, 500n]);
  assert.equal(quorumWeight(TODAYS_RESOLUTION, 0, 1_009n), 201n, "1,009 x 2,000 / 10,000 = 201.8 rounds down");
  assert.equal(quorumWeight(TODAYS_RESOLUTION, 0, 4n), 0n);
});

test("level 0: one voter of weight 100 is below the 200 quorum and the round restarts; two voters meet it and the round settles", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  assert.equal(f.res.roundOf(disputeId).quorumWeight, 200n);
  const first = f.res.roundOf(disputeId);
  const endOfFirst = vote(f, disputeId, [[0, "YES"]]);
  const outcome = f.res.settleRound({ disputeId, now: endOfFirst });
  assert.equal(outcome.quorumMet, false);
  assert.equal(outcome.restarted, true);
  const second = f.res.roundOf(disputeId);
  assert.equal(second.index, 1n, "a restart opens round 1 at the same level");
  assert.equal(second.level, 0n);
  assert.ok(second.commitEnd > first.commitEnd);
  const endOfSecond = vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  const settled = f.res.settleRound({ disputeId, now: endOfSecond });
  assert.equal(settled.quorumMet, true);
  assert.equal(settled.restarted, false);
  assert.equal(settled.leadingChoice, "YES");
});

test("a tie restarts the round even when the quorum is met", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[0, "YES"], [1, "NO"]]);
  const outcome = f.res.settleRound({ disputeId, now: end });
  assert.equal(outcome.quorumMet, true);
  assert.equal(outcome.tied, true);
  assert.equal(outcome.restarted, true);
});

test("a settled round can be appealed with a doubled bond; each appeal raises the level, and with it the quorum, to 30% and then 40%; the third level has no appeal", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  let end = vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  // The proposer's side won, so the challenger's side appeals.
  const appealNow = f.res.roundOf(disputeId, 0n).appealEnd - 5n;
  const first = f.res.appeal({ disputeId, appellant: APPELLANT, now: appealNow });
  assert.equal(first.bond, units("1000"), "twice the last bond of 500");
  assert.equal(first.level, 1n);
  assert.equal(f.res.roundOf(disputeId).quorumWeight, 300n);
  // Two voters (200) are below 300: restart, still level 1.
  end = vote(f, disputeId, [[2, "NO"], [3, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).restarted, true);
  assert.equal(f.res.roundOf(disputeId).level, 1n);
  end = vote(f, disputeId, [[2, "NO"], [3, "NO"], [4, "NO"]]);
  const settled = f.res.settleRound({ disputeId, now: end });
  assert.equal(settled.quorumMet, true);
  assert.equal(settled.leadingChoice, "NO");
  // Now the proposer's side appeals, to level 2 (40%).
  const second = f.res.appeal({ disputeId, appellant: APPELLANT_2, now: f.res.roundOf(disputeId).appealEnd - 5n });
  assert.equal(second.bond, units("2000"));
  assert.equal(second.level, 2n);
  assert.equal(f.res.roundOf(disputeId).quorumWeight, 400n);
  end = vote(f, disputeId, [[5, "YES"], [6, "YES"], [7, "YES"], [8, "YES"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).quorumMet, true);
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId).appealEnd - 5n }), "NoMoreAppeals");
});

test("a voter cannot appeal in the round it voted in, and an appeal needs the round to be settled and not over", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT, now: CLOSE_AT + 30n }), "InvalidState");
  const end = vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  const round = f.res.roundOf(disputeId);
  expectRevert(() => f.res.appeal({ disputeId, appellant: juror(0), now: round.appealEnd - 5n }), "ConflictedJuror");
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT, now: round.appealEnd }), "DeadlineViolation");
});

test("a dispute is final after the appeal window: the market takes the leading choice and the bonds are settled", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[0, "NO"], [1, "NO"]]);
  f.res.settleRound({ disputeId, now: end });
  const round = f.res.roundOf(disputeId);
  expectRevert(() => f.res.finalizeDispute({ disputeId, now: round.appealEnd - 1n, keeper: KEEPER }), "DeadlineViolation");
  const proposerBefore = f.ledger.balanceOf(PROPOSER);
  const challengerBefore = f.ledger.balanceOf(CHALLENGER);
  const result = f.res.finalizeDispute({ disputeId, now: round.appealEnd, keeper: KEEPER });
  assert.equal(result.outcome, "NO");
  assert.equal(result.challengerWins, true, "the proposal said YES");
  assert.equal(f.host.finalOf(MARKET), "NO");
  // Both bonds were 500. The losing bond is split 20% to the jurors and the rest to the winning side.
  assert.equal(result.jurorCut, units("100"));
  assert.equal(f.ledger.balanceOf(JURORS), units("100"));
  assert.equal(f.ledger.balanceOf(PROPOSER), proposerBefore, "the proposer's bond is lost");
  assert.equal(f.ledger.balanceOf(CHALLENGER), challengerBefore + units("500") + units("400"));
  assert.equal(f.ledger.balanceOf(RESOLUTION), 0n, "nothing is left in the resolution account");
  assert.equal(f.res.overturnWinner(MARKET), CHALLENGER);
});

// ------------------------------------------------------------------------------------------------ the slash (section 2.7)

test("a vote that is committed and never revealed is slashed 10% of its weight, an incoherent reveal 5%, a coherent one nothing", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  for (const i of [0, 1, 2, 3]) f.res.commitVote({ disputeId, juror: juror(i), choice: i === 3 ? "NO" : "YES", now: round.commitEnd - 5n });
  for (const i of [0, 1, 3]) f.res.revealVote({ disputeId, juror: juror(i), now: round.commitEnd + 5n }); // juror 2 never reveals
  f.res.settleRound({ disputeId, now: round.revealEnd });
  expectRevert(() => f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }), "InvalidState");
  f.res.finalizeDispute({ disputeId, now: round.appealEnd, keeper: KEEPER });
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }).slashed, 0n, "coherent");
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(3) }).slashed, 5n, "incoherent: 5% of 100");
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(2) }).slashed, 10n, "withheld: 10% of 100");
  assert.equal(f.stakes.stakeNow(juror(2)), 90n);
  expectRevert(() => f.res.settleVote({ disputeId, round: 0n, juror: juror(2) }), "AlreadySettled");
});

test("a slash is floor(weight x bps / 10,000) and never more than the juror still has", () => {
  const f = fixture({}, 0);
  f.stakes.setStake(juror(0), 99n, 0n);
  f.stakes.setStake(juror(1), 101n, 0n);
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n });
  f.res.commitVote({ disputeId, juror: juror(1), choice: "YES", now: round.commitEnd - 5n });
  f.res.settleRound({ disputeId, now: round.revealEnd }); // quorum 40 (20% of 200): 200 committed, nobody revealed: tied at 0, restart
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }).slashed, 9n, "99 x 1,000 / 10,000 = 9.9 rounds down");
  f.stakes.setStake(juror(1), 3n, 1n); // the juror's stake fell before the settlement
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(1) }).slashed, 3n, "10% of 101 is 10, capped at the 3 that are left");
});

test("a juror's weight is the smaller of the stake at the snapshot and the stake it still has, and a juror with no stake has no vote", () => {
  const f = fixture({}, 0);
  f.stakes.setStake(juror(0), 100n, 0n);
  f.stakes.setStake(juror(1), 100n, CLOSE_AT + 1_000n); // staked after the snapshot
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  assert.equal(f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n }).weight, 100n);
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(1), choice: "YES", now: round.commitEnd - 5n }), "NoWeight");
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(0), choice: "NO", now: round.commitEnd - 4n }), "InvalidVote");
  expectRevert(() => f.res.revealVote({ disputeId, juror: juror(0), now: round.commitEnd - 1n }), "DeadlineViolation");
});

// ------------------------------------------------------------------------------------------------ timeout to INVALID (OQ-15, OQ-29)

test("at the hard deadline an open dispute ends INVALID and every bond is returned, none goes to the jurors", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n });
  expectRevert(() => f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE - 1n, keeper: KEEPER }), "DeadlineViolation");
  const proposerBefore = f.ledger.balanceOf(PROPOSER);
  const challengerBefore = f.ledger.balanceOf(CHALLENGER);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(f.host.finalOf(MARKET), "INVALID");
  assert.equal(result.returnedBond, units("1000"));
  assert.equal(result.forfeited, 0n);
  assert.equal(f.ledger.balanceOf(PROPOSER), proposerBefore + units("500"));
  assert.equal(f.ledger.balanceOf(CHALLENGER), challengerBefore + units("500"));
  assert.equal(f.ledger.balanceOf(JURORS), 0n);
});

/**
 * Round 0 decides `decided` (YES by default, so the proposal stands; NO overturns it), and an appellant appeals it. A
 * round that has not settled keeps its default leading choice, YES, so a NO decision tells the decided round apart from it.
 */
function appealedDispute(f: Fixture, decided: Outcome = "YES"): { disputeId: bigint; appealBond: bigint } {
  const { disputeId } = dispute(f);
  const other: Outcome = decided === "YES" ? "NO" : "YES";
  const end = vote(f, disputeId, [[0, decided], [1, decided], [2, other]]);
  f.res.settleRound({ disputeId, now: end });
  const { bond } = f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId, 0n).appealEnd - 5n });
  return { disputeId, appealBond: bond };
}

test("an appeal still open at the hard deadline does not undo the decided round: its choice is final and the losing bonds are forfeited", () => {
  const f = fixture();
  const proposerStart = f.ledger.balanceOf(PROPOSER);
  const challengerStart = f.ledger.balanceOf(CHALLENGER);
  const appellantStart = f.ledger.balanceOf(APPELLANT);
  const { disputeId, appealBond } = appealedDispute(f);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.deepEqual(result, { outcome: "YES", returnedBond: 0n, forfeited: 0n });
  assert.equal(f.host.finalOf(MARKET), "YES");
  // The challenger's 500 and the appellant's 1,000 are lost: 20% to the jurors, the rest to the proposer.
  assert.equal(appealBond, units("1000"));
  assert.equal(f.ledger.balanceOf(PROPOSER), proposerStart + units("1200"));
  assert.equal(f.ledger.balanceOf(CHALLENGER), challengerStart - units("500"));
  assert.equal(f.ledger.balanceOf(APPELLANT), appellantStart - units("1000"));
  assert.equal(f.ledger.balanceOf(JURORS), units("300"));
  assert.equal(f.ledger.balanceOf(RESOLUTION), 0n);
  assert.equal(f.res.overturnWinner(MARKET), PROPOSER);
  assert.equal(f.res.disputeOf(disputeId).settled, true);
  assert.equal(f.res.disputeOf(disputeId).timedOut, false);
});

test("after a decided timeout the decided round is judged, and the restarted and open rounds of the undecided appeal level slash only withheld votes, to the treasury", () => {
  const f = fixture();
  // Round 0 decides NO and the open round's leading choice is still the default YES, so judging by the open round would flip every slash below.
  const { disputeId } = appealedDispute(f, "NO");
  const restarted = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(3), choice: "NO", now: restarted.commitEnd - 5n });
  f.res.settleRound({ disputeId, now: restarted.revealEnd });
  const open = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(4), choice: "NO", now: open.commitEnd - 5n });
  f.res.commitVote({ disputeId, juror: juror(5), choice: "NO", now: open.commitEnd - 5n });
  f.res.revealVote({ disputeId, juror: juror(4), now: open.commitEnd + 5n });
  assert.equal(f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }).outcome, "NO");
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }).slashed, 0n, "a NO reveal agrees with the decided choice, so it is not slashed");
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(2) }).slashed, 5n, "a YES reveal is incoherent with the decided choice and loses 5, whatever the open round leads with");
  assert.equal(f.res.settleVote({ disputeId, round: 1n, juror: juror(3) }).slashed, 10n, "withheld in the restarted round");
  assert.equal(f.res.treasurySlashed, 10n, "no pool of winners exists at a level that never decided");
  assert.equal(f.res.settleVote({ disputeId, round: 2n, juror: juror(4) }).slashed, 0n, "revealed in a round that never settled");
  assert.equal(f.res.settleVote({ disputeId, round: 2n, juror: juror(5) }).slashed, 10n, "withheld in a round that never settled");
  assert.equal(f.res.treasurySlashed, 20n);
  assert.equal(f.res.slashedTotal, 25n);
});

/** An appealed dispute whose level-1 round restarts, below quorum, with juror 3's vote never revealed. */
function restartedAppeal(f: Fixture): { disputeId: bigint } {
  const { disputeId } = appealedDispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(3), choice: "NO", now: round.commitEnd - 5n });
  f.res.settleRound({ disputeId, now: round.revealEnd });
  return { disputeId };
}

test("a vote of an appeal level with no decided round cannot be settled while the dispute is open; once that level decides, its withheld vote is slashed for the jurors", () => {
  const f = fixture();
  const { disputeId } = restartedAppeal(f);
  expectRevert(() => f.res.settleVote({ disputeId, round: 1n, juror: juror(3) }), "InvalidState");
  const end = vote(f, disputeId, [[4, "NO"], [5, "NO"], [6, "NO"]]);
  f.res.settleRound({ disputeId, now: end });
  assert.equal(f.res.settleVote({ disputeId, round: 1n, juror: juror(3) }).slashed, 10n);
  assert.equal(f.res.treasurySlashed, 0n);
});

test("a decided timeout whose bond return fails leaves the dispute unchanged, so a retry still returns the restarted appeal's bond", () => {
  const f = fixture();
  const { disputeId } = restartedAppeal(f);
  const appellantBefore = f.ledger.balanceOf(APPELLANT);
  const held = f.ledger.balanceOf(RESOLUTION);
  assert.equal(held, units("2000"), "the proposer's, the challenger's and the appellant's bonds are held");
  f.ledger.transfer(RESOLUTION, addr(0xdead), held);
  assert.throws(() => f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }), InsufficientShares);
  assert.equal(f.host.finalOf(MARKET), undefined, "the market is not finalized");
  assert.equal(f.res.disputeOf(disputeId).settled, false);
  f.ledger.transfer(addr(0xdead), RESOLUTION, held);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(result.returnedBond, units("1000"));
  assert.equal(f.ledger.balanceOf(APPELLANT), appellantBefore + units("1000"), "the appellant gets the whole bond back");
});

test("generation p2-alpha-1 slashes a restarted appeal round's withheld vote at once", () => {
  const f = fixture(P2_ALPHA_1_TIMEOUT_RULES);
  const { disputeId } = restartedAppeal(f);
  assert.equal(f.res.settleVote({ disputeId, round: 1n, juror: juror(3) }).slashed, 10n);
  assert.equal(f.res.treasurySlashed, 0n);
});

test("at a decided timeout an appeal whose rounds only restarted was never judged: its bond is returned and the earlier bonds are settled on the decided round", () => {
  const f = fixture();
  const proposerStart = f.ledger.balanceOf(PROPOSER);
  const challengerStart = f.ledger.balanceOf(CHALLENGER);
  const appellantStart = f.ledger.balanceOf(APPELLANT);
  restartedAppeal(f);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.deepEqual(result, { outcome: "YES", returnedBond: units("1000"), forfeited: 0n });
  assert.equal(f.ledger.balanceOf(APPELLANT), appellantStart);
  assert.equal(f.ledger.balanceOf(PROPOSER), proposerStart + units("400"));
  assert.equal(f.ledger.balanceOf(CHALLENGER), challengerStart - units("500"));
  assert.equal(f.ledger.balanceOf(JURORS), units("100"));
  assert.equal(f.ledger.balanceOf(RESOLUTION), 0n);
});

test("a proposer whose appeal only restarted gets the appeal bond back and still loses the proposal bond", () => {
  const f = fixture();
  const proposerStart = f.ledger.balanceOf(PROPOSER);
  const challengerStart = f.ledger.balanceOf(CHALLENGER);
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[0, "NO"], [1, "NO"]]);
  f.res.settleRound({ disputeId, now: end });
  f.res.appeal({ disputeId, appellant: PROPOSER, now: f.res.roundOf(disputeId).appealEnd - 5n });
  f.res.settleRound({ disputeId, now: f.res.roundOf(disputeId).revealEnd }); // nobody votes: restart
  assert.equal(f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }).outcome, "NO");
  assert.equal(f.ledger.balanceOf(PROPOSER), proposerStart - units("500"));
  assert.equal(f.ledger.balanceOf(CHALLENGER), challengerStart + units("400"));
  assert.equal(f.ledger.balanceOf(RESOLUTION), 0n);
});

/** A dispute whose first round restarts at its reveal end, with the hard deadline `left` seconds after that. */
function lateRestart(left: bigint, overrides: Partial<ResolutionParams> = {}): { f: Fixture; disputeId: bigint } {
  const reveal = dispute(fixture()).at + 7_200n;
  const f = fixture(overrides, 10, { hardDeadline: reveal + left });
  const { disputeId } = dispute(f);
  f.res.settleRound({ disputeId, now: reveal });
  return { f, disputeId };
}

test("a commit is refused when the round's reveal phase would end after the hard deadline, and accepted when it ends on it", () => {
  const late = lateRestart(7_199n);
  expectRevert(() => late.f.res.commitVote({ disputeId: late.disputeId, juror: juror(0), choice: "YES", now: late.f.res.roundOf(late.disputeId).commitEnd - 5n }), "DeadlineViolation");
  const onTime = lateRestart(7_200n);
  assert.equal(onTime.f.res.commitVote({ disputeId: onTime.disputeId, juror: juror(0), choice: "YES", now: onTime.f.res.roundOf(onTime.disputeId).commitEnd - 5n }).weight, 100n);
});

test("generation p2-alpha-1 accepts a commit that can no longer be revealed", () => {
  const { f, disputeId } = lateRestart(7_199n, P2_ALPHA_1_TIMEOUT_RULES);
  assert.equal(f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: f.res.roundOf(disputeId).commitEnd - 5n }).weight, 100n);
});

test("generation p2-alpha-1's timeout rules stay reproducible: the challenger side's bonds go to the jurors and withheld votes go unslashed", () => {
  const f = fixture(P2_ALPHA_1_TIMEOUT_RULES);
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n });
  const proposerBefore = f.ledger.balanceOf(PROPOSER);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(result.returnedBond, units("500"));
  assert.equal(result.forfeited, units("500"));
  assert.equal(f.ledger.balanceOf(PROPOSER), proposerBefore + units("500"));
  assert.equal(f.ledger.balanceOf(JURORS), units("500"));
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }).slashed, 0n, "T-46: the withheld reveal goes unslashed");
  assert.equal(f.res.treasurySlashed, 0n);
});

test("generation p2-alpha-1 ends a decided but appealed dispute INVALID at the timeout", () => {
  const f = fixture(P2_ALPHA_1_TIMEOUT_RULES);
  const { disputeId } = appealedDispute(f);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.deepEqual(result, { outcome: "INVALID", returnedBond: units("500"), forfeited: units("1500") });
  assert.equal(f.res.disputeOf(disputeId).timedOut, true);
});

test("on a timeout a vote withheld until then loses 10% to the treasury, and a revealed vote loses nothing", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n });
  f.res.commitVote({ disputeId, juror: juror(1), choice: "NO", now: round.commitEnd - 5n });
  f.res.revealVote({ disputeId, juror: juror(1), now: round.commitEnd + 5n });
  f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }).slashed, 10n);
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(1) }).slashed, 0n);
  assert.equal(f.res.treasurySlashed, 10n);
  assert.equal(f.res.slashedTotal, 10n);
  expectRevert(() => f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }), "AlreadySettled");
});

test("a timeout with no dispute returns the proposal's bond, and with no proposal ends INVALID at once; nothing finalizes twice", () => {
  const f = fixture(P2_ALPHA_1_TIMEOUT_RULES);
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  const before = f.ledger.balanceOf(PROPOSER);
  f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(f.ledger.balanceOf(PROPOSER), before + units("500"));
  expectRevert(() => f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE + 1n, keeper: KEEPER }), "InvalidState");
  const none = fixture();
  none.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(none.host.finalOf(MARKET), "INVALID");
});

test("no vote, reveal or appeal can start at or after the hard deadline", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: HARD_DEADLINE }), "DeadlineViolation");
});

// ------------------------------------------------------------------------------------------------ rule 12 and quorum denial (T-45)

test("rule 12: the creator, the proposer, the challenger, an appellant, a trading position and a bounty stake each bar a juror from voting", () => {
  const f = fixture({}, 0);
  const candidates = [CREATOR, PROPOSER, CHALLENGER, juror(1), juror(2), juror(3)];
  for (const who of [...candidates, juror(0)]) f.stakes.setStake(who, 100n, 0n);
  f.host.setPosition(MARKET, juror(1));
  f.state.hasStake = (marketId, account) => marketId === MARKET && account === juror(2);
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  const at = round.commitEnd - 5n;
  for (const who of candidates.slice(0, 5)) expectRevert(() => f.res.commitVote({ disputeId, juror: who, choice: "YES", now: at }), "ConflictedJuror");
  assert.equal(f.res.commitVote({ disputeId, juror: juror(3), choice: "YES", now: at }).weight, 100n, "an unconflicted juror votes");
  assert.equal(f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: at }).weight, 100n);
});

test("rule 12: an appellant cannot vote in the dispute it appealed", () => {
  const f = fixture({}, 2);
  f.stakes.setStake(APPELLANT, 100n, 0n);
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId, 0n).appealEnd - 5n });
  expectRevert(() => f.res.commitVote({ disputeId, juror: APPELLANT, choice: "NO", now: f.res.roundOf(disputeId).commitEnd - 5n }), "ConflictedJuror");
});

test("T-45: jurors that conflict themselves out stay in the quorum's denominator, so enough of them deny the quorum and the round restarts", () => {
  const conflicted = (indexes: number[]) => (marketId: bigint, account: string) => marketId === MARKET && indexes.some((i) => juror(i) === account);
  // Eight of ten conflicted: the two that remain hold exactly the 20% quorum of 1,000.
  const f = fixture();
  f.state.hasStake = conflicted([1, 2, 3, 4, 5, 6, 7, 8]);
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(1), choice: "YES", now: round.commitEnd - 5n }), "ConflictedJuror");
  vote(f, disputeId, [[0, "YES"], [9, "YES"]]);
  assert.equal(f.res.roundOf(disputeId).committedWeight, 200n);
  assert.equal(f.res.settleRound({ disputeId, now: round.revealEnd }).quorumMet, true);
  // Nine of ten conflicted: 100 of 1,000 is below the quorum.
  const g = fixture();
  g.state.hasStake = conflicted([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const second = dispute(g);
  const r = g.res.roundOf(second.disputeId);
  vote(g, second.disputeId, [[0, "YES"]]);
  const outcome = g.res.settleRound({ disputeId: second.disputeId, now: r.revealEnd });
  assert.equal(outcome.quorumMet, false, "100 < 200");
  assert.equal(outcome.restarted, true);
});

// ------------------------------------------------------------------------------------------------ the clock and the fee shares

test("the clock of the resolution layer never goes backwards", () => {
  const f = fixture();
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT + 100n });
  assert.throws(() => f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: CLOSE_AT + 99n }), ClockWentBackwards);
});

test("fee shares: an INVALID market hands the creator's, the unwon proposal's and the overturn share to the jurors today, and to the treasury under OQ-29 (d)", () => {
  const FEES = { creatorShareBps: 2500n, resolutionShareBps: 1500n, jurorShareBps: 1500n, overturnShareBps: 1500n, callerTipBps: 500n };
  const pool = 10_000n;
  const today = distributeFees(pool, "INVALID", { proposalWon: false, overturnWinner: true }, FEES, "jurors");
  assert.deepEqual(today, { creator: 0n, proposer: 0n, overturnWinner: 0n, jurors: 1_500n + 2_500n + 1_425n + 1_500n, treasury: 3_000n, tip: 75n });
  const diverted = distributeFees(pool, "INVALID", { proposalWon: false, overturnWinner: true }, FEES, "treasury");
  assert.deepEqual(diverted, { creator: 0n, proposer: 0n, overturnWinner: 0n, jurors: 1_500n, treasury: 3_000n + 2_500n + 1_425n + 1_500n, tip: 75n });
  for (const split of [today, diverted]) assert.equal(split.creator + split.proposer + split.overturnWinner + split.jurors + split.treasury + split.tip, pool, "every share is paid to someone");
});

test("fee shares at a FINAL market: the creator is paid, a proposal that won pays the proposer, an overturn pays its winner; only INVALID is diverted", () => {
  const FEES = { creatorShareBps: 2500n, resolutionShareBps: 1500n, jurorShareBps: 1500n, overturnShareBps: 1500n, callerTipBps: 500n };
  const won = distributeFees(10_000n, "YES", { proposalWon: true, overturnWinner: false }, FEES, "treasury");
  assert.deepEqual(won, { creator: 2_500n, proposer: 1_425n, overturnWinner: 0n, jurors: 1_500n + 1_500n, treasury: 3_000n, tip: 75n });
  const overturned = distributeFees(10_000n, "NO", { proposalWon: false, overturnWinner: true }, FEES, "treasury");
  assert.deepEqual(overturned, { creator: 2_500n, proposer: 0n, overturnWinner: 1_500n, jurors: 1_500n + 1_425n, treasury: 3_000n, tip: 75n });
  const dust = distributeFees(7n, "YES", { proposalWon: true, overturnWinner: false }, FEES, "jurors");
  assert.equal(dust.creator + dust.proposer + dust.overturnWinner + dust.jurors + dust.treasury + dust.tip, 7n, "rounding dust goes to the treasury (R32)");
});

// ------------------------------------------------------------------------------------------------ fix round 1: quorum, deadline, snapshot

test("the quorum is met on committed weight, not on revealed weight: 200 committed and 100 revealed settles the round, 100 committed does not", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n });
  f.res.commitVote({ disputeId, juror: juror(1), choice: "YES", now: round.commitEnd - 5n });
  f.res.revealVote({ disputeId, juror: juror(0), now: round.commitEnd + 5n }); // juror 1 withholds
  assert.equal(f.res.roundOf(disputeId).revealedWeight.YES, 100n, "the revealed weight is below the quorum of 200");
  const settled = f.res.settleRound({ disputeId, now: round.revealEnd });
  assert.equal(settled.quorumMet, true);
  assert.equal(settled.tied, false);
  assert.equal(settled.restarted, false);
  assert.equal(settled.leadingChoice, "YES");
  const g = fixture();
  const second = dispute(g);
  vote(g, second.disputeId, [[0, "YES"]]);
  assert.equal(g.res.settleRound({ disputeId: second.disputeId, now: g.res.roundOf(second.disputeId).revealEnd }).quorumMet, false);
});

test("at the hard deadline settleRound, finalizeDispute and appeal revert DeadlineViolation, and finalizeTimeout succeeds", () => {
  // The hard deadline falls inside the first round's appeal phase, so that nothing but the deadline stops each call.
  const probe = fixture();
  const at = dispute(probe).at;
  const reveal = at + 3_600n + 3_600n;
  const hard = reveal + 100n;
  const f = fixture({}, 10, { hardDeadline: hard });
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  assert.equal(round.revealEnd, reveal);
  assert.ok(round.appealEnd > hard);
  vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  // A second market in the same state, to try settleRound at the deadline where the reveal phase is already over.
  const g = fixture({}, 10, { hardDeadline: hard });
  const other = dispute(g);
  vote(g, other.disputeId, [[0, "YES"], [1, "YES"]]);
  expectRevert(() => g.res.settleRound({ disputeId: other.disputeId, now: hard }), "DeadlineViolation");
  g.res.finalizeTimeout({ marketId: MARKET, now: hard, keeper: KEEPER });
  assert.equal(g.host.finalOf(MARKET), "INVALID", "no round was settled");
  f.res.settleRound({ disputeId, now: reveal });
  expectRevert(() => f.res.finalizeDispute({ disputeId, now: round.appealEnd, keeper: KEEPER }), "DeadlineViolation");
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT, now: hard }), "DeadlineViolation");
  f.res.finalizeTimeout({ marketId: MARKET, now: round.appealEnd, keeper: KEEPER });
  assert.equal(f.host.finalOf(MARKET), "YES", "a decided round that was never finalized stands");
});

test("the stake snapshot is taken one second before the round starts: a stake set at the challenge second has no weight, one set a second earlier counts", () => {
  const f = fixture({}, 0);
  const at = CLOSE_AT + 20n; // the challenge is made at this second
  f.stakes.setStake(juror(0), 100n, at - 1n);
  f.stakes.setStake(juror(1), 100n, at);
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  assert.equal(round.snapshotAt, at - 1n);
  assert.equal(f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n }).weight, 100n);
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(1), choice: "YES", now: round.commitEnd - 5n }), "NoWeight");
  assert.equal(round.quorumWeight, 20n, "and the total at the snapshot is 100: 20% of it");
});

test("a juror's weight is the smaller of its stake at the snapshot and what it still has when it votes", () => {
  const f = fixture({}, 1);
  const { disputeId } = dispute(f);
  f.stakes.setStake(juror(0), 40n, CLOSE_AT + 25n); // slashed elsewhere after the snapshot
  assert.equal(f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: f.res.roundOf(disputeId).commitEnd - 5n }).weight, 40n);
});

/** A decided first round whose appeal window covers `boundary`, with the hard deadline `needed` seconds after it. */
function appealAtBoundary(needed: bigint, overrides: Partial<ResolutionParams> = {}): { f: Fixture; disputeId: bigint; boundary: bigint } {
  const reveal = dispute(fixture()).at + 7_200n;
  const boundary = reveal + 500n;
  const f = fixture(overrides, 10, { hardDeadline: boundary + needed });
  const { disputeId } = dispute(f);
  vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  f.res.settleRound({ disputeId, now: reveal });
  assert.ok(f.res.roundOf(disputeId).appealEnd > boundary);
  return { f, disputeId, boundary };
}

test("an appeal needs now + commit + reveal + appeal to end before the hard deadline, so its round can be settled: one second before the boundary it passes, at the boundary it reverts", () => {
  const { f, disputeId, boundary } = appealAtBoundary(10_800n);
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT, now: boundary }), "DeadlineViolation");
  assert.equal(f.res.appeal({ disputeId, appellant: APPELLANT, now: boundary - 1n }).level, 1n);
});

test("under the p2-alpha-1 rules an appeal needs only now + commit + reveal to end before the hard deadline", () => {
  const { f, disputeId, boundary } = appealAtBoundary(7_200n, P2_ALPHA_1_TIMEOUT_RULES);
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT, now: boundary }), "DeadlineViolation");
  assert.equal(f.res.appeal({ disputeId, appellant: APPELLANT, now: boundary - 1n }).level, 1n);
});

// ------------------------------------------------------------------------------------------------ fix round 1: bonds and levels

test("the juror cut of a losing bond rounds down: a bond of 7 loses 1 to the jurors (not 2), and the winner takes 7 + 6", () => {
  const f = fixture({}, 10, { maxPayout: 140n }); // 5% of 140 = 7
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[0, "NO"], [1, "NO"]]);
  f.res.settleRound({ disputeId, now: end });
  const challengerBefore = f.ledger.balanceOf(CHALLENGER);
  const result = f.res.finalizeDispute({ disputeId, now: f.res.roundOf(disputeId).appealEnd, keeper: KEEPER });
  assert.equal(result.jurorCut, 1n, "floor(7 x 2,000 / 10,000) = 1");
  assert.equal(f.ledger.balanceOf(CHALLENGER), challengerBefore + 7n + 6n);
});

test("several winning bonds share the prize by weight, and the last takes the remainder so nothing is lost to rounding", () => {
  const f = fixture({}, 10, { maxPayout: 100n }); // bonds of 5, 5 and (appeal) 10
  const { disputeId } = dispute(f);
  let end = vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId).appealEnd - 5n });
  end = vote(f, disputeId, [[2, "NO"], [3, "NO"], [4, "NO"]]);
  f.res.settleRound({ disputeId, now: end });
  const result = f.res.finalizeDispute({ disputeId, now: f.res.roundOf(disputeId).appealEnd, keeper: KEEPER });
  // Losing bond 5, cut floor(1.0) = 1, prizes 4. Winners hold 5 and 10: the first takes floor(4 x 5 / 15) = 1, the last the other 3.
  assert.equal(result.jurorCut, 1n);
  assert.equal(result.payouts.get(CHALLENGER), 5n + 1n);
  assert.equal(result.payouts.get(APPELLANT), 10n + 3n, "the remainder, where floor(4 x 10 / 15) would be 2");
  assert.equal(f.ledger.balanceOf(RESOLUTION), 0n);
});

test("with maxRounds 4 the fourth level has the 50% quorum: 400 of 1,000 restarts it, 500 settles it, and a further appeal is refused", () => {
  const f = fixture({ maxRounds: 4n });
  const { disputeId } = dispute(f);
  let end = vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId).appealEnd - 5n });
  end = vote(f, disputeId, [[2, "NO"], [3, "NO"], [4, "NO"]]);
  f.res.settleRound({ disputeId, now: end });
  f.res.appeal({ disputeId, appellant: APPELLANT_2, now: f.res.roundOf(disputeId).appealEnd - 5n });
  end = vote(f, disputeId, [[5, "YES"], [6, "YES"], [7, "YES"], [8, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  assert.equal(f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId).appealEnd - 5n }).level, 3n);
  assert.equal(f.res.roundOf(disputeId).quorumWeight, 500n);
  end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).quorumMet, false, "400 < 500");
  end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"], [4, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).quorumMet, true);
  expectRevert(() => f.res.appeal({ disputeId, appellant: APPELLANT_2, now: f.res.roundOf(disputeId).appealEnd - 5n }), "NoMoreAppeals");
});

// ------------------------------------------------------------------------------------------------ fix round 1: the real neighbours

test("wired to the real bounty engine and the security bound: a forecast commit conflicts the juror (rule 12) and a bond on the bound shares reads SecurityBound.boundSharesOf", () => {
  const algebra = new IntegerAlgebra();
  const bountyLedger = new IntegerShareLedger(algebra);
  const env = new SimpleEnvironment();
  const bountyClose = T0 + 60n * DAY; // the bounty's own schedule, independent of the resolution fixture's times
  env.addMarket(MARKET, bountyClose);
  env.forecasters.add(juror(1));
  for (const who of [S, juror(1)]) bountyLedger.mint(who, FUNDS);
  const clock = new ModelClock();
  const bound = new SecurityBound(algebra, { securityMultipleBps: 20_000n, reserveRateWad: 0n, year: 365n * DAY, unit: 10n ** 18n }, { sharePrice: () => 10n ** 18n }, () => units("1000000000"), clock.now);
  bound.createMarket(MARKET, MAX_PAYOUT, bountyClose);
  const engine = new IntegerBounty(PARAMS, env, { ledger: bountyLedger, bound, algebra });
  const first = START[0]!;
  engine.openBounty({ marketId: MARKET, sender: S, now: T0, args: { b0Wad: units("0.50"), entryFeeWad: units("0.0002"), commitStarts: [first, first + 3n * DAY], allowances: [units("400"), units("300")], escrow: xMin(units("0.50"), units("400"), 2n), attributionURI: "ipfs://wired" } });
  clock.advanceTo(commitTime(first));
  engine.commit({ marketId: MARKET, sender: juror(1), now: commitTime(first), window: 1n, request: units("100"), bandWad: units("1.0"), commitment: engine.commitmentOf(MARKET, 1n, juror(1), units("0.5"), saltOf(juror(1), 1n)) });
  assert.equal(engine.hasStake(MARKET, juror(1)), true);
  const boundShares = bound.boundSharesOf(MARKET);
  assert.ok(boundShares > MAX_PAYOUT, "the commit counts toward the bound");
  const host = new SimpleResolutionHost({ hasStakeOf: (marketId, account) => engine.hasStake(marketId, account), boundSharesOf: (marketId) => bound.boundSharesOf(marketId) });
  host.addMarket({ marketId: MARKET, creator: CREATOR, maxPayout: MAX_PAYOUT, closeAt: CLOSE_AT, proposalDeadline: PROPOSAL_DEADLINE, hardDeadline: HARD_DEADLINE });
  const ledger = new ShareLedger<bigint>(new IntegerAlgebra());
  for (const who of [PROPOSER, CHALLENGER]) ledger.mint(who, FUNDS);
  const stakes = new SimpleJurorStakes();
  for (const i of [0, 1]) stakes.setStake(juror(i), 100n, 0n);
  const res = new StylisedResolution({ ...TODAYS_RESOLUTION, bondBasis: "boundShares" }, host, stakes, ledger, { resolutionAccount: RESOLUTION, jurorsAccount: JURORS, keeperEscrowAccount: KEEPER_ESCROW });
  res.register(MARKET);
  const proposed = res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT + 10n });
  assert.equal(proposed.bond, (boundShares * 500n) / 10_000n, "5% of the bound shares, read from the real bound at the call");
  const { disputeId } = res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, now: CLOSE_AT + 20n });
  const round = res.roundOf(disputeId);
  expectRevert(() => res.commitVote({ disputeId, juror: juror(1), choice: "YES", now: round.commitEnd - 5n }), "ConflictedJuror");
  assert.equal(res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n }).weight, 100n);
});

test("an unchallenged proposal finalizes at and after the hard deadline, on its own outcome", () => {
  const probe = fixture();
  const challengeEnd = probe.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "NO", now: CLOSE_AT }).challengeEnd;
  const f = fixture({}, 10, { hardDeadline: challengeEnd + 1n });
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "NO", now: CLOSE_AT });
  const before = f.ledger.balanceOf(PROPOSER);
  f.res.finalizeUnchallenged({ marketId: MARKET, now: challengeEnd + 1n, keeper: KEEPER });
  assert.equal(f.host.finalOf(MARKET), "NO");
  assert.equal(f.ledger.balanceOf(PROPOSER) - before, units("500"), "the bond comes back");
  expectRevert(() => f.res.finalizeUnchallenged({ marketId: MARKET, now: challengeEnd + 2n, keeper: KEEPER }), "InvalidState");
});

test("generation p2-alpha-1 cannot finalize an unchallenged proposal at the hard deadline", () => {
  const probe = fixture();
  const challengeEnd = probe.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "NO", now: CLOSE_AT }).challengeEnd;
  const f = fixture(P2_ALPHA_1_TIMEOUT_RULES, 10, { hardDeadline: challengeEnd + 1n });
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "NO", now: CLOSE_AT });
  expectRevert(() => f.res.finalizeUnchallenged({ marketId: MARKET, now: challengeEnd + 1n, keeper: KEEPER }), "DeadlineViolation");
  f.res.finalizeUnchallenged({ marketId: MARKET, now: challengeEnd, keeper: KEEPER });
  assert.equal(f.host.finalOf(MARKET), "NO");
});

test("a timeout applies an unchallenged proposal instead of INVALID, and p2-alpha-1 still ends INVALID", () => {
  const f = fixture();
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  const before = f.ledger.balanceOf(PROPOSER);
  const result = f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.deepEqual(result, { outcome: "YES", returnedBond: units("500"), forfeited: 0n });
  assert.equal(f.host.finalOf(MARKET), "YES");
  assert.equal(f.ledger.balanceOf(PROPOSER), before + units("500"));
  const old = fixture(P2_ALPHA_1_TIMEOUT_RULES);
  old.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  assert.equal(old.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }).outcome, "INVALID");
});

test("a timeout of a market nobody proposed on still ends INVALID", () => {
  const f = fixture();
  assert.equal(f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }).outcome, "INVALID");
});

// ------------------------------------------------------------------------------------------------ keeper reward

test("each finalizing call pays the creator's escrow to its caller once; a second call reverts and pays nothing", () => {
  const params = { keeperReward: KEEPER_REWARD };
  const escrow = (f: Fixture) => f.ledger.balanceOf(KEEPER_ESCROW);
  const unchallenged = fixture(params);
  const proposed = unchallenged.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  unchallenged.res.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd, keeper: KEEPER });
  assert.equal(unchallenged.ledger.balanceOf(KEEPER), KEEPER_REWARD);
  expectRevert(() => unchallenged.res.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd, keeper: KEEPER }), "InvalidState");
  expectRevert(() => unchallenged.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }), "InvalidState");
  assert.equal(unchallenged.ledger.balanceOf(KEEPER), KEEPER_REWARD);
  assert.equal(escrow(unchallenged), units("1") - KEEPER_REWARD);

  const timedOut = fixture(params);
  timedOut.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  timedOut.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(timedOut.ledger.balanceOf(KEEPER), KEEPER_REWARD);

  const noProposal = fixture(params);
  noProposal.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(noProposal.ledger.balanceOf(KEEPER), KEEPER_REWARD);

  const disputed = fixture(params);
  const { disputeId } = dispute(disputed);
  const end = vote(disputed, disputeId, [[0, "YES"], [1, "YES"], [2, "YES"]]);
  disputed.res.settleRound({ disputeId, now: end });
  disputed.res.finalizeDispute({ disputeId, now: disputed.res.roundOf(disputeId).appealEnd, keeper: KEEPER });
  assert.equal(disputed.ledger.balanceOf(KEEPER), KEEPER_REWARD);
  expectRevert(() => disputed.res.finalizeDispute({ disputeId, now: disputed.res.roundOf(disputeId).appealEnd + 1n, keeper: KEEPER }), "InvalidState");
  assert.equal(disputed.ledger.balanceOf(KEEPER), KEEPER_REWARD);
});

test("a timeout that ends a disputed market pays the keeper once", () => {
  const f = fixture({ keeperReward: KEEPER_REWARD });
  dispute(f);
  f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
  assert.equal(f.ledger.balanceOf(KEEPER), KEEPER_REWARD);
});

test("an unfunded keeper escrow fails every finalizing call before anything changes; funding it lets the same call finalize and pay once", () => {
  const scenarios: Array<{ name: string; setup: (f: Fixture) => () => unknown }> = [
    {
      name: "finalizeUnchallenged",
      setup: (f) => {
        const proposed = f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
        return () => f.res.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd, keeper: KEEPER });
      },
    },
    {
      name: "finalizeTimeout on a proposal that stands after the deadline",
      setup: (f) => {
        f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
        return () => f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
      },
    },
    {
      name: "finalizeTimeout that ends the market INVALID with no proposal",
      setup: (f) => () => f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER }),
    },
    {
      name: "finalizeTimeout that ends a disputed market INVALID and returns the bonds",
      setup: (f) => {
        dispute(f);
        return () => f.res.finalizeTimeout({ marketId: MARKET, now: HARD_DEADLINE, keeper: KEEPER });
      },
    },
    {
      name: "finalizeDispute",
      setup: (f) => {
        const { disputeId } = dispute(f);
        const end = vote(f, disputeId, [[0, "YES"], [1, "YES"], [2, "YES"]]);
        f.res.settleRound({ disputeId, now: end });
        return () => f.res.finalizeDispute({ disputeId, now: f.res.roundOf(disputeId).appealEnd, keeper: KEEPER });
      },
    },
  ];
  for (const { name, setup } of scenarios) {
    const f = fixture({ keeperReward: KEEPER_REWARD });
    const call = setup(f);
    const funded = f.ledger.balanceOf(KEEPER_ESCROW);
    f.ledger.transfer(KEEPER_ESCROW, addr(0xdead), funded);
    const phase = f.res.phaseOf(MARKET);
    const held = f.ledger.balanceOf(RESOLUTION);
    const proposer = f.ledger.balanceOf(PROPOSER);
    assert.throws(call, InsufficientShares, name);
    assert.equal(f.res.phaseOf(MARKET), phase, `${name}: the phase is unchanged`);
    assert.equal(f.host.finalOf(MARKET), undefined, `${name}: the market is not finalized`);
    assert.equal(f.ledger.balanceOf(RESOLUTION), held, `${name}: the bonds are still held`);
    assert.equal(f.ledger.balanceOf(PROPOSER), proposer, `${name}: no bond moved`);
    assert.equal(f.ledger.balanceOf(KEEPER), 0n, `${name}: nothing was paid`);
    f.ledger.transfer(addr(0xdead), KEEPER_ESCROW, funded);
    call();
    assert.equal(f.res.phaseOf(MARKET), "FINAL", `${name}: the retry finalizes`);
    assert.equal(f.ledger.balanceOf(KEEPER), KEEPER_REWARD, `${name}: the keeper is paid once`);
    assert.equal(f.ledger.balanceOf(KEEPER_ESCROW), funded - KEEPER_REWARD, `${name}: the escrow is debited once`);
  }
});

test("a zero keeper reward moves nothing and needs no keeper or escrow account", () => {
  const f = fixture({ keeperReward: 0n });
  const proposed = f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
  f.res.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd });
  assert.equal(f.ledger.balanceOf(KEEPER_ESCROW), units("1"));
  const algebra = new IntegerAlgebra();
  assert.throws(
    () => new StylisedResolution({ ...TODAYS_RESOLUTION, keeperReward: 1n }, new SimpleResolutionHost({ hasStakeOf: () => false, boundSharesOf: () => 0n }), new SimpleJurorStakes(), new ShareLedger<bigint>(algebra), { resolutionAccount: RESOLUTION, jurorsAccount: JURORS }),
    RangeError,
  );
  assert.throws(() => {
    const g = fixture({ keeperReward: KEEPER_REWARD });
    const p = g.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT });
    g.res.finalizeUnchallenged({ marketId: MARKET, now: p.challengeEnd });
  }, RangeError);
});

test("settleRound is refused until the reveal phase is over: one second before revealEnd it reverts, at revealEnd it settles", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  vote(f, disputeId, [[0, "YES"], [1, "YES"]]);
  const { revealEnd } = f.res.roundOf(disputeId);
  expectRevert(() => f.res.settleRound({ disputeId, now: revealEnd - 1n }), "DeadlineViolation");
  assert.equal(f.res.settleRound({ disputeId, now: revealEnd }).quorumMet, true);
});

// ------------------------------------------------------------------------------------------------ fix round 2: ties, restarts, appeals

test("a round committed by a single juror who meets the quorum and withholds the reveal is tied at 0 = 0 and restarts at the same level", () => {
  const f = fixture({}, 1);
  const { disputeId } = dispute(f);
  const round = f.res.roundOf(disputeId);
  f.res.commitVote({ disputeId, juror: juror(0), choice: "YES", now: round.commitEnd - 5n });
  const settled = f.res.settleRound({ disputeId, now: round.revealEnd });
  assert.equal(settled.quorumMet, true, "100 committed of 100 staked meets 20%");
  assert.equal(settled.tied, true);
  assert.equal(settled.restarted, true);
  assert.equal(settled.leadingChoice, undefined);
  assert.equal(f.res.disputeOf(disputeId).appealRound, 0n, "a restart stays at the same level");
});

test("a revealed vote from a restarted round is never slashed as incoherent, before or after the dispute is finalized", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  // Round 0: one juror reveals NO, below the quorum of 200, so the round restarts.
  const end0 = vote(f, disputeId, [[0, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end0 }).restarted, true);
  assert.equal(f.res.settleVote({ disputeId, round: 0n, juror: juror(0) }).slashed, 0n, "judged at once, and not a loser: the round did not count");
  // Round 1 settles YES, and the dispute finalizes.
  const end1 = vote(f, disputeId, [[1, "YES"], [2, "YES"], [3, "NO"]]);
  f.res.settleRound({ disputeId, now: end1 });
  f.res.finalizeDispute({ disputeId, now: f.res.roundOf(disputeId).appealEnd, keeper: KEEPER });
  assert.equal(f.res.settleVote({ disputeId, round: 1n, juror: juror(3) }).slashed, 5n, "in the deciding round the incoherent NO is slashed");
  // Same shape with a restarted round whose vote is judged only after the finalize.
  const g = fixture();
  const second = dispute(g);
  const gEnd0 = vote(g, second.disputeId, [[0, "NO"]]);
  g.res.settleRound({ disputeId: second.disputeId, now: gEnd0 });
  const gEnd1 = vote(g, second.disputeId, [[1, "YES"], [2, "YES"]]);
  g.res.settleRound({ disputeId: second.disputeId, now: gEnd1 });
  g.res.finalizeDispute({ disputeId: second.disputeId, now: g.res.roundOf(second.disputeId).appealEnd, keeper: KEEPER });
  assert.equal(g.res.settleVote({ disputeId: second.disputeId, round: 0n, juror: juror(0) }).slashed, 0n, "the final choice YES differs from its NO, but its round restarted");
});

test("an appeal by an account that posted a bond on the other side is a SelfChallenge: the proposer cannot appeal a result that stands for the proposer", () => {
  const f = fixture();
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[0, "YES"], [1, "YES"]]); // YES stands: the proposer's side leads
  f.res.settleRound({ disputeId, now: end });
  const appealAt = f.res.roundOf(disputeId).appealEnd - 5n;
  expectRevert(() => f.res.appeal({ disputeId, appellant: PROPOSER, now: appealAt }), "SelfChallenge");
  assert.equal(f.res.appeal({ disputeId, appellant: APPELLANT, now: appealAt }).level, 1n);
});

// ------------------------------------------------------------------------------------------------ credited quorum (issue #64, item 7; O-25)

/**
 * Twenty jurors with a stake of 100 each (2,000 in all), phase-in reached, and the first `credited` of them eligible for levels 1 to 3
 * from time 0. A level-0 round decides with four voters and is appealed; the returned dispute is at its first round of level 1.
 */
function creditedAppeal(credited: number, overrides: Partial<ResolutionParams> = {}): { f: Fixture; disputeId: bigint } {
  const f = fixture(overrides, 20);
  f.host.setPhasedIn(true);
  for (let i = 0; i < credited; i++) f.stakes.setEligibility(juror(i), [1, 2, 3], 0n);
  const { disputeId } = dispute(f);
  const end = vote(f, disputeId, [[10, "YES"], [11, "YES"], [12, "YES"], [13, "YES"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).quorumMet, true, "level 0 has no threshold: 400 of 2,000 meets 20%");
  f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId, 0n).appealEnd - 5n });
  return { f, disputeId };
}

test("the quorum of a round with a credit threshold is a share of the eligible stake, never below the level-0 quorum of all the stake", () => {
  assert.equal(creditedQuorumWeight(TODAYS_RESOLUTION, 1, 2_000n, 500n), 400n, "30% of 500 is 150; the floor, 20% of 2,000, is 400");
  assert.equal(creditedQuorumWeight(TODAYS_RESOLUTION, 1, 2_000n, 1_600n), 480n, "30% of 1,600 is 480, above the floor");
  assert.equal(creditedQuorumWeight(TODAYS_RESOLUTION, 3, 2_000n, 1_000n), 500n, "50% of 1,000");
  assert.equal(creditedQuorumWeight(TODAYS_RESOLUTION, 2, 2_009n, 0n), 401n, "the floor rounds down: 2,009 x 2,000 / 10,000 = 401.8");
  assert.equal(creditedQuorumWeight(TODAYS_RESOLUTION, 1, 2_000n, 2_000n), quorumWeight(TODAYS_RESOLUTION, 1, 2_000n), "all stake eligible: the old quorum");
});

test("juror stakes keep the eligibility of each juror as checkpoints, and the eligible stake of a level as their sum", () => {
  const stakes = new SimpleJurorStakes();
  stakes.setStake(juror(0), 100n, 0n);
  stakes.setStake(juror(1), 50n, 0n);
  stakes.setEligibility(juror(0), [1, 2], 10n);
  stakes.setEligibility(juror(1), [1], 20n);
  stakes.setStake(juror(0), 70n, 30n);
  stakes.setEligibility(juror(0), [1], 40n);
  assert.equal(stakes.eligibleStakeAt(1, 5n), 0n);
  assert.equal(stakes.eligibleStakeAt(1, 10n), 100n);
  assert.equal(stakes.eligibleStakeAt(1, 25n), 150n);
  assert.equal(stakes.eligibleStakeAt(1, 35n), 120n, "juror 0's stake fell to 70");
  assert.equal(stakes.eligibleStakeAt(2, 35n), 70n);
  assert.equal(stakes.eligibleStakeAt(2, 45n), 0n);
  assert.equal(stakes.eligibleAt(juror(0), 2, 35n), true);
  assert.equal(stakes.eligibleAt(juror(0), 2, 45n), false);
  assert.equal(stakes.eligibleAt(juror(1), 3, 45n), false);
});

test("after phase-in a level-1 round counts the eligible stake: 500 of 2,000 is below 30% of all the stake but meets the floor, 20%", () => {
  const { f, disputeId } = creditedAppeal(5);
  const round = f.res.roundOf(disputeId);
  assert.equal(round.level, 1n);
  assert.equal(round.creditThreshold, 5n);
  assert.equal(round.quorumWeight, 400n, "max(30% of 500, 20% of 2,000)");
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(5), choice: "NO", now: round.commitEnd - 5n }), "InsufficientCredit");
  const end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"]]);
  const settled = f.res.settleRound({ disputeId, now: end });
  assert.equal(settled.quorumMet, true, "400 of the eligible 500; the old quorum was 600");
  assert.equal(settled.restarted, false);
});

test("a round whose eligible stake is below the level-0 quorum of all the stake runs without the gate: any juror may commit, and its quorum is 30% of all the stake (R-1)", () => {
  const { f, disputeId } = creditedAppeal(3); // 300 eligible of 2,000: below 20%, so a credited round could never decide
  const round = f.res.roundOf(disputeId);
  assert.equal(round.level, 1n);
  assert.equal(round.creditThreshold, 0n);
  assert.equal(round.quorumWeight, 600n, "30% of 2,000, the rule before the phase-in");
  // the eligible jurors alone do not reach it, as before the phase-in
  let end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).restarted, true, "300 is below 600");
  // the restarted round has the same fallback and admits jurors without credit: they carry it
  assert.equal(f.res.roundOf(disputeId).creditThreshold, 0n);
  end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"], [4, "NO"], [5, "NO"]]);
  const settled = f.res.settleRound({ disputeId, now: end });
  assert.equal(settled.quorumMet, true, "600 of 2,000, with three jurors that have no credit");
  assert.equal(settled.restarted, false);
});

test("a credited round at exactly the floor keeps the gate: 400 eligible of 2,000 is 20%, and one more unit of stake in all is not", () => {
  const { f, disputeId } = creditedAppeal(4);
  const round = f.res.roundOf(disputeId);
  assert.equal(round.creditThreshold, 5n);
  assert.equal(round.quorumWeight, 400n, "max(30% of 400, 20% of 2,000)");
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(5), choice: "NO", now: round.commitEnd - 5n }), "InsufficientCredit");
  const end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).quorumMet, true, "the four eligible jurors decide it");
  // one unit above: the same four eligible jurors, but 2,001 of stake in all
  const g = fixture({}, 20);
  g.host.setPhasedIn(true);
  for (let i = 0; i < 4; i++) g.stakes.setEligibility(juror(i), [1, 2, 3], 0n);
  g.stakes.setStake(juror(19), 101n, 0n);
  const { disputeId: id } = dispute(g);
  const level0 = vote(g, id, [[10, "YES"], [11, "YES"], [12, "YES"], [13, "YES"]]);
  g.res.settleRound({ disputeId: id, now: level0 });
  g.res.appeal({ disputeId: id, appellant: APPELLANT, now: g.res.roundOf(id, 0n).appealEnd - 5n });
  assert.equal(g.res.roundOf(id).creditThreshold, 0n, "400 x 10,000 < 2,001 x 2,000");
});

test("a juror that becomes eligible after the round's snapshot is not admitted, and the eligible stake is read at the snapshot", () => {
  const { f, disputeId } = creditedAppeal(5);
  const round = f.res.roundOf(disputeId);
  f.stakes.setEligibility(juror(7), [1, 2, 3], round.snapshotAt + 1n);
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(7), choice: "NO", now: round.commitEnd - 5n }), "InsufficientCredit");
  assert.equal(f.res.roundOf(disputeId).quorumWeight, 400n);
  assert.equal(f.stakes.eligibleStakeAt(1, round.snapshotAt), 500n);
});

test("a juror whose credit decayed below the threshold before the snapshot is counted in the quorum base but not admitted, even if it gains credit after", () => {
  const { f, disputeId } = creditedAppeal(5);
  const round = f.res.roundOf(disputeId);
  // juror 7 met the threshold, then its credit decayed below it before the snapshot with no sync: its bit is stale high
  f.stakes.setEligibility(juror(7), [], 0n, [1, 2, 3]);
  assert.equal(f.stakes.eligibleStakeAt(1, round.snapshotAt), 600n, "the quorum base overcounts the decayed juror: accepted");
  // it earns credit after the snapshot: from then on its credit meets the threshold, and the snapshot is unchanged
  f.stakes.setEligibility(juror(7), [1, 2, 3], round.snapshotAt + 1n);
  assert.equal(f.stakes.eligibleAt(juror(7), 1, round.snapshotAt), false);
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(7), choice: "NO", now: round.commitEnd - 5n }), "InsufficientCredit");
  // a juror whose credit stayed above the threshold through the snapshot is admitted
  assert.equal(f.res.commitVote({ disputeId, juror: juror(0), choice: "NO", now: round.commitEnd - 5n }).weight, 100n);
});

test("a juror eligible at the snapshot whose credit dropped below the threshold before it commits is not admitted, and the round restarts without its weight", () => {
  const { f, disputeId } = creditedAppeal(5);
  const round = f.res.roundOf(disputeId);
  const commitAt = round.commitEnd - 5n;
  // juror 0 was eligible at the snapshot; its credit drops below the threshold after it with no sync, so it stays in the quorum base
  f.stakes.setEligibility(juror(0), [], round.snapshotAt + 1n, [1, 2, 3]);
  assert.equal(f.stakes.eligibleAt(juror(0), 1, round.snapshotAt), true);
  assert.equal(f.stakes.eligibleAt(juror(0), 1, commitAt), false);
  assert.equal(f.stakes.eligibleStakeAt(1, commitAt), 500n, "the quorum base still counts it: the floor, 400, is the quorum");
  expectRevert(() => f.res.commitVote({ disputeId, juror: juror(0), choice: "NO", now: commitAt }), "InsufficientCredit");
  // without its 100 the three other eligible jurors weigh 300, below the quorum of 400
  const end = vote(f, disputeId, [[1, "NO"], [2, "NO"], [3, "NO"]]);
  const settled = f.res.settleRound({ disputeId, now: end });
  assert.equal(settled.quorumMet, false);
  assert.equal(settled.restarted, true);
});

test("before phase-in a level-1 round has no threshold and counts all the stake", () => {
  const f = fixture({}, 20);
  for (let i = 0; i < 5; i++) f.stakes.setEligibility(juror(i), [1, 2, 3], 0n);
  const { disputeId } = dispute(f);
  let end = vote(f, disputeId, [[10, "YES"], [11, "YES"], [12, "YES"], [13, "YES"]]);
  f.res.settleRound({ disputeId, now: end });
  f.res.appeal({ disputeId, appellant: APPELLANT, now: f.res.roundOf(disputeId, 0n).appealEnd - 5n });
  const round = f.res.roundOf(disputeId);
  assert.equal(round.creditThreshold, 0n);
  assert.equal(round.quorumWeight, 600n, "30% of 2,000");
  end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"], [4, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).restarted, true, "500 is below 600");
});

test("generation p2-alpha-1 keeps the quorum on all the stake and admits any juror, whatever its credit", () => {
  const { f, disputeId } = creditedAppeal(5, P2_ALPHA_1_TIMEOUT_RULES);
  const round = f.res.roundOf(disputeId);
  assert.equal(round.creditThreshold, 0n);
  assert.equal(round.quorumWeight, 600n);
  const end = vote(f, disputeId, [[0, "NO"], [1, "NO"], [2, "NO"], [3, "NO"], [4, "NO"], [5, "NO"]]);
  assert.equal(f.res.settleRound({ disputeId, now: end }).quorumMet, true, "juror 5 is not eligible but votes; 600 meets 30% of 2,000");
});
