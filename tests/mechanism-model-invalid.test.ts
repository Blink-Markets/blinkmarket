// Issue #28 item 10 (issue #65) in the reference model: INVALID is proposed and voted on, a strict majority decides, every bond
// backs one answer, an INVALID market refunds cost, and the fee shares follow D8. The p2-alpha-1 rule set keeps the old rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IntegerAlgebra,
  P2_ALPHA_1_TIMEOUT_RULES,
  ShareLedger,
  SimpleJurorStakes,
  SimpleResolutionHost,
  StylisedResolution,
  TODAYS_RESOLUTION,
  WAD,
  ReferenceMaker,
  distributeFees,
  takerNet,
  takerPayoff,
  type Outcome,
  type ResolutionParams,
} from "../packages/mechanism-model/src/index.ts";

const addr = (n: number): string => "0x" + n.toString(16).padStart(40, "0");
const [PROPOSER, CHALLENGER, THIRD, CREATOR, RESOLUTION, JURORS, TREASURY, KEEPER_ESCROW, KEEPER] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(addr) as [string, string, string, string, string, string, string, string, string];
const juror = (i: number): string => addr(0x5000 + i);
const MARKET = 1n;
const CLOSE_AT = 1_000_000n;
const HARD = CLOSE_AT + 1_000_000n;
const FUNDS = 1_000_000_000n;

function fixture(stakes: readonly bigint[] = [600n, 300n, 100n], over: Partial<ResolutionParams> = {}) {
  const ledger = new ShareLedger<bigint>(new IntegerAlgebra());
  for (const who of [PROPOSER, CHALLENGER, THIRD]) ledger.mint(who, FUNDS);
  const host = new SimpleResolutionHost({ hasStakeOf: () => false, boundSharesOf: () => 0n });
  // maxPayout 100,000,000: the 5% bonds are 5,000,000, as in issue #65's worked table
  host.addMarket({ marketId: MARKET, creator: CREATOR, maxPayout: 100_000_000n, closeAt: CLOSE_AT, proposalDeadline: CLOSE_AT + 100_000n, hardDeadline: HARD });
  const jurorStakes = new SimpleJurorStakes();
  stakes.forEach((stake, i) => jurorStakes.setStake(juror(i), stake, 0n));
  ledger.mint(KEEPER_ESCROW, TODAYS_RESOLUTION.keeperReward); // the creator escrows it with the market
  const res = new StylisedResolution({ ...TODAYS_RESOLUTION, ...over }, host, jurorStakes, ledger, { resolutionAccount: RESOLUTION, jurorsAccount: JURORS, treasuryAccount: TREASURY, keeperEscrowAccount: KEEPER_ESCROW });
  res.register(MARKET);
  const gained = (who: string): bigint => ledger.balanceOf(who) - ([PROPOSER, CHALLENGER, THIRD].includes(who) ? FUNDS : 0n);
  return { res, host, ledger, gained };
}
type F = ReturnType<typeof fixture>;

function opened(f: F, proposed: Outcome, claim: Outcome): bigint {
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: proposed, now: CLOSE_AT + 1n });
  return f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, claim, now: CLOSE_AT + 2n }).disputeId;
}

function round(f: F, disputeId: bigint, choices: readonly (Outcome | undefined)[]) {
  const r = f.res.roundOf(disputeId);
  choices.forEach((choice, i) => choice && f.res.commitVote({ disputeId, juror: juror(i), choice, now: r.commitEnd - 1n }));
  choices.forEach((choice, i) => choice && f.res.revealVote({ disputeId, juror: juror(i), now: r.commitEnd }));
  return f.res.settleRound({ disputeId, now: r.revealEnd });
}
const unanimous = (f: F, id: bigint, choice: Outcome) => round(f, id, [choice, choice, choice]);
const finalize = (f: F, disputeId: bigint) => f.res.finalizeDispute({ disputeId, now: f.res.roundOf(disputeId).appealEnd, keeper: KEEPER });
const appeal = (f: F, disputeId: bigint, appellant: string, choice: Outcome) =>
  f.res.appeal({ disputeId, appellant, choice, now: f.res.roundOf(disputeId).revealEnd });
const reverts = (run: () => unknown, error: string) => assert.throws(run, (e: unknown) => (e as { error?: string }).error === error, error);

test("INVALID can be proposed and stands unchallenged", () => {
  const f = fixture();
  const { challengeEnd } = f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "INVALID", now: CLOSE_AT });
  f.res.finalizeUnchallenged({ marketId: MARKET, now: challengeEnd, keeper: KEEPER });
  assert.equal(f.host.finalOf(MARKET), "INVALID");
  assert.equal(f.gained(PROPOSER), 0n);
  assert.deepEqual(f.res.feeContext(MARKET, "INVALID"), { proposalWon: true, overturnWinner: false });
});

test("a strict majority of the revealed weight decides: a plurality and an even split restart", () => {
  for (const [stakes, choices] of [
    [[400n, 350n, 250n], ["YES", "NO", "INVALID"]],
    [[500n, 500n], ["NO", "INVALID"]],
  ] as const) {
    const f = fixture(stakes);
    assert.equal(round(f, opened(f, "YES", "NO"), choices).restarted, true);
  }
  const f = fixture([510n, 490n]);
  assert.equal(round(f, opened(f, "YES", "NO"), ["INVALID", "NO"]).leadingChoice, "INVALID");
});

test("the worked bond table of issue #65: proposer 5, challenger 5, appeal 10, juror cut 20%", () => {
  const row = (claim: Outcome, rounds: (f: F, id: bigint) => void) => {
    const f = fixture();
    const id = opened(f, "YES", claim);
    rounds(f, id);
    finalize(f, id);
    return [f.gained(PROPOSER), f.gained(CHALLENGER), f.gained(THIRD), f.gained(JURORS), f.gained(TREASURY)].map((v) => v / 1_000_000n);
  };
  assert.deepEqual(row("NO", (f, id) => unanimous(f, id, "NO")), [-5n, 4n, 0n, 1n, 0n]);
  assert.deepEqual(row("NO", (f, id) => unanimous(f, id, "INVALID")), [-5n, 0n, 0n, 1n, 4n]);
  assert.deepEqual(row("NO", (f, id) => (unanimous(f, id, "NO"), appeal(f, id, THIRD, "INVALID"), unanimous(f, id, "INVALID"))), [-5n, 0n, 4n, 1n, 0n]);
  assert.deepEqual(row("NO", (f, id) => (unanimous(f, id, "INVALID"), appeal(f, id, CHALLENGER, "NO"), unanimous(f, id, "INVALID"))), [-5n, -10n, 0n, 3n, 12n]);
  assert.deepEqual(row("INVALID", (f, id) => unanimous(f, id, "YES")), [4n, -5n, 0n, 1n, 0n]);
});

test("each bond backs one answer: the claim differs from the proposal, the appeal from the leading choice", () => {
  const f = fixture();
  f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "YES", now: CLOSE_AT + 1n });
  reverts(() => f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, claim: "YES", now: CLOSE_AT + 2n }), "InvalidChoice");
  const { disputeId } = f.res.challengeResult({ marketId: MARKET, challenger: CHALLENGER, claim: "NO", now: CLOSE_AT + 2n });
  unanimous(f, disputeId, "INVALID");
  reverts(() => appeal(f, disputeId, THIRD, "INVALID"), "InvalidChoice");
  reverts(() => appeal(f, disputeId, PROPOSER, "NO"), "SelfChallenge");
  appeal(f, disputeId, THIRD, "NO");
  unanimous(f, disputeId, "NO");
  finalize(f, disputeId);
  assert.equal(f.res.overturnWinner(MARKET), CHALLENGER, "the first bond that backed NO is the challenger's");
});

test("an undecided INVALID did not let an INVALID proposal win", () => {
  const f = fixture();
  opened(f, "INVALID", "NO");
  f.res.finalizeTimeout({ marketId: MARKET, now: HARD, keeper: KEEPER });
  assert.deepEqual(f.res.feeContext(MARKET, "INVALID"), { proposalWon: false, overturnWinner: false });
});

test("D8 fee shares: an INVALID market pays the proposer or the first INVALID backer, the rest to the treasury", () => {
  const FEES = { creatorShareBps: 2500n, resolutionShareBps: 1500n, jurorShareBps: 1500n, overturnShareBps: 1500n, callerTipBps: 500n };
  const split = (proposalWon: boolean, overturnWinner: boolean) => distributeFees(10_000n, "INVALID", { proposalWon, overturnWinner }, FEES, "decided");
  assert.deepEqual(split(true, false), { creator: 0n, proposer: 1_425n, overturnWinner: 0n, jurors: 1_500n, treasury: 7_000n, tip: 75n });
  assert.deepEqual(split(false, true), { creator: 0n, proposer: 0n, overturnWinner: 1_500n, jurors: 1_500n, treasury: 6_925n, tip: 75n });
  assert.deepEqual(split(false, false), { creator: 0n, proposer: 0n, overturnWinner: 0n, jurors: 1_500n, treasury: 8_425n, tip: 75n });
});

test("an INVALID market refunds a position at its cost; p2-alpha-1 paid half a share", () => {
  const maker = new ReferenceMaker(addr(9), { halfSpreadWad: 0n, tradingFeeWad: WAD / 100n, dragGridWad: [], capacity: 1_000n });
  maker.sell({ taker: THIRD, side: "YES", shares: 1_000n, baselineWad: WAD / 10n, certainCostOf: () => 0n });
  assert.equal(takerPayoff(maker.fills, THIRD, "INVALID"), 500n);
  assert.equal(takerPayoff(maker.fills, THIRD, "INVALID", "cost"), 100n);
  assert.equal(takerNet(maker.fills, THIRD, "INVALID", "cost"), -1n, "only the fee is lost");
});

test("the p2-alpha-1 rule set keeps two choices", () => {
  const f = fixture(undefined, P2_ALPHA_1_TIMEOUT_RULES);
  reverts(() => f.res.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "INVALID", now: CLOSE_AT }), "InvalidOutcome");
  const id = opened(f, "YES", "NO");
  reverts(() => unanimous(f, id, "INVALID"), "InvalidVote");
});
