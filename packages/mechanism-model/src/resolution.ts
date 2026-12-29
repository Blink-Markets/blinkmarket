// The resolution rounds of `BlinkResolution` (spec 4.6, OQ-14, OQ-15, OQ-29). STYLISED: it copies the rules the attacks on
// resolution need, from today's contract (`BlinkResolution.sol`: `propose`, `challengeResult`, `commitVote`, `revealVote`,
// `settleRound`, `appeal`, `finalizeDispute`, `finalizeTimeout`, `settleVote`, `_settleBonds`) and from
// `BlinkMarkets.distributeFees`, and leaves the rest out: creation challenges, roles and credit, the proposer's challenge
// window by market class, juror rewards, and the pending-unstake part of a slash. A commitment to a vote is sealed by
// construction (the choice stays inside the model until `revealVote`), so its hash is not modelled.
//
// What it copies:
//   bonds        floor(base x bps / 10,000), rounded down as `BlinkResolution` does, where spec 4.0 rule 1 (what a
//                participant pays in rounds up) would round up. The base is maxPayout (today) or the market's bound shares
//                (OQ-14 (b)), read at the call; a challenge doubles nothing, an appeal doubles the last bond. With today's
//                base, maxPayout = maxPairs x 1,000,000, the product always divides evenly and an appeal doubles the last
//                bond, so the rounding direction cannot be observed on today's contracts: the differential test against them
//                checks the bond's value and that it divides evenly. The direction matters only for a base that does not
//                divide, such as the bound shares of OQ-14 (b), which no deployed contract has.
//   rounds       a round has commit, reveal and appeal phases; a snapshot of the stake one second before it starts; a quorum
//                of quorumBps[level] of the snapshot's total stake (20%, 30%, 40%, 50%), rounded down; a round below quorum,
//                or tied, restarts at the same level; an appeal raises the level; at most `maxRounds` levels.
//   credit gate  Credit itself is not modelled, only its effect on a round (`quorumOnCreditedStake`, O-25). Once the generation
//                has finalized `phaseInFinalizedMarkets` markets (`host.phasedIn()`), a round of a level with a non-zero
//                `roundCreditThreshold` admits only the jurors whose credit met the threshold at its snapshot and when they commit, exactly, decay
//                included (`stakes.eligibleAt`), and its quorum is quorumBps[level] of the eligible stake at the snapshot
//                (`stakes.eligibleStakeAt`, which can still count a juror whose credit decayed since its last sync: an accepted
//                overcount), but not below the level-0 quorum of all the stake (`creditedQuorumWeight`). The threshold is fixed when the round starts.
//                When the eligible stake at the snapshot is below the level-0 quorum of all the stake (eligible x 10,000 < total x quorumBps[0]), a
//                credited round could never reach its quorum, so it starts with no threshold instead: every juror may commit and its quorum is
//                quorumBps[level] of all the stake (R-1, O-25). Generation p2-alpha-1 had no gate and took every quorum on all the stake.
//   appeal       refused unless the new round's commit and reveal phases, and appealSeconds more to settle it, end before
//                the hard deadline. Generation p2-alpha-1 did not ask for that margin (`reserveAppealSettlement` false).
//   commit       refused when the round's reveal phase would end after the hard deadline, which a late restart can cause:
//                no juror is slashed for a reveal it had no time to make. Generation p2-alpha-1 accepted it
//                (`requireRevealBeforeHardDeadline` false).
//   rule 12      a juror cannot vote if it is the creator, the proposer, the challenger, an appellant, holds a trading
//                position, or has a bounty stake or escrow (`hasStake`, spec 4.6); conflicted jurors stay in the quorum's
//                denominator, which is what makes T-45 possible.
//   slash        a vote committed and never revealed loses nonRevealSlashBps (10%) of its weight, an incoherent reveal
//                incoherentSlashBps (5%), both rounded down and capped at what the juror still has. A vote the hard deadline
//                cuts off (no round decided the dispute, its round never settled, or its appeal level never got a decided
//                round) is not judged: a withheld one is slashed at nonRevealSlashBps and the stake goes to the treasury
//                (`treasurySlashed`); a revealed one is not slashed (OQ-29 (c), T-46). While the dispute is open, a vote of a
//                level above the decided round's cannot be settled yet. Generation p2-alpha-1 slashed nothing on a timeout
//                (`slashOnTimeout` false) and settled a restarted appeal round at once (`finalizeDecidedOnTimeout` false).
//   timeout      from the hard deadline anyone ends an unfinished market. An open dispute with a decided round ends on the
//                latest one's choice, with bonds, slashes and rewards as `finalizeDispute` settles them: an open appeal does
//                not undo the result it appealed. If a round of that appeal restarted, the appeal was never judged and its
//                bond is returned instead. With no decided round the market ends INVALID, no side was judged, and every
//                bond is returned. Generation p2-alpha-1 ended every such dispute INVALID
//                (`finalizeDecidedOnTimeout` false) and forfeited the challenger-side bonds to the jurors
//                (`forfeitOnTimeout` true).
//   unchallenged a proposal whose challenge window passed finalizes at any time, also from the hard deadline on, and a timeout
//                applies it instead of ending the market INVALID (a market nobody proposed on still ends INVALID). The window
//                always ends before the hard deadline: creation requires hardDeadline - proposalDeadline to exceed it.
//                Generation p2-alpha-1 refused it from the hard deadline on (`finalizeUnchallengedAfterDeadline` false).
//   choices      YES, NO or INVALID (issue #28 item 10, issue #65): INVALID can be proposed, a round is decided only by a
//                strict majority of the revealed weight, every bond backs one answer (a challenge claims one, an appeal
//                backs one), and the challenger's opening bond is returned when the proposal is overturned to an answer it
//                did not claim. Generation p2-alpha-1 had YES and NO only (`invalidOutcome` false).
//   keeper       the call that finalizes the market is paid `keeperReward` from the creator's escrow, once (`keeperReward`).
//                Its caller gets no tip from the bonds; the caller's tip is on fees (`callerTipBps`, `distributeFees`).
//   fee shares   what an INVALID market hands to the jurors (the creator's, the unwon proposal's and the overturn share,
//                `BlinkMarkets.sol:413`, `:417`, `:421`) goes to the treasury under OQ-29 (d).

import { mulDiv } from "./arith.ts";
import type { Account, Ledger } from "./bounty.ts";
import { ClockWentBackwards, InsufficientShares } from "./errors.ts";
import type { Outcome } from "./events.ts";

const BPS = 10_000n;

export type MarketPhase = "OPEN" | "PROPOSED" | "DISPUTED" | "FINAL";
/** Where an INVALID market's unpaid shares go: p2-alpha-1 ("jurors"), OQ-29 (d) ("treasury"), or issue #65 D8 ("decided"). */
export type FeeDestination = "jurors" | "treasury" | "decided";

export type ResolutionErrorName = "InvalidState" | "DeadlineViolation" | "SelfChallenge" | "ConflictedJuror" | "InsufficientCredit" | "NoWeight" | "InvalidVote" | "AlreadySettled" | "NoMoreAppeals" | "InvalidOutcome" | "InvalidChoice";

/** A revert of a resolution action: the state is unchanged. The names are `BlinkResolution`'s. */
export class ResolutionRevert extends Error {
  override readonly name = "ResolutionRevert";
  readonly error: ResolutionErrorName;
  constructor(error: ResolutionErrorName, detail?: string) {
    super(detail === undefined ? error : `${error}: ${detail}`);
    this.error = error;
  }
}

export interface ResolutionParams {
  /** `proposerBondBps` and `challengeBondBps`: 5% today. */
  readonly proposerBondBps: bigint;
  readonly challengeBondBps: bigint;
  /** `jurorBondCutBps`: the share of a losing bond that goes to the jurors, 20% today. */
  readonly jurorBondCutBps: bigint;
  /** The challenge window after a proposal, seconds (class 0 today: 3,600). */
  readonly resultChallengeWindow: bigint;
  readonly commitSeconds: bigint;
  readonly revealSeconds: bigint;
  readonly appealSeconds: bigint;
  /** `maxRounds`: the number of levels, so at most `maxRounds - 1` appeals. */
  readonly maxRounds: bigint;
  /** `quorumBps` by level: 20%, 30%, 40%, 50%. */
  readonly quorumBps: readonly bigint[];
  /** `roundCreditThreshold` by level: 0, 5, 10, 20. A round of a level with a non-zero threshold is credit-gated once the phase-in is reached. */
  readonly roundCreditThreshold: readonly bigint[];
  /**
   * Gate the rounds above level 0 on credit and take their quorum on the eligible stake (O-25). The contract does; generation
   * p2-alpha-1 took every quorum on all the stake and admitted every juror.
   */
  readonly quorumOnCreditedStake: boolean;
  /** `nonRevealSlashBps` and `incoherentSlashBps`: 10% and 5% today. */
  readonly nonRevealSlashBps: bigint;
  readonly incoherentSlashBps: bigint;
  /** What a bond is sized on: today's maxPayout, or the market's bound shares (OQ-14 (b)). */
  readonly bondBasis: "maxPayout" | "boundShares";
  /** Slash the votes withheld until the timeout, to the treasury (OQ-29 (c)). The contract does; generation p2-alpha-1 did not. */
  readonly slashOnTimeout: boolean;
  /**
   * Forfeit the challenger-side bonds of an open dispute to the jurors at the timeout and return the others. Generation
   * p2-alpha-1 did. The contract forfeits nothing this way: with no decided round it returns every bond, and with one it
   * settles them on that round's choice, so the losing side's bonds are forfeited (`finalizeDecidedOnTimeout`). Kept so
   * that the Q13 rows of that generation stay reproducible.
   */
  readonly forfeitOnTimeout: boolean;
  /** At the timeout, end an open dispute on its latest decided round, if it has one. The contract does; generation p2-alpha-1 did not. */
  readonly finalizeDecidedOnTimeout: boolean;
  /** An appeal must leave appealSeconds to settle its round before the hard deadline. The contract does; generation p2-alpha-1 did not. */
  readonly reserveAppealSettlement: boolean;
  /** A commit needs the round's reveal phase to end by the hard deadline. The contract does; generation p2-alpha-1 did not. */
  readonly requireRevealBeforeHardDeadline: boolean;
  /**
   * An unchallenged proposal finalizes whenever its challenge window has passed, also from the hard deadline on, and a timeout
   * applies it instead of ending the market INVALID. The contract does; generation p2-alpha-1 did not.
   */
  readonly finalizeUnchallengedAfterDeadline: boolean;
  /** INVALID is a third answer that can be proposed, claimed and voted on. The contract does; generation p2-alpha-1 did not. */
  readonly invalidOutcome: boolean;
  /**
   * `keeperReward`: the fixed amount the creator escrowed at creation, paid to the caller of the call that finalizes the
   * market (`finalizeUnchallenged`, `finalizeDispute`, `finalizeTimeout`). The default is 100,000, the testnet presets'
   * 0.10 counted in 6 decimals (a ledger in another unit scales it); generation p2-alpha-1 paid none. It is paid from
   * `accounts.keeperEscrowAccount`, which the engine does not fund: creation is outside this model. Zero pays nothing.
   */
  readonly keeperReward: bigint;
}

/** The timeout and appeal deadline rules of generation p2-alpha-1, which the Q13 rows were measured on. */
export const P2_ALPHA_1_TIMEOUT_RULES: Pick<ResolutionParams, "slashOnTimeout" | "forfeitOnTimeout" | "finalizeDecidedOnTimeout" | "reserveAppealSettlement" | "requireRevealBeforeHardDeadline" | "quorumOnCreditedStake" | "finalizeUnchallengedAfterDeadline" | "invalidOutcome"> = Object.freeze({
  slashOnTimeout: false,
  forfeitOnTimeout: true,
  finalizeDecidedOnTimeout: false,
  reserveAppealSettlement: false,
  requireRevealBeforeHardDeadline: false,
  quorumOnCreditedStake: false,
  finalizeUnchallengedAfterDeadline: false,
  invalidOutcome: false,
});

/** The parameters of the Base Sepolia generation (`packages/schemas/src/protocol-params.ts`), class 0, with the contract's current rules. */
export const TODAYS_RESOLUTION: ResolutionParams = Object.freeze({
  proposerBondBps: 500n,
  challengeBondBps: 500n,
  jurorBondCutBps: 2_000n,
  resultChallengeWindow: 3_600n,
  commitSeconds: 3_600n,
  revealSeconds: 3_600n,
  appealSeconds: 3_600n,
  maxRounds: 3n,
  quorumBps: Object.freeze([2_000n, 3_000n, 4_000n, 5_000n]),
  roundCreditThreshold: Object.freeze([0n, 5n, 10n, 20n]),
  quorumOnCreditedStake: true,
  nonRevealSlashBps: 1_000n,
  incoherentSlashBps: 500n,
  bondBasis: "maxPayout",
  slashOnTimeout: true,
  forfeitOnTimeout: false,
  finalizeDecidedOnTimeout: true,
  reserveAppealSettlement: true,
  requireRevealBeforeHardDeadline: true,
  finalizeUnchallengedAfterDeadline: true,
  invalidOutcome: true,
  keeperReward: 100_000n,
});

/** The quorum of a level: floor(total stake at the snapshot x quorumBps[level] / 10,000) (`settleRound`). */
export function quorumWeight(params: ResolutionParams, level: number | bigint, totalStake: bigint): bigint {
  const bps = params.quorumBps[Number(level)];
  if (bps === undefined) throw new RangeError(`no quorum for level ${level}`);
  return mulDiv(totalStake, bps, BPS, "Floor");
}

/**
 * The quorum of a round that admits only credited jurors (`BlinkResolution._quorum`): quorumBps[level] of the eligible stake at
 * the snapshot, but not below the level-0 quorum of all the stake there, so that no round is decided by less stake than the one
 * that carries a level-0 round (O-24).
 */
export function creditedQuorumWeight(params: ResolutionParams, level: number | bigint, totalStake: bigint, eligibleStake: bigint): bigint {
  const share = quorumWeight(params, level, eligibleStake);
  const floor = quorumWeight(params, 0, totalStake);
  return share > floor ? share : floor;
}

// ---------------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------------

export interface MarketTerms {
  readonly marketId: bigint;
  readonly creator: Account;
  readonly maxPayout: bigint;
  readonly closeAt: bigint;
  readonly proposalDeadline: bigint;
  readonly hardDeadline: bigint;
}

/** What the resolution reads from the market and the bounty, and the one thing it does to the market. */
export interface ResolutionHost {
  market(marketId: bigint): MarketTerms;
  /** The market's bound shares now (`BlinkMarkets.boundSharesOf`, spec 4.4); a bond sized on them reads it at the call. */
  boundSharesOf(marketId: bigint): bigint;
  /** A trading position in the market. */
  hasPosition(marketId: bigint, account: Account): boolean;
  /** A forecast commit or sponsor escrow on the market (`BlinkBounties.hasStake`, rule 12). */
  hasStake(marketId: bigint, account: Account): boolean;
  /** The market becomes FINAL with this outcome. */
  finalize(marketId: bigint, outcome: Outcome): void;
  /** The generation has finalized `phaseInFinalizedMarkets` markets, so rounds start with their credit thresholds (default: not yet). */
  phasedIn?(): boolean;
}

/** The jurors' stake, as the resolution reads and slashes it. */
export interface JurorStakes {
  stakeAt(juror: Account, at: bigint): bigint;
  totalStakeAt(at: bigint): bigint;
  /**
   * The stake of the jurors eligible for rounds of `level` at time `at`, the quorum base: credit met the level's threshold when
   * last synced, so it can include a juror whose credit has decayed below it since.
   */
  eligibleStakeAt(level: number, at: bigint): bigint;
  /** Whether the juror's credit at time `at` met the level's threshold, exactly as the registry's credit then was, decay included. Admits a juror to a round. */
  eligibleAt(juror: Account, level: number, at: bigint): boolean;
  /** What a slash can still take from the juror now. */
  slashableStake(juror: Account): bigint;
  /** Takes up to `amount` from the juror's stake at time `at`, and returns what it took. */
  slash(juror: Account, amount: bigint, at: bigint): bigint;
}

/**
 * An in-memory host for tests and the harness. Nothing about the market's neighbours is defaulted: `hasStakeOf` (rule 12) and
 * `boundSharesOf` are required, and a harness wires them to the bounty engine's `hasStake` and `SecurityBound.boundSharesOf`.
 */
export class SimpleResolutionHost implements ResolutionHost {
  private readonly markets = new Map<bigint, MarketTerms>();
  private readonly positions = new Set<string>();
  private readonly finals = new Map<bigint, Outcome>();
  private phase = false;
  /** Called after a market is finalized, for a harness that keeps other ledgers (the bound, the bounty environment). */
  onFinalize: (marketId: bigint, outcome: Outcome) => void = () => {};

  constructor(
    private readonly sources: {
      readonly hasStakeOf: (marketId: bigint, account: Account) => boolean;
      readonly boundSharesOf: (marketId: bigint) => bigint;
    },
  ) {}

  addMarket(terms: MarketTerms): void {
    this.markets.set(terms.marketId, terms);
  }
  setPosition(marketId: bigint, account: Account): void {
    this.positions.add(`${marketId}:${account}`);
  }
  finalOf(marketId: bigint): Outcome | undefined {
    return this.finals.get(marketId);
  }
  market(marketId: bigint): MarketTerms {
    return this.terms(marketId);
  }
  hasPosition(marketId: bigint, account: Account): boolean {
    return this.positions.has(`${marketId}:${account}`);
  }
  hasStake(marketId: bigint, account: Account): boolean {
    return this.sources.hasStakeOf(marketId, account);
  }
  boundSharesOf(marketId: bigint): bigint {
    return this.sources.boundSharesOf(marketId);
  }
  /** Switches the credit thresholds on for the rounds that start from now on (the phase-in is reached). */
  setPhasedIn(on: boolean): void {
    this.phase = on;
  }
  phasedIn(): boolean {
    return this.phase;
  }
  finalize(marketId: bigint, outcome: Outcome): void {
    this.finals.set(marketId, outcome);
    this.onFinalize(marketId, outcome);
  }
  private terms(marketId: bigint): MarketTerms {
    const terms = this.markets.get(marketId);
    if (!terms) throw new Error(`no market ${marketId}`);
    return terms;
  }
}

/** Jurors' stakes as checkpoints in time: `stakeAt(j, t)` is the latest checkpoint not after t, as the contract's snapshots are. */
export class SimpleJurorStakes implements JurorStakes {
  private readonly checkpoints = new Map<Account, { at: bigint; amount: bigint }[]>();
  private readonly eligibility = new Map<Account, { at: bigint; levels: ReadonlySet<number>; counted: ReadonlySet<number> }[]>();

  /** Sets the juror's stake from time `at` on; times must not go backwards for one juror. */
  setStake(juror: Account, amount: bigint, at: bigint): void {
    const list = this.checkpoints.get(juror) ?? [];
    const last = list[list.length - 1];
    if (last && at < last.at) throw new RangeError("stake checkpoints must not go backwards");
    if (last && at === last.at) last.amount = amount;
    else list.push({ at, amount });
    this.checkpoints.set(juror, list);
  }
  /**
   * Sets from time `at` on the levels whose threshold the juror's credit meets (`eligibleAt`, what admits it to a round), and
   * the levels it is counted in for the quorum base (`eligibleStakeAt`), which default to the same. They differ after the
   * credit decayed below a threshold with no sync since: the juror is still counted but no longer admitted.
   */
  setEligibility(juror: Account, levels: readonly number[], at: bigint, counted: readonly number[] = levels): void {
    const list = this.eligibility.get(juror) ?? [];
    const last = list[list.length - 1];
    if (last && at < last.at) throw new RangeError("eligibility checkpoints must not go backwards");
    const checkpoint = { at, levels: new Set(levels), counted: new Set(counted) };
    if (last && at === last.at) list[list.length - 1] = checkpoint;
    else list.push(checkpoint);
    this.eligibility.set(juror, list);
  }
  private eligibilityAt(juror: Account, at: bigint): { levels: ReadonlySet<number>; counted: ReadonlySet<number> } | undefined {
    let found: { levels: ReadonlySet<number>; counted: ReadonlySet<number> } | undefined;
    for (const checkpoint of this.eligibility.get(juror) ?? []) {
      if (checkpoint.at > at) break;
      found = checkpoint;
    }
    return found;
  }
  eligibleAt(juror: Account, level: number, at: bigint): boolean {
    return this.eligibilityAt(juror, at)?.levels.has(level) ?? false;
  }
  eligibleStakeAt(level: number, at: bigint): bigint {
    let total = 0n;
    for (const juror of this.eligibility.keys()) if (this.eligibilityAt(juror, at)?.counted.has(level)) total += this.stakeAt(juror, at);
    return total;
  }
  stakeAt(juror: Account, at: bigint): bigint {
    let amount = 0n;
    for (const checkpoint of this.checkpoints.get(juror) ?? []) {
      if (checkpoint.at > at) break;
      amount = checkpoint.amount;
    }
    return amount;
  }
  totalStakeAt(at: bigint): bigint {
    let total = 0n;
    for (const juror of this.checkpoints.keys()) total += this.stakeAt(juror, at);
    return total;
  }
  stakeNow(juror: Account): bigint {
    const list = this.checkpoints.get(juror);
    return list?.[list.length - 1]?.amount ?? 0n;
  }
  slashableStake(juror: Account): bigint {
    return this.stakeNow(juror);
  }
  slash(juror: Account, amount: bigint, at: bigint): bigint {
    const taken = amount < this.stakeNow(juror) ? amount : this.stakeNow(juror);
    if (taken > 0n) this.setStake(juror, this.stakeNow(juror) - taken, at);
    return taken;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The rounds
// ---------------------------------------------------------------------------------------------------------------

type Choice = 0 | 1 | 2; // YES, NO, INVALID (the order of `Outcome` in BlinkTypes.sol)
const OUTCOME_OF: readonly [Outcome, Outcome, Outcome] = ["YES", "NO", "INVALID"];
const CHOICE_OF = (outcome: Outcome): Choice => (outcome === "YES" ? 0 : outcome === "NO" ? 1 : 2);
/** The other of YES and NO, what a claim or an appeal backs when none is given; INVALID has no opposite. */
const oppositeOf = (outcome: Outcome): Outcome | undefined => (outcome === "YES" ? "NO" : outcome === "NO" ? "YES" : undefined);

interface Vote {
  readonly choice: Choice;
  readonly weight: bigint;
  revealed: boolean;
  settled: boolean;
}

interface Round {
  readonly snapshotAt: bigint;
  readonly commitEnd: bigint;
  readonly revealEnd: bigint;
  readonly appealEnd: bigint;
  readonly level: bigint;
  /** 0 when the round admits every juror. */
  readonly creditThreshold: bigint;
  committedWeight: bigint;
  readonly revealedWeight: [bigint, bigint, bigint];
  committers: bigint;
  revealers: bigint;
  settled: boolean;
  restarted: boolean;
  leading: Choice;
  readonly votes: Map<Account, Vote>;
}

interface Bond {
  readonly poster: Account;
  amount: bigint;
  /** The choice the bond stands on. */
  readonly backs: Choice;
}

interface Dispute {
  readonly marketId: bigint;
  readonly challenger: Account;
  readonly bonds: Bond[];
  lastBond: bigint;
  appealRound: bigint;
  readonly rounds: Round[];
  /** The latest round that settled with a leading choice. */
  decided: Round | undefined;
  settled: boolean;
  timedOut: boolean;
  readonly appellants: Set<Account>;
}

interface Proposal {
  readonly proposer: Account;
  readonly outcome: Outcome;
  bond: bigint;
  readonly challengeEnd: bigint;
}

interface MarketRecord {
  phase: MarketPhase;
  proposal: Proposal | undefined;
  disputeId: bigint | undefined;
  overturnWinner: Account | undefined;
  /** The timeout ended the market INVALID with nothing decided. */
  undecided: boolean;
}

export interface RoundView {
  readonly index: bigint;
  readonly level: bigint;
  /** The credit threshold fixed when the round started; 0 when it admits every juror. */
  readonly creditThreshold: bigint;
  readonly snapshotAt: bigint;
  readonly commitEnd: bigint;
  readonly revealEnd: bigint;
  readonly appealEnd: bigint;
  readonly committedWeight: bigint;
  readonly revealedWeight: { readonly YES: bigint; readonly NO: bigint; readonly INVALID: bigint };
  readonly committers: bigint;
  readonly revealers: bigint;
  /** floor(total stake at the snapshot x quorumBps[level] / 10,000); for a credited round `creditedQuorumWeight`. */
  readonly quorumWeight: bigint;
  readonly settled: boolean;
  readonly restarted: boolean;
  /** The leading outcome of a settled round that did not restart. */
  readonly leadingChoice: Outcome | undefined;
}

export interface RoundSettlement {
  readonly quorumMet: boolean;
  readonly tied: boolean;
  readonly restarted: boolean;
  readonly leadingChoice: Outcome | undefined;
}

export class StylisedResolution {
  private readonly markets = new Map<bigint, MarketRecord>();
  private readonly disputes = new Map<bigint, Dispute>();
  private nextDispute = 1n;
  private clock = 0n;
  /** Everything slashed so far, in juror-token units. */
  slashedTotal = 0n;
  /** The part of `slashedTotal` that went to the treasury: the votes withheld until a timeout. */
  treasurySlashed = 0n;

  constructor(
    readonly params: ResolutionParams,
    private readonly host: ResolutionHost,
    private readonly stakes: JurorStakes,
    private readonly ledger: Ledger<bigint>,
    private readonly accounts: { readonly resolutionAccount: Account; readonly jurorsAccount: Account; readonly keeperEscrowAccount?: Account; readonly treasuryAccount?: Account },
  ) {
    if (params.keeperReward > 0n && accounts.keeperEscrowAccount === undefined) throw new RangeError("a keeper reward needs a keeperEscrowAccount");
    if (params.maxRounds < 1n) throw new RangeError("maxRounds must be at least 1");
    if (params.quorumBps.length < Number(params.maxRounds)) throw new RangeError("a quorum is needed for every level");
  }

  // ------------------------------------------------------------------------------------------ views

  /** Starts tracking a market as OPEN. */
  register(marketId: bigint): void {
    if (this.markets.has(marketId)) throw new Error(`market ${marketId} is already registered`);
    this.host.market(marketId);
    this.markets.set(marketId, { phase: "OPEN", proposal: undefined, disputeId: undefined, overturnWinner: undefined, undecided: false });
  }
  phaseOf(marketId: bigint): MarketPhase {
    return this.record(marketId).phase;
  }
  /** The first bond that backed the final answer of a result dispute (the proposer's when it stood); `undefined` before one, or when nobody backed it. */
  overturnWinner(marketId: bigint): Account | undefined {
    return this.record(marketId).overturnWinner;
  }
  proposalOf(marketId: bigint): { proposer: Account; outcome: Outcome; bond: bigint; challengeEnd: bigint } | undefined {
    const proposal = this.record(marketId).proposal;
    return proposal && { ...proposal };
  }
  disputeOf(disputeId: bigint): { marketId: bigint; challenger: Account; currentRound: bigint; appealRound: bigint; lastBond: bigint; settled: boolean; timedOut: boolean } {
    const d = this.dispute(disputeId);
    return { marketId: d.marketId, challenger: d.challenger, currentRound: BigInt(d.rounds.length - 1), appealRound: d.appealRound, lastBond: d.lastBond, settled: d.settled, timedOut: d.timedOut };
  }
  /** A round of a dispute (the current one by default), as a frozen copy. */
  roundOf(disputeId: bigint, index?: bigint): RoundView {
    const d = this.dispute(disputeId);
    const i = index === undefined ? d.rounds.length - 1 : Number(index);
    const r = d.rounds[i];
    if (!r) throw new ResolutionRevert("InvalidState", `no round ${index}`);
    return Object.freeze({
      index: BigInt(i),
      level: r.level,
      creditThreshold: r.creditThreshold,
      snapshotAt: r.snapshotAt,
      commitEnd: r.commitEnd,
      revealEnd: r.revealEnd,
      appealEnd: r.appealEnd,
      committedWeight: r.committedWeight,
      revealedWeight: Object.freeze({ YES: r.revealedWeight[0], NO: r.revealedWeight[1], INVALID: r.revealedWeight[2] }),
      committers: r.committers,
      revealers: r.revealers,
      quorumWeight: this.quorumOf(r),
      settled: r.settled,
      restarted: r.restarted,
      leadingChoice: r.settled && !r.restarted ? OUTCOME_OF[r.leading] : undefined,
    });
  }
  /** The inputs `distributeFees` needs for a market that ended with `finalOutcome`. */
  feeContext(marketId: bigint, finalOutcome: Outcome): { proposalWon: boolean; overturnWinner: boolean } {
    const r = this.record(marketId);
    return { proposalWon: r.proposal !== undefined && !r.undecided && r.proposal.outcome === finalOutcome, overturnWinner: r.overturnWinner !== undefined };
  }

  // ------------------------------------------------------------------------------------------ proposal and challenge

  propose(input: { marketId: bigint; proposer: Account; outcome: Outcome; now: bigint }): { bond: bigint; challengeEnd: bigint } {
    const { marketId, proposer, outcome, now } = input;
    this.checkClock(now);
    const m = this.record(marketId);
    const terms = this.host.market(marketId);
    if (m.phase !== "OPEN" || m.proposal) throw new ResolutionRevert("InvalidState");
    if (now < terms.closeAt || now >= terms.proposalDeadline) throw new ResolutionRevert("DeadlineViolation");
    if (outcome === "INVALID" && !this.params.invalidOutcome) throw new ResolutionRevert("InvalidOutcome");
    const bond = this.bondFor(terms, this.params.proposerBondBps);
    const challengeEnd = now + this.params.resultChallengeWindow;
    this.ledger.transfer(proposer, this.accounts.resolutionAccount, bond);
    m.proposal = { proposer, outcome, bond, challengeEnd };
    m.phase = "PROPOSED";
    this.clock = now;
    return { bond, challengeEnd };
  }

  /** `claim` is the outcome the challenger says is right; without one it is the other of YES and NO, so a proposal of INVALID needs it. */
  challengeResult(input: { marketId: bigint; challenger: Account; claim?: Outcome; now: bigint }): { disputeId: bigint; bond: bigint } {
    const { marketId, challenger, now } = input;
    this.checkClock(now);
    const m = this.record(marketId);
    const terms = this.host.market(marketId);
    const proposal = m.proposal;
    if (m.phase !== "PROPOSED" || m.disputeId !== undefined || !proposal) throw new ResolutionRevert("InvalidState");
    if (challenger === proposal.proposer) throw new ResolutionRevert("SelfChallenge");
    if (now >= proposal.challengeEnd || now >= terms.hardDeadline) throw new ResolutionRevert("DeadlineViolation");
    const claim = input.claim ?? oppositeOf(proposal.outcome);
    if (claim === undefined || claim === proposal.outcome || (claim === "INVALID" && !this.params.invalidOutcome)) throw new ResolutionRevert("InvalidChoice");
    const bond = this.bondFor(terms, this.params.challengeBondBps);
    this.ledger.transfer(challenger, this.accounts.resolutionAccount, bond);
    const disputeId = this.nextDispute++;
    const d: Dispute = {
      marketId,
      challenger,
      bonds: [
        { poster: proposal.proposer, amount: proposal.bond, backs: CHOICE_OF(proposal.outcome) },
        { poster: challenger, amount: bond, backs: CHOICE_OF(claim) },
      ],
      lastBond: bond,
      appealRound: 0n,
      rounds: [],
      decided: undefined,
      settled: false,
      timedOut: false,
      appellants: new Set(),
    };
    d.rounds.push(this.newRound(now, 0n));
    this.disputes.set(disputeId, d);
    m.disputeId = disputeId;
    m.phase = "DISPUTED";
    this.clock = now;
    return { disputeId, bond };
  }

  finalizeUnchallenged(input: { marketId: bigint; now: bigint; keeper?: Account }): { bond: bigint } {
    const { marketId, now } = input;
    this.checkClock(now);
    this.checkKeeper(input.keeper);
    const m = this.record(marketId);
    const terms = this.host.market(marketId);
    const proposal = m.proposal;
    if (m.phase !== "PROPOSED" || !proposal || m.disputeId !== undefined) throw new ResolutionRevert("InvalidState");
    if (now < proposal.challengeEnd || (!this.params.finalizeUnchallengedAfterDeadline && now >= terms.hardDeadline)) throw new ResolutionRevert("DeadlineViolation");
    return { bond: this.applyProposal(marketId, m, proposal, now, input.keeper) };
  }

  /** The finalization of an unchallenged proposal, shared by `finalizeUnchallenged` and the timeout: the bond goes back. */
  private applyProposal(marketId: bigint, m: MarketRecord, proposal: Proposal, now: bigint, keeper: Account | undefined): bigint {
    const bond = proposal.bond;
    proposal.bond = 0n;
    this.ledger.transfer(this.accounts.resolutionAccount, proposal.proposer, bond);
    m.phase = "FINAL";
    this.clock = now;
    this.host.finalize(marketId, proposal.outcome);
    this.payKeeper(keeper);
    return bond;
  }

  /**
   * A call that finalizes needs its caller whenever the reward is not zero, so the escrow is never left behind. It also needs
   * the escrow to hold the reward: the check runs before the call changes anything, so a short escrow fails like the payment
   * would (`InsufficientShares`) and leaves the market open for a retry once the escrow is funded.
   */
  private checkKeeper(keeper: Account | undefined): void {
    if (this.params.keeperReward === 0n) return;
    if (keeper === undefined) throw new RangeError("a keeper reward needs the keeper");
    const escrow = this.accounts.keeperEscrowAccount!;
    if (this.ledger.balanceOf(escrow) < this.params.keeperReward) throw new InsufficientShares(`${escrow} holds less than ${this.params.keeperReward}`);
  }

  private payKeeper(keeper: Account | undefined): void {
    if (this.params.keeperReward === 0n) return;
    this.ledger.transfer(this.accounts.keeperEscrowAccount!, keeper!, this.params.keeperReward);
  }

  // ------------------------------------------------------------------------------------------ voting

  /** The juror commits a (sealed) choice; its weight is the smaller of its stake at the snapshot and what it still has. */
  commitVote(input: { disputeId: bigint; juror: Account; choice: Outcome; now: bigint }): { weight: bigint } {
    const { disputeId, juror, choice, now } = input;
    this.checkClock(now);
    const d = this.activeDispute(disputeId, now);
    const r = this.current(d);
    if (r.settled || now >= r.commitEnd) throw new ResolutionRevert("DeadlineViolation");
    if (choice === "INVALID" && !this.params.invalidOutcome) throw new ResolutionRevert("InvalidVote", "a vote is YES or NO");
    const terms = this.host.market(d.marketId);
    if (this.params.requireRevealBeforeHardDeadline && r.revealEnd > terms.hardDeadline) throw new ResolutionRevert("DeadlineViolation", "the reveal phase ends after the hard deadline");
    const proposal = this.record(d.marketId).proposal;
    if (juror === terms.creator || juror === proposal?.proposer || juror === d.challenger || d.appellants.has(juror)) throw new ResolutionRevert("ConflictedJuror");
    if (this.host.hasPosition(d.marketId, juror)) throw new ResolutionRevert("ConflictedJuror");
    if (this.host.hasStake(d.marketId, juror)) throw new ResolutionRevert("ConflictedJuror", "rule 12: a forecast or escrow on the question");
    // a credited round admits a juror on its credit at the snapshot and on its live credit when it commits, as `BlinkResolution.commitVote` does
    if (r.creditThreshold !== 0n && !(this.stakes.eligibleAt(juror, Number(r.level), r.snapshotAt) && this.stakes.eligibleAt(juror, Number(r.level), now))) throw new ResolutionRevert("InsufficientCredit");
    if (r.votes.has(juror)) throw new ResolutionRevert("InvalidVote");
    const staked = this.stakes.stakeAt(juror, r.snapshotAt);
    const slashable = this.stakes.slashableStake(juror);
    const weight = staked < slashable ? staked : slashable;
    if (weight === 0n) throw new ResolutionRevert("NoWeight");
    r.votes.set(juror, { choice: CHOICE_OF(choice), weight, revealed: false, settled: false });
    r.committedWeight += weight;
    r.committers += 1n;
    this.clock = now;
    return { weight };
  }

  revealVote(input: { disputeId: bigint; juror: Account; now: bigint }): void {
    const { disputeId, juror, now } = input;
    this.checkClock(now);
    const d = this.activeDispute(disputeId, now);
    const r = this.current(d);
    if (r.settled || now < r.commitEnd || now >= r.revealEnd) throw new ResolutionRevert("DeadlineViolation");
    const v = r.votes.get(juror);
    if (!v || v.revealed) throw new ResolutionRevert("InvalidVote");
    v.revealed = true;
    r.revealedWeight[v.choice] += v.weight;
    r.revealers += 1n;
    this.clock = now;
  }

  /** Settles the current round after its reveal phase: below quorum, or with no strict majority (`tied`), it restarts at the same level. */
  settleRound(input: { disputeId: bigint; now: bigint }): RoundSettlement {
    const { disputeId, now } = input;
    this.checkClock(now);
    const d = this.activeDispute(disputeId, now);
    const r = this.current(d);
    if (r.settled) throw new ResolutionRevert("AlreadySettled");
    if (now < r.revealEnd) throw new ResolutionRevert("DeadlineViolation");
    const total = r.revealedWeight[0] + r.revealedWeight[1] + r.revealedWeight[2];
    const leader = r.revealedWeight.findIndex((weight) => 2n * weight > total);
    const tied = leader === -1;
    const choice = (tied ? 0 : leader) as Choice;
    const quorumMet = r.committedWeight >= this.quorumOf(r);
    r.settled = true;
    if (!quorumMet || tied) {
      r.restarted = true;
      d.rounds.push(this.newRound(now, d.appealRound));
    } else {
      r.leading = choice;
      d.decided = r;
    }
    this.clock = now;
    return { quorumMet, tied, restarted: r.restarted, leadingChoice: r.restarted ? undefined : OUTCOME_OF[choice] };
  }

  /** An appeal: a new level with a doubled bond, backing an answer other than the round's. Without `choice` it backs the other of YES and NO. */
  appeal(input: { disputeId: bigint; appellant: Account; choice?: Outcome; now: bigint }): { bond: bigint; level: bigint } {
    const { disputeId, appellant, now } = input;
    this.checkClock(now);
    const d = this.activeDispute(disputeId, now);
    const r = this.current(d);
    if (!r.settled || r.restarted) throw new ResolutionRevert("InvalidState");
    if (now >= r.appealEnd) throw new ResolutionRevert("DeadlineViolation");
    if (d.appealRound + 1n >= this.params.maxRounds) throw new ResolutionRevert("NoMoreAppeals");
    const settleMargin = this.params.reserveAppealSettlement ? this.params.appealSeconds : 0n;
    if (now + this.params.commitSeconds + this.params.revealSeconds + settleMargin >= this.host.market(d.marketId).hardDeadline) throw new ResolutionRevert("DeadlineViolation");
    const backed = input.choice ?? oppositeOf(OUTCOME_OF[r.leading]);
    if (backed === undefined || CHOICE_OF(backed) === r.leading || (backed === "INVALID" && !this.params.invalidOutcome)) throw new ResolutionRevert("InvalidChoice");
    const backs = CHOICE_OF(backed);
    for (const b of d.bonds) if (b.poster === appellant && b.backs !== backs) throw new ResolutionRevert("SelfChallenge");
    if (r.votes.has(appellant)) throw new ResolutionRevert("ConflictedJuror", "a voter cannot appeal in the round it voted in");
    const bond = d.lastBond * 2n;
    this.ledger.transfer(appellant, this.accounts.resolutionAccount, bond);
    d.lastBond = bond;
    d.bonds.push({ poster: appellant, amount: bond, backs });
    d.appellants.add(appellant);
    d.appealRound += 1n;
    d.rounds.push(this.newRound(now, d.appealRound));
    this.clock = now;
    return { bond, level: d.appealRound };
  }

  /** After the appeal window: the market takes the leading choice and the bonds are settled. */
  finalizeDispute(input: { disputeId: bigint; now: bigint; keeper?: Account }): { outcome: Outcome; challengerWins: boolean; payouts: Map<Account, bigint>; jurorCut: bigint } {
    const { disputeId, now } = input;
    this.checkClock(now);
    this.checkKeeper(input.keeper);
    const d = this.activeDispute(disputeId, now);
    const r = this.current(d);
    if (!r.settled || r.restarted) throw new ResolutionRevert("InvalidState");
    if (now < r.appealEnd) throw new ResolutionRevert("DeadlineViolation");
    return this.finalizeDecided(d, r, now, input.keeper);
  }

  /** `_finalizeDecided`: settles the bonds on a decided round's choice and finalizes the market with it. */
  private finalizeDecided(d: Dispute, r: Round, now: bigint, keeper: Account | undefined): { outcome: Outcome; challengerWins: boolean; payouts: Map<Account, bigint>; jurorCut: bigint } {
    const challengerWins = this.challengerWins(d, r.leading);
    // The challenger's opening bond (the second) is returned, neither winning nor lost, when the proposal was overturned to an
    // answer it did not claim.
    const opening = d.bonds[1]!;
    const returned = challengerWins && opening.backs !== r.leading ? opening : undefined;
    // The bonds, as `_settleBonds` splits them: the lost bonds less a juror cut are shared among the winners.
    let winningBonds = 0n;
    let losingBonds = 0n;
    let cut = 0n;
    for (const b of d.bonds) {
      if (b === returned) continue;
      if (b.backs === r.leading) winningBonds += b.amount;
      else {
        losingBonds += b.amount;
        cut += mulDiv(b.amount, this.params.jurorBondCutBps, BPS, "Floor");
      }
    }
    const prizes = losingBonds - cut;
    const payouts = new Map<Account, bigint>();
    let paidPrizes = 0n;
    let remaining = winningBonds;
    for (const b of d.bonds) {
      if (b === returned) {
        payouts.set(b.poster, (payouts.get(b.poster) ?? 0n) + b.amount);
        continue;
      }
      if (b.backs !== r.leading) continue;
      let prize = 0n;
      if (b.amount !== 0n) {
        remaining -= b.amount;
        prize = remaining === 0n ? prizes - paidPrizes : mulDiv(prizes, b.amount, winningBonds, "Floor");
      }
      paidPrizes += prize;
      payouts.set(b.poster, (payouts.get(b.poster) ?? 0n) + b.amount + prize);
    }
    const backer = d.bonds.find((b) => b.backs === r.leading)?.poster;
    if (backer === undefined && prizes > 0n) {
      if (this.accounts.treasuryAccount === undefined) throw new RangeError("a dispute with no winning bond needs a treasuryAccount");
      this.ledger.transfer(this.accounts.resolutionAccount, this.accounts.treasuryAccount, prizes);
    }
    for (const [poster, amount] of payouts) if (amount > 0n) this.ledger.transfer(this.accounts.resolutionAccount, poster, amount);
    if (cut > 0n) this.ledger.transfer(this.accounts.resolutionAccount, this.accounts.jurorsAccount, cut);
    for (const b of d.bonds) b.amount = 0n;
    d.settled = true;
    const m = this.record(d.marketId);
    const proposal = m.proposal;
    if (proposal) proposal.bond = 0n;
    m.overturnWinner = backer;
    m.phase = "FINAL";
    this.clock = now;
    const outcome = OUTCOME_OF[r.leading];
    this.host.finalize(d.marketId, outcome);
    this.payKeeper(keeper);
    return { outcome, challengerWins, payouts, jurorCut: cut };
  }

  /**
   * From the hard deadline anyone ends an unfinished market. An open dispute with a decided round ends on that round's choice
   * (`finalizeDecidedOnTimeout`), after returning (in `returnedBond`) the bond of an appeal whose rounds restarted. Otherwise the market ends INVALID and, with an open dispute, no side was judged and every bond
   * is returned; `forfeited` mirrors the `TimeoutFinalized` event's `forfeitedBonds` and is zero unless `forfeitOnTimeout`.
   */
  finalizeTimeout(input: { marketId: bigint; now: bigint; keeper?: Account }): { outcome: Outcome; returnedBond: bigint; forfeited: bigint } {
    const { marketId, now, keeper } = input;
    this.checkClock(now);
    this.checkKeeper(keeper);
    const m = this.record(marketId);
    const terms = this.host.market(marketId);
    if (m.phase === "FINAL") throw new ResolutionRevert("InvalidState");
    if (now < terms.hardDeadline) throw new ResolutionRevert("DeadlineViolation");
    let returnedBond = 0n;
    let forfeited = 0n;
    const d = m.disputeId === undefined ? undefined : this.dispute(m.disputeId);
    if (d && !d.settled && d.decided && this.params.finalizeDecidedOnTimeout) {
      // A current round more than one past the decided one means a round of the latest appeal restarted.
      if (d.rounds.length - 1 > d.rounds.indexOf(d.decided) + 1) {
        // Transfer before the pop: a failed transfer then leaves the bond on the dispute.
        const bond = d.bonds[d.bonds.length - 1]!;
        this.ledger.transfer(this.accounts.resolutionAccount, bond.poster, bond.amount);
        d.bonds.pop();
        returnedBond = bond.amount;
      }
      const { outcome } = this.finalizeDecided(d, d.decided, now, keeper);
      return { outcome, returnedBond, forfeited: 0n };
    }
    if (d && !d.settled) {
      d.settled = true;
      d.timedOut = true;
      for (const b of d.bonds) {
        const amount = b.amount;
        b.amount = 0n;
        // Generation p2-alpha-1 only, where the challenger's side is every bond that does not back the proposal.
        if (this.params.forfeitOnTimeout && b.backs !== CHOICE_OF(m.proposal!.outcome)) forfeited += amount;
        else {
          returnedBond += amount;
          if (amount > 0n) this.ledger.transfer(this.accounts.resolutionAccount, b.poster, amount);
        }
      }
      if (m.proposal) m.proposal.bond = 0n;
      if (forfeited > 0n) this.ledger.transfer(this.accounts.resolutionAccount, this.accounts.jurorsAccount, forfeited);
    } else if (m.proposal && this.params.finalizeUnchallengedAfterDeadline) {
      // No live dispute and a proposal: its challenge window ended before the hard deadline, so it stands.
      const bond = this.applyProposal(marketId, m, m.proposal, now, keeper);
      return { outcome: m.proposal.outcome, returnedBond: bond, forfeited: 0n };
    } else if (m.proposal) {
      returnedBond = m.proposal.bond;
      m.proposal.bond = 0n;
      if (returnedBond > 0n) this.ledger.transfer(this.accounts.resolutionAccount, m.proposal.proposer, returnedBond);
    }
    m.phase = "FINAL";
    m.undecided = true;
    this.clock = now;
    this.host.finalize(marketId, "INVALID");
    this.payKeeper(keeper);
    return { outcome: "INVALID", returnedBond, forfeited };
  }

  /**
   * Settles one vote's slash. A vote never revealed loses nonRevealSlashBps of its weight, a revealed one on the losing
   * side incoherentSlashBps, once the dispute is final. For a vote the hard deadline cut off (no round decided the dispute,
   * its round never settled, or its appeal level never decided) only a withheld one is slashed (with `slashOnTimeout`), and
   * that stake goes to the treasury. A vote of a level above the decided round's waits until the dispute is settled or its
   * level decides. Rounding is down, and the slash is capped at the juror's remaining stake.
   */
  settleVote(input: { disputeId: bigint; round: bigint; juror: Account; now?: bigint }): { slashed: bigint } {
    const { disputeId, round, juror } = input;
    const now = input.now ?? this.clock;
    this.checkClock(now);
    const d = this.dispute(disputeId);
    const r = d.rounds[Number(round)];
    const v = r?.votes.get(juror);
    if (!r || !v || (!r.settled && !d.settled)) throw new ResolutionRevert("InvalidState");
    // An appeal level with no decided round has no coherent winners to slash for.
    const undecidedLevel = this.params.finalizeDecidedOnTimeout && d.decided !== undefined && r.level > d.decided.level;
    if (undecidedLevel && !d.settled) throw new ResolutionRevert("InvalidState", "the level can still decide");
    if (v.settled) throw new ResolutionRevert("AlreadySettled");
    let amount = 0n;
    const judged = r.settled && !d.timedOut && !undecidedLevel;
    if (judged) {
      // Each level has one decisive round; a revealed vote is judged only once the final choice is known.
      if (v.revealed && !r.restarted && !d.settled) throw new ResolutionRevert("InvalidState");
      // Read only by a revealed vote of a decisive round, which gets here after the dispute is settled.
      const finalChoice = d.decided?.leading;
      const loser = !v.revealed || (!r.restarted && v.choice !== finalChoice);
      if (loser) amount = mulDiv(v.weight, v.revealed ? this.params.incoherentSlashBps : this.params.nonRevealSlashBps, BPS, "Floor");
    } else if (this.params.slashOnTimeout && !v.revealed) {
      amount = mulDiv(v.weight, this.params.nonRevealSlashBps, BPS, "Floor");
    }
    const slashed = amount > 0n ? this.stakes.slash(juror, amount, now) : 0n;
    this.slashedTotal += slashed;
    if (!judged) this.treasurySlashed += slashed;
    v.settled = true;
    this.clock = now;
    return { slashed };
  }

  // ------------------------------------------------------------------------------------------ internals

  private checkClock(now: bigint): void {
    if (now < this.clock) throw new ClockWentBackwards(`${now} is before ${this.clock}`);
  }
  private record(marketId: bigint): MarketRecord {
    const m = this.markets.get(marketId);
    if (!m) throw new Error(`market ${marketId} is not registered`);
    return m;
  }
  private dispute(disputeId: bigint): Dispute {
    const d = this.disputes.get(disputeId);
    if (!d) throw new ResolutionRevert("InvalidState", `no dispute ${disputeId}`);
    return d;
  }
  private current(d: Dispute): Round {
    return d.rounds[d.rounds.length - 1]!;
  }
  /** `_activeDispute`: a dispute that exists, is not settled, and whose market has not reached its hard deadline. */
  private activeDispute(disputeId: bigint, now: bigint): Dispute {
    const d = this.dispute(disputeId);
    if (d.settled) throw new ResolutionRevert("InvalidState");
    if (now >= this.host.market(d.marketId).hardDeadline) throw new ResolutionRevert("DeadlineViolation");
    return d;
  }
  private bondFor(terms: MarketTerms, bps: bigint): bigint {
    const base = this.params.bondBasis === "maxPayout" ? terms.maxPayout : this.host.boundSharesOf(terms.marketId);
    return mulDiv(base, bps, BPS, "Floor");
  }
  /** The quorum of a round (`BlinkResolution._quorum`): all the stake at the snapshot, or for a credited round the eligible stake with the level-0 floor. */
  private quorumOf(r: Round): bigint {
    const total = this.stakes.totalStakeAt(r.snapshotAt);
    if (r.creditThreshold === 0n) return quorumWeight(this.params, r.level, total);
    return creditedQuorumWeight(this.params, r.level, total, this.stakes.eligibleStakeAt(Number(r.level), r.snapshotAt));
  }
  private newRound(now: bigint, level: bigint): Round {
    const commitEnd = now + this.params.commitSeconds;
    const revealEnd = commitEnd + this.params.revealSeconds;
    const snapshotAt = now - 1n;
    let creditThreshold = this.params.quorumOnCreditedStake && (this.host.phasedIn?.() ?? false) ? (this.params.roundCreditThreshold[Number(level)] ?? 0n) : 0n;
    // R-1: committed weight cannot exceed the eligible stake, so when that is below the level-0 quorum of all the stake a credited round
    // could never decide. It runs without the gate instead (`BlinkResolution._startRound`).
    if (creditThreshold !== 0n && this.stakes.eligibleStakeAt(Number(level), snapshotAt) * BPS < this.stakes.totalStakeAt(snapshotAt) * (this.params.quorumBps[0] ?? 0n)) creditThreshold = 0n;
    return {
      snapshotAt,
      commitEnd,
      revealEnd,
      appealEnd: revealEnd + this.params.appealSeconds,
      level,
      creditThreshold,
      committedWeight: 0n,
      revealedWeight: [0n, 0n, 0n],
      committers: 0n,
      revealers: 0n,
      settled: false,
      restarted: false,
      leading: 0,
      votes: new Map(),
    };
  }
  /** Whether the leading choice of a result dispute overturns the proposal. */
  private challengerWins(d: Dispute, choice: Choice): boolean {
    const proposal = this.record(d.marketId).proposal;
    return choice !== CHOICE_OF(proposal!.outcome);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Fee shares
// ---------------------------------------------------------------------------------------------------------------

export interface FeeParams {
  readonly creatorShareBps: bigint;
  readonly resolutionShareBps: bigint;
  readonly jurorShareBps: bigint;
  /** The renamed `bountyShareBps` (OQ-17 (a)): the reward for overturning a result. */
  readonly overturnShareBps: bigint;
  readonly callerTipBps: bigint;
}

export interface FeeSplit {
  readonly creator: bigint;
  readonly proposer: bigint;
  readonly overturnWinner: bigint;
  readonly jurors: bigint;
  readonly treasury: bigint;
  /** The tip of whoever calls the distribution, out of the resolution share. */
  readonly tip: bigint;
}

/**
 * `BlinkMarkets.distributeFees`: a fee pool split into the creator's, the resolution, the jurors', the overturn and the
 * treasury's shares (the treasury takes the rounding dust). On an INVALID market the creator's share, an unwon proposal's
 * resolution share and the overturn share go to the jurors; with `invalidDestination` "treasury" (OQ-29 (d)) they go to the
 * treasury instead. With "decided" (issue #65 D8, what the contract does now) they go to the treasury too, except that an
 * INVALID that a proposal or a round decided still pays: the proposer whose INVALID proposal stood, or else the first bond
 * that backed INVALID. `context.proposalWon` is false for an undecided INVALID. Outcomes other than INVALID are not changed
 * by the destination.
 */
export function distributeFees(pool: bigint, outcome: Outcome, context: { proposalWon: boolean; overturnWinner: boolean }, fees: FeeParams, invalidDestination: FeeDestination): FeeSplit {
  const creatorShare = mulDiv(pool, fees.creatorShareBps, BPS, "Floor");
  let resolutionShare = mulDiv(pool, fees.resolutionShareBps, BPS, "Floor");
  const jurorShare = mulDiv(pool, fees.jurorShareBps, BPS, "Floor");
  const overturnShare = mulDiv(pool, fees.overturnShareBps, BPS, "Floor");
  const treasuryShare = pool - creatorShare - resolutionShare - jurorShare - overturnShare;
  const tip = mulDiv(resolutionShare, fees.callerTipBps, BPS, "Floor");
  resolutionShare -= tip;
  let jurors = jurorShare;
  let treasury = treasuryShare;
  const redirect = (amount: bigint): void => {
    if (outcome === "INVALID" && invalidDestination !== "jurors") treasury += amount;
    else jurors += amount;
  };
  let creator = 0n;
  let proposer = 0n;
  let overturnWinner = 0n;
  if (outcome === "INVALID") redirect(creatorShare);
  else creator = creatorShare;
  if (context.proposalWon) proposer = resolutionShare;
  else redirect(resolutionShare);
  if (context.overturnWinner && !context.proposalWon && (outcome !== "INVALID" || invalidDestination === "decided")) overturnWinner = overturnShare;
  else redirect(overturnShare);
  return { creator, proposer, overturnWinner, jurors, treasury, tip };
}
