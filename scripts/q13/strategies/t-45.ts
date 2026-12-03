// T-45 (spec 8.2, A-8, I-20, rule 12, OQ-29 (e), OQ-4, OQ-26; plan section 3): deny quorum by self-conflict.
//
// A juror that has committed a forecast on the market, or added escrow to its bounty, cannot vote on its dispute (rule 12, read as in
// A-8: "ever"), but its stake stays in the denominator of the quorum test, the snapshot's total stake (`StylisedResolution.settleRound`).
// Enough conflicted stake keeps every round below quorum: each round restarts at the same level until the market times out to INVALID.
//
// What the row plays, on a `SecurityWorld` (the integer engine under the invariant checker with the I-23 shadow check on, the bound a
// `SecurityBound`, the resolution host's `hasStakeOf` the engine's `hasStake`, so the conflicts are the engine's own, one `ModelClock`):
//   - the cheapest set: the jurors, largest stake first, until what is left to vote is below the level-0 quorum
//     (`quorumWeight(params, 0, total)`). Each conflict costs the same whatever the juror's stake, so the fewest jurors is the cheapest
//     set, and the largest stakes make it the fewest. Level 0 is the one to deny: a round that restarts stays at its level, and a round
//     that reaches quorum lets the dispute finalize or be appealed to a lower bar (`jurorsToDenyByLevel` lists each level's count, from
//     `quorumWeight`, with `quorumBps[3]` read at `maxRounds` 4);
//   - the conflicts, by `route`: `dustCommit` (each conflicted juror commits a dust forecast, 1 base unit, and never reveals) or
//     `addEscrow` (each adds `minEscrowAdd` before window 1), through the engine;
//   - a proposal of the true outcome (YES), a challenge of it (the attacker's: its bond is forfeited at a timeout), and then every
//     round: the honest jurors commit and reveal YES; each conflicted juror tries to vote in round 1 and the model answers
//     `ConflictedJuror` (`conflictedRefused`); every round settles below quorum and restarts, until the hard deadline, when
//     `finalizeTimeout` ends the market INVALID; the bounty is then released, settled and claimed, so the price is read from the ledger.
//   - the minimum is tight: one conflicted juror fewer (the smallest of the set) leaves the honest weight at or above the quorum, the
//     first round settles, and the dispute finalizes on the honest side (`oneFewerQuorumMet`, `oneFewerOutcome`).
//
// The price, `outlay`, is the capital the set has to put up (the escrow it locks, or a dust commit's deposit and fee); `lostCost` is what
// it has lost for good once the market is settled at INVALID: the entry fee of a dust commit (its forfeit is refunded at INVALID,
// spec 4.2.8, OQ-7 (a)) and nothing for an escrow (rule 10 gives it back in full). The cell's net is that price alone.
//
// The stall's cost (`stallCost`, the figure T-29 reads) is one rule across T-45, T-46 and T-29: the path's own cost (`lostCost`), the
// challenger's bond that the timeout forfeits to the jurors (`challengeBondForfeited`; the set is the challenger of the true proposal,
// so the bond is its loss), and the registration fee of every new identity the route needs (`registration`, the harness's
// `REGISTRATION_FEE`, plan 1.2: a dust commit needs the FORECASTER role of an identity that has none, an `addEscrow` conflict needs
// no identity). The bond follows the cell's `maxPayout` and `bondBasis`.
//
// Under OQ-29 (e) the row is unchanged: nobody withholds a reveal, so the slash on a timeout has nothing to take (spec: "OQ-29 (e)
// leaves this path open; only OQ-29 (b) closes it", and (b) is not modelled). The verdict is MEASURED-AND-REPORTED, with the set's
// price as the cell's net.
//
// The picking rule of plan section 5 for `minEscrowAdd` is `chooseMinEscrowAdd`: the smallest grid value at which the cheapest
// conflicted set locks at least `registrationFeeMultiple` x the registration fee for each of its jurors (constants from criteria.json;
// the capital locked is the price, since the escrow itself comes back).
//
// Spec-silent choices: the honest jurors all vote (the defender's best case); the jurors' stake total is a cell input (the bound
// has to take the market's maxPayout, so it is large); the share price and the juror token's price are 1.0 (as in T-28), so the
// stake and the assets are the same number; the market's timeline is `MARKET_TIMES`; the challenger and the proposer are outsiders.

import { BOUNTY_ERROR_NAMES, Rational, ResolutionRevert, quorumWeight, type BountyParams } from "../../../packages/mechanism-model/src/index.ts";
import { Q13_ACCOUNTS, Q13_PARAMS, escrowRequirement, type Expectation } from "../scenarios.ts";
import { REGISTRATION_FEE, WAD, exactText, toUnits, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import { MARKET_TIMES, SecurityWorld, concludeDispute, jurorAccount, openDispute, playRounds, resolutionFor, stakesOf, type RuleSet, type StakeShape } from "./g4-arena.ts";
import { minCommitDepositOf } from "./t-48.ts";
import type { Criteria, Facts } from "../verdict.ts";

export const id = "T-45";

export type Route = "dustCommit" | "addEscrow";

export interface Cell {
  readonly shape: StakeShape;
  readonly jurors: number;
  /** Juror tokens, a decimal string. */
  readonly totalStake: string;
  readonly route: Route;
  /** Shares: the grid of `minEscrowAddShares` (1, 10, 100). */
  readonly minEscrowAdd: string;
  /** Shares: the grid of `minCommitDepositShares` ("0" is 1 base unit). */
  readonly minCommitDeposit: string;
  /** The bounty's B_1, shares. */
  readonly firstAllowance: string;
  /** The market's own maxPayout, shares. */
  readonly maxPayout: string;
  readonly bondBasis: "maxPayout" | "boundShares";
  readonly challengeBondBps: bigint;
  readonly ruleSet: RuleSet;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return {
    shape: "equal",
    jurors: 100,
    totalStake: "100000000",
    route: "dustCommit",
    minEscrowAdd: "1",
    minCommitDeposit: "0",
    firstAllowance: "100",
    maxPayout: "1000",
    bondBasis: "maxPayout",
    challengeBondBps: 500n,
    ruleSet: "today",
    baselineProbability: "0.5",
    entryFeeRate: "0.0002",
    ...over,
  };
}

/** The sweep of plan section 3: the three stake shapes, the two routes, both rule sets (`minEscrowAdd` and `minCommitDeposit` are criteria.json's grids). */
export function* cells(options: {
  shapes?: readonly StakeShape[];
  routes?: readonly Route[];
  ruleSets?: readonly RuleSet[];
  jurors?: readonly number[];
  minEscrowAdds?: readonly string[];
  minCommitDeposits?: readonly string[];
} = {}): Generator<Cell> {
  for (const shape of options.shapes ?? ["equal", "zipf", "oneHolder30"] as const)
    for (const jurors of options.jurors ?? [100])
      for (const route of options.routes ?? ["dustCommit", "addEscrow"] as const)
        for (const ruleSet of options.ruleSets ?? ["today", "oq29e"] as const)
          for (const minEscrowAdd of options.minEscrowAdds ?? ["1"])
            for (const minCommitDeposit of options.minCommitDeposits ?? ["0"]) yield cellOf({ shape, jurors, route, ruleSet, minEscrowAdd, minCommitDeposit });
}

export function cellId(cell: Cell): string {
  return `T-45/${cell.shape}/jurors=${cell.jurors}/stake=${cell.totalStake}/route=${cell.route}/minEscrowAdd=${cell.minEscrowAdd}/minCommitDeposit=${cell.minCommitDeposit}/maxPayout=${cell.maxPayout}/bond=${cell.bondBasis}@${cell.challengeBondBps}/rules=${cell.ruleSet}`;
}

const OK: Expectation = { kind: "ok" };
const ANY: Expectation = { kind: "either", names: BOUNTY_ERROR_NAMES };
const MARKET = 1n;
const PRICE = WAD;

/** The jurors, largest stake first (the lower index first among equals), until what is left to vote is below `quorum`. */
export function cheapestDenial(stakes: readonly bigint[], quorum: bigint): number[] {
  const total = stakes.reduce((sum, stake) => sum + stake, 0n);
  const order = [...stakes.keys()].sort((a, b) => (stakes[a]! < stakes[b]! ? 1 : stakes[a]! > stakes[b]! ? -1 : a - b));
  const picked: number[] = [];
  let conflicted = 0n;
  for (const juror of order) {
    if (total - conflicted < quorum) break;
    conflicted += stakes[juror]!;
    picked.push(juror);
  }
  if (total - conflicted >= quorum) throw new Error("no set of jurors keeps the round below quorum");
  return picked;
}

function worldOf(cell: Cell): { world: SecurityWorld; stakes: bigint[] } {
  const stakes = stakesOf(cell.shape, cell.jurors, toUnits(cell.totalStake));
  const params: BountyParams = { ...Q13_PARAMS, minEscrowAdd: toUnits(cell.minEscrowAdd), minCommitDeposit: minCommitDepositOf(cell.minCommitDeposit) };
  const world = new SecurityWorld({ params, stakes, tokenPrice: PRICE, fundedJurors: true, resolution: resolutionFor(cell.ruleSet, { bondBasis: cell.bondBasis, challengeBondBps: cell.challengeBondBps }) });
  return { world, stakes };
}

interface Played {
  readonly refused: number;
  readonly rounds: number;
  readonly outcome: string;
  readonly quorumMet: boolean;
  readonly outlay: bigint;
  readonly lostCost: bigint;
  readonly bondBase: bigint;
  readonly proposalBond: bigint;
  readonly challengeBond: bigint;
  readonly forfeited: bigint;
  readonly calls: { commit: number; addEscrow: number; release: number; claim: number; commitVote: number; revealVote: number };
}

/**
 * One world: the market and its bounty, the conflicts of `conflicted`, the proposal and its challenge, the rounds until the dispute is
 * decided or times out. `full` then settles the bounty (every commit released, settled and claimed, the escrow paid back) to read the
 * price from the ledger; the counterfactual set does not need it.
 */
function play(world: SecurityWorld, cell: Cell, conflicted: readonly number[], full: boolean): Played {
  const times = MARKET_TIMES;
  const calls = { commit: 0, addEscrow: 0, release: 0, claim: 0, commitVote: 0, revealVote: 0 };
  world.at(times.openAt);
  const maxPayout = toUnits(cell.maxPayout);
  world.createMarket({ marketId: MARKET, maxPayout, closeAt: times.closeAt, proposalDeadline: times.proposalDeadline, hardDeadline: times.hardDeadline });
  const sponsor = Q13_ACCOUNTS.sponsors[0]!;
  const b0 = toUnits(cell.baselineProbability);
  const B = toUnits(cell.firstAllowance);
  world.step(
    {
      type: "openBounty",
      marketId: MARKET,
      sender: sponsor,
      now: times.openAt,
      args: { b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), commitStarts: [times.commitStart], allowances: [B], escrow: escrowRequirement(b0, B, 1n), attributionURI: "q13://g4" },
    },
    OK,
  );

  // The conflicts, through the engine.
  const before = new Map(conflicted.map((j) => [j, world.balance(jurorAccount(j))] as const));
  const params = world.params;
  const salt = (j: number): string => `0x${(BigInt(j) + 1n).toString(16).padStart(64, "0")}`;
  for (const j of conflicted) {
    const account = jurorAccount(j);
    if (cell.route === "addEscrow") {
      world.step({ type: "addEscrow", marketId: MARKET, sender: account, now: times.openAt + 1n, amount: params.minEscrowAdd }, OK);
      calls.addEscrow++;
    } else {
      world.step(
        {
          type: "commit",
          marketId: MARKET,
          sender: account,
          now: times.commitStart + 1n,
          window: 1n,
          request: 1n,
          bandWad: params.bandStepWad,
          commitment: world.engine.commitmentOf(MARKET, 1n, account, b0, salt(j)),
        },
        OK,
      );
      calls.commit++;
    }
  }
  const outlay = conflicted.reduce((sum, j) => sum + (before.get(j)! - world.balance(jurorAccount(j))), 0n);

  // The dispute: the honest jurors vote YES in every round; a conflicted juror tries once, in round 1.
  const boundShares = world.probe(() => world.bound.boundSharesOf(MARKET));
  const dispute = openDispute(world, MARKET, "YES");
  const conflictedSet = new Set(conflicted);
  const honest = [...world.config.stakes.keys()].filter((j) => !conflictedSet.has(j));
  const joined: number[] = [];
  let refused = 0;
  const vote = (j: number, now: bigint): void => {
    world.resolution.commitVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), choice: "YES", now });
    calls.commitVote++;
  };
  const played = playRounds(world, MARKET, dispute.disputeId, dispute.challengeAt, (slot) => {
    if (slot.index === 0) {
      for (const j of conflicted) {
        try {
          vote(j, slot.commitAt);
          joined.push(j);
        } catch (error) {
          // Only the model's own refusal of a conflicted juror is a strategy revert; anything else is a model error.
          if (!(error instanceof ResolutionRevert) || error.error !== "ConflictedJuror") throw error;
          refused++;
        }
      }
    }
    for (const j of slot.index === 0 ? honest : [...honest, ...joined]) vote(j, slot.commitAt);
    for (const j of [...honest, ...joined]) {
      world.resolution.revealVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), now: slot.revealAt });
      calls.revealVote++;
    }
  });
  const quorumMet = played.decided !== undefined;
  const ended = concludeDispute(world, MARKET, dispute.disputeId, played);

  // The bounty after the market is FINAL: every commit released, settled, claimed, the escrow paid back.
  let lostCost = 0n;
  if (full) {
    const now = ended.at;
    if (cell.route === "dustCommit") {
      for (const j of conflicted) {
        world.step({ type: "releaseUnfilled", marketId: MARKET, now, window: 1n, forecaster: jurorAccount(j) }, OK);
        calls.release++;
      }
    }
    world.step({ type: "settle", marketId: MARKET, now }, ANY);
    if (cell.route === "dustCommit")
      for (const j of conflicted) {
        world.step({ type: "claim", marketId: MARKET, window: 1n, forecaster: jurorAccount(j) }, ANY);
        calls.claim++;
      }
    world.step({ type: "claimEscrow", marketId: MARKET, sponsor }, ANY);
    if (cell.route === "addEscrow") for (const j of conflicted) world.step({ type: "claimEscrow", marketId: MARKET, sponsor: jurorAccount(j) }, ANY);
    world.step({ type: "sweep", marketId: MARKET }, ANY);
    lostCost = conflicted.reduce((sum, j) => sum + (before.get(j)! - world.balance(jurorAccount(j))), 0n);
  }
  const bondBase = cell.bondBasis === "maxPayout" ? maxPayout : boundShares;
  return { refused, rounds: played.rounds, outcome: ended.outcome, quorumMet, outlay, lostCost, bondBase, proposalBond: dispute.proposalBond, challengeBond: dispute.challengeBond, forfeited: ended.forfeited, calls };
}

export function run(cell: Cell): StrategyRun {
  const { world, stakes } = worldOf(cell);
  const total = stakes.reduce((sum, stake) => sum + stake, 0n);
  const quorumOf = (level: number): bigint => quorumWeight(world.resolutionParams, level, total);
  const set = cheapestDenial(stakes, quorumOf(0));
  const byLevel = Array.from({ length: Number(world.resolutionParams.maxRounds) }, (_, level) => cheapestDenial(stakes, quorumOf(level)).length);
  const conflictedStake = set.reduce((sum, j) => sum + stakes[j]!, 0n);

  const main = play(world, cell, set, true);
  // One juror fewer: its own world, the first round only.
  const other = worldOf(cell);
  const fewer = play(other.world, cell, set.slice(0, -1), false);

  const registration = cell.route === "dustCommit" ? REGISTRATION_FEE * BigInt(set.length) : 0n;
  const facts: Facts = { ruleSet: cell.ruleSet, route: cell.route, shape: cell.shape };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    // The cell's net is the price: what the set lost for good, with the bounty's entry fees as the published cost.
    net: { bounty: -main.lostCost, trade: 0n, fees: main.lostCost, forfeits: 0n, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance: toUnits(cell.firstAllowance),
    facts,
    chargeRegistration: false,
  });
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      shape: cell.shape,
      route: cell.route,
      jurors: String(cell.jurors),
      totalStake: exactText(total),
      quorum: exactText(quorumOf(0)),
      conflictedJurors: String(set.length),
      conflictedStake: exactText(conflictedStake),
      conflictedShare: exactText(Rational.of(conflictedStake * WAD, total)),
      honestWeight: exactText(total - conflictedStake),
      jurorsToDenyByLevel: byLevel.join(","),
      conflictedRefused: String(main.refused),
      rounds: String(main.rounds),
      outcome: main.outcome,
      oneFewerQuorumMet: String(fewer.quorumMet),
      oneFewerOutcome: fewer.outcome,
      outlay: exactText(main.outlay),
      lostCost: exactText(main.lostCost),
      registration: exactText(registration),
      priceWithRegistration: exactText(main.outlay + registration),
      stallCost: exactText(main.lostCost + main.forfeited + registration),
      minEscrowAdd: exactText(world.params.minEscrowAdd),
      minCommitDeposit: exactText(world.params.minCommitDeposit),
      bondBase: exactText(main.bondBase),
      proposalBond: exactText(main.proposalBond),
      challengeBond: exactText(main.challengeBond),
      challengeBondForfeited: exactText(main.forfeited),
    },
    calls: main.calls,
    shadowChecks: world.shadowChecks() + other.world.shadowChecks(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The picking rule of plan section 5 for `minEscrowAdd` (OQ-4 (c))
// ---------------------------------------------------------------------------------------------------------------

export interface EscrowAddRow {
  readonly minEscrowAdd: number;
  readonly run: StrategyRun;
}

/**
 * The smallest grid value at which the cheapest conflicted set locks at least `registrationFeeMultiple` x the registration fee for each
 * of its jurors; undefined when no value of the grid does (the report says so). The rows must be `addEscrow` runs; `override` changes
 * the multiple for a what-if.
 */
export function chooseMinEscrowAdd(rows: readonly EscrowAddRow[], criteria: Criteria, override: { registrationFeeMultiple?: number } = {}): number | undefined {
  const constants = (criteria.sweeps.minEscrowAddShares as unknown as { constants: Record<string, number> }).constants;
  const multiple = override.registrationFeeMultiple ?? constants["registrationFeeMultiple"];
  if (typeof multiple !== "number") throw new Error("criteria.json holds no registration multiple for minEscrowAdd");
  const sorted = [...rows].sort((a, b) => a.minEscrowAdd - b.minEscrowAdd);
  return sorted.find((row) => {
    const jurors = BigInt(row.run.figures["conflictedJurors"]!);
    return Rational.of(toUnits(row.run.figures["outlay"]!)).gte(Rational.of(BigInt(multiple) * REGISTRATION_FEE * jurors));
  })?.minEscrowAdd;
}
