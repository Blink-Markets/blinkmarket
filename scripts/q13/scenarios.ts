// The random scenario generator of plan section 2.6, and the harness that plays it on both engines.
//
// A scenario is a small world: one to three markets that share one ledger, one bound sink and one clock, a handful of
// sponsors, forecasters and a bystander. Each market is driven by a generator that reads the integer engine's state after
// every step (so that a refused action changes what comes next), and the generators are merged in time order so that the
// clock is monotone across markets. Every step runs through the integer engine under the invariant checker and, in
// lockstep, through the exact engine under the same checker.
//
// What the generator expects is checked on the integer engine only. The exact engine may differ from it at rounding
// edges (for instance an `addEscrow` onto X = X_min that only the integer engine refuses); such a difference is a
// divergence: it is counted by class, the exact engine stops following, and the scenario is left out of the drift
// comparison. A harness bug (a clock that goes backwards, a malformed commitment, an expectation the integer engine
// does not meet) is never counted: it throws.
//
// Reproducibility: scenario i of a run depends on the run seed and i only (`scenarioSeed`), never on the scenarios
// before it, so `--scenarios 1 --seed S --first i` replays one scenario.

import {
  BountyRevert,
  CheckedModel,
  ExactAlgebra,
  ExactBounty,
  ExactShareLedger,
  INVARIANT_IDS,
  IntegerAlgebra,
  IntegerBounty,
  IntegerShareLedger,
  Rational,
  SimpleEnvironment,
  checkTrajectoryDrift,
  guardLedger,
  type Algebra,
  type BountyEngine,
  type BountyEvent,
  type BountyParams,
  type BountyView,
  type BoundSink,
  type CommitmentFields,
  type Observation,
  type OpenArgs,
  type Outcome,
  type ShareLedger,
  type StepAction,
} from "../../packages/mechanism-model/src/index.ts";
import { Prng, scenarioSeed } from "./prng.ts";

// ---------------------------------------------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------------------------------------------

const WAD = 10n ** 18n;
const DAY = 86_400n;
const MASK64 = (1n << 64n) - 1n;
const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

export const Q13_ACCOUNTS = {
  sponsors: [addr(0x51), addr(0x52), addr(0x53)],
  forecasters: [addr(0xa1), addr(0xa2), addr(0xa3), addr(0xa4), addr(0xa5), addr(0xa6)],
  bystander: addr(0x0b),
  treasury: addr(0x7e),
  burn: addr(0xdead),
  bounties: addr(0xb0),
} as const;

/** The example generation parameters of spec 6, with the allowance ceiling at 2^96 (the largest request the plan names). */
export const Q13_PARAMS: BountyParams = {
  chainId: 31337n,
  selfAccount: Q13_ACCOUNTS.bounties,
  burnAccount: Q13_ACCOUNTS.burn,
  treasuryAccount: Q13_ACCOUNTS.treasury,
  minEntryFeeWad: 2n * 10n ** 14n,
  maxEntryFeeWad: 10n ** 15n,
  maxWindows: 24n,
  minAllowanceStepBps: 0n,
  minAllowance: 100n * WAD,
  maxFundingLead: 30n * DAY,
  minEscrowAdd: WAD,
  minCommitDeposit: 1n,
  bandStepWad: 10n ** 14n,
  reportStepWad: 10n ** 14n,
  b0MinWad: 10n ** 16n,
  b0MaxWad: 99n * 10n ** 16n,
  maxAllowance: 2n ** 96n,
  forecastCommitSeconds: DAY,
  forecastRevealSeconds: DAY,
};

/** What each funded account starts with: far above any amount a scenario moves. */
const FUNDS = 2n ** 120n;
const FORECASTER_POOL = [...Q13_ACCOUNTS.forecasters, Q13_ACCOUNTS.sponsors[0]!];

/**
 * A commitment that is not the contracts' keccak256 but a fast injective-enough 256-bit mix of the same fields. It is
 * the default because keccak costs about 0.22 ms and a scenario makes hundreds; `--keccak` runs the real one. Nothing in
 * a scenario depends on the value, only on whether two commitments are equal.
 */
const MASK256 = (1n << 256n) - 1n;
const MIX = 0x9e37_79b9_7f4a_7c15_f39c_c060_5ced_c834_1082_276b_f3a2_7251_f86c_6a11_d0c1_8e95n | 1n;
export function packedCommitment(fields: CommitmentFields): string {
  let h = 0xcbf2_9ce4_8422_2325_84222325_cbf29ce4_8422_2325_84222325_cbf29ce4n;
  for (const v of [fields.chainId, BigInt(fields.bounties), fields.marketId, fields.window, BigInt(fields.forecaster), fields.reportWad, BigInt(fields.salt)]) {
    h = ((h ^ v) * MIX) & MASK256;
    h ^= h >> 129n;
  }
  if (h === 0n) h = 1n;
  return `0x${h.toString(16).padStart(64, "0")}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Errors, expectations, revert names
// ---------------------------------------------------------------------------------------------------------------

/** The integer engine did something other than the step expected: a bug of the generator or of the engine, never a count. */
export class ExpectationFailed extends Error {
  override readonly name = "ExpectationFailed";
}

/** A scenario failed (an invariant, an expectation or a harness bug); `reproduce` replays it alone. */
export class ScenarioFailure extends Error {
  override readonly name = "ScenarioFailure";
  readonly reproduce: string;
  constructor(
    readonly seed: bigint,
    readonly index: number,
    override readonly cause: unknown,
  ) {
    const reproduce = `pnpm q13:invariants -- --scenarios 1 --seed ${seed} --first ${index}`;
    const reason = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
    super(`scenario ${index} of seed ${seed} failed: ${reason}\nreproduce: ${reproduce}`);
    this.reproduce = reproduce;
  }
}

/** The name of a strategy revert. Every other error is a harness or model bug and is rethrown unchanged. */
export function revertNameOf(error: unknown): string {
  if (error instanceof BountyRevert) return error.error;
  throw error;
}

export type Expectation =
  | { readonly kind: "ok" }
  | { readonly kind: "revert"; readonly names: readonly string[] }
  /** The step may succeed or revert with one of the names (a rounding edge, a bound that the scenario set). */
  | { readonly kind: "either"; readonly names: readonly string[] };

export interface Divergence {
  readonly action: string;
  readonly integer: string;
  readonly exact: string;
  readonly step: number;
}

/**
 * The integer-against-exact divergence classes (`action:integer>exact`) that are understood rounding edges, each under one
 * base unit of drift. A class outside this list fails the run: it is either a model bug or a new edge to investigate.
 */
export const KNOWN_DIVERGENCE_CLASSES: readonly string[] = [
  // The X_min rounding edge: only the integer engine finds the escrow short of the minimum.
  "addEscrow:InsufficientEscrow>ok",
  // A flat integer baseline against a fractional exact baseline on an INVALID outcome: the integer engine pays nothing.
  "claim:NothingToClaim>ok",
  // The same flat-against-fractional baseline gap on INVALID, seen at the sweep.
  "sweep:ok>ResidueNotReady",
  // After addEscrow the exact window-1 quotient lands on the report grid while the floored integer allowance makes the
  // integer ceil add one unit, so a window-2 forecaster reporting the exact baseline gets a 10-unit lock back only here.
  "claim:ok>NothingToClaim",
];

/** The classes of a report that are not in `KNOWN_DIVERGENCE_CLASSES`, sorted. */
export const unknownDivergenceClasses = (classes: Readonly<Record<string, number>>): string[] =>
  Object.keys(classes).filter((key) => !KNOWN_DIVERGENCE_CLASSES.includes(key)).sort();

export interface StepOutcome {
  /** "ok" or the revert's name. */
  readonly integer: string;
  /** "ok" or the revert's name on the exact engine, "stopped" once it no longer follows, "skipped" when it is off. */
  readonly exact: string;
  readonly events: readonly BountyEvent<bigint>[];
}

// ---------------------------------------------------------------------------------------------------------------
// One engine in its world
// ---------------------------------------------------------------------------------------------------------------

/** The bound sink of the security bound with an optional ceiling for the whole scenario, which makes commits revert. */
class LimitedBound<N> implements BoundSink<N> {
  total: N;
  limit: N | undefined;
  constructor(private readonly algebra: Algebra<N>) {
    this.total = algebra.int(0n);
  }
  increase(_marketId: bigint, delta: N): void {
    const next = this.algebra.add(this.total, delta);
    if (this.limit !== undefined && this.algebra.cmp(next, this.limit) > 0) throw new BountyRevert("SecurityBoundExceeded");
    this.total = next;
  }
  decrease(_marketId: bigint, delta: N): void {
    this.total = this.algebra.sub(this.total, delta);
  }
  snapshot(): () => void {
    const total = this.total;
    const limit = this.limit;
    return () => {
      this.total = total;
      this.limit = limit;
    };
  }
}

class Side<N> {
  stopped = false;
  constructor(
    readonly engine: BountyEngine<N>,
    readonly ledger: ShareLedger<N>,
    readonly env: SimpleEnvironment,
    readonly bound: LimitedBound<N>,
    readonly model: CheckedModel<N>,
    readonly integerAlgebra: IntegerAlgebra | undefined,
  ) {}
}

export interface PairOptions {
  /** Run the exact engine in lockstep (default true). */
  readonly exact?: boolean;
  /** Use the contracts' keccak256 commitment instead of the packed stand-in (default false). */
  readonly keccak?: boolean;
  /** The index of the scenario, for the `mutate` seam. */
  readonly scenarioIndex?: number;
  /** A test seam: rewrites an observation of the integer model before its checker reads it. */
  readonly mutate?: (observation: Observation<bigint>, scenarioIndex: number) => Observation<bigint>;
  /** The generation parameters of both engines and of the checker (default `Q13_PARAMS`): a strategy that sweeps a phase length or the fee bounds sets them here. */
  readonly params?: BountyParams;
  /**
   * A `ModelClock` for the integer engine (the engine moves it to each action's time, and puts it back on a revert). It needs the
   * exact engine off: two engines would move one clock twice.
   */
  readonly clock?: { tentative(time: bigint): () => void };
}

const SECURITY_ATTACK_COST = Rational.of(2n ** 200n);
const SECURITY_MULTIPLE_BPS = 20_000n;

function newSide<N>(kind: "integer" | "exact", options: PairOptions): Side<N> {
  const env = new SimpleEnvironment();
  const commitmentFn = options.keccak ? undefined : packedCommitment;
  let algebra: Algebra<N>;
  let ledger: ShareLedger<N>;
  let engine: BountyEngine<N>;
  let bound: LimitedBound<N>;
  let integerAlgebra: IntegerAlgebra | undefined;
  let guard: ReturnType<typeof guardLedger<N>>;
  if (kind === "integer") {
    const alg = new IntegerAlgebra();
    integerAlgebra = alg;
    algebra = alg as unknown as Algebra<N>;
    ledger = new IntegerShareLedger(alg) as unknown as ShareLedger<N>;
    bound = new LimitedBound<N>(algebra);
    guard = guardLedger<N>(ledger);
    engine = new IntegerBounty(options.params ?? Q13_PARAMS, env, { ledger: guard.ledger as never, bound: bound as never, algebra: alg, ...(commitmentFn ? { commitmentFn } : {}), ...(options.clock ? { clock: options.clock } : {}) }) as unknown as BountyEngine<N>;
  } else {
    const alg = new ExactAlgebra();
    algebra = alg as unknown as Algebra<N>;
    ledger = new ExactShareLedger(alg) as unknown as ShareLedger<N>;
    bound = new LimitedBound<N>(algebra);
    guard = guardLedger<N>(ledger);
    engine = new ExactBounty(options.params ?? Q13_PARAMS, env, { ledger: guard.ledger as never, bound: bound as never, ...(commitmentFn ? { commitmentFn } : {}) }) as unknown as BountyEngine<N>;
    algebra = engine.algebra;
  }
  for (const account of [...Q13_ACCOUNTS.sponsors, ...Q13_ACCOUNTS.forecasters, Q13_ACCOUNTS.bystander]) ledger.mint(account, algebra.int(FUNDS));
  for (const account of FORECASTER_POOL) env.forecasters.add(account);
  const transform = kind === "integer" && options.mutate ? (o: Observation<N>) => options.mutate!(o as unknown as Observation<bigint>, options.scenarioIndex ?? 0) as unknown as Observation<N> : undefined;
  const model = new CheckedModel<N>({
    engine,
    ledger,
    env,
    params: options.params ?? Q13_PARAMS,
    algebra,
    shadow: integerAlgebra,
    guard,
    bound: { total: () => bound.total },
    // Without a ceiling the attack cost is out of reach. With one, it is the smallest cost at which a total at the ceiling
    // still passes I-12: value x multipleBps <= attack cost x 10,000, so attack cost = ceiling x 20,000 / 10,000.
    security: () => ({
      value: algebra.rational(bound.total),
      attackCost: bound.limit === undefined ? SECURITY_ATTACK_COST : algebra.rational(bound.limit).mul(Rational.of(SECURITY_MULTIPLE_BPS)).div(Rational.of(10_000n)),
      multipleBps: SECURITY_MULTIPLE_BPS,
    }),
    transform,
  });
  return new Side<N>(engine, ledger, env, bound, model, integerAlgebra);
}

// ---------------------------------------------------------------------------------------------------------------
// The integer and exact engines in lockstep
// ---------------------------------------------------------------------------------------------------------------

export class PairWorld {
  readonly integer: Side<bigint>;
  readonly exact: Side<Rational> | undefined;
  readonly divergences: Divergence[] = [];
  readonly reverts = new Map<string, number>();
  readonly escrowHistory = new Map<bigint, bigint[]>();
  steps = 0;
  solvencyGuard = 0;
  private digestState = 0xcbf2_9ce4_8422_2325n;

  constructor(options: PairOptions) {
    if (options.clock !== undefined && options.exact !== false) throw new Error("a shared clock needs the exact engine off (exact: false): two engines would move it twice");
    this.integer = newSide<bigint>("integer", options);
    this.exact = options.exact === false ? undefined : newSide<Rational>("exact", options);
  }

  get diverged(): boolean {
    return this.divergences.length > 0;
  }

  /** The running 64-bit digest of the scenario's integer run. */
  get digest(): string {
    return this.digestState.toString(16).padStart(16, "0");
  }

  mixDigest(value: bigint): void {
    this.digestState = ((this.digestState ^ (value & MASK64)) * 0x100_0000_01b3n) & MASK64;
    this.digestState = ((this.digestState ^ (value >> 64n)) * 0x100_0000_01b3n) & MASK64;
  }

  addMarket(marketId: bigint, closeAt: bigint): void {
    this.integer.env.addMarket(marketId, closeAt);
    this.exact?.env.addMarket(marketId, closeAt);
  }

  setBoundLimit(limit: bigint): void {
    this.integer.bound.limit = limit;
    if (this.exact) this.exact.bound.limit = Rational.of(limit);
  }

  step(action: StepAction, expect: Expectation): StepOutcome {
    const index = this.steps++;
    const result = this.integer.model.apply(action);
    const integer = result.ok ? "ok" : result.revert;
    const met = expect.kind === "ok" ? integer === "ok" : expect.kind === "revert" ? integer !== "ok" && expect.names.includes(integer) : integer === "ok" || expect.names.includes(integer);
    if (!met) {
      const wanted = expect.kind === "ok" ? "ok" : `${expect.kind === "either" ? "ok or " : ""}${expect.names.join(" or ")}`;
      throw new ExpectationFailed(`step ${index} ${action.type} (market ${action.marketId}): the integer engine gave ${integer}${result.ok ? "" : ` (${result.detail ?? ""})`}, expected ${wanted}`);
    }
    const events = result.ok ? result.events : [];
    if (!result.ok) this.reverts.set(integer, (this.reverts.get(integer) ?? 0) + 1);
    for (const event of events) {
      if (event.name === "SolvencyGuardTriggered") this.solvencyGuard++;
      if (event.name === "BountyOpened") this.escrowHistory.set(event.marketId, [event.escrow]);
      if (event.name === "EscrowAdded") this.escrowHistory.get(event.marketId)?.push(event.escrow);
    }
    this.mixDigest(BigInt(action.type.length) * 1_000_003n + BigInt(integer.length) + action.marketId);
    if (action.type === "commit" || action.type === "reveal") this.mixDigest("now" in action ? action.now : 0n);
    if (result.ok) {
      const held = this.integer.engine.hasBounty(action.marketId) ? this.integer.engine.heldShares(action.marketId) : 0n;
      this.mixDigest(held);
    }

    let exact = "skipped";
    const side = this.exact;
    if (side) {
      if (side.stopped) exact = "stopped";
      else {
        const other = side.model.apply(action);
        exact = other.ok ? "ok" : other.revert;
        if (exact !== integer) {
          this.divergences.push({ action: action.type, integer, exact, step: index });
          side.stopped = true;
        }
      }
    }
    return { integer, exact, events };
  }

  /** Mixes the final balances into the digest. */
  seal(): string {
    for (const account of [...Q13_ACCOUNTS.sponsors, ...Q13_ACCOUNTS.forecasters, Q13_ACCOUNTS.bystander, Q13_ACCOUNTS.treasury, Q13_ACCOUNTS.burn, Q13_ACCOUNTS.bounties])
      this.mixDigest(this.integer.ledger.balanceOf(account));
    return this.digest;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------------------------------------------

/** The branches of plan section 2.6; a run asserts each was hit at least `coverageFloor` times. */
export const COVERAGE_BRANCHES: readonly string[] = [
  "windows:1-6",
  "windows:18",
  "windows:24",
  "fill:over",
  "fill:exact",
  "fill:under",
  "fill:zero",
  "missed:fits",
  "missed:exceeds",
  "report:inside",
  "report:clampHigh",
  "report:clampLow",
  "report:equalBaseline",
  "outcome:YES",
  "outcome:NO",
  "outcome:INVALID",
  "escrow:coSponsor",
  "request:1",
  "request:2^96-1",
  "baseline:nearZero",
  "baseline:nearW",
];

/** 1,000 hits for a run of 10^4 scenarios or more; a tenth of the scenarios (at least 1) for a shorter run. */
export function coverageFloor(scenarios: number): number {
  return Math.min(1000, Math.max(1, Math.floor(scenarios / 10)));
}

// ---------------------------------------------------------------------------------------------------------------
// The generator
// ---------------------------------------------------------------------------------------------------------------

interface Planned {
  readonly action: StepAction;
  readonly expect: Expectation;
  readonly at: bigint;
}

interface Participant {
  readonly who: string;
  readonly request: bigint;
  readonly bandWad: bigint;
  readonly report: bigint;
  readonly salt: string;
  readonly baseline: bigint;
  readonly willReveal: boolean;
  revealed: boolean;
  released: boolean;
}

interface Plan {
  readonly openAt: bigint;
  readonly starts: readonly bigint[];
  readonly allowances: readonly bigint[];
  readonly b0: bigint;
  readonly phi: bigint;
  readonly escrow: bigint;
  readonly xMin: bigint;
  readonly closeAt: bigint;
  readonly big: boolean;
}

interface MarketContext {
  readonly prng: Prng;
  readonly pair: PairWorld;
  readonly marketId: bigint;
  readonly hit: (branch: string, by?: number) => void;
  /** The latest time this market's generator has scheduled. */
  t: bigint;
  plan: Plan;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const OK: Expectation = { kind: "ok" };
const reverts = (...names: string[]): Expectation => ({ kind: "revert", names });
const either = (...names: string[]): Expectation => ({ kind: "either", names });

export function escrowRequirement(b0: bigint, firstAllowance: bigint, windows: bigint): bigint {
  const worst = b0 > WAD - b0 ? b0 : WAD - b0;
  return ceilDiv(firstAllowance * worst * worst, WAD * WAD) + ceilDiv(2n * windows * firstAllowance, WAD);
}

function drawSalt(prng: Prng): string {
  let hex = "";
  for (let i = 0; i < 8; i++) hex += prng.nextUint().toString(16).padStart(8, "0");
  return `0x${hex}`;
}

function drawWindows(prng: Prng): number {
  const r = prng.below(100);
  if (r < 68) return 1 + prng.below(6);
  if (r < 82) return 7 + prng.below(6);
  if (r < 91) return 18;
  return 24;
}

function drawAllowances(prng: Prng, windows: number, big: boolean): bigint[] {
  let first: bigint;
  if (big) first = prng.chance(1, 2) ? 2n ** 96n : 2n ** 96n - 1n;
  else {
    const exponent = BigInt(20 + prng.below(9));
    const mantissa = prng.between(1n, 9n);
    first = mantissa * 10n ** exponent;
    if (prng.chance(3, 10)) first += prng.bigBelow(10n ** exponent);
    if (first > 2n ** 96n) first = 2n ** 96n;
  }
  const out = [first];
  for (let t = 1; t < windows; t++) {
    const previous = out[t - 1]!;
    let next = prng.chance(1, 20) ? previous - 1n : (previous * prng.between(50n, 99n)) / 100n;
    if (next >= previous) next = previous - 1n;
    if (next < 1n) next = 1n;
    out.push(next);
  }
  // Strictly decreasing, and positive at the end: a floor at 1 can repeat, so repair from the end.
  for (let t = windows - 2; t >= 0; t--) if (out[t]! <= out[t + 1]!) out[t] = out[t + 1]! + 1n;
  return out;
}

function drawB0(prng: Prng): bigint {
  const r = prng.below(100);
  const step = 10n ** 14n;
  const multiple = prng.chance(7, 10);
  let b0: bigint;
  if (r < 14) b0 = prng.between(10n ** 16n, 3n * 10n ** 16n);
  else if (r < 28) b0 = prng.between(97n * 10n ** 16n, 99n * 10n ** 16n);
  else b0 = prng.between(10n ** 16n, 99n * 10n ** 16n);
  if (multiple) b0 = (b0 / step) * step;
  return b0 < Q13_PARAMS.b0MinWad ? Q13_PARAMS.b0MinWad : b0 > Q13_PARAMS.b0MaxWad ? Q13_PARAMS.b0MaxWad : b0;
}

function drawPlan(prng: Prng, epoch: bigint): Plan {
  const windows = drawWindows(prng);
  const big = prng.chance(1, 5);
  const allowances = drawAllowances(prng, windows, big);
  const b0 = drawB0(prng);
  const openAt = epoch + prng.between(0n, 20n * DAY);
  const starts: bigint[] = [openAt + prng.between(3_600n, 30n * DAY)];
  for (let t = 1; t < windows; t++) starts.push(starts[t - 1]! + 2n * DAY + (prng.chance(1, 2) ? 0n : prng.between(1n, 5n * DAY)));
  const xMin = escrowRequirement(b0, allowances[0]!, BigInt(windows));
  const escrow = prng.chance(15, 100) ? xMin : xMin + prng.bigBelow(xMin * 3n + 1n);
  return {
    openAt,
    starts,
    allowances,
    b0,
    phi: prng.between(Q13_PARAMS.minEntryFeeWad, Q13_PARAMS.maxEntryFeeWad),
    escrow,
    xMin,
    closeAt: starts[windows - 1]! + 2n * DAY + prng.between(0n, 10n * DAY),
    big,
  };
}

/** Splits `total` into at most `parts` positive integers that add up to it. */
function split(prng: Prng, total: bigint, parts: number): bigint[] {
  if (total <= 0n) return [];
  const n = BigInt(parts) > total ? Number(total) : parts;
  if (n <= 1) return [total];
  const cuts = new Set<bigint>();
  for (let i = 0; i < n - 1; i++) cuts.add(prng.between(1n, total - 1n));
  const sorted = [...cuts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: bigint[] = [];
  let previous = 0n;
  for (const cut of sorted) {
    out.push(cut - previous);
    previous = cut;
  }
  out.push(total - previous);
  return out;
}

/** The requests of a window's participants, aiming at one of the fills of plan section 2.6 relative to the allowance B. */
function drawRequests(prng: Prng, B: bigint, count: number): bigint[] {
  const mode = prng.below(100);
  if (count <= 0) return [];
  if (mode < 30 && count >= 2) {
    // Oversubscribed: more than B in total.
    const parts: bigint[] = [];
    for (let i = 0; i < count; i++) parts.push(prng.between(1n, B));
    const sum = parts.reduce((a, b) => a + b, 0n);
    if (sum <= B) parts[count - 1] = B - (sum - parts[count - 1]!) + 1n;
    return parts.map((x) => (x > B ? B : x));
  }
  if (mode < 50) return split(prng, B, count); // exactly B
  if (mode < 62) return [B]; // one request of the whole allowance
  if (B < 2n) return [1n];
  return split(prng, prng.between(1n, B - 1n), count); // under
}

function drawBand(prng: Prng): bigint {
  const r = prng.below(100);
  if (r < 50) return BigInt(1 + prng.below(200)) * 10n ** 14n;
  if (r < 80) return BigInt(1 + prng.below(2000)) * 10n ** 14n;
  return BigInt(1 + prng.below(10_000)) * 10n ** 14n;
}

/** A report that is a multiple of the report step: flat, inside the band, or beyond it on either side. */
function drawReport(prng: Prng, baseline: bigint, band: bigint): bigint {
  const step = Q13_PARAMS.reportStepWad;
  const pu = baseline + band > WAD ? WAD : baseline + band;
  const pd = baseline - (band < baseline ? band : baseline);
  const r = prng.below(100);
  const snap = (v: bigint): bigint => {
    const s = (v / step) * step;
    return s < 0n ? 0n : s > WAD ? WAD : s;
  };
  if (r < 20 && baseline % step === 0n) return baseline;
  if (r < 62) return snap(pd + prng.bigBelow(pu - pd + 1n));
  if (r < 81 && pu < WAD) return snap(prng.between(pu + 1n, WAD)) > pu ? snap(prng.between(pu + 1n, WAD)) : WAD;
  if (pd > 0n) return snap(prng.bigBelow(pd));
  return snap(pd + prng.bigBelow(pu - pd + 1n));
}

type Gen = Generator<Planned, void, StepOutcome>;

function* marketScenario(ctx: MarketContext): Gen {
  const { prng, pair, marketId: m, plan } = ctx;
  const E = pair.integer.engine;
  const T = BigInt(plan.starts.length);
  const sponsor = Q13_ACCOUNTS.sponsors[0]!;
  const at = (target: bigint): bigint => {
    if (target > ctx.t) ctx.t = target;
    return ctx.t;
  };
  const planned = (action: StepAction, expect: Expectation): Planned => ({ action, expect, at: ctx.t });
  const openArgs = (over: Partial<OpenArgs> = {}): OpenArgs => ({
    b0Wad: plan.b0,
    entryFeeWad: plan.phi,
    commitStarts: plan.starts,
    allowances: plan.allowances,
    escrow: plan.escrow,
    attributionURI: "ipfs://q13",
    ...over,
  });
  const view = (): BountyView<bigint> => E.bountyOf(m);
  const long = T >= 18n;
  const chance = (n: number, d = 100): boolean => prng.chance(n, d);

  // ------------------------------------------------------------------------------------------ before the bounty exists
  const open = (over: Partial<OpenArgs>): Planned => planned({ type: "openBounty", marketId: m, sender: sponsor, now: at(plan.openAt), args: openArgs(over) }, OK);
  if (chance(3)) yield planned({ type: "openBounty", marketId: m + 1000n, sender: sponsor, now: at(plan.openAt), args: openArgs() }, reverts("MarketNotOpen"));
  if (chance(3)) yield planned({ type: "claim", marketId: m, window: 1n, forecaster: FORECASTER_POOL[0]! }, reverts("NoBounty"));
  if (chance(3)) yield { ...open({ b0Wad: 0n }), expect: reverts("InvalidBaseline") };
  if (chance(3)) yield { ...open({ entryFeeWad: Q13_PARAMS.maxEntryFeeWad + 1n }), expect: reverts("InvalidEntryFee") };
  if (chance(3)) yield { ...open({ commitStarts: [], allowances: [] }), expect: reverts("InvalidSchedule") };
  if (chance(3)) {
    const bad = plan.starts.length === 1 ? [Q13_PARAMS.minAllowance - 1n] : [plan.allowances[0]!, plan.allowances[0]!, ...plan.allowances.slice(2)];
    yield { ...open({ allowances: bad }), expect: reverts("InvalidAllowance") };
  }
  if (chance(5)) yield { ...open({ escrow: plan.xMin - 2n }), expect: reverts("InsufficientEscrow") };
  yield { ...open({}) };
  ctx.hit(plan.starts.length >= 24 ? "windows:24" : plan.starts.length === 18 ? "windows:18" : plan.starts.length <= 6 ? "windows:1-6" : "windows:other");
  if (plan.b0 <= 5n * 10n ** 16n) ctx.hit("baseline:nearZero");
  if (plan.b0 >= WAD - 5n * 10n ** 16n) ctx.hit("baseline:nearW");
  if (chance(3)) yield planned({ type: "openBounty", marketId: m, sender: sponsor, now: at(plan.openAt), args: openArgs() }, reverts("BountyExists"));

  // ------------------------------------------------------------------------------------------ funding: co-sponsors, then window 1
  const firstStart = plan.starts[0]!;
  if (!plan.big && chance(30)) {
    const count = 1 + prng.below(2);
    for (let i = 0; i < count; i++) {
      const who = Q13_ACCOUNTS.sponsors[1 + prng.below(2)]!;
      const x = view().escrow;
      const r = prng.below(10);
      const amount = r < 4 ? prng.between(Q13_PARAMS.minEscrowAdd, 100n * WAD) : r < 8 ? prng.between(Q13_PARAMS.minEscrowAdd, x > Q13_PARAMS.minEscrowAdd ? x : Q13_PARAMS.minEscrowAdd) : Q13_PARAMS.minEscrowAdd;
      const now = at(ctx.t + prng.between(0n, (firstStart - 1n - ctx.t) / 2n));
      const out = yield planned({ type: "addEscrow", marketId: m, sender: who, now, amount }, either("InsufficientEscrow", "InvalidAllowance"));
      if (out.integer === "ok") ctx.hit("escrow:coSponsor");
    }
  }
  if (chance(4)) yield planned({ type: "addEscrow", marketId: m, sender: Q13_ACCOUNTS.sponsors[1]!, now: at(ctx.t), amount: Q13_PARAMS.minEscrowAdd - 1n }, reverts("InvalidAmount"));
  const allowances = [...view().allowances];
  if (chance(4)) yield planned({ type: "addEscrow", marketId: m, sender: Q13_ACCOUNTS.sponsors[1]!, now: at(firstStart), amount: Q13_PARAMS.minEscrowAdd }, reverts("FundingClosed"));
  const classify = (events: readonly BountyEvent<bigint>[]): void => {
    for (const event of events) {
      if (event.name !== "WindowClosed") continue;
      closedRevealed.set(event.window, event.revealed);
      closed = event.window;
      const B = allowances[Number(event.window) - 1]!;
      ctx.hit(event.revealed === 0n ? "fill:zero" : event.revealed > B ? "fill:over" : event.revealed === B ? "fill:exact" : "fill:under");
    }
  };
  const closedRevealed = new Map<bigint, bigint>();
  let closed = 0n;

  const commits = new Map<bigint, Participant[]>();
  const vote = function* (): Gen {
    const who = prng.pick([...Q13_ACCOUNTS.forecasters, ...Q13_ACCOUNTS.sponsors, Q13_ACCOUNTS.bystander]);
    yield planned({ type: "vote", marketId: m, voter: who }, E.hasStake(m, who) ? reverts("JurorConflict") : OK);
  };

  for (let t = 1n; t <= T; t++) {
    const start = plan.starts[Number(t) - 1]!;
    const commitEnd = start + DAY;
    const revealEnd = start + 2n * DAY;
    const B = allowances[Number(t) - 1]!;
    const mine: Participant[] = [];
    commits.set(t, mine);

    // Who takes part: fewer in a long schedule, and some windows stay empty.
    let count = long ? (chance(50) ? 0 : 1 + prng.below(2)) : prng.below(5);
    if (chance(12)) count = 0;
    const pool = [...(chance(20) ? FORECASTER_POOL : Q13_ACCOUNTS.forecasters)];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = prng.below(i + 1);
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    count = Math.min(count, pool.length);
    const requests = drawRequests(prng, B, count);
    if (t === 1n && plan.big && requests.length > 0 && chance(85)) requests[0] = 2n ** 96n - 1n;
    for (let i = 0; i < requests.length; i++) if (chance(9)) requests[i] = 1n;
    const offsets = requests.map(() => prng.between(0n, DAY - 1n)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // ---------------------------------------------------------------------------------------- probes before the commits
    if (ctx.t < start && chance(4)) {
      const who = Q13_ACCOUNTS.forecasters[0]!;
      const now = at(start - 1n);
      yield planned({ type: "commit", marketId: m, sender: who, now, window: t, request: 1n, bandWad: 10n ** 14n, commitment: E.commitmentOf(m, t, who, 0n, drawSalt(prng)) }, reverts("WindowNotOpen"));
    }
    const probeTime = at(start + prng.between(0n, 100n));
    if (chance(4)) {
      const who = Q13_ACCOUNTS.bystander;
      yield planned({ type: "commit", marketId: m, sender: who, now: probeTime, window: t, request: 1n, bandWad: 10n ** 14n, commitment: E.commitmentOf(m, t, who, 0n, drawSalt(prng)) }, reverts("NotForecaster"));
    }
    const idle = pool[pool.length - 1]!; // a forecaster that is not among the participants of this window
    if (count < pool.length && chance(4)) {
      yield planned({ type: "commit", marketId: m, sender: idle, now: at(ctx.t), window: t, request: 0n, bandWad: 10n ** 14n, commitment: E.commitmentOf(m, t, idle, 0n, drawSalt(prng)) }, reverts("InvalidRequest"));
      yield planned({ type: "commit", marketId: m, sender: idle, now: at(ctx.t), window: t, request: 2n * B + 1n, bandWad: 10n ** 14n, commitment: E.commitmentOf(m, t, idle, 0n, drawSalt(prng)) }, reverts("InvalidRequest"));
    }
    if (count < pool.length && chance(2)) {
      yield planned({ type: "commit", marketId: m, sender: idle, now: at(ctx.t), window: t, request: 1n, bandWad: 10n ** 14n + 1n, commitment: E.commitmentOf(m, t, idle, 0n, drawSalt(prng)) }, reverts("InvalidBand"));
      yield planned({ type: "commit", marketId: m, sender: idle, now: at(ctx.t), window: t, request: 1n, bandWad: 10n ** 14n, commitment: `0x${"0".repeat(64)}` }, reverts("ZeroCommitment"));
    }

    // ---------------------------------------------------------------------------------------- commit phase
    for (let i = 0; i < requests.length; i++) {
      const who = pool[i]!;
      const now = at(start + offsets[i]!);
      const request = requests[i]!;
      const baseline = E.baseline(m, now).baselineWad;
      const band = drawBand(prng);
      const report = drawReport(prng, baseline, band);
      const salt = drawSalt(prng);
      const willReveal = !chance(12);
      const limited = pair.integer.bound.limit !== undefined;
      const out = yield planned({ type: "commit", marketId: m, sender: who, now, window: t, request, bandWad: band, commitment: E.commitmentOf(m, t, who, report, salt) }, limited ? either("SecurityBoundExceeded") : OK);
      classify(out.events);
      if (out.integer !== "ok") continue;
      mine.push({ who, request, bandWad: band, report, salt, baseline, willReveal, revealed: false, released: false });
      if (request === 1n) ctx.hit("request:1");
      if (request === 2n ** 96n - 1n) ctx.hit("request:2^96-1");
      if (baseline <= 5n * 10n ** 16n) ctx.hit("baseline:nearZero");
      if (baseline >= WAD - 5n * 10n ** 16n) ctx.hit("baseline:nearW");
    }
    if (mine.length > 0 && chance(4)) {
      const p = mine[prng.below(mine.length)]!;
      yield planned({ type: "commit", marketId: m, sender: p.who, now: at(ctx.t), window: t, request: 1n, bandWad: 10n ** 14n, commitment: E.commitmentOf(m, t, p.who, 0n, drawSalt(prng)) }, reverts("AlreadyCommitted"));
    }
    if (mine.length > 0 && ctx.t < commitEnd && chance(4)) {
      const p = mine[prng.below(mine.length)]!;
      yield planned({ type: "reveal", marketId: m, now: at(ctx.t), window: t, forecaster: p.who, reportWad: p.report, salt: p.salt }, reverts("NotRevealPhase"));
    }

    // ---------------------------------------------------------------------------------------- reveal phase
    const revealers = mine.filter((p) => p.willReveal);
    const revealTimes = revealers.map(() => prng.between(0n, DAY - 1n)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 0; i < revealers.length; i++) {
      const p = revealers[i]!;
      const now = at(commitEnd + revealTimes[i]!);
      if (chance(4)) yield planned({ type: "reveal", marketId: m, now, window: t, forecaster: p.who, reportWad: p.report, salt: `0x${(BigInt(p.salt) ^ 1n).toString(16).padStart(64, "0")}` }, reverts("BadPreimage"));
      if (chance(2)) yield planned({ type: "reveal", marketId: m, now, window: t, forecaster: p.who, reportWad: p.report + 1n, salt: p.salt }, reverts("InvalidReport"));
      yield planned({ type: "reveal", marketId: m, now, window: t, forecaster: p.who, reportWad: p.report, salt: p.salt }, OK);
      p.revealed = true;
      const pu = p.baseline + p.bandWad > WAD ? WAD : p.baseline + p.bandWad;
      const pd = p.baseline - (p.bandWad < p.baseline ? p.bandWad : p.baseline);
      const effective = p.report < pd ? pd : p.report > pu ? pu : p.report;
      if (effective === p.baseline) ctx.hit("report:equalBaseline");
      else if (p.report > pu) ctx.hit("report:clampHigh");
      else if (p.report < pd) ctx.hit("report:clampLow");
      else ctx.hit("report:inside");
      if (chance(3)) yield planned({ type: "reveal", marketId: m, now: at(ctx.t), window: t, forecaster: p.who, reportWad: p.report, salt: p.salt }, reverts("AlreadyRevealed"));
    }
    if (chance(3)) yield planned({ type: "reveal", marketId: m, now: at(commitEnd + 1n), window: t, forecaster: idle, reportWad: 0n, salt: drawSalt(prng) }, reverts("NoCommit"));
    const unrevealed = mine.filter((p) => !p.revealed);
    if (unrevealed.length > 0 && chance(5)) {
      const p = unrevealed[0]!;
      yield planned({ type: "reveal", marketId: m, now: at(revealEnd), window: t, forecaster: p.who, reportWad: p.report, salt: p.salt }, reverts("NotRevealPhase"));
    }

    // ---------------------------------------------------------------------------------------- after the window
    if (closed === t - 1n && ctx.t < revealEnd && chance(5)) yield planned({ type: "closeWindow", marketId: m, now: at(ctx.t), window: t }, reverts("WindowNotOver"));
    if (mine.length > 0 && ctx.t < revealEnd && chance(4)) {
      const p = mine[0]!;
      yield planned({ type: "releaseUnfilled", marketId: m, now: at(ctx.t), window: t, forecaster: p.who }, reverts("WindowNotOver"));
    }
    const after = at(revealEnd + prng.between(0n, 21_600n));
    if (t < T && closed === t - 1n && chance(3)) yield planned({ type: "closeWindow", marketId: m, now: after, window: t + 1n }, reverts("WindowsOutOfOrder"));
    if (chance(85)) {
      for (let k = closed + 1n; k <= t; k++) {
        const out = yield planned({ type: "closeWindow", marketId: m, now: after, window: k }, OK);
        classify(out.events);
      }
      if (chance(4)) yield planned({ type: "closeWindow", marketId: m, now: after, window: t }, reverts("AlreadyClosed"));
    }
    const order = [...mine];
    for (let i = order.length - 1; i > 0; i--) {
      const j = prng.below(i + 1);
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    for (const p of order) {
      const out = yield planned({ type: "releaseUnfilled", marketId: m, now: at(after + prng.between(0n, 600n)), window: t, forecaster: p.who }, OK);
      classify(out.events);
      p.released = true;
      if (!p.revealed) {
        const R = closedRevealed.get(t) ?? 0n;
        ctx.hit(R + p.request <= B ? "missed:fits" : "missed:exceeds");
      }
      if (chance(3)) yield planned({ type: "releaseUnfilled", marketId: m, now: at(ctx.t), window: t, forecaster: p.who }, reverts("AlreadyReleased"));
    }
    if (mine.length > 0 && closed >= t && chance(3)) yield planned({ type: "releaseUnfilled", marketId: m, now: at(ctx.t), window: t, forecaster: idle }, reverts("NoCommit"));
    if (chance(3)) yield* vote();
  }

  // ------------------------------------------------------------------------------------------ the result and the settlement
  const lastEnd = plan.starts[plan.starts.length - 1]! + 2n * DAY;
  const afterAll = at(lastEnd + prng.between(0n, 21_600n));
  if (chance(5)) yield planned({ type: "claim", marketId: m, window: 1n, forecaster: FORECASTER_POOL[0]! }, reverts("NotSettled"));
  if (chance(3)) yield planned({ type: "claimEscrow", marketId: m, sponsor }, reverts("NotSettled"));
  if (chance(3)) yield planned({ type: "sweep", marketId: m }, reverts("NotSettled"));
  if (chance(6)) yield planned({ type: "settle", marketId: m, now: afterAll }, reverts("MarketNotFinal"));
  const r = prng.below(100);
  const outcome: Outcome = r < 38 ? "YES" : r < 76 ? "NO" : "INVALID";
  yield planned({ type: "finalize", marketId: m, outcome }, OK);
  if (chance(25)) yield* vote();
  const settled = yield planned({ type: "settle", marketId: m, now: at(afterAll + prng.between(0n, 3_600n)) }, OK);
  classify(settled.events);
  ctx.hit(`outcome:${outcome}`);
  if (chance(4)) yield planned({ type: "settle", marketId: m, now: at(ctx.t) }, reverts("AlreadySettled"));

  // ------------------------------------------------------------------------------------------ claims and the sweep
  const v = view();
  const settlement = v.settlement;
  if (!settlement) throw new ExpectationFailed(`market ${m} was settled and has no settlement`);
  const everyone: { window: bigint; p: Participant }[] = [];
  for (const [window, list] of commits) for (const p of list) everyone.push({ window, p });
  for (let i = everyone.length - 1; i > 0; i--) {
    const j = prng.below(i + 1);
    [everyone[i], everyone[j]] = [everyone[j]!, everyone[i]!];
  }
  const skipClaims = chance(5);
  let sponsorsDone = false;
  if (chance(6)) yield planned({ type: "sweep", marketId: m }, reverts("ResidueNotReady"));
  for (const { window, p } of everyone) {
    const commit = v.commits.get(`${window}:${p.who}`);
    if (!commit) continue;
    const b = v.baselines[Number(window) - 1]!;
    const wins = settlement.outcome === "YES" ? commit.report !== undefined && commit.report > b : settlement.outcome === "NO" ? commit.report !== undefined && commit.report < b : true;
    const owed = !commit.revealed ? settlement.outcome === "INVALID" : settlement.outcome === "INVALID" ? commit.report !== b : wins;
    if (skipClaims && chance(30)) continue;
    yield planned({ type: "claim", marketId: m, window, forecaster: p.who }, owed ? OK : reverts("NothingToClaim"));
    if (owed && chance(4)) yield planned({ type: "claim", marketId: m, window, forecaster: p.who }, reverts("AlreadyClaimed"));
  }
  if (everyone.length > 0 && chance(3)) yield planned({ type: "claim", marketId: m, window: 1n, forecaster: Q13_ACCOUNTS.bystander }, reverts("NoCommit"));
  if (chance(4)) yield planned({ type: "claimEscrow", marketId: m, sponsor: Q13_ACCOUNTS.bystander }, reverts("NothingToClaim"));
  for (const who of v.sponsors) {
    yield planned({ type: "claimEscrow", marketId: m, sponsor: who }, OK);
    if (chance(4)) yield planned({ type: "claimEscrow", marketId: m, sponsor: who }, reverts("AlreadyClaimed"));
  }
  sponsorsDone = true;
  if (skipClaims) {
    for (const { window, p } of everyone) {
      const commit = v.commits.get(`${window}:${p.who}`);
      const now = pair.integer.engine.commitOf(m, window, p.who);
      if (!commit || !now || now.claimed) continue;
      const b = v.baselines[Number(window) - 1]!;
      const owed = !commit.revealed ? settlement.outcome === "INVALID" : settlement.outcome === "INVALID" ? commit.report !== b : settlement.outcome === "YES" ? commit.report! > b : commit.report! < b;
      if (owed) yield planned({ type: "claim", marketId: m, window, forecaster: p.who }, OK);
    }
  }
  void sponsorsDone;
  yield planned({ type: "sweep", marketId: m }, OK);
  if (chance(4)) yield planned({ type: "sweep", marketId: m }, reverts("ResidueNotReady"));
}

// ---------------------------------------------------------------------------------------------------------------
// One scenario, and a run of scenarios
// ---------------------------------------------------------------------------------------------------------------

export interface ScenarioOptions {
  readonly exact?: boolean;
  readonly keccak?: boolean;
  readonly mutate?: (observation: Observation<bigint>, scenarioIndex: number) => Observation<bigint>;
}

export interface DriftSummary {
  readonly compared: boolean;
  readonly maxAccountDrift: bigint;
  readonly maxAccountBound: bigint;
  readonly maxRatio: number;
  readonly maxBaselineDrift: bigint;
  readonly maxBaselineBound: bigint;
  readonly allowanceDrift: bigint;
}

export interface ScenarioResult {
  readonly index: number;
  readonly digest: string;
  readonly steps: number;
  readonly coverage: Readonly<Record<string, number>>;
  readonly invariants: Readonly<Record<string, number>>;
  readonly shadow: { readonly checks: number; readonly seenByChecker: number; readonly bySite: Readonly<Record<string, number>> };
  readonly solvencyGuard: number;
  readonly reverts: Readonly<Record<string, number>>;
  readonly divergences: readonly Divergence[];
  readonly drift: DriftSummary | undefined;
}

const ceilRational = (value: Rational): bigint => value.ceil();

/** The seed of the scenario and the run's seed decide everything: the same two always give the same result. */
export function runOneScenario(runSeed: bigint, index: number, options: ScenarioOptions): ScenarioResult {
  const seed = scenarioSeed(runSeed, index);
  const prng = new Prng(seed);
  const epoch = 1_000_000n + prng.between(0n, 1_000_000n);
  const roll = prng.below(100);
  const markets = roll < 60 ? 1 : roll < 88 ? 2 : 3;
  const abort = prng.chance(8, 100);
  const plans: Plan[] = [];
  const forks: Prng[] = [];
  for (let i = 0; i < markets; i++) {
    const forked = prng.fork(`market:${i}`);
    forks.push(forked);
    plans.push(drawPlan(forked, epoch));
  }
  // The exact engine's numbers grow with the number of windows (the baseline's denominator is a product of allowances), so a long
  // schedule costs it about a hundred times what the integer engine costs: it follows a long schedule in one scenario of twelve.
  // The draw is made whether or not the exact engine is on, so that the integer run is the same either way.
  const exactLong = prng.chance(1, 12);
  const exactHere = options.exact !== false && (exactLong || plans.every((plan) => plan.starts.length <= 12));
  const pair = new PairWorld({
    exact: exactHere,
    ...(options.keccak === undefined ? {} : { keccak: options.keccak }),
    ...(options.mutate ? { mutate: options.mutate } : {}),
    scenarioIndex: index,
  });
  const coverage = new Map<string, number>();
  const hit = (branch: string, by = 1): void => {
    coverage.set(branch, (coverage.get(branch) ?? 0) + by);
  };
  const contexts: MarketContext[] = [];
  const generators: Gen[] = [];
  for (let i = 0; i < markets; i++) {
    const marketId = BigInt(i + 1);
    const plan = plans[i]!;
    pair.addMarket(marketId, plan.closeAt);
    const context: MarketContext = { prng: forks[i]!, pair, marketId, hit, t: epoch, plan };
    contexts.push(context);
    generators.push(marketScenario(context));
  }
  if (prng.chance(5, 100)) pair.setBoundLimit(prng.between(1n, 2n * contexts[0]!.plan.allowances[0]!));
  const budget = abort ? 12 + prng.below(60) : Number.POSITIVE_INFINITY;

  try {
    const pending: (Planned | undefined)[] = generators.map((g) => g.next().value as Planned | undefined);
    let taken = 0;
    for (;;) {
      let pick = -1;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        if (p && (pick < 0 || p.at < pending[pick]!.at)) pick = i;
      }
      if (pick < 0) break;
      if (taken++ >= budget) break;
      const planned = pending[pick]!;
      const out = pair.step(planned.action, planned.expect);
      const next = generators[pick]!.next(out);
      pending[pick] = next.done ? undefined : next.value;
    }
    pair.seal();
  } catch (error) {
    throw new ScenarioFailure(runSeed, index, error);
  }

  // The shadow checks of the integer engine, and the checker's view of them.
  const algebra = pair.integer.integerAlgebra!;
  const bySite: Record<string, number> = {};
  let checks = 0;
  for (const [site, n] of algebra.shadowChecks) {
    bySite[site] = n;
    checks += n;
  }
  const invariants: Record<string, number> = {};
  for (const id of INVARIANT_IDS) invariants[id] = pair.integer.model.checker.counts.get(id) ?? 0;

  let drift: DriftSummary | undefined;
  if (pair.exact && !pair.diverged) {
    const exactSide = pair.exact;
    const views = <N>(side: Side<N>): Map<bigint, BountyView<N>> => {
      const out = new Map<bigint, BountyView<N>>();
      for (const c of contexts) if (side.engine.hasBounty(c.marketId)) out.set(c.marketId, side.engine.bountyOf(c.marketId));
      return out;
    };
    const balances = <N>(side: Side<N>): Map<string, N> => new Map(side.ledger.accounts().map((a) => [a, side.ledger.balanceOf(a)] as const));
    try {
      const report = checkTrajectoryDrift({
        integer: { views: views(pair.integer), balances: balances(pair.integer) },
        exact: { views: views(exactSide), balances: balances(exactSide) },
        escrowHistory: pair.escrowHistory,
        params: Q13_PARAMS,
      });
      drift = {
        compared: true,
        maxAccountDrift: ceilRational(report.maxAccountDrift),
        maxAccountBound: ceilRational(report.maxAccountBound),
        maxRatio: report.maxRatio,
        maxBaselineDrift: ceilRational(report.maxBaselineDrift),
        maxBaselineBound: ceilRational(report.maxBaselineBound),
        allowanceDrift: ceilRational(report.allowanceDrift),
      };
    } catch (error) {
      throw new ScenarioFailure(runSeed, index, error);
    }
  }

  return {
    index,
    digest: pair.digest,
    steps: pair.steps,
    coverage: Object.fromEntries(coverage),
    invariants,
    shadow: { checks, seenByChecker: pair.integer.model.checker.shadowRecords, bySite },
    solvencyGuard: pair.solvencyGuard,
    reverts: Object.fromEntries(pair.reverts),
    divergences: pair.divergences,
    drift,
  };
}

/** The 64-bit fold of the scenarios' digests: a run's digest, so that two runs are the same run exactly when it agrees. */
export function foldDigests(digests: readonly string[]): string {
  let h = 0xcbf2_9ce4_8422_2325n;
  for (const digest of digests) h = ((h ^ BigInt(`0x${digest}`)) * 0x100_0000_01b3n + 0x9e37n) & MASK64;
  return h.toString(16).padStart(16, "0");
}

export interface RunOptions extends ScenarioOptions {
  readonly scenarios: number;
  readonly seed: bigint;
  /** The index of the first scenario (default 0), to replay a part of a run. */
  readonly first?: number;
  /** Calls `onProgress` with the count of scenarios done after every `progressEvery` scenarios. It changes nothing in the report. */
  readonly progressEvery?: number;
  readonly onProgress?: (done: number) => void;
}

export interface RunReport {
  readonly scenarios: number;
  readonly seed: bigint;
  readonly first: number;
  readonly floor: number;
  readonly belowFloor: string[];
  readonly coverage: Record<string, number>;
  readonly steps: number;
  readonly invariants: Record<string, number>;
  readonly shadow: { checks: number; seenByChecker: number; bySite: Record<string, number> };
  readonly solvencyGuard: number;
  readonly reverts: Record<string, number>;
  /** `first` is the scenario index (`first + i`) at which each class was first seen. */
  readonly divergence: { scenarios: number; classes: Record<string, number>; first: Record<string, number> };
  readonly drift: {
    scenarios: number;
    skipped: number;
    maxAccountDrift: bigint;
    maxAccountBound: bigint;
    maxRatio: number;
    maxBaselineDrift: bigint;
    maxBaselineBound: bigint;
    allowanceDrift: bigint;
  };
  readonly digest: string;
}

const addInto = (target: Record<string, number>, source: Readonly<Record<string, number>>): void => {
  for (const [key, n] of Object.entries(source)) target[key] = (target[key] ?? 0) + n;
};

export function runInvariantScenarios(options: RunOptions): RunReport {
  const first = options.first ?? 0;
  const coverage: Record<string, number> = Object.fromEntries(COVERAGE_BRANCHES.map((b) => [b, 0]));
  const invariants: Record<string, number> = Object.fromEntries(INVARIANT_IDS.map((id) => [id, 0]));
  const shadow = { checks: 0, seenByChecker: 0, bySite: {} as Record<string, number> };
  const reverts: Record<string, number> = {};
  const classes: Record<string, number> = {};
  const firstSeen: Record<string, number> = {};
  const drift = { scenarios: 0, skipped: 0, maxAccountDrift: 0n, maxAccountBound: 0n, maxRatio: 0, maxBaselineDrift: 0n, maxBaselineBound: 0n, allowanceDrift: 0n };
  let divergedScenarios = 0;
  let steps = 0;
  let solvencyGuard = 0;
  const digests: string[] = [];
  for (let i = 0; i < options.scenarios; i++) {
    const result = runOneScenario(options.seed, first + i, options);
    digests.push(result.digest);
    steps += result.steps;
    solvencyGuard += result.solvencyGuard;
    addInto(coverage, result.coverage);
    addInto(invariants, result.invariants);
    addInto(reverts, result.reverts);
    addInto(shadow.bySite, result.shadow.bySite);
    shadow.checks += result.shadow.checks;
    shadow.seenByChecker += result.shadow.seenByChecker;
    if (result.divergences.length > 0) {
      divergedScenarios++;
      for (const d of result.divergences) {
        const key = `${d.action}:${d.integer}>${d.exact}`;
        classes[key] = (classes[key] ?? 0) + 1;
        firstSeen[key] ??= first + i;
      }
    } else if (result.drift) {
      drift.scenarios++;
      if (result.drift.maxAccountDrift > drift.maxAccountDrift) drift.maxAccountDrift = result.drift.maxAccountDrift;
      if (result.drift.maxAccountBound > drift.maxAccountBound) drift.maxAccountBound = result.drift.maxAccountBound;
      if (result.drift.maxRatio > drift.maxRatio) drift.maxRatio = result.drift.maxRatio;
      if (result.drift.maxBaselineDrift > drift.maxBaselineDrift) drift.maxBaselineDrift = result.drift.maxBaselineDrift;
      if (result.drift.maxBaselineBound > drift.maxBaselineBound) drift.maxBaselineBound = result.drift.maxBaselineBound;
      if (result.drift.allowanceDrift > drift.allowanceDrift) drift.allowanceDrift = result.drift.allowanceDrift;
    } else drift.skipped++;
    if (options.onProgress !== undefined && options.progressEvery !== undefined && options.progressEvery > 0 && (i + 1) % options.progressEvery === 0) options.onProgress(i + 1);
  }
  const floor = coverageFloor(options.scenarios);
  return {
    scenarios: options.scenarios,
    seed: options.seed,
    first,
    floor,
    belowFloor: COVERAGE_BRANCHES.filter((b) => (coverage[b] ?? 0) < floor),
    coverage,
    steps,
    invariants,
    shadow,
    solvencyGuard,
    reverts,
    divergence: { scenarios: divergedScenarios, classes, first: firstSeen },
    drift,
    digest: foldDigests(digests),
  };
}
