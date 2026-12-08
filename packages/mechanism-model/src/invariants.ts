// The invariant checker of plan section 2.4: I-1 to I-25 of spec section 7, asserted after every step of a bounty model.
//
// A step is an action and what the engine did with it (its events, or its revert). The checker reads the bounty after
// the step through the engine's frozen views, the ledger's balances before and after, the shadow records of the rounding
// check and the bound sink, and judges them against the previous step. Every figure it compares is recomputed here from
// the stored inputs, in exact rationals with the direction of spec 4.0 applied for the integer engine; the engine's own
// formulas are not reused, so a wrong rounding in the engine cannot also hide in the check.
//
// Cost: each step checks what the action touched (a commit, a window, the totals). A window close, the settle, the sweep
// and an `audit` step recompute the whole bounty. A violation throws `InvariantViolation` with every invariant the step
// broke, the step index and a digest of the state, so that a failing random scenario is a one-line reproduction.
//
// What lives in a neighbour of the bounty arrives as a reading in the observation: `security` for I-12, `bound` for the
// bound sink of I-13, `voters` for I-20, `vaultCalls` for I-25. The neighbours are stylised in a later task; the readings
// are asserted whenever a harness supplies them.
//
// After a violation the checker is not reusable: its memory of the previous step is the state that failed.
//
// Two checkers share this file. `InvariantChecker` is the reference: it reads the whole bounty of every step and recomputes
// whatever a step could have changed from it, so its cost grows with the number of commits. `IncrementalInvariantChecker`
// asks the same questions of the same observations and reports a violation identically (same invariant, step, message and
// digest), but keeps a copy of the commits as the previous step left them and running sums per window, and reads only the
// commits a step touched; its steps cost the same however many commits there are. It relies on one fact the engine gives and the
// reference does not take on trust: an action changes only the commits its events name. The reference is the judge of the
// incremental checker (tests/mechanism-model-incremental.test.ts runs both on the same steps).

import { WAD } from "./arith.ts";
import { Rational } from "./rational.ts";
import { keccak256Text } from "./keccak.ts";
import { BountyRevert } from "./errors.ts";
import type { BountyEvent, Outcome } from "./events.ts";
import {
  ROUNDING_SITES,
  applyAction,
  type Account,
  type Algebra,
  type CommitState,
  type BountyAction,
  type BountyEngine,
  type BountyParams,
  type BountyView,
  type IntegerAlgebra,
  type Ledger,
  type ShadowRecord,
  type ShareLedger,
  type SimpleEnvironment,
  type WindowState,
} from "./bounty.ts";
import { VAULT_PORT_KEYS } from "./vault-port.ts";

// ---------------------------------------------------------------------------------------------------------------
// Names, errors and the shape of a step
// ---------------------------------------------------------------------------------------------------------------

export const INVARIANT_IDS = [
  "I-1", "I-2", "I-3", "I-4", "I-5", "I-6", "I-7", "I-8", "I-9", "I-10", "I-11", "I-12", "I-13",
  "I-14", "I-15", "I-16", "I-17", "I-18", "I-19", "I-20", "I-21", "I-22", "I-23", "I-24", "I-25",
] as const;
export type InvariantId = (typeof INVARIANT_IDS)[number];

export const INVARIANT_TITLES: Readonly<Record<InvariantId, string>> = {
  "I-1": "The sponsor cap",
  "I-2": "The schedule",
  "I-3": "No top-up after window 1",
  "I-4": "Escrow sufficiency",
  "I-5": "Solvency",
  "I-6": "Fill bounds",
  "I-7": "Locks",
  "I-8": "Missed reveals",
  "I-9": "The payout identity",
  "I-10": "The baseline",
  "I-11": "Only reveals move the baseline",
  "I-12": "The security bound",
  "I-13": "Bound accounting",
  "I-14": "Conservation",
  "I-15": "INVALID",
  "I-16": "No early payment, no transfer",
  "I-17": "One commit",
  "I-18": "Commit binding",
  "I-19": "Time order",
  "I-20": "Juror conflict",
  "I-21": "No sponsor discretion after window 1",
  "I-22": "Fees and destinations",
  "I-23": "Rounding",
  "I-24": "The residue",
  "I-25": "Shares only",
};

const order = (id: InvariantId): number => Number(id.slice(2));

export interface InvariantProblem {
  readonly invariant: InvariantId;
  readonly detail: string;
}

/** A step broke at least one invariant. `invariant` is the lowest-numbered one, `violations` lists them all. */
export class InvariantViolation extends Error {
  override readonly name = "InvariantViolation";
  readonly invariant: InvariantId;
  readonly step: number;
  readonly digest: string;
  readonly violations: readonly InvariantProblem[];
  constructor(violations: readonly InvariantProblem[], step: number, digest: string) {
    const first = violations[0];
    if (!first) throw new RangeError("a violation needs at least one problem");
    const more = violations.length > 1 ? ` (and ${violations
      .slice(1)
      .map((v) => v.invariant)
      .join(", ")})` : "";
    super(`${first.invariant} (${INVARIANT_TITLES[first.invariant]}) violated at step ${step}: ${first.detail}${more}; state ${digest}`);
    this.invariant = first.invariant;
    this.step = step;
    this.digest = digest;
    this.violations = violations;
  }
}

/** The integer engine's trajectory moved further from the exact engine's than the derived bound of plan section 2.3 allows. */
export class TrajectoryDriftExceeded extends Error {
  override readonly name = "TrajectoryDriftExceeded";
}

/** An action of the checked model: the bounty's own, and the environment's that the invariants read. */
export type StepAction =
  | BountyAction
  | { type: "finalize"; marketId: bigint; outcome: Outcome }
  /** A juror's `commitVote` on the market's result, which the juror-conflict rule (I-20) refuses for an address with exposure. */
  | { type: "vote"; marketId: bigint; voter: Account }
  /** No action: the checker recomputes the whole bounty. */
  | { type: "audit"; marketId: bigint };

export type StepResult<N> = { readonly ok: true; readonly events: readonly BountyEvent<N>[] } | { readonly ok: false; readonly revert: string; readonly detail?: string };

/** The security bound's reading after a step (spec 4.3, I-12): value x securityMultipleBps must not exceed the attack cost x 10,000. */
export interface SecurityReading {
  readonly value: Rational;
  readonly attackCost: Rational;
  readonly multipleBps: bigint;
}

export interface Observation<N> {
  /** The index of the step in the run. */
  readonly step: number;
  readonly action: StepAction;
  readonly result: StepResult<N>;
  /** The latest time an accepted action carried: the engine's clock after the step. */
  readonly clock: bigint;
  /** The touched market's bounty after the step, or `undefined` while it has none. */
  readonly bounty: BountyView<N> | undefined;
  /** What the engine counts as held, for every market with a bounty. */
  readonly held: ReadonlyMap<bigint, N>;
  /** Every ledger balance before and after the step. */
  readonly before: ReadonlyMap<Account, N>;
  readonly balances: ReadonlyMap<Account, N>;
  /** The touched market's `closeAt` and final result, as the environment reports them. */
  readonly closeAt: bigint | undefined;
  readonly finalOutcome: Outcome | undefined;
  /** The bound sink's total across markets (the bounty's windows are all it counts, with `maxPayout` taken as 0). */
  readonly bound?: { readonly total: N };
  readonly security?: SecurityReading;
  /** The shadow records the integer algebra produced for this step: empty on a revert and on the exact engine. */
  readonly shadow: readonly ShadowRecord[];
  /** The names of the ledger (vault) members the engine called during the step. */
  readonly vaultCalls: readonly string[];
  /** The addresses whose juror vote the step accepted. */
  readonly voters: readonly Account[];
}

// ---------------------------------------------------------------------------------------------------------------
// Rational helpers
// ---------------------------------------------------------------------------------------------------------------

type Q = Rational;
const q = (value: bigint): Q => Rational.of(value);
const ZERO: Q = Rational.ZERO;
const WQ: Q = q(WAD);
const W2Q: Q = WQ.mul(WQ);
const TWO: Q = q(2n);
const qmin = (a: Q, b: Q): Q => (a.lte(b) ? a : b);
const qmax = (a: Q, b: Q): Q => (a.gte(b) ? a : b);
const qabs = (a: Q): Q => (a.lt(ZERO) ? a.neg() : a);
const sum = (values: Iterable<Q>): Q => {
  let total = ZERO;
  for (const value of values) total = total.add(value);
  return total;
};

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`invariant checker: ${what} is missing`);
  return value;
}

/** A canonical text of a value with bigints, rationals, maps and sets, for comparing states and for the digest. */
function canon(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v instanceof Rational) return `${v.toString()}q`;
    if (v instanceof Map) return { map: [...v] };
    if (v instanceof Set) return { set: [...v] };
    return v;
  });
}

/** Structural equality of two views: bigints, rationals, maps, sets, arrays and plain objects, without building a string. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || typeof a !== "object" || a === null || b === null) return false;
  if (a instanceof Rational) return b instanceof Rational && a.numerator === b.numerator && a.denominator === b.denominator;
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [key, value] of a) if (!b.has(key) || !same(value, b.get(key))) return false;
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;
    return true;
  }
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, i) => same(value, b[i]));
  const ka = Object.keys(a as object);
  if (ka.length !== Object.keys(b as object).length) return false;
  return ka.every((key) => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** The view with its commits and stakes as a map and a set, whatever reads them (a head view reads them in place). */
function plainView<N>(v: BountyView<N> | undefined): BountyView<N> | undefined {
  if (v === undefined || (v.commits instanceof Map && v.hasStake instanceof Set)) return v;
  return { ...v, commits: new Map(v.commits), hasStake: new Set(v.hasStake) };
}

function digestOf<N>(obs: Observation<N>): string {
  return keccak256Text(canon({ step: obs.step, action: obs.action, bounty: plainView(obs.bounty), held: obs.held }));
}

/** The numerators of a report p against a baseline b (spec 4.2.5): both 0 when p = b. */
function numerators(p: Q, b: Q): { gain: Q; loss: Q } {
  const twoW = TWO.mul(WQ);
  const cmp = p.compare(b);
  if (cmp > 0) return { gain: p.sub(b).mul(twoW.sub(p).sub(b)), loss: p.sub(b).mul(p.add(b)) };
  if (cmp < 0) return { gain: b.sub(p).mul(p.add(b)), loss: b.sub(p).mul(twoW.sub(p).sub(b)) };
  return { gain: ZERO, loss: ZERO };
}

const commitKey = (window: bigint, forecaster: Account): string => `${window}:${forecaster}`;

const FORBIDDEN_VAULT_CALL = /^(deposit|mint|withdraw|redeem|max.*)$/;
const ALLOWED_VAULT_CALLS: ReadonlySet<string> = new Set(["balanceOf", "transfer", "snapshot", ...VAULT_PORT_KEYS]);

// ---------------------------------------------------------------------------------------------------------------
// The checker
// ---------------------------------------------------------------------------------------------------------------

export interface CheckerOptions {
  /** The commitment function of the engine under check (`engine.commitmentOf`), for I-18. */
  readonly commitmentOf: (marketId: bigint, window: bigint, forecaster: Account, reportWad: bigint, salt: string) => string;
}

/** The sums of one window's commits that its bound is recomputed from. */
interface WindowSums {
  /** The unrevealed commits' ceil(2 x delta / W) added up. */
  pre: Q;
  /** The revealed commits' ceil(2 x |p - b| / W) added up. */
  revealed: Q;
  /** H: the revealed commits' x |p - b| added up. */
  deviation: Q;
  /** R: the revealed requests added up. */
  revealedTotal: Q;
}

interface MarketMemory<N> {
  prev: BountyView<N>;
  inflow: Q;
  outflow: Q;
  paidSponsor: Map<Account, Q>;
  received: Map<string, Q>;
  claimEvents: bigint;
  /** What the bounty owes after settlement and the constant residue above it. */
  settled: { owed: Q; residue: Q; outcome: Outcome } | undefined;
  swept: boolean;
}

interface Step<N> {
  readonly obs: Observation<N>;
  readonly fail: (invariant: InvariantId, detail: string) => void;
  readonly hit: (invariant: InvariantId) => void;
  readonly r: (n: N) => Q;
  readonly events: readonly BountyEvent<N>[];
  readonly ok: boolean;
  readonly now: bigint | undefined;
  readonly stepTime: bigint;
}

export class InvariantChecker<N> {
  /** How many times each invariant was evaluated: an invariant that is never evaluated is not asserted. */
  readonly counts = new Map<InvariantId, number>();
  /** How many shadow records the checker has verified. */
  shadowRecords = 0;
  private readonly integer: boolean;
  private clock = 0n;
  private lastHeld = new Map<bigint, Q>();
  private readonly contribution = new Map<bigint, Q>();
  private readonly markets = new Map<bigint, MarketMemory<N>>();

  constructor(
    readonly algebra: Algebra<N>,
    readonly params: BountyParams,
    protected readonly options: CheckerOptions,
  ) {
    this.integer = algebra.kind === "integer";
  }

  /** Rounds an exact value the way the engine under check does: for the integer engine by `direction`, for the exact engine not at all. */
  protected rd(value: Q, direction: "Floor" | "Ceil"): Q {
    if (!this.integer) return value;
    return q(direction === "Floor" ? value.floor() : value.ceil());
  }

  check(obs: Observation<N>): void {
    const problems: InvariantProblem[] = [];
    this.evaluate(obs, problems);
    if (problems.length === 0) return;
    problems.sort((a, b) => order(a.invariant) - order(b.invariant));
    throw new InvariantViolation(problems, obs.step, digestOf(obs));
  }

  private evaluate(obs: Observation<N>, problems: InvariantProblem[]): void {
    const A = this.algebra;
    const action = obs.action;
    const now = "now" in action ? action.now : undefined;
    const step: Step<N> = {
      obs,
      fail: (invariant, detail) => {
        problems.push({ invariant, detail });
      },
      hit: (invariant) => {
        this.counts.set(invariant, (this.counts.get(invariant) ?? 0) + 1);
      },
      r: (n) => A.rational(n),
      events: obs.result.ok ? obs.result.events : [],
      ok: obs.result.ok,
      now,
      stepTime: now ?? this.clock,
    };
    this.clockChecks(step);
    this.shadowChecks(step);
    this.vaultChecks(step);
    this.ledgerChecks(step);
    this.bountyChecks(step);
    this.neighbourChecks(step);
    this.clock = obs.clock;
    this.lastHeld = new Map([...obs.held].map(([market, value]) => [market, step.r(value)] as const));
  }

  // ------------------------------------------------------------------------------------------ the clock (I-19)

  private clockChecks(s: Step<N>): void {
    s.hit("I-19");
    const { obs } = s;
    if (obs.clock < this.clock) s.fail("I-19", `the clock went backwards from ${this.clock} to ${obs.clock}`);
    if (s.ok && s.now !== undefined) {
      if (s.now < this.clock) s.fail("I-19", `an accepted action at ${s.now} is earlier than the clock ${this.clock}`);
      if (obs.clock !== s.now) s.fail("I-19", `the clock ${obs.clock} is not the accepted action's time ${s.now}`);
    } else if (obs.clock !== this.clock) s.fail("I-19", `a step that carries no accepted time moved the clock from ${this.clock} to ${obs.clock}`);
  }

  // ------------------------------------------------------------------------------------------ the shadow records (I-23)

  private shadowChecks(s: Step<N>): void {
    s.hit("I-23");
    const { shadow } = s.obs;
    this.shadowRecords += shadow.length;
    if (!s.ok && shadow.length > 0) s.fail("I-23", "a reverted action left shadow records");
    for (const record of shadow) {
      const declared = ROUNDING_SITES[record.site]?.direction;
      if (declared !== record.direction) s.fail("I-23", `${record.site} was rounded ${record.direction}, spec 4.0 says ${declared}`);
      const exact = Rational.of(record.numerator, record.denominator);
      if (!exact.equals(record.exact)) s.fail("I-23", `${record.site}: the recorded exact value ${record.exact.toString()} is not ${exact.toString()}`);
      const expected = record.direction === "Floor" ? exact.floor() : exact.ceil();
      if (record.result !== expected) s.fail("I-23", `${record.site}: the integer result ${record.result} is not the ${record.direction} ${expected} of ${exact.toString()}`);
      const gap = q(record.result).sub(exact);
      const inside = record.direction === "Floor" ? gap.lte(ZERO) && gap.gt(q(-1n)) : gap.gte(ZERO) && gap.lt(Rational.ONE);
      if (!inside) s.fail("I-23", `${record.site} differs from its exact value by ${gap.toString()}`);
    }
    // The integer engine rounds in every one of these, so a successful step without a single shadow check means the check was off.
    if (this.integer && s.ok) {
      const needs: Partial<Record<StepAction["type"], number>> = { openBounty: 2, commit: 2, reveal: 1, addEscrow: 1 };
      const minimum = needs[s.obs.action.type];
      if (minimum !== undefined && shadow.length < minimum) s.fail("I-23", `${s.obs.action.type} made ${shadow.length} shadow checks, at least ${minimum} expected`);
    }
  }

  // ------------------------------------------------------------------------------------------ the vault (I-25)

  private vaultChecks(s: Step<N>): void {
    s.hit("I-25");
    for (const call of s.obs.vaultCalls) {
      if (FORBIDDEN_VAULT_CALL.test(call)) s.fail("I-25", `the bounty called ${call}, which no contract of the generation may call on the vault`);
      else if (!ALLOWED_VAULT_CALLS.has(call)) s.fail("I-25", `the bounty called ${call}, which is not a share balance or a share transfer`);
    }
  }

  // ------------------------------------------------------------------------------------------ the ledger (I-5, I-14, I-22)

  private ledgerChecks(s: Step<N>): void {
    const { obs, r } = s;
    const self = this.params.selfAccount;
    const zeroN = this.algebra.int(0n);
    const get = (map: Map<Account, Q>, account: Account): Q => map.get(account) ?? ZERO;

    // The expected change of every account, from the events alone.
    const expected = new Map<Account, Q>();
    const add = (account: Account, amount: Q) => expected.set(account, get(expected, account).add(amount));
    const pay = (account: Account, amount: Q) => {
      add(account, amount);
      add(self, amount.neg());
    };
    for (const ev of s.events) {
      switch (ev.name) {
        case "BountyOpened":
          pay(ev.sponsor, r(ev.escrow).neg());
          break;
        case "EscrowAdded":
          pay(ev.sponsor, r(ev.amount).neg());
          break;
        case "ForecastCommitted":
          pay(ev.forecaster, r(ev.deposit).add(r(ev.fee)).neg());
          break;
        case "ForecastRevealed":
          pay(ev.forecaster, r(ev.refund));
          break;
        case "UnfilledReleased":
          pay(ev.forecaster, r(ev.refund));
          break;
        case "BountySettled":
          if (ev.outcome === "INVALID") pay(this.params.treasuryAccount, r(ev.fees));
          else pay(this.params.burnAccount, r(ev.burned));
          break;
        case "ForecastClaimed":
          pay(ev.forecaster, r(ev.amount));
          break;
        case "SponsorClaimed":
          pay(ev.sponsor, r(ev.amount));
          break;
        case "ResidueBurned":
          pay(this.params.burnAccount, r(ev.amount));
          break;
        default:
          break;
      }
    }
    const action = obs.action;
    const allowed = new Set<Account>();
    if (s.ok) {
      switch (action.type) {
        case "openBounty":
        case "addEscrow":
        case "commit":
          allowed.add(action.sender).add(self);
          break;
        case "reveal":
        case "releaseUnfilled":
        case "claim":
          allowed.add(action.forecaster).add(self);
          break;
        case "claimEscrow":
          allowed.add(action.sponsor).add(self);
          break;
        case "settle":
          allowed.add(self).add(this.params.treasuryAccount).add(this.params.burnAccount);
          break;
        case "sweep":
          allowed.add(self).add(this.params.burnAccount);
          break;
        default:
          break;
      }
    }

    s.hit("I-14");
    s.hit("I-22");
    s.hit("I-5");
    // Only an account that moved, or that an event says should have, costs an exact subtraction: the others are compared raw.
    const accounts = new Set<Account>([...obs.before.keys(), ...obs.balances.keys(), ...expected.keys()]);
    let net = ZERO;
    for (const account of accounts) {
      const was = obs.before.get(account) ?? zeroN;
      const now = obs.balances.get(account) ?? zeroN;
      const want = expected.get(account);
      if (want === undefined && this.algebra.cmp(was, now) === 0) continue;
      const change = r(now).sub(r(was));
      net = net.add(change);
      if (!change.equals(want ?? ZERO)) s.fail("I-14", `${account} changed by ${change.toString()}, the events say ${(want ?? ZERO).toString()}`);
      if (!change.equals(ZERO) && !allowed.has(account)) s.fail("I-22", `${account} received or paid ${change.toString()} shares and is not a party to this action`);
    }
    if (!net.equals(ZERO)) s.fail("I-14", `the ledger's total changed by ${net.toString()}`);

    // I-5: the contract holds at least what the bounties hold, and in this model exactly that.
    const held = sum([...obs.held.values()].map((value) => r(value)));
    const balance = r(obs.balances.get(self) ?? zeroN);
    for (const [market, value] of obs.held) if (r(value).lt(ZERO)) s.fail("I-5", `bounty ${market} holds a negative amount`);
    if (balance.lt(held)) s.fail("I-5", `the contract holds ${balance.toString()}, the bounties hold ${held.toString()}`);
    if (!balance.equals(held)) s.fail("I-14", `the contract holds ${balance.toString()}, the bounties account for ${held.toString()}`);
    // I-22: a bounty never pays from another bounty's shares.
    const touched = action.marketId;
    for (const [market, value] of obs.held) {
      const was = this.lastHeld.get(market);
      if (market !== touched && was !== undefined && !r(value).equals(was)) s.fail("I-22", `bounty ${market} moved shares during an action on bounty ${touched}`);
    }
  }

  // ------------------------------------------------------------------------------------------ the neighbours (I-12, I-13 sink, I-20 votes)

  private neighbourChecks(s: Step<N>): void {
    const { obs, r } = s;
    if (obs.security) {
      s.hit("I-12");
      const { value, attackCost, multipleBps } = obs.security;
      if (value.mul(q(multipleBps)).gt(attackCost.mul(q(10_000n)))) s.fail("I-12", `value ${value.toString()} x ${multipleBps} exceeds attack cost ${attackCost.toString()} x 10,000`);
    }
    if (obs.bound) {
      s.hit("I-13");
      const total = sum(this.contribution.values());
      if (!r(obs.bound.total).equals(total)) s.fail("I-13", `the bound sink counts ${r(obs.bound.total).toString()}, the windows count ${total.toString()}`);
    }
    // I-20, the voters: an accepted vote by an address with exposure breaks the rule; a refused vote must be justified by exposure.
    s.hit("I-20");
    const v = obs.bounty;
    const exposed = (account: Account): boolean => v !== undefined && (v.hasStake.has(account) || v.sponsors.includes(account) || [...v.commits.values()].some((c) => c.forecaster === account));
    for (const voter of obs.voters) if (exposed(voter)) s.fail("I-20", `${voter} voted on a market it is exposed to`);
    if (obs.action.type === "vote") {
      const voter = obs.action.voter;
      if (!obs.result.ok && v !== undefined && !exposed(voter)) s.fail("I-20", `${voter} has no exposure to this market and was refused`);
      if (obs.result.ok && !obs.voters.includes(voter)) s.fail("I-20", `the accepted vote of ${voter} was not reported`);
    }
  }

  // ------------------------------------------------------------------------------------------ the bounty

  private bountyChecks(s: Step<N>): void {
    const { obs, r } = s;
    const action = obs.action;
    const marketId = action.marketId;
    const mem = this.markets.get(marketId);
    const v = obs.bounty;

    if (!s.ok || action.type === "finalize" || action.type === "vote") {
      // A reverted action, and an environment action, change nothing in the bounty.
      s.hit("I-14");
      if (mem && (!v || !this.unchanged(v, mem.prev))) s.fail("I-14", "a step that moves nothing changed the bounty");
      if (!mem && v) s.fail("I-14", "a step that moves nothing created a bounty");
      if (!s.ok && action.type === "reveal" && obs.result.ok === false && obs.result.revert === "BadPreimage" && mem) {
        s.hit("I-18");
        const stored = mem.prev.commits.get(commitKey(action.window, action.forecaster));
        if (stored && this.options.commitmentOf(marketId, action.window, action.forecaster, action.reportWad, action.salt).toLowerCase() === stored.commitment)
          s.fail("I-18", "a reveal with the right preimage was refused as a bad preimage");
      }
      return;
    }
    if (!v) {
      s.fail("I-14", `${action.type} succeeded and left no bounty`);
      return;
    }
    const prev = mem?.prev;
    if (action.type === "openBounty") {
      if (prev) s.fail("I-14", "a bounty was opened twice");
    } else if (!mem || !prev) {
      s.fail("I-14", `${action.type} succeeded on a market that was never opened`);
      return;
    }
    const m: MarketMemory<N> =
      mem ??
      {
        prev: v,
        inflow: ZERO,
        outflow: ZERO,
        paidSponsor: new Map(),
        received: new Map(),
        claimEvents: 0n,
        settled: undefined,
        swept: false,
      };
    if (!mem) this.markets.set(marketId, m);

    this.staticChecks(s, v, prev);
    const closed: bigint[] = [];
    const touched = this.eventChecks(s, m, v, prev, closed);
    this.tallyChecks(s, m, v);
    const final = action.type === "settle" || action.type === "sweep" || action.type === "audit";
    if (final || closed.length > 0) this.fullChecks(s, m, v, final);
    this.contribution.set(marketId, sum(v.windows.map((w) => s.r(w.countedBound))));
    if (action.type === "audit") s.hit("I-14");
    this.remember(m, v, touched);
    void r;
  }

  // ------------------------------------------------------------------------------------------ what reads every commit
  //
  // These five steps are the only ones whose cost grows with the number of commits. The reference does them as the checks are
  // written; `IncrementalInvariantChecker` overrides them with ones that read only the commits a step touched.

  /** Keeps the state the next step is compared with. */
  protected remember(m: MarketMemory<N>, v: BountyView<N>, touched: readonly string[]): void {
    void touched;
    m.prev = v;
  }

  /** Whether the bounty is exactly as the previous step left it (a step that moves nothing must leave it so). */
  protected unchanged(v: BountyView<N>, prev: BountyView<N>): boolean {
    return same(v, prev);
  }

  /** A commit of the previous step is gone: the reference compares every key, so a commit cannot be replaced by another. */
  protected commitDisappeared(prev: BountyView<N>, v: BountyView<N>, touched: readonly string[]): boolean {
    void touched;
    return prev.commits.size > v.commits.size || [...prev.commits.keys()].some((k) => !v.commits.has(k));
  }

  /** The step is about to read the commit stored under `key`, which an event of the step names. */
  protected touched(s: Step<N>, v: BountyView<N>, key: string): void {
    void s;
    void v;
    void key;
  }

  /**
   * The sums of window t's commits that its bound is recomputed from (spec 4.3): the reference reads every commit of the bounty. `b` is
   * the window's baseline.
   */
  protected windowSums(s: Step<N>, v: BountyView<N>, t: bigint, b: Q): WindowSums {
    const { r } = s;
    let pre = ZERO;
    let revealed = ZERO;
    let deviation = ZERO;
    let revealedTotal = ZERO;
    for (const c of v.commits.values()) {
      if (c.window !== t) continue;
      const x = r(c.request);
      if (c.revealed) {
        const distance = qabs(r(need(c.report, "report")).sub(b));
        revealed = revealed.add(this.rd(TWO.mul(x).mul(distance).div(WQ), "Ceil"));
        deviation = deviation.add(x.mul(distance));
        revealedTotal = revealedTotal.add(x);
      } else pre = pre.add(this.rd(TWO.mul(x).mul(q(c.bandWad)).div(WQ), "Ceil"));
    }
    return { pre, revealed, deviation, revealedTotal };
  }

  // ------------------------------------------------------------------------------------------ what every state must satisfy

  private staticChecks(s: Step<N>, v: BountyView<N>, prev: BountyView<N> | undefined): void {
    const { r } = s;
    const T = Number(v.windowCount);
    // I-2: the schedule.
    s.hit("I-2");
    if (v.allowances.length !== T || v.commitStarts.length !== T || v.windows.length !== T) s.fail("I-2", "the schedule's lengths disagree");
    for (let t = 0; t + 1 < v.allowances.length; t++)
      if (!r(need(v.allowances[t + 1], "B")).lt(r(need(v.allowances[t], "B")))) s.fail("I-2", `B_${t + 2} is not below B_${t + 1}`);
    const last = v.allowances[v.allowances.length - 1];
    if (last === undefined || !r(last).gt(ZERO)) s.fail("I-2", "B_T is not positive");
    const first = v.allowances[0];
    if (first !== undefined && r(first).gt(q(this.params.maxAllowance))) s.fail("I-2", "B_1 is above maxAllowance");
    // I-19: time order.
    s.hit("I-19");
    for (let t = 0; t < v.windows.length; t++) {
      const w = need(v.windows[t], "window");
      if (!(w.commitStart < w.commitEnd && w.commitEnd < w.revealEnd)) s.fail("I-19", `window ${t + 1}: commitStart < commitEnd < revealEnd does not hold`);
      const next = v.windows[t + 1];
      if (next && w.revealEnd > next.commitStart) s.fail("I-19", `window ${t + 1} ends after window ${t + 2} starts`);
      if (w.commitStart !== v.commitStarts[t]) s.fail("I-19", `window ${t + 1} does not start at its scheduled time`);
    }
    const lastWindow = v.windows[v.windows.length - 1];
    if (s.obs.closeAt !== undefined && lastWindow && lastWindow.revealEnd > s.obs.closeAt) s.fail("I-19", "the last window ends after closeAt");
    let closedPrefix = 0;
    for (const w of v.windows) if (w.closed) closedPrefix++;
    if (BigInt(closedPrefix) !== v.closedCount || v.windows.slice(0, closedPrefix).some((w) => !w.closed)) s.fail("I-19", "the closed windows are not a prefix of the schedule");
    // I-4: escrow sufficiency, X >= ceil(B1 max(b0^2, (W-b0)^2) / W^2) + ceil(2 T B1 / W).
    s.hit("I-4");
    if (first !== undefined) {
      const b0 = q(v.b0Wad);
      const worst = qmax(b0.mul(b0), WQ.sub(b0).mul(WQ.sub(b0)));
      const B1 = r(first);
      const required = this.rd(B1.mul(worst).div(W2Q), "Ceil").add(this.rd(TWO.mul(q(v.windowCount)).mul(B1).div(WQ), "Ceil"));
      if (r(v.escrow).lt(required)) s.fail("I-4", `X ${r(v.escrow).toString()} is below the requirement ${required.toString()}`);
    }
    // I-1: the escrows of the sponsors add up to X.
    s.hit("I-1");
    const shares = sum([...v.escrowOf.values()].map((x) => r(x)));
    if (!shares.equals(r(v.escrow))) s.fail("I-1", `the sponsors' shares add up to ${shares.toString()}, X is ${r(v.escrow).toString()}`);
    // I-22: the entry fee is in its bounds.
    s.hit("I-22");
    if (v.entryFeeWad < this.params.minEntryFeeWad || v.entryFeeWad > this.params.maxEntryFeeWad) s.fail("I-22", `phi ${v.entryFeeWad} is outside its bounds`);
    // I-20: every sponsor has exposure.
    s.hit("I-20");
    for (const sponsor of v.sponsors) if (!v.hasStake.has(sponsor)) s.fail("I-20", `sponsor ${sponsor} is not marked as exposed`);
    // I-3 and I-21: nothing a sponsor controls changes from the first commit start on.
    if (prev && s.stepTime >= need(v.commitStarts[0], "commitStarts[0]")) {
      s.hit("I-3");
      s.hit("I-21");
      if (!r(prev.escrow).equals(r(v.escrow))) s.fail("I-3", "X changed after the first commit start");
      if (prev.b0Wad !== v.b0Wad) s.fail("I-3", "b0 changed after the first commit start");
      if (prev.entryFeeWad !== v.entryFeeWad) s.fail("I-3", "phi changed after the first commit start");
      if (prev.allowances.length !== v.allowances.length || prev.allowances.some((a, i) => !r(a).equals(r(need(v.allowances[i], "B"))))) s.fail("I-3", "an allowance changed after the first commit start");
      if (prev.commitStarts.some((c, i) => c !== v.commitStarts[i])) s.fail("I-3", "a window time changed after the first commit start");
      if (prev.windows.some((w, i) => w.commitEnd !== need(v.windows[i], "window").commitEnd || w.revealEnd !== need(v.windows[i], "window").revealEnd)) s.fail("I-3", "a window time changed after the first commit start");
      if (prev.sponsors.join() !== v.sponsors.join()) s.fail("I-21", "the sponsors changed after the first commit start");
      for (const [sponsor, share] of prev.escrowOf) if (!r(share).equals(r(v.escrowOf.get(sponsor) ?? this.algebra.int(0n)))) s.fail("I-21", `the share of ${sponsor} changed after the first commit start`);
      if (v.escrowOf.size !== prev.escrowOf.size) s.fail("I-21", "a sponsor appeared after the first commit start");
      if (s.ok && (s.obs.action.type === "addEscrow" || s.obs.action.type === "openBounty")) s.fail("I-21", `${s.obs.action.type} succeeded after the first commit start`);
    }
  }

  // ------------------------------------------------------------------------------------------ the events of a step

  protected baselineOf(s: Step<N>, v: BountyView<N>, t: bigint): Q {
    return s.r(need(v.baselines[Number(t) - 1], `b_${t}`));
  }
  private windowOf(v: BountyView<N>, t: bigint): Readonly<WindowState<N>> {
    return need(v.windows[Number(t) - 1], `window ${t}`);
  }

  /** The deposit of a commit: max(ceil(x max(Lu, Ld) / W^2), minCommitDeposit) (spec 4.2.4 step 2). */
  private depositOf(x: Q, b: Q, delta: Q): { deposit: Q; lossMax: Q } {
    const pu = qmin(WQ, b.add(delta));
    const pd = b.sub(qmin(b, delta));
    const lossUp = pu.sub(b).mul(pu.add(b));
    const lossDown = b.sub(pd).mul(TWO.mul(WQ).sub(pd).sub(b));
    const lossMax = qmax(lossUp, lossDown);
    return { deposit: qmax(this.rd(x.mul(lossMax).div(W2Q), "Ceil"), q(this.params.minCommitDeposit)), lossMax };
  }

  /** The window's bound as it must read: min(cap, U) before the close, closedBound after it (spec 4.3, I-13). */
  private checkWindowBound(s: Step<N>, v: BountyView<N>, t: bigint): void {
    const { r } = s;
    const w = this.windowOf(v, t);
    s.hit("I-13");
    if (v.baselines[Number(t) - 1] === undefined) {
      if (!r(w.countedBound).equals(ZERO)) s.fail("I-13", `window ${t} counts a bound before its baseline exists`);
      return;
    }
    const b = this.baselineOf(s, v, t);
    const B = r(need(v.allowances[Number(t) - 1], "B"));
    const cap = this.rd(TWO.mul(B).mul(qmax(b, WQ.sub(b))).div(WQ), "Ceil");
    const { pre, revealed, deviation, revealedTotal } = this.windowSums(s, v, t, b);
    if (!r(w.preRevealBound).equals(pre)) s.fail("I-13", `window ${t}: the unrevealed commits bound ${pre.toString()}, the window says ${r(w.preRevealBound).toString()}`);
    if (!r(w.revealedBound).equals(revealed)) s.fail("I-13", `window ${t}: the revealed commits bound ${revealed.toString()}, the window says ${r(w.revealedBound).toString()}`);
    if (!w.closed) {
      const counted = qmin(cap, pre.add(revealed));
      if (!r(w.countedBound).equals(counted)) s.fail("I-13", `window ${t} counts ${r(w.countedBound).toString()}, min(cap, U) is ${counted.toString()}`);
    } else {
      const R = revealedTotal;
      const E = qmin(R, B);
      const closedBound = R.equals(ZERO) ? ZERO : this.rd(TWO.mul(deviation).mul(E).div(R.mul(WQ)), "Ceil");
      if (!r(w.closedBound).equals(closedBound)) s.fail("I-13", `window ${t}: closedBound is ${r(w.closedBound).toString()}, mulDiv(2H, E, R W, Ceil) is ${closedBound.toString()}`);
      if (!r(w.countedBound).equals(closedBound)) s.fail("I-13", `window ${t} counts ${r(w.countedBound).toString()} after closing, closedBound is ${closedBound.toString()}`);
      if (closedBound.gt(cap)) s.fail("I-13", `window ${t}: closedBound ${closedBound.toString()} is above cap_t ${cap.toString()}`);
    }
  }

  private eventChecks(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>, prev: BountyView<N> | undefined, closed: bigint[]): string[] {
    const { r, obs } = s;
    const action = obs.action;
    const A = this.algebra;
    const zeroN = A.int(0n);
    const expectedClosed = prev ? prev.closedCount : 0n;
    let expectedFees = prev ? r(prev.fees) : ZERO;
    let expectedForfeits = prev ? r(prev.forfeits) : ZERO;
    let gainsYes = prev ? r(prev.gainsYes) : ZERO;
    let lossesYes = prev ? r(prev.lossesYes) : ZERO;
    let gainsNo = prev ? r(prev.gainsNo) : ZERO;
    let lossesNo = prev ? r(prev.lossesNo) : ZERO;
    let expectedEscrow = prev ? r(prev.escrow) : ZERO;
    const touchedCommits: string[] = [];
    let closes = 0n;

    for (const ev of s.events) {
      switch (ev.name) {
        case "BountyOpened": {
          m.inflow = m.inflow.add(r(ev.escrow));
          expectedEscrow = r(ev.escrow);
          s.hit("I-1");
          if (!r(v.escrow).equals(r(ev.escrow)) || !r(v.escrowOf.get(ev.sponsor) ?? zeroN).equals(r(ev.escrow)) || v.sponsors.length !== 1) s.fail("I-1", "the opening escrow is not the first sponsor's share");
          if (s.stepTime >= need(v.commitStarts[0], "commitStarts[0]")) s.fail("I-21", "a bounty was opened after its first commit start");
          if (v.closedCount !== 0n || v.baselines.length !== 1 || r(need(v.baselines[0], "b0")).compare(q(v.b0Wad)) !== 0) s.fail("I-10", "a new bounty does not start at b0 with no closed window");
          if (!v.hasStake.has(ev.sponsor)) s.fail("I-20", "the opening sponsor is not marked as exposed");
          break;
        }
        case "EscrowAdded": {
          m.inflow = m.inflow.add(r(ev.amount));
          expectedEscrow = expectedEscrow.add(r(ev.amount));
          s.hit("I-1");
          s.hit("I-21");
          if (!prev) break;
          const wasMine = r(prev.escrowOf.get(ev.sponsor) ?? zeroN);
          if (!r(v.escrowOf.get(ev.sponsor) ?? zeroN).equals(wasMine.add(r(ev.amount)))) s.fail("I-1", `the share of ${ev.sponsor} did not rise by the amount it added`);
          for (const [sponsor, share] of prev.escrowOf) if (sponsor !== ev.sponsor && !r(v.escrowOf.get(sponsor) ?? zeroN).equals(r(share))) s.fail("I-21", `the share of ${sponsor} changed when another sponsor added escrow`);
          if (!v.hasStake.has(ev.sponsor)) s.fail("I-20", "a co-sponsor is not marked as exposed");
          // The allowances are scaled by floor(B (X + a) / X) (spec 4.2.3), and nothing else of the schedule moves.
          const X = r(prev.escrow);
          prev.allowances.forEach((allowance, i) => {
            const want = this.rd(r(allowance).mul(X.add(r(ev.amount))).div(X), "Floor");
            if (!r(need(v.allowances[i], "B")).equals(want)) s.fail("I-23", `B_${i + 1} became ${r(need(v.allowances[i], "B")).toString()}, floor(B (X + a) / X) is ${want.toString()}`);
          });
          break;
        }
        case "ForecastCommitted": {
          const key = commitKey(ev.window, ev.forecaster);
          touchedCommits.push(key);
          this.touched(s, v, key);
          m.inflow = m.inflow.add(r(ev.deposit)).add(r(ev.fee));
          expectedFees = expectedFees.add(r(ev.fee));
          const c = v.commits.get(key);
          s.hit("I-17");
          if (!c) {
            s.fail("I-17", `the commit ${key} is not in the state`);
            break;
          }
          if (prev?.commits.has(key)) s.fail("I-17", `a second commit for ${key}`);
          if (prev && v.commits.size !== prev.commits.size + 1) s.fail("I-17", `a commit changed the number of commits from ${prev.commits.size} to ${v.commits.size}`);
          if (prev && this.windowOf(v, ev.window).commits !== this.windowOf(prev, ev.window).commits + 1n) s.fail("I-17", `window ${ev.window} did not count the commit`);
          const t = ev.window;
          const w = this.windowOf(v, t);
          s.hit("I-19");
          if (action.type === "commit" && !(action.now >= w.commitStart && action.now < w.commitEnd)) s.fail("I-19", `a commit at ${action.now} outside the commit phase [${w.commitStart}, ${w.commitEnd})`);
          if (w.closed) s.fail("I-19", "a commit in a closed window");
          s.hit("I-6");
          const x = r(c.request);
          const B = r(need(v.allowances[Number(t) - 1], "B"));
          if (!(x.gt(ZERO) && x.lte(B))) s.fail("I-6", `the request ${x.toString()} is not in (0, B_t = ${B.toString()}]`);
          s.hit("I-23");
          const b = this.baselineOf(s, v, t);
          const { deposit } = this.depositOf(x, b, q(c.bandWad));
          if (!r(c.deposit).equals(deposit)) s.fail("I-23", `deposit ${r(c.deposit).toString()}, recomputed ${deposit.toString()}`);
          const fee = this.rd(q(v.entryFeeWad).mul(x).div(WQ), "Ceil");
          if (!r(c.fee).equals(fee)) s.fail("I-23", `fee ${r(c.fee).toString()}, recomputed ${fee.toString()}`);
          if (!r(ev.deposit).equals(r(c.deposit)) || !r(ev.fee).equals(r(c.fee)) || !r(ev.request).equals(x)) s.fail("I-14", "the commit event and the stored commit disagree");
          s.hit("I-18");
          if (!/^0x[0-9a-f]{64}$/.test(c.commitment) || /^0x0{64}$/.test(c.commitment) || c.commitment !== ev.commitment) s.fail("I-18", "the stored commitment is not the 32 non-zero bytes of the event, in lower case");
          s.hit("I-20");
          if (!v.hasStake.has(ev.forecaster)) s.fail("I-20", `${ev.forecaster} committed and is not marked as exposed`);
          if (!r(this.windowOf(v, t).requested).equals(r(this.windowOf(prev ?? v, t).requested).add(x))) s.fail("I-6", `window ${t} did not add the request to its requested total`);
          if (c.revealed || c.released || c.claimed) s.fail("I-16", "a new commit starts revealed, released or claimed");
          this.checkWindowBound(s, v, t);
          break;
        }
        case "ForecastRevealed": {
          const key = commitKey(ev.window, ev.forecaster);
          touchedCommits.push(key);
          this.touched(s, v, key);
          m.outflow = m.outflow.add(r(ev.refund));
          m.received.set(key, (m.received.get(key) ?? ZERO).add(r(ev.refund)));
          const c = v.commits.get(key);
          const was = prev?.commits.get(key);
          if (!c || !was) {
            s.fail("I-18", `a reveal for ${key} that has no commit`);
            break;
          }
          s.hit("I-18");
          if (was.revealed) s.fail("I-18", `${key} was revealed twice`);
          if (!c.revealed) s.fail("I-18", `${key} is not marked revealed`);
          if (action.type === "reveal") {
            const hash = this.options.commitmentOf(action.marketId, action.window, action.forecaster, action.reportWad, action.salt).toLowerCase();
            if (hash !== was.commitment) s.fail("I-18", "the reveal succeeded with a preimage that does not hash to the stored commitment");
            if (action.reportWad !== ev.reportWad) s.fail("I-18", "the reveal event carries a different report than the action");
            s.hit("I-19");
            const w = this.windowOf(v, ev.window);
            if (!(action.now >= w.commitEnd && action.now < w.revealEnd)) s.fail("I-19", `a reveal at ${action.now} outside the reveal phase [${w.commitEnd}, ${w.revealEnd})`);
          }
          const t = ev.window;
          const b = this.baselineOf(s, v, t);
          const x = r(c.request);
          const delta = q(c.bandWad);
          const p = r(need(c.report, "report"));
          s.hit("I-10");
          const pu = qmin(WQ, b.add(delta));
          const pd = b.sub(qmin(b, delta));
          const clamped = qmin(qmax(q(ev.reportWad), pd), pu);
          if (!p.equals(clamped)) s.fail("I-10", `the effective report ${p.toString()} is not the clamp ${clamped.toString()} of ${ev.reportWad} into [${pd.toString()}, ${pu.toString()}]`);
          if (!r(ev.effectiveReportWad).equals(p)) s.fail("I-10", "the reveal event and the stored report disagree");
          const { loss } = numerators(p, b);
          s.hit("I-7");
          const lockFull = this.rd(x.mul(loss).div(W2Q), "Ceil");
          if (!r(need(c.lockFull, "lockFull")).equals(lockFull)) s.fail("I-23", `lockFull ${r(need(c.lockFull, "lockFull")).toString()}, recomputed ${lockFull.toString()}`);
          if (r(need(c.lockFull, "lockFull")).gt(r(c.deposit))) s.fail("I-7", "lockFull is above the deposit");
          if (!r(ev.lockFull).equals(r(need(c.lockFull, "lockFull"))) || !r(ev.refund).equals(r(c.deposit).sub(r(need(c.lockFull, "lockFull"))))) s.fail("I-7", "the refund is not the deposit less the lock");
          // The window's sums gain this commit (rule 5 and the inputs of I-10).
          const was2 = this.windowOf(prev ?? v, t);
          const now2 = this.windowOf(v, t);
          const cmp = p.compare(b);
          const nums = numerators(p, b);
          const expect = (name: string, a: N, b2: Q) => {
            if (!r(a).equals(b2)) s.fail("I-10", `window ${t}: ${name} is ${r(a).toString()}, expected ${b2.toString()}`);
          };
          expect("R", now2.revealed, r(was2.revealed).add(x));
          expect("P", now2.weightedReports, r(was2.weightedReports).add(x.mul(p)));
          expect("H", now2.deviation, r(was2.deviation).add(x.mul(qabs(p.sub(b)))));
          expect("yesGain", now2.yesGain, r(was2.yesGain).add(cmp > 0 ? x.mul(nums.gain) : ZERO));
          expect("noLoss", now2.noLoss, r(was2.noLoss).add(cmp > 0 ? x.mul(nums.loss) : ZERO));
          expect("noGain", now2.noGain, r(was2.noGain).add(cmp < 0 ? x.mul(nums.gain) : ZERO));
          expect("yesLoss", now2.yesLoss, r(was2.yesLoss).add(cmp < 0 ? x.mul(nums.loss) : ZERO));
          if (now2.reveals !== was2.reveals + 1n || now2.up !== was2.up + (cmp > 0 ? 1n : 0n) || now2.down !== was2.down + (cmp < 0 ? 1n : 0n)) s.fail("I-10", `window ${t}: the reveal counts did not move by one`);
          this.checkWindowBound(s, v, t);
          break;
        }
        case "WindowClosed": {
          closes++;
          closed.push(ev.window);
          this.checkClosedWindow(s, v, prev, ev, expectedClosed + closes);
          const w = this.windowOf(v, ev.window);
          const R = r(w.revealed);
          const B = r(need(v.allowances[Number(ev.window) - 1], "B"));
          if (!R.equals(ZERO)) {
            const E = qmin(R, B);
            const scale = R.mul(W2Q);
            gainsYes = gainsYes.add(this.rd(r(w.yesGain).mul(E).div(scale), "Floor"));
            lossesYes = lossesYes.add(this.rd(r(w.yesLoss).mul(E).div(scale), "Ceil"));
            gainsNo = gainsNo.add(this.rd(r(w.noGain).mul(E).div(scale), "Floor"));
            lossesNo = lossesNo.add(this.rd(r(w.noLoss).mul(E).div(scale), "Ceil"));
          }
          break;
        }
        case "UnfilledReleased": {
          const key = commitKey(ev.window, ev.forecaster);
          touchedCommits.push(key);
          this.touched(s, v, key);
          m.outflow = m.outflow.add(r(ev.refund));
          m.received.set(key, (m.received.get(key) ?? ZERO).add(r(ev.refund)));
          if (m.settled) m.settled.owed = m.settled.owed.sub(r(ev.refund));
          this.checkRelease(s, v, prev, ev, key);
          if (!ev.revealed) expectedForfeits = expectedForfeits.add(r(ev.kept));
          break;
        }
        case "BountySettled":
          m.outflow = m.outflow.add(ev.outcome === "INVALID" ? r(ev.fees) : r(ev.burned));
          this.checkSettled(s, m, v, prev, ev);
          break;
        case "SolvencyGuardTriggered":
          break;
        case "ForecastClaimed": {
          const key = commitKey(ev.window, ev.forecaster);
          touchedCommits.push(key);
          this.touched(s, v, key);
          m.outflow = m.outflow.add(r(ev.amount));
          m.received.set(key, (m.received.get(key) ?? ZERO).add(r(ev.amount)));
          m.claimEvents += 1n;
          if (m.settled) m.settled.owed = m.settled.owed.sub(r(ev.amount));
          this.checkClaim(s, m, v, prev, ev, key);
          break;
        }
        case "SponsorClaimed": {
          m.outflow = m.outflow.add(r(ev.amount));
          m.claimEvents += 1n;
          if (m.settled) m.settled.owed = m.settled.owed.sub(r(ev.amount));
          this.checkSponsorClaim(s, m, v, prev, ev);
          break;
        }
        case "ResidueBurned":
          m.outflow = m.outflow.add(r(ev.amount));
          this.checkSweep(s, m, v, prev, ev);
          break;
      }
    }
    // Whatever happened, the events must be the ones this action can produce (I-16): before settlement only deposits move back.
    s.hit("I-16");
    const settledBefore = prev?.settlement !== undefined;
    for (const ev of s.events) {
      if ((ev.name === "ForecastClaimed" || ev.name === "SponsorClaimed" || ev.name === "ResidueBurned") && !settledBefore) s.fail("I-16", `${ev.name} before the bounty was settled`);
      if (ev.name === "BountySettled" && action.type !== "settle") s.fail("I-16", "a settlement outside the settle action");
      if (ev.name === "WindowClosed" && !(action.type === "closeWindow" || action.type === "commit" || action.type === "releaseUnfilled" || action.type === "settle")) s.fail("I-11", `${action.type} closed a window`);
    }
    if (prev) {
      // No function changes who owns a commit or an escrow: a stored commit keeps its identity and terms.
      for (const key of touchedCommits) {
        const was = prev.commits.get(key);
        const now = v.commits.get(key);
        if (was && now && (was.forecaster !== now.forecaster || was.window !== now.window || was.commitment !== now.commitment || was.bandWad !== now.bandWad || !r(was.request).equals(r(now.request)) || !r(was.deposit).equals(r(now.deposit)) || !r(was.fee).equals(r(now.fee))))
          s.fail("I-16", `the commit ${key} changed owner or terms`);
      }
      if (this.commitDisappeared(prev, v, touchedCommits)) s.fail("I-16", "a commit disappeared");
    }
    // The totals follow the events.
    s.hit("I-14");
    if (!r(v.fees).equals(expectedFees)) s.fail("I-5", `the fees F are ${r(v.fees).toString()}, the commits add up to ${expectedFees.toString()}`);
    if (!r(v.forfeits).equals(expectedForfeits)) s.fail("I-5", `the forfeits M are ${r(v.forfeits).toString()}, the released commits add up to ${expectedForfeits.toString()}`);
    if (!r(v.escrow).equals(expectedEscrow)) s.fail("I-1", `X is ${r(v.escrow).toString()}, the deposits add up to ${expectedEscrow.toString()}`);
    s.hit("I-5");
    if (!r(v.gainsYes).equals(gainsYes) || !r(v.lossesYes).equals(lossesYes) || !r(v.gainsNo).equals(gainsNo) || !r(v.lossesNo).equals(lossesNo))
      s.fail("I-5", "the gains and losses owed differ from the sums of the closed windows' scaled gains and losses");
    if (v.closedCount !== expectedClosed + closes) s.fail("I-11", `the number of closed windows is ${v.closedCount}, ${expectedClosed} + ${closes} expected`);
    s.hit("I-11");
    if (prev) {
      for (let i = 0; i < prev.baselines.length; i++)
        if (!r(need(prev.baselines[i], "b")).equals(r(need(v.baselines[i], "b")))) s.fail("I-11", `b_${i + 1} changed after it was set`);
      if (v.baselines.length !== prev.baselines.length + Number(closes)) s.fail("I-11", `the baselines grew by ${v.baselines.length - prev.baselines.length}, ${closes} windows closed`);
    }
    if (closes === 0n && s.ok && prev && v.baselines.length !== prev.baselines.length) s.fail("I-11", "a baseline was added outside a window close");
    return touchedCommits;
  }

  /** The close of window t (spec 4.2.6): the fill, the baseline, the bound and the event all follow from the commits. */
  private checkClosedWindow(s: Step<N>, v: BountyView<N>, prev: BountyView<N> | undefined, ev: Extract<BountyEvent<N>, { name: "WindowClosed" }>, position: bigint): void {
    const { r } = s;
    const t = ev.window;
    const w = this.windowOf(v, t);
    s.hit("I-19");
    if (ev.window !== position) s.fail("I-19", `window ${t} closed out of order: ${position} was due`);
    if (s.now !== undefined && s.now < w.revealEnd) s.fail("I-19", `window ${t} closed at ${s.now}, before its reveal phase ended at ${w.revealEnd}`);
    if (!w.closed) s.fail("I-19", `window ${t} closed and is not marked closed`);
    const b = this.baselineOf(s, v, t);
    const B = r(need(v.allowances[Number(t) - 1], "B"));
    let R = ZERO;
    let P = ZERO;
    let H = ZERO;
    let requested = ZERO;
    let commits = 0n;
    let reveals = 0n;
    for (const c of v.commits.values()) {
      if (c.window !== t) continue;
      commits++;
      requested = requested.add(r(c.request));
      if (!c.revealed) continue;
      reveals++;
      const x = r(c.request);
      const p = r(need(c.report, "report"));
      R = R.add(x);
      P = P.add(x.mul(p));
      H = H.add(x.mul(qabs(p.sub(b))));
    }
    s.hit("I-10");
    if (!r(w.revealed).equals(R) || !r(w.weightedReports).equals(P) || !r(w.deviation).equals(H)) s.fail("I-10", `window ${t}: R, P, H are ${r(w.revealed).toString()}, ${r(w.weightedReports).toString()}, ${r(w.deviation).toString()}; the commits give ${R.toString()}, ${P.toString()}, ${H.toString()}`);
    if (w.commits !== commits || w.reveals !== reveals || !r(w.requested).equals(requested)) s.fail("I-17", `window ${t}: the commit and reveal counts disagree with the commits`);
    s.hit("I-6");
    const E = qmin(R, B);
    if (!r(w.filled).equals(E) || r(w.filled).gt(B)) s.fail("I-6", `window ${t}: E is ${r(w.filled).toString()}, min(R, B_t) is ${E.toString()}`);
    if (!r(ev.filled).equals(E) || !r(ev.revealed).equals(R) || !r(ev.requested).equals(requested) || ev.missed !== commits - reveals || w.missed !== commits - reveals) s.fail("I-8", `window ${t}: the close event disagrees with the commits`);
    // The baseline of rule 5 and I-10.
    const next = need(v.baselines[Number(t)], `b_${t + 1n}`);
    const nextQ = r(next);
    if (!r(ev.baselineBeforeWad).equals(b) || !r(ev.baselineAfterWad).equals(nextQ)) s.fail("I-10", `window ${t}: the close event reports another baseline than the state`);
    let want: Q;
    if (R.equals(ZERO)) want = b;
    else if (R.lte(B)) want = this.rd(B.sub(R).mul(b).add(P).div(B), "Floor");
    else want = this.rd(P.div(R), "Floor");
    if (!nextQ.equals(want)) s.fail("I-10", `b_${t + 1n} is ${nextQ.toString()}, the weighted mean gives ${want.toString()}`);
    if (nextQ.lt(ZERO) || nextQ.gt(WQ)) s.fail("I-10", `b_${t + 1n} = ${nextQ.toString()} is outside [0, W]`);
    if (R.equals(ZERO)) {
      if (!nextQ.equals(b)) s.fail("I-10", "a window with no reveal moved the baseline");
    } else {
      const m = P.div(R);
      if (!(qmin(b, m).sub(Rational.ONE).lt(nextQ) && nextQ.lte(qmax(b, m)))) s.fail("I-10", `b_${t + 1n} = ${nextQ.toString()} is outside (min(b, m) - 1, max(b, m)] for m = ${m.toString()}`);
      if (!r(ev.meanWad).equals(this.rd(m, "Floor"))) s.fail("I-10", `window ${t}: the mean ${r(ev.meanWad).toString()} is not P / R rounded down`);
    }
    this.checkWindowBound(s, v, t);
    void prev;
  }

  /** The release of a commit after its window closed (spec 4.2.7): the lock it keeps, or the forfeit. */
  private checkRelease(s: Step<N>, v: BountyView<N>, prev: BountyView<N> | undefined, ev: Extract<BountyEvent<N>, { name: "UnfilledReleased" }>, key: string): void {
    const { r } = s;
    const c = v.commits.get(key);
    const was = prev?.commits.get(key);
    s.hit("I-7");
    if (!c || !was) {
      s.fail("I-7", `a release for ${key} that has no commit`);
      return;
    }
    if (was.released) s.fail("I-7", `${key} was released twice`);
    const t = ev.window;
    const w = this.windowOf(v, t);
    s.hit("I-19");
    if (!w.closed) s.fail("I-19", `${key} was released before its window closed`);
    if (!c.released) s.fail("I-7", `${key} is not marked released`);
    const R = r(w.revealed);
    const B = r(need(v.allowances[Number(t) - 1], "B"));
    const b = this.baselineOf(s, v, t);
    const x = r(c.request);
    const kept = r(need(c.kept, "kept"));
    if (!r(ev.kept).equals(kept) || ev.revealed !== c.revealed) s.fail("I-7", "the release event and the stored commit disagree");
    s.hit("I-23");
    if (c.revealed) {
      const p = r(need(c.report, "report"));
      const lockFull = r(need(c.lockFull, "lockFull"));
      const { gain, loss } = numerators(p, b);
      const wantKept = R.lte(B) ? lockFull : this.rd(x.mul(loss).mul(B).div(R.mul(W2Q)), "Ceil");
      if (!kept.equals(wantKept)) s.fail("I-23", `the lock kept is ${kept.toString()}, recomputed ${wantKept.toString()}`);
      if (kept.gt(lockFull) || lockFull.gt(r(c.deposit))) s.fail("I-7", `lock ${kept.toString()} <= lockFull ${lockFull.toString()} <= deposit ${r(c.deposit).toString()} does not hold`);
      if (!r(ev.refund).equals(lockFull.sub(kept))) s.fail("I-7", "the release refund is not lockFull less the lock");
      // I-9: gain + lock = 2 e |p - b| / W within 2 base units, e = x min(1, B / R).
      s.hit("I-9");
      const potential = R.lte(B) ? this.rd(x.mul(gain).div(W2Q), "Floor") : this.rd(x.mul(gain).mul(B).div(R.mul(W2Q)), "Floor");
      const filled = R.lte(B) ? x : x.mul(B).div(R);
      const identity = TWO.mul(filled).mul(qabs(p.sub(b))).div(WQ);
      const difference = qabs(potential.add(kept).sub(identity));
      if (difference.gt(TWO)) s.fail("I-9", `gain ${potential.toString()} + lock ${kept.toString()} differs from 2 e |p - b| / W = ${identity.toString()} by ${difference.toString()}`);
    } else {
      const delta = q(c.bandWad);
      const alone = R.add(x);
      const wantKept = qmax(alone.lte(B) ? r(c.deposit) : this.rd(r(c.deposit).mul(B).div(alone), "Ceil"), q(this.params.minCommitDeposit));
      if (!kept.equals(wantKept)) s.fail("I-23", `the forfeit is ${kept.toString()}, recomputed ${wantKept.toString()}`);
      if (!r(ev.refund).equals(r(c.deposit).sub(kept))) s.fail("I-7", "the forfeit refund is not the deposit less the forfeit");
      // I-8: the forfeit is at least the lock the commit would have kept for any report in its band, with the revealed total R + x it would have made.
      s.hit("I-8");
      const { lossMax } = this.depositOf(x, b, delta);
      const lockIfRevealed = x.mul(lossMax).mul(qmin(Rational.ONE, B.div(alone))).div(W2Q);
      if (kept.lt(lockIfRevealed)) s.fail("I-8", `the forfeit ${kept.toString()} is below the lock ${lockIfRevealed.toString()} a report in the band would have kept`);
    }
  }

  /** The settlement (spec 4.2.8), from the sums of the closed windows. */
  private checkSettled(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>, prev: BountyView<N> | undefined, ev: Extract<BountyEvent<N>, { name: "BountySettled" }>): void {
    const { r, obs } = s;
    const settlement = v.settlement;
    s.hit("I-15");
    s.hit("I-1");
    s.hit("I-24");
    if (!settlement) {
      s.fail("I-5", "settle succeeded and left no settlement");
      return;
    }
    if (prev?.settlement) s.fail("I-16", "the bounty was settled twice");
    if (obs.finalOutcome !== undefined && settlement.outcome !== obs.finalOutcome) s.fail("I-15", `settled as ${settlement.outcome}, the market is ${obs.finalOutcome}`);
    if (ev.outcome !== settlement.outcome) s.fail("I-15", "the settlement event and the state disagree on the outcome");
    const X = r(v.escrow);
    if (v.closedCount !== v.windowCount) s.fail("I-19", "settled with a window not closed");
    if (v.missedPending !== 0n) s.fail("I-8", "settled with missed commits not released");
    const winners = v.windows.reduce((n, w) => n + (settlement.outcome === "YES" ? w.up : w.down), 0n);
    const sponsors = BigInt(v.sponsors.length);
    if (settlement.outcome === "INVALID") {
      const nonFlat = v.windows.reduce((n, w) => n + w.up + w.down, 0n);
      const missed = v.windows.reduce((n, w) => n + w.missed, 0n);
      if (settlement.claimsExpected !== nonFlat + missed + sponsors) s.fail("I-24", `claimsExpected ${settlement.claimsExpected}, ${nonFlat + missed + sponsors} recomputed`);
      if (!r(settlement.sponsorRefund).equals(X)) s.fail("I-15", "INVALID does not refund the whole escrow");
      if (!r(settlement.burned).equals(ZERO) || !r(ev.burned).equals(ZERO)) s.fail("I-15", "INVALID burned shares");
      if (!r(ev.fees).equals(r(v.fees))) s.fail("I-15", "INVALID did not send the fees F to the treasury");
    } else {
      if (settlement.claimsExpected !== winners + sponsors) s.fail("I-24", `claimsExpected ${settlement.claimsExpected}, ${winners + sponsors} recomputed`);
      const gains = r(settlement.outcome === "YES" ? v.gainsYes : v.gainsNo);
      const losses = r(settlement.outcome === "YES" ? v.lossesYes : v.lossesNo);
      const available = X.add(r(v.fees)).add(r(v.forfeits)).add(losses);
      if (available.lt(gains)) {
        if (!settlement.guard) s.fail("I-5", "the escrow, fees, forfeits and losses do not cover the gains and the solvency guard did not fire");
        if (!r(settlement.sponsorRefund).equals(ZERO) || !r(settlement.burned).equals(ZERO)) s.fail("I-5", "under the solvency guard the sponsors and the burn must get nothing");
      } else {
        if (settlement.guard) s.fail("I-5", "the solvency guard fired though the gains are covered");
        const remaining = available.sub(gains);
        const refund = qmin(X, remaining);
        if (!r(settlement.sponsorRefund).equals(refund) || !r(settlement.burned).equals(remaining.sub(refund))) s.fail("I-1", `the sponsor refund ${r(settlement.sponsorRefund).toString()} and the burn ${r(settlement.burned).toString()} are not min(X, remaining) = ${refund.toString()} and the rest`);
      }
      if (r(settlement.sponsorRefund).gt(X)) s.fail("I-1", "the sponsors are paid more than X");
    }
    m.settled = { owed: ZERO, residue: ZERO, outcome: settlement.outcome };
    this.settleObligations(s, m, v);
    void prev;
  }

  private checkClaim(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>, prev: BountyView<N> | undefined, ev: Extract<BountyEvent<N>, { name: "ForecastClaimed" }>, key: string): void {
    const { r } = s;
    const settlement = v.settlement;
    const c = v.commits.get(key);
    const was = prev?.commits.get(key);
    s.hit("I-15");
    s.hit("I-23");
    if (!settlement || !c || !was) {
      s.fail("I-16", "a claim without a settlement or a commit");
      return;
    }
    if (was.claimed || !c.claimed) s.fail("I-16", `${key} was claimed twice, or is not marked claimed`);
    if (!c.released) s.fail("I-16", `${key} was claimed before it was released`);
    const kept = r(need(c.kept, "kept"));
    let want: Q;
    if (settlement.outcome === "INVALID") {
      want = kept;
      const received = m.received.get(key) ?? ZERO;
      if (!received.equals(r(c.deposit))) s.fail("I-15", `on INVALID ${key} received ${received.toString()}, its whole deposit is ${r(c.deposit).toString()}`);
    } else {
      const t = c.window;
      const w = this.windowOf(v, t);
      const R = r(w.revealed);
      const B = r(need(v.allowances[Number(t) - 1], "B"));
      const b = this.baselineOf(s, v, t);
      const p = r(need(c.report, "report"));
      const x = r(c.request);
      const { gain } = numerators(p, b);
      let gainAmount = R.lte(B) ? this.rd(x.mul(gain).div(W2Q), "Floor") : this.rd(x.mul(gain).mul(B).div(R.mul(W2Q)), "Floor");
      if (settlement.guard) gainAmount = this.rd(gainAmount.mul(r(settlement.guard.available)).div(r(settlement.guard.gains)), "Floor");
      const wins = settlement.outcome === "YES" ? p.gt(b) : p.lt(b);
      if (!c.revealed || !wins) s.fail("I-16", `${key} was paid though it did not win`);
      want = kept.add(gainAmount);
    }
    if (!r(ev.amount).equals(want)) s.fail("I-23", `the claim paid ${r(ev.amount).toString()}, recomputed ${want.toString()}`);
  }

  private checkSponsorClaim(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>, prev: BountyView<N> | undefined, ev: Extract<BountyEvent<N>, { name: "SponsorClaimed" }>): void {
    const { r } = s;
    const settlement = v.settlement;
    s.hit("I-1");
    s.hit("I-15");
    if (!settlement) {
      s.fail("I-16", "a sponsor claim without a settlement");
      return;
    }
    const share = v.escrowOf.get(ev.sponsor);
    if (share === undefined) {
      s.fail("I-1", `${ev.sponsor} claimed and is not a sponsor`);
      return;
    }
    if (prev?.claimedSponsors.has(ev.sponsor) || !v.claimedSponsors.has(ev.sponsor)) s.fail("I-1", `${ev.sponsor} claimed twice, or is not marked claimed`);
    const amount = r(ev.amount);
    const X = r(v.escrow);
    const want = settlement.outcome === "INVALID" ? r(share) : this.rd(r(settlement.sponsorRefund).mul(r(share)).div(X), "Floor");
    if (settlement.outcome === "INVALID" && !amount.equals(r(share))) s.fail("I-15", `on INVALID sponsor ${ev.sponsor} got ${amount.toString()}, X_j is ${r(share).toString()}`);
    if (!amount.equals(want)) s.fail("I-23", `the sponsor's claim is ${amount.toString()}, recomputed ${want.toString()}`);
    const paid = (m.paidSponsor.get(ev.sponsor) ?? ZERO).add(amount);
    m.paidSponsor.set(ev.sponsor, paid);
    if (paid.gt(r(share))) s.fail("I-1", `sponsor ${ev.sponsor} was paid ${paid.toString()}, more than its X_j ${r(share).toString()}`);
    if (sum(m.paidSponsor.values()).gt(X)) s.fail("I-1", "the sponsors were paid more than X in total");
  }

  private checkSweep(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>, prev: BountyView<N> | undefined, ev: Extract<BountyEvent<N>, { name: "ResidueBurned" }>): void {
    const { r } = s;
    const settlement = v.settlement;
    s.hit("I-24");
    s.hit("I-14");
    if (!settlement || !m.settled) {
      s.fail("I-24", "a sweep before settlement");
      return;
    }
    if (m.swept || prev?.swept) s.fail("I-24", "the residue was swept twice");
    m.swept = true;
    const unreleased = [...v.commits.values()].filter((c) => !c.released).length;
    if (unreleased !== 0) s.fail("I-24", `${unreleased} commits were not released at the sweep`);
    if (m.claimEvents !== settlement.claimsExpected) s.fail("I-24", `${m.claimEvents} claims were made, settle counted ${settlement.claimsExpected}`);
    const residue = r(ev.amount);
    if (!residue.equals(m.settled.residue)) s.fail("I-24", `the sweep burned ${residue.toString()}, the residue above the obligations is ${m.settled.residue.toString()}`);
    const revealed = BigInt([...v.commits.values()].filter((c) => c.revealed).length);
    if (!settlement.guard && !(residue.lt(q(revealed + BigInt(v.sponsors.length))))) s.fail("I-24", `the residue ${residue.toString()} is not below the revealed commits ${revealed} plus the sponsors ${v.sponsors.length}`);
    if (!m.settled.owed.equals(ZERO)) s.fail("I-5", `${m.settled.owed.toString()} was still owed at the sweep`);
    m.settled.residue = ZERO; // burned: nothing is held from here on
    if (m.settled.outcome === "INVALID") {
      for (const [key, c] of v.commits) {
        const received = m.received.get(key) ?? ZERO;
        if (!received.equals(r(c.deposit))) s.fail("I-15", `on INVALID ${key} got back ${received.toString()} of its deposit ${r(c.deposit).toString()}`);
      }
    }
  }

  // ------------------------------------------------------------------------------------------ conservation after the events

  private tallyChecks(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>): void {
    const { r, obs } = s;
    s.hit("I-14");
    s.hit("I-5");
    const held = r(need(obs.held.get(obs.action.marketId), "held"));
    if (!held.equals(m.inflow.sub(m.outflow))) s.fail("I-14", `the bounty holds ${held.toString()}, in ${m.inflow.toString()} less out ${m.outflow.toString()} is ${m.inflow.sub(m.outflow).toString()}`);
    if (!r(v.inflow).equals(m.inflow) || !r(v.outflow).equals(m.outflow)) s.fail("I-14", "the engine's own counters of what came in and went out disagree with the events");
    if (m.settled) {
      // After settlement what is held is what is still owed plus a residue that never changes.
      if (!held.equals(m.settled.owed.add(m.settled.residue))) s.fail("I-5", `the bounty holds ${held.toString()}, it still owes ${m.settled.owed.toString()} above a residue of ${m.settled.residue.toString()}`);
      if (m.settled.owed.lt(ZERO)) s.fail("I-5", "the bounty paid more than it owed");
    }
  }

  // ------------------------------------------------------------------------------------------ the whole bounty

  /** Recomputes every commit and window of the bounty (the heavy part of a close, a settle, a sweep or an audit). */
  private fullChecks(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>, allWindows: boolean): void {
    const { r, obs } = s;
    const X = r(v.escrow);
    let fees = ZERO;
    let forfeits = ZERO;
    let unreleased = 0n;
    let missedPending = 0n;
    const perWindow = new Map<bigint, { commits: bigint; reveals: bigint }>();
    let holdings = ZERO;
    s.hit("I-17");
    for (const [key, c] of v.commits) {
      if (key !== commitKey(c.window, c.forecaster)) s.fail("I-17", `the commit stored under ${key} is for ${commitKey(c.window, c.forecaster)}`);
      const counts = perWindow.get(c.window) ?? { commits: 0n, reveals: 0n };
      counts.commits++;
      if (c.revealed) counts.reveals++;
      perWindow.set(c.window, counts);
      fees = fees.add(r(c.fee));
      if (!c.released) unreleased++;
      if (!c.revealed && !c.released && this.windowOf(v, c.window).closed) missedPending++;
      if (c.released && !c.revealed) forfeits = forfeits.add(r(need(c.kept, "kept")));
      holdings = holdings.add(c.released ? r(need(c.kept, "kept")) : c.revealed ? r(need(c.lockFull, "lockFull")) : r(c.deposit));
      if (!v.hasStake.has(c.forecaster)) s.fail("I-20", `${c.forecaster} committed and is not marked as exposed`);
      const B = r(need(v.allowances[Number(c.window) - 1], "B"));
      if (!(r(c.request).gt(ZERO) && r(c.request).lte(B))) s.fail("I-6", `the request of ${key} is not in (0, B_t]`);
    }
    for (const [t, counts] of perWindow) {
      const w = this.windowOf(v, t);
      if (w.commits !== counts.commits || w.reveals !== counts.reveals) s.fail("I-17", `window ${t} counts ${w.commits} commits and ${w.reveals} reveals, the commits are ${counts.commits} and ${counts.reveals}`);
    }
    if (v.unreleased !== unreleased) s.fail("I-24", `the bounty counts ${v.unreleased} unreleased commits, ${unreleased} are`);
    if (v.missedPending !== missedPending) s.fail("I-8", `the bounty counts ${v.missedPending} missed commits not yet released, ${missedPending} are`);
    if (!r(v.fees).equals(fees)) s.fail("I-5", "the fees F differ from the sum of the commits' fees");
    if (!r(v.forfeits).equals(forfeits)) s.fail("I-5", "the forfeits M differ from the sum of the released missed commits' forfeits");
    // A close has just checked the windows it closed; the settle, the sweep and an audit check every window again.
    if (allWindows) for (let t = 1n; t <= v.windowCount; t++) this.checkWindowBound(s, v, t);
    const held = r(need(obs.held.get(obs.action.marketId), "held"));
    if (!v.settlement) {
      // Before settlement the bounty holds the escrow, the fees, and for each commit its deposit, its lock or what it kept.
      s.hit("I-5");
      const want = X.add(fees).add(holdings);
      if (!held.equals(want)) s.fail("I-5", `the bounty holds ${held.toString()}, the escrow, fees and commits account for ${want.toString()}`);
    }
    void m;
  }

  /** At settlement: what the bounty owes (refunds still pending, claims, sponsor shares) against what it holds; the difference is the residue of I-24. */
  private settleObligations(s: Step<N>, m: MarketMemory<N>, v: BountyView<N>): void {
    const { r, obs } = s;
    const settlement = need(v.settlement, "settlement");
    const settled = need(m.settled, "settled");
    const invalid = settlement.outcome === "INVALID";
    let owed = ZERO;
    let revealedCount = 0n;
    for (const c of v.commits.values()) {
      const t = c.window;
      const w = this.windowOf(v, t);
      const R = r(w.revealed);
      const B = r(need(v.allowances[Number(t) - 1], "B"));
      const b = this.baselineOf(s, v, t);
      const x = r(c.request);
      let kept: Q;
      let pending = ZERO;
      let claimable = ZERO;
      if (c.revealed) {
        revealedCount++;
        const p = r(need(c.report, "report"));
        const { gain, loss } = numerators(p, b);
        const lockFull = r(need(c.lockFull, "lockFull"));
        const keptFormula = R.lte(B) ? lockFull : this.rd(x.mul(loss).mul(B).div(R.mul(W2Q)), "Ceil");
        kept = c.released ? r(need(c.kept, "kept")) : keptFormula;
        if (!c.released) pending = lockFull.sub(kept);
        if (invalid) claimable = p.equals(b) ? ZERO : kept;
        else {
          const wins = settlement.outcome === "YES" ? p.gt(b) : p.lt(b);
          let gainAmount = R.lte(B) ? this.rd(x.mul(gain).div(W2Q), "Floor") : this.rd(x.mul(gain).mul(B).div(R.mul(W2Q)), "Floor");
          if (settlement.guard) gainAmount = this.rd(gainAmount.mul(r(settlement.guard.available)).div(r(settlement.guard.gains)), "Floor");
          claimable = wins ? kept.add(gainAmount) : ZERO;
        }
      } else {
        const alone = R.add(x);
        const forfeit = qmax(alone.lte(B) ? r(c.deposit) : this.rd(r(c.deposit).mul(B).div(alone), "Ceil"), q(this.params.minCommitDeposit));
        kept = c.released ? r(need(c.kept, "kept")) : forfeit;
        if (!c.released) pending = r(c.deposit).sub(kept);
        claimable = invalid ? kept : ZERO;
      }
      owed = owed.add(pending).add(c.claimed ? ZERO : claimable);
    }
    for (const [sponsor, share] of v.escrowOf) {
      if (v.claimedSponsors.has(sponsor)) continue;
      owed = owed.add(invalid ? r(share) : this.rd(r(settlement.sponsorRefund).mul(r(share)).div(r(v.escrow)), "Floor"));
    }
    const held = r(need(obs.held.get(obs.action.marketId), "held"));
    const residue = held.sub(owed);
    s.hit("I-5");
    s.hit("I-24");
    if (residue.lt(ZERO)) s.fail("I-5", `the bounty holds ${held.toString()} and owes ${owed.toString()} after settlement`);
    if (!settlement.guard && !residue.lt(q(revealedCount + BigInt(v.sponsors.length)))) s.fail("I-24", `the residue ${residue.toString()} is not below the revealed commits ${revealedCount} plus the sponsors ${v.sponsors.length}`);
    settled.owed = owed;
    settled.residue = residue;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The incremental checker
// ---------------------------------------------------------------------------------------------------------------

/** What the incremental checker keeps of one market between steps. */
interface Book<N> {
  /** The commits as the previous step left them: the reference's `prev.commits`, kept up to date for the commits a step touches. */
  readonly commits: Map<string, Readonly<CommitState<N>>>;
  /** The accounts with a stake as the previous step left them. */
  readonly stake: Set<Account>;
  /** Per window, the sums of its commits and the baseline they were made against. A window with no entry is summed again when read. */
  readonly sums: Map<bigint, WindowSums & { readonly b: Q }>;
  /** The commits of the current step whose change the sums already have. */
  readonly applied: Set<string>;
  /** The windows whose sums were made from the bounty in this step, so that they already have every change of the step. */
  readonly rebuilt: Set<bigint>;
  /** The commits of the current step that the previous step did not have. */
  created: number;
  /** How many commits each window had as the previous step left it. */
  readonly inWindow: Map<bigint, number>;
}

/**
 * The reference checker with the five steps that read every commit replaced (`remember`, `unchanged`, `commitDisappeared`,
 * `touched`, `windowSums`). It reads the commits through the view's `commits` and `hasStake`, which may be read in place
 * (`BountyEngine.bountyHeadOf`), and the ledger through `before` and `balances`, which may list only the accounts that moved
 * and the ones the step's events name. Every check, every message and the order they are reported in are the reference's.
 *
 * What it relies on, and the reference does not take on trust: the commits a step does not name in an event are as the previous
 * step left them. The steps that recompute the whole bounty (a window close, the settle, the sweep, an audit) read every commit
 * from the view, so a commit that changed without an event is caught there.
 */
export class IncrementalInvariantChecker<N> extends InvariantChecker<N> {
  private readonly books = new Map<bigint, Book<N>>();

  private bookOf(marketId: bigint): Book<N> {
    let book = this.books.get(marketId);
    if (!book) {
      book = { commits: new Map(), stake: new Set(), sums: new Map(), applied: new Set(), rebuilt: new Set(), created: 0, inWindow: new Map() };
      this.books.set(marketId, book);
    }
    return book;
  }

  /** What one commit adds to its window's sums, with the baseline `b` the window's revealed commits are measured from. */
  private termsOf(s: Step<N>, c: Readonly<CommitState<N>> | undefined, b: Q): WindowSums {
    if (c === undefined) return { pre: ZERO, revealed: ZERO, deviation: ZERO, revealedTotal: ZERO };
    const x = s.r(c.request);
    if (!c.revealed) return { pre: this.rd(TWO.mul(x).mul(q(c.bandWad)).div(WQ), "Ceil"), revealed: ZERO, deviation: ZERO, revealedTotal: ZERO };
    const distance = qabs(s.r(need(c.report, "report")).sub(b));
    return { pre: ZERO, revealed: this.rd(TWO.mul(x).mul(distance).div(WQ), "Ceil"), deviation: x.mul(distance), revealedTotal: x };
  }

  protected override touched(s: Step<N>, v: BountyView<N>, key: string): void {
    const book = this.bookOf(s.obs.action.marketId);
    if (book.applied.has(key)) return;
    book.applied.add(key);
    const now = v.commits.get(key);
    const was = book.commits.get(key);
    if (was === undefined) book.created++;
    const t = (now ?? was)?.window;
    if (t === undefined) return;
    if (book.rebuilt.has(t)) return;
    const base = v.baselines[Number(t) - 1];
    const b = base === undefined ? undefined : s.r(base);
    let sums = book.sums.get(t);
    if (!sums) {
      // The first commit of a window has the window to itself: its sums are its own. Any other window is summed from the commits when read.
      if (b === undefined || was !== undefined || (book.inWindow.get(t) ?? 0) > 0) return;
      sums = { pre: ZERO, revealed: ZERO, deviation: ZERO, revealedTotal: ZERO, b };
      book.sums.set(t, sums);
    }
    // The sums were made against one baseline: if it is not the window's now, they are summed again from the commits when read.
    if (b === undefined || !b.equals(sums.b)) {
      book.sums.delete(t);
      return;
    }
    const add = this.termsOf(s, now, b);
    const sub = this.termsOf(s, was, b);
    sums.pre = sums.pre.add(add.pre).sub(sub.pre);
    sums.revealed = sums.revealed.add(add.revealed).sub(sub.revealed);
    sums.deviation = sums.deviation.add(add.deviation).sub(sub.deviation);
    sums.revealedTotal = sums.revealedTotal.add(add.revealedTotal).sub(sub.revealedTotal);
  }

  protected override windowSums(s: Step<N>, v: BountyView<N>, t: bigint, b: Q): WindowSums {
    const book = this.bookOf(s.obs.action.marketId);
    // The state holds commits that no event of this step or an earlier one named: the sums are not to be trusted, so they are made from every commit, as the reference does.
    if (v.commits.size !== book.commits.size + book.created) return super.windowSums(s, v, t, b);
    const known = book.sums.get(t);
    if (known && known.b.equals(b)) return known;
    const sums = { ...super.windowSums(s, v, t, b), b };
    book.sums.set(t, sums);
    book.rebuilt.add(t);
    return sums;
  }

  protected override commitDisappeared(prev: BountyView<N>, v: BountyView<N>, touched: readonly string[]): boolean {
    return prev.commits.size > v.commits.size || touched.some((key) => !v.commits.has(key));
  }

  protected override unchanged(v: BountyView<N>, prev: BountyView<N>): boolean {
    return same({ ...v, commits: new Map(v.commits), hasStake: new Set(v.hasStake) }, prev);
  }

  protected override remember(m: MarketMemory<N>, v: BountyView<N>, touched: readonly string[]): void {
    const book = this.bookOf(v.marketId);
    for (const key of touched) {
      const c = v.commits.get(key);
      if (c === undefined) continue;
      if (!book.commits.has(key)) book.inWindow.set(c.window, (book.inWindow.get(c.window) ?? 0) + 1);
      book.commits.set(key, c);
      book.stake.add(c.forecaster);
    }
    for (const sponsor of v.sponsors) book.stake.add(sponsor);
    book.applied.clear();
    book.rebuilt.clear();
    book.created = 0;
    m.prev = { ...v, commits: book.commits, hasStake: book.stake };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Guarding the vault (I-25)
// ---------------------------------------------------------------------------------------------------------------

export interface LedgerGuard<N> {
  /** The ledger to hand to the engine: it records the name of every member the engine touches, and refuses the vault's. */
  readonly ledger: Ledger<N>;
  /** The names touched since the last call. */
  drain(): string[];
}

/**
 * Wraps a ledger so that the engine can reach the share balance and the share transfers and nothing else: a
 * `deposit`, `mint`, `withdraw`, `redeem` or `max*` access throws at once (I-25, "tested with a vault mock that reverts
 * on these calls"). Everything the engine does touch is recorded, for the checker to read.
 */
export function guardLedger<N>(ledger: Ledger<N>): LedgerGuard<N> {
  const calls: string[] = [];
  const guarded = new Proxy(ledger, {
    get(target, key) {
      if (typeof key === "string") {
        if (FORBIDDEN_VAULT_CALL.test(key)) throw new Error(`I-25: the bounty reached for the vault's ${key}`);
        calls.push(key);
      }
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === "function" ? (member as (...args: unknown[]) => unknown).bind(target) : member;
    },
  });
  return {
    ledger: guarded,
    drain: () => calls.splice(0, calls.length),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Driving an engine under the checker
// ---------------------------------------------------------------------------------------------------------------

export interface CheckedModelInit<N> {
  engine: BountyEngine<N>;
  /** The ledger the engine moves shares on (before any guard wrapper: the model reads balances through it). */
  ledger: ShareLedger<N>;
  env: SimpleEnvironment;
  params: BountyParams;
  algebra: Algebra<N>;
  /** The integer algebra whose shadow records each step collects. */
  shadow?: IntegerAlgebra | undefined;
  guard?: LedgerGuard<N> | undefined;
  /** The bound sink's total, when a harness supplies one. */
  bound?: { total(): N } | undefined;
  security?: (() => SecurityReading | undefined) | undefined;
  /** Keep every observation (the tests replay them with one tampered). */
  record?: boolean | undefined;
  /** Rewrites an observation before the checker reads it: a test seam for mutation tests. */
  transform?: ((observation: Observation<N>) => Observation<N>) | undefined;
  /**
   * "full" (the default) is the reference: every step copies the bounty and the balance of every account and the checker reads all of
   * them. "incremental" gives each step what it touched: the bounty's commits and stakes are read in place (`bountyHeadOf`), and the
   * ledger's `before` and `balances` list the accounts that moved and the ones the step's events name, in the ledger's order; it
   * checks with `IncrementalInvariantChecker`. The two report the same steps the same way. An observation of an incremental model
   * reads the bounty in place, so it is meant to be used inside the step: `record` is not available with it.
   */
  checker?: "full" | "incremental" | undefined;
}

/**
 * An engine, its ledger and an invariant checker together: `apply` runs one action, turns what happened into an
 * observation and runs the checker on it. Only a `BountyRevert` is a strategy revert; any other error is a harness or
 * model bug and passes through unchanged (the model's `ClockWentBackwards` and `MalformedCommitment` among them).
 */
export class CheckedModel<N> {
  readonly checker: InvariantChecker<N>;
  readonly observations: Observation<N>[] = [];
  private step = 0;
  private clock = 0n;
  private readonly known = new Set<bigint>();
  private before: Map<Account, N>;
  private pendingShadow: ShadowRecord[] = [];
  private readonly incremental: boolean;
  /** Incremental only: every balance as the previous step left it, and the place of each account in the ledger's order. */
  private mirror = new Map<Account, N>();
  private order = new Map<Account, number>();

  constructor(private readonly init: CheckedModelInit<N>) {
    this.incremental = init.checker === "incremental";
    if (this.incremental && init.record) throw new Error("a checked model that checks incrementally reads the bounty in place and cannot keep its observations");
    const options: CheckerOptions = {
      commitmentOf: (marketId, window, forecaster, reportWad, salt) => init.engine.commitmentOf(marketId, window, forecaster, reportWad, salt),
    };
    this.checker = this.incremental ? new IncrementalInvariantChecker<N>(init.algebra, init.params, options) : new InvariantChecker<N>(init.algebra, init.params, options);
    if (init.shadow) init.shadow.onShadow = (record) => this.pendingShadow.push(record);
    this.before = this.snapshotBalances();
    if (this.incremental) {
      init.ledger.trackChanges();
      this.resync();
    }
  }

  /**
   * Takes the ledger's balances as the starting point of the next step. A harness that funds accounts after it built the model calls
   * this, so that the funding is not read as a transfer of the next step.
   */
  resync(): void {
    this.before = this.snapshotBalances();
    if (!this.incremental) return;
    this.mirror = new Map(this.before);
    this.order = new Map([...this.before.keys()].map((account, index) => [account, index] as const));
    this.init.ledger.takeChanged();
  }

  /** The balances of the accounts that moved in the step or that its events name, before and after, in the ledger's order. */
  private sparseBalances(result: StepResult<N>): { before: Map<Account, N>; after: Map<Account, N> } {
    const { ledger, params } = this.init;
    const changed = ledger.takeChanged();
    const involved = new Set<Account>(changed);
    involved.add(params.selfAccount).add(params.treasuryAccount).add(params.burnAccount);
    if (result.ok)
      for (const event of result.events) {
        if ("forecaster" in event) involved.add(event.forecaster);
        if ("sponsor" in event) involved.add(event.sponsor);
      }
    // An account the ledger has not had before takes its place after the ones it had, as it does in the ledger.
    for (const account of changed) if (ledger.has(account) && !this.order.has(account)) this.order.set(account, this.order.size);
    const listed = [...involved].filter((account) => this.order.has(account)).sort((a, b) => this.order.get(a)! - this.order.get(b)!);
    const before = new Map<Account, N>();
    const after = new Map<Account, N>();
    for (const account of listed) {
      const was = this.mirror.get(account);
      if (was !== undefined) before.set(account, was);
      if (ledger.has(account)) after.set(account, ledger.balanceOf(account));
    }
    for (const account of changed) if (ledger.has(account)) this.mirror.set(account, ledger.balanceOf(account));
    return { before, after };
  }

  private snapshotBalances(): Map<Account, N> {
    const balances = new Map<Account, N>();
    for (const account of this.init.ledger.accounts()) balances.set(account, this.init.ledger.balanceOf(account));
    return balances;
  }

  /** The current balance of every account the ledger knows. */
  balances(): ReadonlyMap<Account, N> {
    return this.snapshotBalances();
  }

  apply(action: StepAction): StepResult<N> {
    const { engine, env, ledger } = this.init;
    this.pendingShadow = [];
    this.init.guard?.drain();
    let result: StepResult<N>;
    const voters: Account[] = [];
    try {
      if (action.type === "finalize") {
        env.finalize(action.marketId, action.outcome);
        result = { ok: true, events: [] };
      } else if (action.type === "vote") {
        if (engine.hasStake(action.marketId, action.voter)) result = { ok: false, revert: "JurorConflict" };
        else {
          voters.push(action.voter);
          result = { ok: true, events: [] };
        }
      } else if (action.type === "audit") {
        result = { ok: true, events: [] };
      } else {
        result = { ok: true, events: applyAction(engine, action) };
        if ("now" in action) this.clock = action.now;
      }
    } catch (error) {
      if (!(error instanceof BountyRevert)) throw error;
      result = { ok: false, revert: error.error, detail: error.message };
    }
    const marketId = action.marketId;
    if (engine.hasBounty(marketId)) this.known.add(marketId);
    const held = new Map<bigint, N>();
    for (const market of this.known) held.set(market, engine.heldShares(market));
    const sparse = this.incremental ? this.sparseBalances(result) : undefined;
    const after = sparse ? sparse.after : this.snapshotBalances();
    const security = this.init.security?.();
    let observation: Observation<N> = {
      step: this.step++,
      action,
      result,
      clock: this.clock,
      bounty: engine.hasBounty(marketId) ? (this.incremental ? engine.bountyHeadOf(marketId) : engine.bountyOf(marketId)) : undefined,
      held,
      before: sparse ? sparse.before : this.before,
      balances: after,
      closeAt: safeCloseAt(env, marketId),
      finalOutcome: env.finalOutcome(marketId),
      ...(this.init.bound ? { bound: { total: this.init.bound.total() } } : {}),
      ...(security ? { security } : {}),
      shadow: this.pendingShadow,
      vaultCalls: this.init.guard ? this.init.guard.drain() : [],
      voters,
    };
    if (!sparse) this.before = after;
    void ledger;
    if (this.init.record) this.observations.push(observation);
    if (this.init.transform) observation = this.init.transform(observation);
    this.checker.check(observation);
    return result;
  }
}

function safeCloseAt(env: SimpleEnvironment, marketId: bigint): bigint | undefined {
  try {
    return env.closeAt(marketId);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Trajectory drift (plan section 2.3)
// ---------------------------------------------------------------------------------------------------------------

export interface DriftSide<N> {
  readonly views: ReadonlyMap<bigint, BountyView<N>>;
  readonly balances: ReadonlyMap<Account, N>;
}

export interface DriftInput {
  readonly integer: DriftSide<bigint>;
  readonly exact: DriftSide<Rational>;
  /** Per market, the escrow after each funding step: X_0 at the opening, then X_k after each `addEscrow` (the integer and the exact engine see the same integers). */
  readonly escrowHistory: ReadonlyMap<bigint, readonly bigint[]>;
  readonly params: BountyParams;
}

export interface DriftReport {
  /** The largest difference between an account's final balance in the integer run and in the exact run, in base units. */
  readonly maxAccountDrift: Rational;
  /** The bound that account had, and the largest bound over all accounts. */
  readonly maxAccountBound: Rational;
  /** max over accounts of drift / bound, which is at most 1. */
  readonly maxRatio: number;
  readonly maxBaselineDrift: Rational;
  readonly maxBaselineBound: Rational;
  /** The largest difference between an exact and an integer allowance. */
  readonly allowanceDrift: Rational;
  readonly accounts: number;
}

/**
 * The trajectory drift of plan section 2.3: the integer engine's amounts against the exact engine's, over the same
 * action list. The bound is derived from the stored inputs and asserted for every account. Write W = 10^18, g_t for the
 * gap between an exact and an integer allowance, and D_t for a bound on |b_t(integer) - b_t(exact)|.
 *
 * 1. Allowances. `addEscrow` scales each B_t to floor(B_t (X + a) / X) in the integer engine and to B_t (X + a) / X in
 *    the exact one, with the same integers X_0, X_1 .. X_K. With e_k the gap after k additions, e_k = e_{k-1} X_k / X_{k-1}
 *    + f_k and f_k in [0, 1), so g_t = e_K is below the sum over k of X_K / X_k (and is 0 when there is no addition).
 * 2. Baselines. With the reports and requests fixed, the clamp of a report into [b - delta, b + delta] is 1-Lipschitz
 *    in b, so b' = (((B - R) b + sum x p) / B) (R <= B) or (sum x p) / R (R > B) is 1-Lipschitz in b (a weighted mean of
 *    such values and of b). The integer engine floors once per window (a gap in (-1, 0]), and moving B by g_t moves b' by at most
 *    W g_t / B. So D_1 = 0, D_{t+1} = D_t + 1 + W g_t / B_t for a window with a reveal, and D_{t+1} = D_t otherwise
 *    (rule 5). Without addEscrow this is D_t = number of windows with a reveal before t.
 * 3. Commit amounts. A commit's net is gain - fee (a winner), or - lock - fee, or - forfeit - fee, because the deposit
 *    cancels. gainNum and lossNum are (p - b)(2W - p - b), (p - b)(p + b), and their mirror images: a product of
 *    two factors, one of absolute value at most W that moves by at most D (p - b is 1-Lipschitz in b) and one of absolute value at
 *    most 2W that moves by at most 2D. So each moves by at most 4 W D, and gain, lock or deposit by at most 4 x D / W plus
 *    one rounding. Scaling by B / R moves it by at most 2 g'_t (g' is the allowance gap, the factor gain, lock <= 2 x). A
 *    flip of the side of b (a winner in one engine, a loser in the other) is covered, since both amounts are then at most 2 x D / W.
 *    The fee differs by less than 1. So |gap of a commit| < 4 x D_t / W + 3 g'_t + 3.
 * 4. Sponsors and burn. A sponsor's refund is a share of min(X, X + F + M + L - G), and F, M, L and G are sums of such
 *    terms: each window adds at most 8 R D_t / W + 4 g'_t + 2 (G and L, each scaled by E / R with one rounding), F adds one unit
 *    per commit, and M the commit bounds above. The burn takes what is left, so its gap is at most the sum of all the other
 *    accounts' gaps, and the treasury (INVALID fees) at most one unit per commit. The ledger's total never changes, so the
 *    bounty contract's own balance (shares still in flight) drifts by at most the others' sum plus the burn's: twice the others' sum.
 */
export function checkTrajectoryDrift(input: DriftInput): DriftReport {
  const { params } = input;
  void params;
  const fail = (message: string): never => {
    throw new TrajectoryDriftExceeded(message);
  };
  const accountBound = new Map<Account, Q>();
  const addBound = (account: Account, amount: Q) => accountBound.set(account, (accountBound.get(account) ?? ZERO).add(amount));
  let maxBaselineDrift = ZERO;
  let maxBaselineBound = ZERO;
  let allowanceDrift = ZERO;

  for (const [marketId, vi] of input.integer.views) {
    const ve = input.exact.views.get(marketId);
    if (!ve) return fail(`market ${marketId} has no exact counterpart`);
    const T = Number(vi.windowCount);
    if (ve.windowCount !== vi.windowCount) return fail(`market ${marketId}: the engines disagree on the number of windows`);
    // (1) the allowance gap
    const history = input.escrowHistory.get(marketId) ?? [];
    let allowanceBound = ZERO;
    for (let k = 1; k < history.length; k++) allowanceBound = allowanceBound.add(Rational.of(need(history[history.length - 1], "X_K"), need(history[k], "X_k")));
    const gap: Q[] = [];
    for (let t = 0; t < T; t++) {
      const i = q(need(vi.allowances[t], "B"));
      const e = need(ve.allowances[t], "B");
      const g = e.sub(i);
      if (g.lt(ZERO)) return fail(`market ${marketId}: the exact B_${t + 1} is below the integer one`);
      if (history.length <= 1 ? !g.equals(ZERO) : !g.lt(allowanceBound)) return fail(`market ${marketId}: B_${t + 1} drifted by ${g.toString()}, the scaling bound is ${allowanceBound.toString()}`);
      gap.push(g);
      if (g.gt(allowanceDrift)) allowanceDrift = g;
    }
    // (2) the baseline gap
    const D: Q[] = [ZERO];
    const closed = Number(vi.closedCount);
    if (Number(ve.closedCount) !== closed) return fail(`market ${marketId}: the engines closed ${closed} and ${ve.closedCount} windows`);
    for (let t = 0; t <= closed; t++) {
      const drift = qabs(q(need(vi.baselines[t], "b")).sub(need(ve.baselines[t], "b")));
      const bound = need(D[t], "D");
      if (drift.gt(bound)) return fail(`market ${marketId}: b_${t + 1} drifted by ${drift.toString()}, the bound is ${bound.toString()}`);
      if (drift.gt(maxBaselineDrift)) maxBaselineDrift = drift;
      if (bound.gt(maxBaselineBound)) maxBaselineBound = bound;
      if (t < closed) {
        const w = need(vi.windows[t], "window");
        const move = w.revealed === 0n ? ZERO : Rational.ONE.add(WQ.mul(need(gap[t], "gap")).div(q(need(vi.allowances[t], "B"))));
        D.push(bound.add(move));
      }
    }
    // (3) the amount gaps
    let sponsorSide = ZERO;
    let feeGaps = ZERO;
    for (const c of vi.commits.values()) {
      const t = Number(c.window) - 1;
      const x = q(c.request);
      const nu = Rational.of(4n).mul(x).mul(need(D[t], "D")).div(WQ).add(Rational.of(3n).mul(need(gap[t], "gap"))).add(Rational.of(3n));
      addBound(c.forecaster, nu);
      feeGaps = feeGaps.add(Rational.ONE);
      if (!c.revealed) sponsorSide = sponsorSide.add(nu);
    }
    for (let t = 0; t < closed; t++) {
      const w = need(vi.windows[t], "window");
      const eBound = q(w.revealed);
      // G and L of the window: 8 E D / W + 4 g' + 2.
      sponsorSide = sponsorSide.add(Rational.of(8n).mul(eBound).mul(need(D[t], "D")).div(WQ)).add(Rational.of(4n).mul(need(gap[t], "gap"))).add(Rational.of(2n));
    }
    sponsorSide = sponsorSide.add(feeGaps).add(Rational.ONE);
    for (const sponsor of vi.sponsors) addBound(sponsor, sponsorSide);
    addBound(input.params.treasuryAccount, feeGaps);
  }

  // The burn account takes what the sponsors' refunds leave, so its gap is at most the sum U of the others' bounds; the ledger's
  // total never changes, so the bounty contract's own balance (what is still in flight) drifts by at most U plus the burn's, 2U.
  let othersTotal = ZERO;
  for (const [account, bound] of accountBound) if (account !== input.params.burnAccount && account !== input.params.selfAccount) othersTotal = othersTotal.add(bound);
  addBound(input.params.burnAccount, othersTotal);
  addBound(input.params.selfAccount, othersTotal.mul(TWO));

  let maxAccountDrift = ZERO;
  let maxAccountBound = ZERO;
  let maxRatio = 0;
  const accounts = new Set<Account>([...input.integer.balances.keys(), ...input.exact.balances.keys()]);
  for (const account of accounts) {
    const i = q(input.integer.balances.get(account) ?? 0n);
    const e = input.exact.balances.get(account) ?? ZERO;
    const drift = qabs(i.sub(e));
    const bound = accountBound.get(account) ?? ZERO;
    if (drift.gt(bound)) return fail(`${account} drifted by ${drift.toString()} base units, the bound is ${bound.toString()}`);
    if (drift.gt(maxAccountDrift)) maxAccountDrift = drift;
    if (bound.gt(maxAccountBound)) maxAccountBound = bound;
    if (bound.gt(ZERO)) {
      const ratio = drift.mul(q(1_000_000n)).div(bound).floor();
      maxRatio = Math.max(maxRatio, Number(ratio) / 1_000_000);
    }
  }
  return { maxAccountDrift, maxAccountBound, maxRatio, maxBaselineDrift, maxBaselineBound, allowanceDrift, accounts: accounts.size };
}
