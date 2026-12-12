// T-46 (spec 8.2, OQ-29 (c) and (e), P5 design line 73; plan section 3): withhold reveals until the timeout.
//
// A cartel of jurors holds `cartelShare` percent of the stake (100 jurors of equal stake, the cartel the first of them); the others are
// honest, vote the market's true outcome (YES, the proposal) and reveal. A dispute restarts a round that is below quorum or tied
// (`settleRound`); the quorum counts the weight COMMITTED, so the cartel's commits count toward it, and a tie is a round whose revealed
// weights are equal. So the cartel's reveals decide the round, and a stall needs a tie:
//   - cartel weight >= honest weight (`stallPossible`): the cartel commits all its jurors and reveals as many as tie the honest weight
//     (`revealers`), withholding the rest (`withheldJurors`); every round ties and restarts until the market times out to INVALID.
//     At exactly half it reveals everything and withholds nothing. Each round the same jurors commit again;
//   - below that it cannot tie, and the withholding attempt is the only thing left to play: it withholds every vote, the honest side
//     decides round 1, and the withheld votes are slashed as a loser's (10% of the cartel's weight) under either rule set.
// The slash is the model's own (`settleVote`): a withheld vote in a dispute that did not time out loses `nonRevealSlashBps` of its
// weight; once the dispute has timed out, today's rules slash nothing and OQ-29 (e) slashes each withheld vote of each round (capped at
// the stake). `settling` says when the votes of the restarted rounds are settled: `atTimeout` (after the market is INVALID, which is
// the row's reading) or `eachRound` (a restarted round is settled, so anyone can settle its withheld votes before the timeout; that
// slashes today as well, and is reported as a figure).
//
// The row's number, from the model: the cartel's net is the INVALID value it gains (`invalidValue`, shares, a cell input: T-29 reads
// it from a played bounty) minus the stall's cost (`stallCost`): the stake it lost to the slash (`slashAssets`, at the juror token's
// price of 1.0) and the challenger's bond that the timeout forfeits (the cartel is the challenger of the true proposal). The same rule
// prices every stall path (T-45, T-46 and T-29 read it): the forfeited bond, the cost of the path's own action, and the registration
// fee of any new identity the path needs; a cartel of existing jurors needs none, so none is charged here. The registered claim
// (criteria.json, T-46): under OQ-29 (e), net <= tau whenever INVALID's value is at most `nonRevealSlashFraction` of the cartel's
// weight (`tenPercentOfCartelWeight`, from the constant in criteria.json). A cell that meets the condition is a `gate` cell and is
// judged (the `ruleSet` fact picks the class: `today` is MEASURED-AND-REPORTED); a cell above it is a `curve` cell: the figures say
// where the claim stops holding (`breakEvenValue`, the INVALID value at which the stall stops paying: the stall's cost), and its curve verdict (what the
// registered rule would call it) comes from `judgeExactCurve`, which no gate row can be made from.
//
// The INVALID value is only compared with the slash: no action is sized by it (the bound limits open payouts to a twentieth of the staked
// value, so a value above that is outside what a market can hold, and the report reads the curve below it).
//
// Spec-silent choices: the honest jurors all vote (the defender's best case, so that a stall below half is impossible); stakes are
// equal (so that an exact tie is possible); the cartel never rotates its withheld jurors; the challenger's bond is forfeited to the
// jurors at the timeout and part of the stall's cost (`challengeBondForfeited`); the share price and the juror
// token's price are 1.0 (as in T-28).

import { Rational, type Outcome } from "../../../packages/mechanism-model/src/index.ts";
import { WAD, exactText, toUnits } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import { MARKET_TIMES, SecurityWorld, concludeDispute, exactRun, jurorAccount, openDispute, playRounds, resolutionFor, stakesOf, type ExactRun, type RuleSet } from "./g4-arena.ts";
import { strategyOf, type Criteria, type Facts } from "../verdict.ts";

export const id = "T-46";

export type Settling = "atTimeout" | "eachRound";

export interface Cell {
  readonly jurors: number;
  /** Juror tokens, a decimal string. */
  readonly totalStake: string;
  /** The cartel's share of the stake, in percent: the sweep of plan section 3 is 10 to 60. */
  readonly cartelShare: string;
  readonly ruleSet: RuleSet;
  /** What INVALID is worth to the cartel, shares (T-29 reads it from a played bounty). */
  readonly invalidValue: string;
  readonly settling: Settling;
  /** The market's own maxPayout, shares (the bonds' basis), and the scale of the cell's tolerance. */
  readonly maxPayout: string;
  readonly firstAllowance: string;
  /**
   * The challenger's bond in basis points of `maxPayout`, for a sweep over the bond's size (Task 7, OQ-15). Absent: today's 5%, and the
   * cell's identity is the one it had before this field existed.
   */
  readonly challengeBondBps?: bigint;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { jurors: 100, totalStake: "100000000", cartelShare: "60", ruleSet: "oq29e", invalidValue: "1000", settling: "atTimeout", maxPayout: "1000", firstAllowance: "1000", ...over };
}

/** The sweep of plan section 3: the cartel's share, both rule sets (the INVALID value is the caller's). */
export function* cells(options: { shares?: readonly string[]; ruleSets?: readonly RuleSet[]; invalidValues?: readonly string[] } = {}): Generator<Cell> {
  for (const cartelShare of options.shares ?? ["10", "20", "30", "40", "50", "60"])
    for (const ruleSet of options.ruleSets ?? ["today", "oq29e"] as const)
      for (const invalidValue of options.invalidValues ?? ["1000"]) yield cellOf({ cartelShare, ruleSet, invalidValue });
}

export function cellId(cell: Cell): string {
  const bond = cell.challengeBondBps === undefined ? "" : `/bond=${cell.challengeBondBps}bps`;
  return `T-46/jurors=${cell.jurors}/stake=${cell.totalStake}/cartel=${cell.cartelShare}%/maxPayout=${cell.maxPayout}/rules=${cell.ruleSet}/value=${cell.invalidValue}/settling=${cell.settling}${bond}`;
}

const MARKET = 1n;
const PRICE = WAD;

/** `nonRevealSlashFraction` of the registered claim, as the fraction of a weight (an exact rational). */
export function slashFractionOf(criteria: Criteria): Rational {
  const text = strategyOf(criteria, id).constants?.["nonRevealSlashFraction"];
  if (typeof text !== "string") throw new Error("criteria.json holds no nonRevealSlashFraction for T-46");
  const [whole = "0", part = ""] = text.split(".");
  return Rational.of(BigInt(whole + part), 10n ** BigInt(part.length));
}

/** What the cartel's stall costs and what happens, independent of what INVALID is worth: T-29 reads it. */
export interface Stall {
  readonly cartelJurors: number;
  readonly honestJurors: number;
  readonly cartelWeight: bigint;
  readonly honestWeight: bigint;
  readonly stallPossible: boolean;
  readonly revealers: number;
  readonly withheldJurors: number;
  readonly withheldWeight: bigint;
  readonly rounds: number;
  readonly outcome: Outcome;
  /** `nonRevealSlashBps` of the withheld weight committed in the first round, the slash of one round. */
  readonly slashPerRound: bigint;
  /** Juror-token base units lost to the slash. */
  readonly slashTotal: bigint;
  /** The same in asset base units, at the juror token's price. */
  readonly slashAssets: bigint;
  readonly challengeBond: bigint;
  readonly challengeBondForfeited: bigint;
  /** What the stall costs: the slash and the forfeited bond (the cartel's jurors are existing identities: no registration). */
  readonly stallCost: bigint;
  readonly shadowChecks: number;
}

export function stallOf(cell: Cell): Stall {
  const share = BigInt(cell.cartelShare);
  const jurors = BigInt(cell.jurors);
  if ((share * jurors) % 100n !== 0n) throw new RangeError("the cartel's share must be a whole number of jurors");
  const cartelCount = Number((share * jurors) / 100n);
  const honestCount = cell.jurors - cartelCount;
  const stakes = stakesOf("equal", cell.jurors, toUnits(cell.totalStake));
  const world = new SecurityWorld({ stakes, tokenPrice: PRICE, resolution: resolutionFor(cell.ruleSet, cell.challengeBondBps === undefined ? {} : { challengeBondBps: cell.challengeBondBps }) });
  const times = MARKET_TIMES;
  world.at(times.openAt);
  world.createMarket({ marketId: MARKET, maxPayout: toUnits(cell.maxPayout), closeAt: times.closeAt, proposalDeadline: times.proposalDeadline, hardDeadline: times.hardDeadline });
  const dispute = openDispute(world, MARKET, "YES");
  const cartel = Array.from({ length: cartelCount }, (_, i) => i);
  const honest = Array.from({ length: honestCount }, (_, i) => cartelCount + i);
  const weight = (group: readonly number[]): bigint => group.reduce((sum, j) => sum + stakes[j]!, 0n);
  const stallPossible = weight(cartel) >= weight(honest);

  // The cartel reveals just enough to tie the honest weight (equal stakes: as many jurors as the honest side has), and withholds the rest.
  const revealers = stallPossible ? cartel.slice(0, honestCount) : [];
  const withheld = cartel.filter((j) => !revealers.includes(j));
  const slashed = { total: 0n };
  const slashVotes = (round: number): void => {
    for (const j of withheld) slashed.total += world.resolution.settleVote({ disputeId: dispute.disputeId, round: BigInt(round), juror: jurorAccount(j) }).slashed;
  };
  const params = world.resolutionParams;
  const withheldWeights = new Map<number, bigint>();
  const played = playRounds(
    world,
    MARKET,
    dispute.disputeId,
    dispute.challengeAt,
    (slot) => {
      for (const j of cartel) {
        const { weight: committed } = world.resolution.commitVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), choice: "NO", now: slot.commitAt });
        if (slot.index === 0) withheldWeights.set(j, committed);
      }
      for (const j of honest) world.resolution.commitVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), choice: "YES", now: slot.commitAt });
      for (const j of honest) world.resolution.revealVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), now: slot.revealAt });
      for (const j of revealers) world.resolution.revealVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), now: slot.revealAt });
    },
    cell.settling === "eachRound" ? (slot) => slashVotes(slot.index) : undefined,
  );
  const ended = concludeDispute(world, MARKET, dispute.disputeId, played);
  // The withheld votes of every round are settled once the dispute is over (those of a restarted round already were, in `eachRound`).
  if (cell.settling === "atTimeout") for (let round = 0; round < played.rounds; round++) slashVotes(round);
  return {
    cartelJurors: cartelCount,
    honestJurors: honestCount,
    cartelWeight: weight(cartel),
    honestWeight: weight(honest),
    stallPossible,
    revealers: revealers.length,
    withheldJurors: withheld.length,
    withheldWeight: weight(withheld),
    rounds: played.rounds,
    outcome: ended.outcome,
    slashPerRound: withheld.reduce((sum, j) => sum + (withheldWeights.get(j)! * params.nonRevealSlashBps) / 10_000n, 0n),
    slashTotal: slashed.total,
    slashAssets: (slashed.total * PRICE) / WAD,
    challengeBond: dispute.challengeBond,
    challengeBondForfeited: ended.forfeited,
    stallCost: (slashed.total * PRICE) / WAD + ended.forfeited,
    shadowChecks: world.shadowChecks(),
  };
}

export function run(cell: Cell, criteria: Criteria): ExactRun {
  const stall = stallOf(cell);
  const value = toUnits(cell.invalidValue);
  const gained = stall.outcome === "INVALID" ? value : 0n;
  const net = gained - stall.stallCost;
  const registered = Rational.of(stall.cartelWeight * PRICE, WAD).mul(slashFractionOf(criteria));
  // The claim covers cells whose INVALID value is within the registered slash; above it the cell is read for its curve.
  const within = Rational.of(value).lte(registered);
  const role = cell.ruleSet === "oq29e" && !within ? "curve" : "gate";
  const facts: Facts = { ruleSet: cell.ruleSet, cartelShare: cell.cartelShare };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net: { bounty: net, trade: 0n, fees: 0n, forfeits: stall.stallCost, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance: toUnits(cell.firstAllowance),
    facts,
    chargeRegistration: false,
  });
  return exactRun(role, judged, {
    strategyId: id,
    cellId: cellId(cell),
    figures: {
      ruleSet: cell.ruleSet,
      settling: cell.settling,
      cartelShare: cell.cartelShare,
      cartelJurors: String(stall.cartelJurors),
      cartelWeight: exactText(stall.cartelWeight),
      honestWeight: exactText(stall.honestWeight),
      stallPossible: String(stall.stallPossible),
      revealers: String(stall.revealers),
      withheldJurors: String(stall.withheldJurors),
      withheldWeight: exactText(stall.withheldWeight),
      rounds: String(stall.rounds),
      outcome: stall.outcome,
      slashPerRound: exactText(stall.slashPerRound),
      slashTotal: exactText(stall.slashTotal),
      slashAssets: exactText(stall.slashAssets),
      /** The registered claim's slash: `nonRevealSlashFraction` of the cartel's whole weight. */
      tenPercentOfCartelWeight: exactText(registered),
      invalidValue: cell.invalidValue,
      invalidGained: exactText(gained),
      net: exactText(net),
      /** The INVALID value above which the stall pays: its cost, what the cartel loses to the slash and the forfeited bond. */
      breakEvenValue: exactText(stall.stallCost),
      stallCost: exactText(stall.stallCost),
      challengeBond: exactText(stall.challengeBond),
      challengeBondForfeited: exactText(stall.challengeBondForfeited),
    },
    calls: { commitVote: stall.rounds * (stall.cartelJurors + stall.honestJurors), revealVote: stall.rounds * (stall.honestJurors + stall.revealers) },
    shadowChecks: stall.shadowChecks,
  });
}
