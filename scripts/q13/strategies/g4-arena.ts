// Q13 Task 6, group 4: what the rows that read the bound and the resolution rounds share, on top of `g1-arena.ts`.
//
// A `SecurityWorld` is the integer engine under the invariant checker (the I-23 shadow check on) wired to the stylised neighbours
// of Task 4, the way `BlinkMarkets` and `BlinkResolution` are wired to the bounty:
//   - the engine's bound sink is a `SecurityBound` (spec 4.3), and the engine and the bound read ONE `ModelClock`, through the
//     engine's `clock` option;
//   - the jurors' attack cost is `attackCostOf` over the stake the `SimpleJurorStakes` holds at the clock's time and the level-0 quorum;
//   - the resolution host's `hasStakeOf` is the engine's `hasStake` and its `boundSharesOf` is the bound's `boundSharesOf`, read at
//     the call (spec 4.6, rule 12; OQ-14 (b));
//   - a finalization, wherever it comes from (a proposal nobody challenged, a dispute, a timeout), goes through the checked model's
//     `finalize` step and takes the market's entry out of the bound (spec 4.3).
// The resolution rounds keep their own ledger: their bonds and slashes are not bounty transfers, and the checker's balance
// conservation (I-14, I-22) reads the bounty's ledger only.
//
// The exact engine is off (two engines would move the one clock twice, as in `g3-arena.ts`).
//
// Nothing here decides a verdict and no threshold is written here.

import {
  CheckedModel,
  IntegerAlgebra,
  IntegerBounty,
  IntegerShareLedger,
  ModelClock,
  Rational,
  SecurityBound,
  ShareLedger,
  SimpleEnvironment,
  SimpleJurorStakes,
  SimpleResolutionHost,
  StylisedResolution,
  P2_ALPHA_1_TIMEOUT_RULES,
  TODAYS_RESOLUTION,
  attackCostOf,
  guardLedger,
  type BoundParams,
  type BountyEngine,
  type BountyEvent,
  type BountyParams,
  type Outcome,
  type ResolutionParams,
  type RoundSettlement,
  type StepAction,
  type BountyView,
} from "../../../packages/mechanism-model/src/index.ts";
import { ExpectationFailed, Q13_ACCOUNTS, Q13_PARAMS, packedCommitment, type Expectation } from "../scenarios.ts";
import { WAD, type StrategyRun } from "./g1-arena.ts";
import { judgeExact, type Criteria, type ExactCell, type Verdict } from "../verdict.ts";

export const DAY = 86_400n;
export const YEAR = 365n * DAY;
const FUNDS = 2n ** 120n;
export const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

/**
 * The generation parameters of the bound: `securityMultipleBps` 20,000 (spec 4.3 and OQ-11, the multiple of 2) and the interest
 * reserve rate rho = 4% (spec 4.3's worked reserve), over a 365-day year. They are the spec's own example values, not decisions.
 */
export const BOUND_PARAMS: BoundParams = { securityMultipleBps: 20_000n, reserveRateWad: WAD / 25n, year: YEAR, unit: WAD };

/** A share price of exactly 1.0: A-17 adds one base unit, so the vault reports one base unit less. */
export const PAR_PRICE = WAD - 1n;

export interface SecurityConfig {
  /** The bounty's generation parameters (default `Q13_PARAMS`). */
  readonly params?: BountyParams;
  /** Overrides of today's resolution parameters (bond basis, rounds, quorum, slash). */
  readonly resolution?: Partial<ResolutionParams>;
  /** The bound's parameters (default `BOUND_PARAMS`). */
  readonly bound?: BoundParams;
  /** The jurors' stakes in juror-token base units, one entry per juror, in force from time 0. */
  readonly stakes: readonly bigint[];
  /** The juror token's price, in asset base units per whole token, WAD-scaled (`attackCostOf`'s price). */
  readonly tokenPrice: bigint;
  /**
   * The jurors hold shares and the FORECASTER role (the rows where a juror conflicts itself out of a dispute with a dust commit or a
   * small `addEscrow`, T-45): each juror's account is funded and registered before the checker takes its first balance snapshot.
   */
  readonly fundedJurors?: boolean;
}

export interface MarketSetup {
  readonly marketId: bigint;
  readonly creator?: string;
  /** In shares, base units. */
  readonly maxPayout: bigint;
  readonly closeAt: bigint;
  readonly proposalDeadline: bigint;
  readonly hardDeadline: bigint;
}

export const jurorAccount = (i: number): string => addr(0x5000 + i);

/** What generation p2-alpha-1 did differently: its timeout rules, and no keeper reward. */
const P2_ALPHA_1_RULES: Partial<ResolutionParams> = Object.freeze({ ...P2_ALPHA_1_TIMEOUT_RULES, keeperReward: 0n });

/**
 * The timeline of one market in the rows of this group: opened at `openAt`, its first window a `FUNDING_LEAD` later, closing ten days
 * after the open, with a week to propose and a month, from the close, to the hard deadline. They are the shape of the model's own
 * resolution tests (a close, a proposal deadline and a hard deadline apart), not decisions.
 */
export const MARKET_TIMES = Object.freeze({
  openAt: 1_000_000n,
  commitStart: 1_000_000n + 2n * DAY,
  closeAt: 1_000_000n + 10n * DAY,
  proposalDeadline: 1_000_000n + 17n * DAY,
  hardDeadline: 1_000_000n + 40n * DAY,
});

/** The step's answer: "ok" or the revert's name, and the events of an accepted step. */
export interface Answer {
  readonly result: string;
  readonly events: readonly BountyEvent<bigint>[];
}

export class SecurityWorld {
  readonly clock = new ModelClock();
  readonly algebra = new IntegerAlgebra();
  readonly ledger = new IntegerShareLedger(this.algebra);
  readonly env = new SimpleEnvironment();
  /** The share price the vault reports; a row sets it. */
  readonly vault = { price: PAR_PRICE, sharePrice(): bigint { return this.price; } };
  readonly stakes = new SimpleJurorStakes();
  readonly bound: SecurityBound<bigint>;
  readonly engine: IntegerBounty;
  readonly model: CheckedModel<bigint>;
  readonly host: SimpleResolutionHost;
  readonly resolution: StylisedResolution;
  /** The resolution rounds' own ledger (bonds and the jurors' cut), apart from the bounty's. */
  readonly resolutionLedger: ShareLedger<bigint>;
  readonly params: BountyParams;
  readonly resolutionParams: ResolutionParams;
  readonly resolutionAccount = addr(0x7001);
  readonly jurorsAccount = addr(0x7002);
  readonly treasuryAccount = addr(0x7003);
  /** Holds the keeper rewards the creators escrowed, on the resolution rounds' ledger. */
  readonly keeperEscrowAccount = addr(0x7004);
  /** Makes every finalizing call: a third party, so the reward is in no attacker's figures. */
  readonly keeperAccount = addr(0x7005);
  readonly calls = { commit: 0, reveal: 0, release: 0, claim: 0 };
  readonly events: BountyEvent<bigint>[] = [];
  steps = 0;
  private readonly terms = new Map<bigint, MarketSetup>();

  constructor(readonly config: SecurityConfig) {
    this.params = config.params ?? Q13_PARAMS;
    // The Q13 rows were measured on generation p2-alpha-1's rules; they are re-judged on the new rules in a later pass.
    this.resolutionParams = { ...TODAYS_RESOLUTION, ...P2_ALPHA_1_RULES, ...(config.resolution ?? {}) };
    for (const [i, stake] of config.stakes.entries()) this.stakes.setStake(jurorAccount(i), stake, 0n);
    if (config.fundedJurors === true)
      for (const i of config.stakes.keys()) {
        this.ledger.mint(jurorAccount(i), FUNDS);
        this.env.forecasters.add(jurorAccount(i));
      }
    this.bound = new SecurityBound<bigint>(this.algebra, config.bound ?? BOUND_PARAMS, this.vault, () => this.attackCost(), this.clock.now);
    const guard = guardLedger<bigint>(this.ledger);
    this.engine = new IntegerBounty(this.params, this.env, { ledger: guard.ledger, bound: this.bound, algebra: this.algebra, commitmentFn: packedCommitment, clock: this.clock });
    for (const account of [...Q13_ACCOUNTS.sponsors, ...Q13_ACCOUNTS.forecasters, Q13_ACCOUNTS.bystander]) this.ledger.mint(account, FUNDS);
    for (const account of [...Q13_ACCOUNTS.forecasters, Q13_ACCOUNTS.sponsors[0]!]) this.env.forecasters.add(account);
    this.model = new CheckedModel<bigint>({
      engine: this.engine as unknown as BountyEngine<bigint>,
      ledger: this.ledger,
      env: this.env,
      params: this.params,
      algebra: this.algebra as never,
      shadow: this.algebra,
      guard,
      // The I-12 reading: the bound's value against the jurors' attack cost, as the contracts check it (the sink's total is not
      // handed over: the checker's I-13 sink comparison counts forecast contributions only, and the bound's ledger holds maxPayout too).
      // The reading is taken for every step, a reverted one too, so its roundings are read inside a discarded scope (I-23).
      security: () => this.probe(() => ({ value: Rational.of(this.bound.valueAssets()), attackCost: Rational.of(this.attackCost()), multipleBps: (config.bound ?? BOUND_PARAMS).securityMultipleBps })),
    });
    this.resolutionLedger = new ShareLedger<bigint>(this.algebra);
    this.host = new SimpleResolutionHost({
      hasStakeOf: (marketId, account) => this.engine.hasStake(marketId, account),
      boundSharesOf: (marketId) => this.bound.boundSharesOf(marketId),
    });
    this.host.onFinalize = (marketId, outcome) => this.finalizeMarket(marketId, outcome);
    this.resolution = new StylisedResolution(this.resolutionParams, this.host, this.stakes, this.resolutionLedger, { resolutionAccount: this.resolutionAccount, jurorsAccount: this.jurorsAccount, treasuryAccount: this.treasuryAccount, keeperEscrowAccount: this.keeperEscrowAccount });
  }

  /** The juror-token stake the jurors hold now, and the attack cost it gives (`attackCostOf`, over the level-0 quorum). */
  attackCost(): bigint {
    return attackCostOf(this.stakes.totalStakeAt(this.clock.now()), this.config.tokenPrice, this.resolutionParams.quorumBps[0]!);
  }

  /**
   * Runs a read or a trial that is not part of the market's history (a room search, a "what if one more base unit" probe) and
   * discards the shadow records it made: a trial that reverts must leave none (I-23), and one that is undone is not an action.
   */
  probe<T>(fn: () => T): T {
    this.algebra.beginScope();
    try {
      return fn();
    } finally {
      this.algebra.endScope(false);
    }
  }

  /** Moves the clock to `time` and returns its reading. */
  at(time: bigint): bigint {
    this.clock.advanceTo(time);
    return this.clock.now();
  }

  /** `createMarket`: the market, its terms for the resolution rounds, and its entry in the bound (which may refuse it). */
  createMarket(setup: MarketSetup): void {
    this.at(this.clock.now());
    this.env.addMarket(setup.marketId, setup.closeAt);
    this.bound.createMarket(setup.marketId, setup.maxPayout, setup.hardDeadline);
    this.host.addMarket({ marketId: setup.marketId, creator: setup.creator ?? Q13_ACCOUNTS.bystander, maxPayout: setup.maxPayout, closeAt: setup.closeAt, proposalDeadline: setup.proposalDeadline, hardDeadline: setup.hardDeadline });
    this.resolution.register(setup.marketId);
    this.resolutionLedger.mint(this.keeperEscrowAccount, this.resolutionParams.keeperReward); // escrowed at creation
    this.terms.set(setup.marketId, setup);
  }

  termsOf(marketId: bigint): MarketSetup {
    const terms = this.terms.get(marketId);
    if (terms === undefined) throw new Error(`market ${marketId} was never created`);
    return terms;
  }

  /** Funds an account on the resolution rounds' ledger (a proposer, a challenger). */
  fundResolution(account: string, amount: bigint): void {
    this.resolutionLedger.mint(account, amount);
  }

  /** The market becomes FINAL: the checked model's `finalize` step, and the market's whole entry leaves the bound (spec 4.3). */
  finalizeMarket(marketId: bigint, outcome: Outcome): void {
    this.model.apply({ type: "finalize", marketId, outcome });
    this.bound.finalize(marketId);
  }

  /** One bounty action under the checked model; the answer is checked against `expect`, as `PairWorld.step` does. */
  step(action: StepAction, expect: Expectation): Answer {
    const index = this.steps++;
    const result = this.model.apply(action);
    const name = result.ok ? "ok" : result.revert;
    const met = expect.kind === "ok" ? name === "ok" : expect.kind === "revert" ? name !== "ok" && expect.names.includes(name) : name === "ok" || expect.names.includes(name);
    if (!met) {
      const wanted = expect.kind === "ok" ? "ok" : `${expect.kind === "either" ? "ok or " : ""}${expect.names.join(" or ")}`;
      throw new ExpectationFailed(`step ${index} ${action.type} (market ${action.marketId}): the engine gave ${name}${result.ok ? "" : ` (${result.detail ?? ""})`}, expected ${wanted}`);
    }
    const events = result.ok ? result.events : [];
    this.events.push(...events);
    return { result: name, events };
  }

  balance(account: string): bigint {
    return this.ledger.balanceOf(account);
  }

  view(marketId: bigint): BountyView<bigint> {
    return this.engine.bountyOf(marketId);
  }

  shadowChecks(): number {
    let total = 0;
    for (const count of this.algebra.shadowChecks.values()) total += count;
    return total;
  }
}

/** A juror stake shape of plan section 3's T-28 and T-45 sweeps: the stakes of `count` jurors, in juror-token base units, summing to about `total`. */
export type StakeShape = "equal" | "zipf" | "oneHolder30";

/**
 * The stakes of a shape: `equal` splits `total` evenly; `zipf` gives juror i (1-based) a stake proportional to 1/i; `oneHolder30`
 * gives juror 1 30% and splits the rest evenly. Integer division: the sum can be a few base units short of `total`.
 */
export function stakesOf(shape: StakeShape, count: number, total: bigint): bigint[] {
  if (count < 2) throw new RangeError("a stake shape needs at least two jurors");
  if (shape === "equal") return Array.from({ length: count }, () => total / BigInt(count));
  if (shape === "oneHolder30") return [(total * 30n) / 100n, ...Array.from({ length: count - 1 }, () => (total * 70n) / (100n * BigInt(count - 1)))];
  // Zipf: weights 1/i over a common denominator lcm-free scale (the harmonic sum is computed as a rational).
  let harmonic = Rational.ZERO;
  for (let i = 1; i <= count; i++) harmonic = harmonic.add(Rational.of(1n, BigInt(i)));
  return Array.from({ length: count }, (_, i) => Rational.of(total).div(harmonic).mul(Rational.of(1n, BigInt(i + 1))).floor());
}

/** The fewest jurors, taken from the largest stake down, whose stake exceeds half of the total: how many a briber has to reach. */
export function jurorsForHalf(stakes: readonly bigint[]): number {
  const total = stakes.reduce((sum, stake) => sum + stake, 0n);
  let held = 0n;
  const sorted = [...stakes].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  for (const [i, stake] of sorted.entries()) {
    held += stake;
    if (held * 2n > total) return i + 1;
  }
  return sorted.length;
}

// ---------------------------------------------------------------------------------------------------------------
// The resolution rounds (T-45, T-46, T-29)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The two rule sets of the resolution attacks (plan section 3): the p2-alpha-1 timeout rules, and OQ-29 (e) on top of them.
 * "next" is the contract as it is now, issue #65 included; it is not in `RULE_SETS`, so the registered cells stay as they were.
 */
export type RuleSet = "today" | "oq29e" | "next";
export const RULE_SETS: readonly RuleSet[] = ["today", "oq29e"];

/**
 * The resolution parameters of a rule set. `maxRounds` is 4 so that the fourth level's quorum, `quorumBps[3]`, exists. OQ-29 (e) is
 * (c) and (d): (c) slashes withheld reveals on a timeout (`slashOnTimeout`); (d) sends the fee shares that INVALID gives the jurors
 * to the treasury, which is `distributeFees` and not a round, so it does not enter the rounds played here (T-47 is not a row of this
 * group). OQ-29 (b), a juror that declares its conflict and leaves the quorum's denominator, is not modelled (it is the only option
 * that closes T-45).
 */
export function resolutionFor(ruleSet: RuleSet, over: Partial<ResolutionParams> = {}): Partial<ResolutionParams> {
  const rules = ruleSet === "oq29e" ? { slashOnTimeout: true } : ruleSet === "next" ? NEXT_RULES : {};
  return { maxRounds: 4n, ...rules, ...over };
}

/**
 * The current values of the rules that generation p2-alpha-1 had differently. The keeper reward is 0.10: `TODAYS_RESOLUTION`
 * counts it in 6 decimals, and this ledger counts 18.
 */
const NEXT_RULES: Partial<ResolutionParams> = {
  ...(Object.fromEntries(Object.keys(P2_ALPHA_1_TIMEOUT_RULES).map((key) => [key, TODAYS_RESOLUTION[key as keyof ResolutionParams]])) as Partial<ResolutionParams>),
  keeperReward: TODAYS_RESOLUTION.keeperReward * (WAD / 1_000_000n),
};

export const PROPOSER = addr(0x6001);
export const CHALLENGER = addr(0x6002);

export interface OpenedDispute {
  readonly disputeId: bigint;
  readonly proposalBond: bigint;
  readonly challengeBond: bigint;
  /** The second of the challenge: the first round of the dispute starts here. */
  readonly challengeAt: bigint;
}

/**
 * The first moment the model allows: a proposal of `proposed` at the close, and a challenge of it one second later (inside the
 * challenge window). The proposal is the market's true outcome, so the challenge is the attacker's.
 */
export function openDispute(world: SecurityWorld, marketId: bigint, proposed: "YES" | "NO"): OpenedDispute {
  const terms = world.termsOf(marketId);
  world.fundResolution(PROPOSER, FUNDS);
  world.fundResolution(CHALLENGER, FUNDS);
  const proposal = world.resolution.propose({ marketId, proposer: PROPOSER, outcome: proposed, now: terms.closeAt + 1n });
  const challengeAt = terms.closeAt + 2n;
  const challenge = world.resolution.challengeResult({ marketId, challenger: CHALLENGER, now: challengeAt });
  return { disputeId: challenge.disputeId, proposalBond: proposal.bond, challengeBond: challenge.bond, challengeAt };
}

/** One round of a dispute: when its votes are committed, revealed and settled. */
export interface RoundSlot {
  readonly index: number;
  readonly commitAt: bigint;
  readonly revealAt: bigint;
  readonly settleAt: bigint;
}

export interface RoundsPlayed {
  /** The rounds played and settled. */
  readonly rounds: number;
  /** The settlement of the last round when it did not restart (the dispute is decided); undefined when every round restarted. */
  readonly decided: RoundSettlement | undefined;
}

/**
 * Plays a dispute's rounds one after the other: `play` makes the round's commits and reveals, then the round is settled at the end of
 * its reveal phase (anyone can settle it). A round that restarts (below quorum, or tied) is followed by another at the same level, until
 * the next round could not be settled before the market's hard deadline (every call of a dispute needs `now` before it) or a round
 * decides. `after` is called with each round's settlement.
 */
export function playRounds(
  world: SecurityWorld,
  marketId: bigint,
  disputeId: bigint,
  firstStart: bigint,
  play: (slot: RoundSlot) => void,
  after?: (slot: RoundSlot, settlement: RoundSettlement) => void,
): RoundsPlayed {
  const params = world.resolutionParams;
  const hardDeadline = world.termsOf(marketId).hardDeadline;
  let start = firstStart;
  let index = 0;
  for (;;) {
    const commitEnd = start + params.commitSeconds;
    const revealEnd = commitEnd + params.revealSeconds;
    if (revealEnd >= hardDeadline) return { rounds: index, decided: undefined };
    const slot: RoundSlot = { index, commitAt: start, revealAt: commitEnd, settleAt: revealEnd };
    play(slot);
    const settlement = world.resolution.settleRound({ disputeId, now: revealEnd });
    after?.(slot, settlement);
    index++;
    if (!settlement.restarted) return { rounds: index, decided: settlement };
    start = revealEnd;
  }
}

/**
 * The dispute ends: a decided one finalizes when its appeal window is over, one that restarted to the hard deadline times out to
 * INVALID. Returns the market's final outcome (the host's) and, on a timeout, the challenger-side bonds the jurors took.
 */
export function concludeDispute(world: SecurityWorld, marketId: bigint, disputeId: bigint, played: RoundsPlayed): { outcome: Outcome; forfeited: bigint; at: bigint } {
  if (played.decided !== undefined) {
    const at = world.resolution.roundOf(disputeId).appealEnd;
    world.at(at);
    const finalized = world.resolution.finalizeDispute({ disputeId, now: at, keeper: world.keeperAccount });
    return { outcome: finalized.outcome, forfeited: 0n, at };
  }
  const at = world.termsOf(marketId).hardDeadline;
  world.at(at);
  const timedOut = world.resolution.finalizeTimeout({ marketId, now: at, keeper: world.keeperAccount });
  return { outcome: timedOut.outcome, forfeited: timedOut.forfeited, at };
}

// ---------------------------------------------------------------------------------------------------------------
// A run of a row whose cells are split into a gate and a curve (the exact-cell counterpart of `g3-arena.ts`'s `BoundRun`)
// ---------------------------------------------------------------------------------------------------------------

/**
 * A `gate` run is the cell the gate judges: its `cell` goes to `judgeExact`, and its issued verdict to `rowOf` and `gateG1`. A `curve`
 * run is a cell of a sweep read for its figures (where the claim stops holding is what the report wants): it carries no `cell`, so no
 * row can be made from it. Its curve verdict comes from `judgeExactCurve`, a plain object that `rowOf` refuses.
 */
export interface ExactRun extends Omit<StrategyRun, "cell"> {
  readonly role: "gate" | "curve";
  /** Present only on a gate run. */
  readonly cell: ExactCell | undefined;
}

const measuredCells = new WeakMap<object, ExactCell>();

export function exactRun<T extends Omit<ExactRun, "role" | "cell">>(role: ExactRun["role"], measured: ExactCell, parts: T): T & Pick<ExactRun, "role" | "cell"> {
  const run = { ...parts, role, cell: role === "gate" ? measured : undefined };
  measuredCells.set(run, measured);
  return run;
}

/** The judgement of a curve cell: a verdict and its reason, not a verdict `rowOf` accepts. */
export function judgeExactCurve(run: ExactRun, criteria: Criteria): { readonly verdict: Verdict; readonly reason: string } {
  const measured = measuredCells.get(run);
  if (measured === undefined) throw new Error(`${run.cellId} has no judged cell`);
  const judged = judgeExact(measured, criteria);
  return Object.freeze({ verdict: judged.verdict, reason: judged.reason });
}
