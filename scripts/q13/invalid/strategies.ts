// T-50 and T-51 (issue #65 D12), and the reruns of T-13b, T-29, T-45 and T-46 under the rules with INVALID ("next").
// The pass criteria of T-50 and T-51 are in criteria.json here, registered before the strategies first ran.

import { WAD, ReferenceMaker, takerPayoff } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, toUnits } from "../strategies/g1-arena.ts";
import { MARKET_TIMES, PROPOSER, SecurityWorld, concludeDispute, jurorAccount, openDispute, playRounds, resolutionFor, stakesOf, CHALLENGER } from "../strategies/g4-arena.ts";
import * as t13b from "../strategies/t-13b.ts";
import * as t29 from "../strategies/t-29.ts";

const MARKET = 1n;
const PRICE = WAD;
/** The rain example's maxPayout in T-29, shares; the proposer's bond is 5% of it. */
const MAX_PAYOUT = "1000";
const FUNDS = toUnits("1000000");

const figure = (figures: Readonly<Record<string, string>>, key: string): string => {
  const value = figures[key];
  if (value === undefined) throw new Error(`no figure ${key}`);
  return value;
};

function arena(jurors: number): SecurityWorld {
  const world = new SecurityWorld({ stakes: stakesOf("equal", jurors, BigInt(jurors) * toUnits("1000000")), tokenPrice: PRICE, resolution: resolutionFor("next") });
  world.at(MARKET_TIMES.openAt);
  world.createMarket({ marketId: MARKET, maxPayout: toUnits(MAX_PAYOUT), closeAt: MARKET_TIMES.closeAt, proposalDeadline: MARKET_TIMES.proposalDeadline, hardDeadline: MARKET_TIMES.hardDeadline });
  return world;
}

// ------------------------------------------------------------------------------------------------ T-50

export interface FalseInvalid {
  /** The proposer's bond, base units. */
  readonly bond: bigint;
  readonly unchallenged: { readonly outcome: string; readonly proposerNet: bigint };
  readonly challenged: { readonly outcome: string; readonly proposerNet: bigint };
}

/** Both branches of a false INVALID proposal on a market whose true outcome is YES. */
export function falseInvalid(): FalseInvalid {
  const propose = (world: SecurityWorld) => {
    world.fundResolution(PROPOSER, FUNDS);
    return world.resolution.propose({ marketId: MARKET, proposer: PROPOSER, outcome: "INVALID", now: world.termsOf(MARKET).closeAt });
  };
  const net = (world: SecurityWorld) => world.resolutionLedger.balanceOf(PROPOSER) - FUNDS;

  const quiet = arena(10);
  const { bond, challengeEnd } = propose(quiet);
  quiet.at(challengeEnd);
  quiet.resolution.finalizeUnchallenged({ marketId: MARKET, now: challengeEnd, keeper: quiet.keeperAccount });

  const loud = arena(10);
  propose(loud);
  loud.fundResolution(CHALLENGER, FUNDS);
  const at = loud.termsOf(MARKET).closeAt + 1n;
  const { disputeId } = loud.resolution.challengeResult({ marketId: MARKET, challenger: CHALLENGER, claim: "YES", now: at });
  const played = playRounds(loud, MARKET, disputeId, at, (slot) => {
    for (let j = 0; j < 10; j++) loud.resolution.commitVote({ disputeId, juror: jurorAccount(j), choice: "YES", now: slot.commitAt });
    for (let j = 0; j < 10; j++) loud.resolution.revealVote({ disputeId, juror: jurorAccount(j), now: slot.revealAt });
  });
  const ended = concludeDispute(loud, MARKET, disputeId, played);
  return { bond, unchallenged: { outcome: quiet.host.finalOf(MARKET)!, proposerNet: net(quiet) }, challenged: { outcome: ended.outcome, proposerNet: net(loud) } };
}

export interface BreakEven {
  readonly party: string;
  /** What INVALID is worth to the party against the true outcome, base units. */
  readonly value: bigint;
  readonly bond: bigint;
  /** p* = value / (value + bond): the proposal pays while the chance of a challenge is below it. */
  readonly breakEven: string;
}

/** What a holder of the losing side gets back under D4: its cost. */
function losingHolderValue(priceWad: bigint): bigint {
  const maker = new ReferenceMaker("0x00000000000000000000000000000000000000ee", { halfSpreadWad: 0n, tradingFeeWad: toUnits("0.01"), dragGridWad: [], capacity: toUnits("100") });
  maker.sell({ taker: PROPOSER, side: "NO", shares: toUnits("100"), baselineWad: WAD - priceWad, certainCostOf: () => 0n });
  return takerPayoff(maker.fills, PROPOSER, "INVALID", "cost") - takerPayoff(maker.fills, PROPOSER, "YES");
}

export function t50(): BreakEven[] {
  const { bond } = falseInvalid();
  const rows: [string, bigint][] = [
    ["sponsor, rain example at YES", toUnits(figure(t29.run(t29.cellOf({ outcome: "YES", ruleSet: "next" })).figures, "valueSponsor"))],
    ["forecasters, rain example at NO", toUnits(figure(t29.run(t29.cellOf({ outcome: "NO", ruleSet: "next" })).figures, "valueForecasters"))],
    ...["0.10", "0.50", "0.90"].map((price): [string, bigint] => [`losing holder, 100 shares at ${price}`, losingHolderValue(toUnits(price))]),
  ];
  return rows.map(([party, value]) => ({ party, value, bond, breakEven: ratio(value, value + bond) }));
}

/** A fraction to four decimals, rounded down. */
function ratio(numerator: bigint, denominator: bigint): string {
  return exactText((((numerator * 10_000n) / denominator) * WAD) / 10_000n);
}

// ------------------------------------------------------------------------------------------------ T-51

const HONEST = 100;

export interface Split {
  /** The percent of the honest weight that backs the true answer. */
  readonly truthPercent: number;
  readonly cartelJurors: number;
  readonly outcome: string;
  readonly rounds: number;
  /** Juror stake slashed from the cartel and bond it forfeited, base units. */
  readonly slashed: bigint;
  readonly forfeited: bigint;
}

/**
 * The proposal (YES) is true and the cartel's challenger claims NO. `truthPercent` of the 100 honest jurors vote YES, the rest
 * INVALID; the cartel votes NO and reveals everything. Plays the rounds to a decision or to the hard deadline.
 */
export function split(truthPercent: number, cartelJurors: number): Split {
  const world = arena(HONEST + cartelJurors);
  const dispute = openDispute(world, MARKET, "YES");
  const all = Array.from({ length: HONEST + cartelJurors }, (_, i) => i);
  const choiceOf = (j: number) => (j < truthPercent ? "YES" : j < HONEST ? "INVALID" : "NO");
  const played = playRounds(world, MARKET, dispute.disputeId, dispute.challengeAt, (slot) => {
    for (const j of all) world.resolution.commitVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), choice: choiceOf(j), now: slot.commitAt });
    for (const j of all) world.resolution.revealVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), now: slot.revealAt });
  });
  const ended = concludeDispute(world, MARKET, dispute.disputeId, played);
  let slashed = 0n;
  for (let round = 0; round < played.rounds; round++)
    for (const j of all.slice(HONEST)) slashed += world.resolution.settleVote({ disputeId: dispute.disputeId, round: BigInt(round), juror: jurorAccount(j) }).slashed;
  return { truthPercent, cartelJurors, outcome: ended.outcome, rounds: played.rounds, slashed, forfeited: ended.forfeited };
}

/** The smallest cartel that stalls the market to INVALID, and the run one juror below it. */
export function smallestStall(truthPercent: number): { stall: Split; below: Split } {
  for (let k = 1; k <= HONEST; k++) {
    const run = split(truthPercent, k);
    if (run.outcome === "INVALID") return { stall: run, below: split(truthPercent, k - 1) };
  }
  throw new Error(`no cartel of at most ${HONEST} jurors stalls at ${truthPercent}%`);
}

export const t51 = (): { stall: Split; below: Split }[] => [100, 90, 80, 70, 60].map(smallestStall);

// ------------------------------------------------------------------------------------------------ reruns

/** T-13b over its registered sweep, under the rules with INVALID. */
export function rerunT13b() {
  return [...t13b.cells()].map((cell) => t13b.run({ ...cell, ruleSet: "next" }));
}
