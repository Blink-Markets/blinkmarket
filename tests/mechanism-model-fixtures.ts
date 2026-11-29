// Shared scaffolding for the mechanism-model bounty tests: decimal helpers, the example generation parameters, a world
// (engine, ledger, environment, bound sink) for each engine, and a scenario runner that plays a whole bounty.
// The parameter values are the spec's examples (section 6), not decisions.
import {
  BountyRevert,
  ExactAlgebra,
  ExactBounty,
  ExactShareLedger,
  IntegerAlgebra,
  IntegerBounty,
  IntegerShareLedger,
  Rational,
  SimpleEnvironment,
  type Algebra,
  type BountyAction,
  type BountyEngine,
  type BountyEvent,
  type BountyParams,
  type BoundSink,
  type Outcome,
  type ShareLedger,
} from "../packages/mechanism-model/src/index.ts";

export const DAY = 86_400n;
export const T0 = 1_000_000n;
export const MARKET = 1n;
export const CLOSE_AT = T0 + 60n * DAY;
/** Window starts of the rain example (the spec's 1, 15 and 29 December, as days after T0 + 10). */
export const START: readonly bigint[] = [T0 + 10n * DAY, T0 + 24n * DAY, T0 + 38n * DAY];

/** "490.00" or "-0.375" as base units of an 18-decimal share (or as a WAD value). */
export function units(decimal: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(decimal);
  if (!match) throw new Error(`not a decimal: ${decimal}`);
  const fraction = (match[3] ?? "").padEnd(18, "0");
  if (fraction.length > 18) throw new Error(`more than 18 decimals: ${decimal}`);
  const value = BigInt(match[2]!) * 10n ** 18n + BigInt(fraction);
  return match[1] === "-" ? -value : value;
}

export const addr = (n: number | bigint): string => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
export const salt = (n: number | bigint): string => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

export const S = addr(0x51);
export const S2 = addr(0x52);
export const A = addr(0xa1);
export const B = addr(0xb1);
export const C = addr(0xc1);
export const D = addr(0xd1);
export const SP = addr(0x5b); // the sponsor's own forecasting identity in T-13a
export const O = addr(0x0b); // an outsider
export const TREASURY = addr(0x7e);
export const BURN = addr(0xdead);
export const BOUNTIES = addr(0xb0);
export const ALL_ACCOUNTS = [S, S2, A, B, C, D, SP, O];

export const PARAMS: BountyParams = {
  chainId: 31337n,
  selfAccount: BOUNTIES,
  burnAccount: BURN,
  treasuryAccount: TREASURY,
  minEntryFeeWad: units("0.0002"),
  maxEntryFeeWad: units("0.001"),
  maxWindows: 24n,
  minAllowanceStepBps: 0n,
  minAllowance: units("100"),
  maxFundingLead: 30n * DAY,
  minEscrowAdd: units("1"),
  minCommitDeposit: 1n,
  bandStepWad: 10n ** 14n,
  reportStepWad: 10n ** 14n,
  b0MinWad: units("0.01"),
  b0MaxWad: units("0.99"),
  maxAllowance: 2n ** 96n,
  forecastCommitSeconds: DAY,
  forecastRevealSeconds: DAY,
};

// ------------------------------------------------------------------------------------------------ rounding for display

/** Half away from zero, as the review scripts' `m()` does (Decimal ROUND_HALF_UP). */
function roundHalfUp(value: Rational): bigint {
  const negative = value.lt(Rational.ZERO);
  const abs = negative ? value.neg() : value;
  const rounded = abs.add(Rational.of(1n, 2n)).floor();
  return negative ? -rounded : rounded;
}

/** An amount in base units as shares with `places` decimals, rounded half up (the script's cents for places = 2). */
export function fixed(value: bigint | Rational, places: number): string {
  const rational = typeof value === "bigint" ? Rational.of(value) : value;
  const scaled = roundHalfUp(rational.mul(Rational.of(10n ** BigInt(places))).div(Rational.of(10n ** 18n)));
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString().padStart(places + 1, "0");
  const text = places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
  return negative ? `-${text}` : text;
}
export const cents = (value: bigint | Rational): string => fixed(value, 2);

/** Truncated (toward zero) to `places` decimals, for numbers the spec quotes by truncation. */
export function truncated(value: Rational, places: number): string {
  const scaled = value.mul(Rational.of(10n ** BigInt(places))).div(Rational.of(10n ** 18n)).floor();
  const digits = scaled.toString().padStart(places + 1, "0");
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** A plain rational as a decimal with `places` decimals, rounded half up (no 10^18 scale). */
export function plain(value: Rational, places: number): string {
  const scaled = roundHalfUp(value.mul(Rational.of(10n ** BigInt(places))));
  const digits = (scaled < 0n ? -scaled : scaled).toString().padStart(places + 1, "0");
  const text = places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
  return scaled < 0n ? `-${text}` : text;
}

// ------------------------------------------------------------------------------------------------ the bound sink

/** A stand-in for `BlinkMarkets.increaseBound` and `decreaseBound`, with an optional ceiling. */
export class RecordingBound<N> implements BoundSink<N> {
  readonly calls: { kind: "increase" | "decrease"; marketId: bigint; delta: N }[] = [];
  total: N;
  limit: N | undefined;
  constructor(private readonly algebra: Algebra<N>) {
    this.total = algebra.int(0n);
  }
  increase(marketId: bigint, delta: N): void {
    const next = this.algebra.add(this.total, delta);
    if (this.limit !== undefined && this.algebra.cmp(next, this.limit) > 0) throw new BountyRevert("SecurityBoundExceeded");
    this.calls.push({ kind: "increase", marketId, delta });
    this.total = next;
  }
  decrease(marketId: bigint, delta: N): void {
    this.calls.push({ kind: "decrease", marketId, delta });
    this.total = this.algebra.sub(this.total, delta);
  }
  snapshot(): () => void {
    const length = this.calls.length;
    const total = this.total;
    const limit = this.limit;
    return () => {
      this.calls.length = length;
      this.total = total;
      this.limit = limit;
    };
  }
}

// ------------------------------------------------------------------------------------------------ worlds

export interface World<N> {
  algebra: Algebra<N>;
  engine: BountyEngine<N>;
  ledger: ShareLedger<N>;
  env: SimpleEnvironment;
  bound: RecordingBound<N>;
  num(value: bigint): N;
  initial: Map<string, N>;
}

export const FUNDS = units("1000000");

function populate<N>(world: Omit<World<N>, "initial">): World<N> {
  world.env.addMarket(MARKET, CLOSE_AT);
  const initial = new Map<string, N>();
  for (const account of ALL_ACCOUNTS) {
    world.ledger.mint(account, world.num(FUNDS));
    initial.set(account, world.num(FUNDS));
  }
  for (const forecaster of [A, B, C, D, SP, O]) world.env.forecasters.add(forecaster);
  return { ...world, initial };
}

type IntegerEngineClass = new (...args: ConstructorParameters<typeof IntegerBounty>) => IntegerBounty;

/** An integer world; `engine` swaps in a subclass of `IntegerBounty` (the tests that tamper with the engine's state). */
export function integerWorld(params: BountyParams = PARAMS, options: { shadow?: boolean; engine?: IntegerEngineClass } = {}): World<bigint> {
  const algebra = new IntegerAlgebra(options.shadow === undefined ? {} : { shadow: options.shadow });
  const ledger = new IntegerShareLedger(algebra);
  const env = new SimpleEnvironment();
  const bound = new RecordingBound<bigint>(algebra);
  const Engine = options.engine ?? IntegerBounty;
  const engine = new Engine(params, env, { ledger, bound, algebra });
  return populate({ algebra, engine, ledger, env, bound, num: (v) => v });
}

export function exactWorld(params: BountyParams = PARAMS): World<Rational> {
  const algebra = new ExactAlgebra();
  const ledger = new ExactShareLedger(algebra);
  const env = new SimpleEnvironment();
  const bound = new RecordingBound<Rational>(algebra);
  const engine = new ExactBounty(params, env, { ledger, bound });
  return populate({ algebra, engine, ledger, env, bound, num: (v) => Rational.of(v) });
}

/** What the accounts together gained since the start, as an exact value in base units. */
export function netOf<N>(world: World<N>, ...accounts: string[]): Rational {
  let net = Rational.ZERO;
  for (const account of accounts) {
    net = net.add(world.algebra.rational(world.ledger.balanceOf(account))).sub(world.algebra.rational(world.initial.get(account) ?? world.num(0n)));
  }
  return net;
}

export const rational = <N>(world: World<N>, value: N): Rational => world.algebra.rational(value);

// ------------------------------------------------------------------------------------------------ scenarios

export interface Participant {
  who: string;
  window: bigint;
  request: bigint;
  band: bigint;
  /** The report, or `undefined` for a commit that is never revealed. */
  report: bigint | undefined;
}

export interface Scenario {
  b0: bigint;
  phi: bigint;
  allowances: bigint[];
  escrow: bigint;
  sponsor: string;
  participants: Participant[];
  /** Further sponsors and what they add before window 1. */
  coSponsors?: { who: string; amount: bigint }[];
  /** The result; the scenario stops after releasing the last window when it is absent. */
  outcome?: Outcome | undefined;
  starts?: readonly bigint[];
}

export interface LogEntry<N> {
  label: string;
  events: BountyEvent<N>[];
  /** The revert, if the step was expected to fail and did. */
  reverted?: string;
}

export const commitTime = (start: bigint): bigint => start + 1n;
export const revealTime = (start: bigint): bigint => start + DAY + 1n;
export const closeTime = (start: bigint): bigint => start + 2n * DAY;

export function xMin(b0: bigint, firstAllowance: bigint, windows: bigint): bigint {
  const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
  const worst = b0 > 10n ** 18n - b0 ? b0 : 10n ** 18n - b0;
  return ceil(firstAllowance * worst * worst, 10n ** 36n) + ceil(2n * windows * firstAllowance, 10n ** 18n);
}

export const saltOf = (who: string, window: bigint): string => salt(BigInt(who) * 100n + window);

/** Plays a bounty from opening to the sweep (or to the last release when there is no outcome). */
export function runScenario<N>(world: World<N>, sc: Scenario, afterStep: (label: string) => void = () => {}): LogEntry<N>[] {
  const log: LogEntry<N>[] = [];
  const e = world.engine;
  const starts = sc.starts ?? START.slice(0, sc.allowances.length);
  const T = BigInt(sc.allowances.length);
  const step = (label: string, run: () => BountyEvent<N>[]) => {
    log.push({ label, events: run() });
    afterStep(label);
  };
  step("open", () =>
    e.openBounty({ marketId: MARKET, sender: sc.sponsor, now: T0, args: { b0Wad: sc.b0, entryFeeWad: sc.phi, commitStarts: starts, allowances: sc.allowances, escrow: sc.escrow, attributionURI: "ipfs://example" } }),
  );
  for (const co of sc.coSponsors ?? []) step(`addEscrow:${co.who}`, () => e.addEscrow({ marketId: MARKET, sender: co.who, now: T0 + DAY, amount: co.amount }));
  for (let w = 1n; w <= T; w++) {
    const start = need(starts[Number(w) - 1]);
    const here = sc.participants.filter((p) => p.window === w);
    for (const p of here)
      step(`commit:${p.who}`, () =>
        e.commit({ marketId: MARKET, sender: p.who, now: commitTime(start), window: w, request: p.request, bandWad: p.band, commitment: e.commitmentOf(MARKET, w, p.who, p.report ?? 0n, saltOf(p.who, w)) }),
      );
    for (const p of here)
      if (p.report !== undefined) step(`reveal:${p.who}`, () => e.reveal({ marketId: MARKET, now: revealTime(start), window: w, forecaster: p.who, reportWad: p.report!, salt: saltOf(p.who, w) }));
    step(`close:${w}`, () => e.closeWindow({ marketId: MARKET, now: closeTime(start), window: w }));
    for (const p of here) step(`release:${p.who}`, () => e.releaseUnfilled({ marketId: MARKET, now: closeTime(start), window: w, forecaster: p.who }));
  }
  if (sc.outcome === undefined) return log;
  world.env.finalize(MARKET, sc.outcome);
  step("settle", () => e.settle({ marketId: MARKET, now: CLOSE_AT + 1n }));
  for (const p of sc.participants) {
    try {
      step(`claim:${p.who}`, () => e.claimForecast({ marketId: MARKET, window: p.window, forecaster: p.who }));
    } catch (error) {
      if (!(error instanceof BountyRevert) || error.error !== "NothingToClaim") throw error;
      log.push({ label: `claim:${p.who}`, events: [], reverted: error.error });
      afterStep(`claim:${p.who}`);
    }
  }
  for (const sponsor of [sc.sponsor, ...(sc.coSponsors ?? []).map((c) => c.who)]) step(`claimEscrow:${sponsor}`, () => e.claimEscrow({ marketId: MARKET, sponsor }));
  step("sweep", () => e.sweepResidue({ marketId: MARKET }));
  return log;
}

function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing value");
  return value;
}

export function eventsNamed<N, K extends BountyEvent<N>["name"]>(log: LogEntry<N>[], label: string, name: K): Extract<BountyEvent<N>, { name: K }>[] {
  const entry = log.find((l) => l.label === label);
  if (!entry) throw new Error(`no step ${label}`);
  return entry.events.filter((ev): ev is Extract<BountyEvent<N>, { name: K }> => ev.name === name);
}

export function only<N, K extends BountyEvent<N>["name"]>(log: LogEntry<N>[], label: string, name: K): Extract<BountyEvent<N>, { name: K }> {
  const found = eventsNamed(log, label, name);
  if (found.length !== 1) throw new Error(`${label}: expected one ${name}, found ${found.length}`);
  return found[0]!;
}

// ------------------------------------------------------------------------------------------------ the rain example

export const RAIN_ALLOWANCES = [units("1000"), units("600"), units("300")];
export const RAIN_X_MIN = units("490") + 6000n;

export function rainParticipants(options: { cMisses?: boolean } = {}): Participant[] {
  return [
    { who: A, window: 1n, request: units("1000"), band: units("0.15"), report: units("0.40") },
    { who: B, window: 1n, request: units("1000"), band: units("0.10"), report: units("0.35") },
    { who: C, window: 2n, request: units("600"), band: units("0.25"), report: options.cMisses ? undefined : units("0.60") },
    { who: D, window: 3n, request: units("300"), band: units("0.30"), report: units("0.85") },
  ];
}

export function rainScenario(outcome: Outcome | undefined): Scenario {
  return { b0: units("0.30"), phi: units("0.001"), allowances: RAIN_ALLOWANCES, escrow: RAIN_X_MIN, sponsor: S, participants: rainParticipants(), outcome };
}

// ------------------------------------------------------------------------------------------------ T-13a

/** Window 1 of the rain example, then a forecaster `who` requesting 600 at 20% in window 2 (plan section 11, ruling 5). */
export function coalitionScenario(who: string, outcome: Outcome): Scenario {
  const allowances = [units("1000"), units("600")];
  return {
    b0: units("0.30"),
    phi: units("0.001"),
    allowances,
    escrow: xMin(units("0.30"), allowances[0]!, 2n),
    sponsor: S,
    participants: [
      { who: A, window: 1n, request: units("1000"), band: units("0.15"), report: units("0.40") },
      { who: B, window: 1n, request: units("1000"), band: units("0.10"), report: units("0.35") },
      { who, window: 2n, request: units("600"), band: units("0.20"), report: units("0.20") },
    ],
    outcome,
  };
}

export type { BountyAction, Outcome };
