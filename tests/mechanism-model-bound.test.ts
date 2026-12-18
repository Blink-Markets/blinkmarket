import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ExactAlgebra,
  ExactBounty,
  ExactShareLedger,
  IntegerAlgebra,
  IntegerBounty,
  IntegerShareLedger,
  ModelClock,
  Rational,
  SecurityBound,
  SimpleEnvironment,
  UnstakeBreaksSecurity,
  WAD,
  attackCostOf,
  canOpen,
  checkDuration,
  rejectedCreationRuling,
  type Algebra,
  type BoundParams,
  type BountyEngine,
  type ShareLedger,
} from "../packages/mechanism-model/src/index.ts";
import {
  A,
  ALL_ACCOUNTS,
  B,
  C,
  CLOSE_AT,
  D,
  DAY,
  FUNDS,
  MARKET,
  PARAMS,
  RAIN_X_MIN,
  S,
  START,
  T0,
  cents,
  commitTime,
  rainScenario,
  rational,
  runScenario,
  saltOf,
  units,
  xMin,
  type World,
} from "./mechanism-model-fixtures.ts";

// Q13 plan, section 2.7 and Task 4: the security bound of spec 4.3 (the ledger of BlinkMarkets, the value, the reserve, the
// high-water mark, the window cap) against round 5 and the spec's worked numbers, with the bounty engine wired to it.

const YEAR = 365n * DAY;
const BOUND_PARAMS: BoundParams = { securityMultipleBps: 20_000n, reserveRateWad: units("0.04"), year: YEAR, unit: WAD };

/** A vault whose price a test sets, counting every read. */
class FakeVault {
  price: bigint;
  reads = 0;
  constructor(price: bigint) {
    this.price = price;
  }
  sharePrice(): bigint {
    this.reads += 1;
    return this.price;
  }
}

function boundOf<N>(algebra: Algebra<N>, vault: FakeVault, attackCost: { value: bigint }, params: BoundParams = BOUND_PARAMS, clock: ModelClock = new ModelClock()): SecurityBound<N> {
  return new SecurityBound(algebra, params, vault, () => algebra.int(attackCost.value), clock.now);
}

const ZERO_RESERVE: BoundParams = { ...BOUND_PARAMS, reserveRateWad: 0n };
/** A price of exactly 1.0: A-17 adds one base unit, so the vault reports one base unit less. */
const PAR = WAD - 1n;

function expectRevert(run: () => void, error: string): void {
  assert.throws(run, (thrown: unknown) => thrown instanceof Error && (thrown as { error?: string }).error === error, error);
}

// ------------------------------------------------------------------------------------------------ round 5: the value and the check

test("round 5: 570 bound shares at a share price of 1.0816 are worth 616.51; the attack cost must be 1,233.02 and the jurors' staked value 2,466.05", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(units("1.0816"));
  const attack = { value: 0n };
  const bound = boundOf(algebra, vault, attack, ZERO_RESERVE);
  const exactValue = units("570") * (units("1.0816") + 1n);
  // The check needs value x 20,000 <= attack cost x 10,000, so the attack cost is twice the value (rounded up).
  attack.value = 2n * ((exactValue + WAD - 1n) / WAD);
  bound.createMarket(MARKET, units("570"), T0 + YEAR);
  assert.equal(cents(bound.valueAssets()), "616.51", "spec 4.3: worth 616.51");
  assert.equal(bound.valueAssets(), (exactValue + WAD - 1n) / WAD, "A-17 and spec 4.3: ceil((S1 + reserve) price / UNIT), price one base unit above convertToAssets");
  assert.equal(cents(2n * bound.valueAssets()), "1233.02", "spec 4.3: the attack cost must be at least 1,233.02");
  assert.equal(cents(4n * bound.valueAssets()), "2466.05", "spec 4.3: the jurors' staked value must be at least 2,466.05");
  assert.equal(bound.holds(), true);
  attack.value -= 1n;
  assert.equal(bound.holds(), false, "one base unit less attack cost breaks it");
});

test("spec 4.3: the jurors' attack cost is the cost of the stake that carries a level-0 round, floor(staked x price x quorumBps[0] / (1e18 x 10,000 x 2)), as BlinkJurors.attackCostMicros computes it", () => {
  const level0 = 2_000n;
  assert.equal(attackCostOf(units("4000"), 1_000_000n, level0), 400_000_000n, "4,000 tokens at 1 bUSD: 400 bUSD, not the 2,000 half of all the stake");
  assert.equal(attackCostOf(units("1000"), 1_000_000n, level0), 100_000_000n);
  assert.equal(attackCostOf(units("1000"), 1_000_000n, 5_000n), 250_000_000n, "the quorum is read, not fixed at 20%");
  assert.equal(attackCostOf(units("10") + 500_000_000_000n, 1_000_000n, level0), 1_000_000n, "10.0000005 tokens: 1,000,000.05 rounds down");
  assert.equal(attackCostOf(7n, WAD, 10_000n), 3n, "7 / 2 rounds down");
  assert.equal(attackCostOf(3n, WAD / 2n, 10_000n), 0n, "3 x 0.5 / 2 rounds down to 0, and a quotient is not rounded twice");
  assert.equal(attackCostOf(1_380_000_000_000n, 5_000_000n, 3_000n), 1n, "1.035 rounds down to 1; flooring staked x price / 1e18 first (6.9 to 6) would give 0");
});

test("spec 4.3, OQ-11: a two-year market with 1,000 bound shares at rho = 4% reserves 80 shares at creation, 40 after one year and none at its deadline", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(PAR);
  const clock = new ModelClock();
  const bound = boundOf(algebra, vault, { value: units("1000000") }, BOUND_PARAMS, clock);
  bound.createMarket(MARKET, units("1000"), T0 + 2n * YEAR);
  clock.advanceTo(T0);
  assert.equal(bound.reserve(), units("80"));
  clock.advanceTo(T0 + YEAR);
  assert.equal(bound.reserve(), units("40"));
  clock.advanceTo(T0 + 2n * YEAR);
  assert.equal(bound.reserve(), 0n);
  clock.advanceTo(T0 + 3n * YEAR);
  assert.equal(bound.reserve(), 0n, "past the hard deadline the reserve is 0, not negative (OQ-11 (a), cost)");
});

test("spec 4.3: S1 is the sum of bound shares and S2 the sum of bound shares x hard deadline; a finalized market leaves both, and later increases and decreases do nothing", () => {
  const algebra = new IntegerAlgebra();
  const bound = boundOf(algebra, new FakeVault(PAR), { value: units("1000000") });
  bound.createMarket(1n, units("100"), 1_000n);
  bound.createMarket(2n, units("50"), 3_000n);
  bound.increase(1n, units("10"));
  assert.equal(bound.boundSharesOf(1n), units("110"));
  assert.equal(bound.s1(), units("160"));
  assert.equal(bound.s2(), units("110") * 1_000n + units("50") * 3_000n);
  bound.decrease(1n, units("4"));
  assert.equal(bound.s2(), units("106") * 1_000n + units("50") * 3_000n);
  bound.finalize(1n);
  assert.equal(bound.boundSharesOf(1n), 0n);
  assert.equal(bound.s1(), units("50"));
  assert.equal(bound.s2(), units("50") * 3_000n);
  bound.increase(1n, units("999"));
  bound.decrease(1n, units("999"));
  assert.equal(bound.s1(), units("50"), "the entry has left: both calls do nothing");
  assert.equal(bound.boundSharesOf(1n), 0n);
});

// ------------------------------------------------------------------------------------------------ the high-water mark

test("spec 4.1 and OQ-11 (ii): after a 3.5% fall of the price the mark keeps the 570 bound shares at 616.51, where the current price would value them at 594.93", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(units("1.0816"));
  const attack = { value: units("1000000") };
  const bound = boundOf(algebra, vault, attack, ZERO_RESERVE);
  bound.createMarket(MARKET, units("570"), T0 + YEAR);
  assert.equal(cents(bound.valueAssets()), "616.51");
  vault.price = (units("1.0816") * 965n) / 1000n;
  assert.equal(cents((units("570") * (vault.price + 1n) + WAD - 1n) / WAD), "594.93", "the current price alone");
  assert.equal(cents(bound.valueAssets()), "616.51", "the mark");
  // The view stores nothing; a call that reads the price for the check keeps the highest.
  assert.equal(bound.hwm(), units("1.0816") + 1n);
  bound.increase(MARKET, 0n);
  assert.equal(bound.hwm(), units("1.0816") + 1n, "a fall never lowers the mark");
});

test("spec 4.3: a rise of the price is seen at once by the view, and recorded by createMarket, increaseBound and pokePrice only", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(PAR);
  const bound = boundOf(algebra, vault, { value: units("1000000") }, ZERO_RESERVE);
  bound.createMarket(MARKET, units("100"), T0 + YEAR);
  assert.equal(bound.hwm(), WAD);
  vault.price = units("1.5") - 1n;
  assert.equal(bound.valueAssets(), units("150"), "the view values with the higher of the mark and the current price");
  assert.equal(bound.hwm(), WAD, "and stores nothing");
  bound.decrease(MARKET, units("10"));
  assert.equal(bound.hwm(), WAD, "decreaseBound never changes the mark");
  bound.pokePrice();
  assert.equal(bound.hwm(), units("1.5"));
  vault.price = units("2") - 1n;
  bound.increase(MARKET, 1n);
  assert.equal(bound.hwm(), units("2"), "increaseBound reads the price for the check and records it");
});

test("spec 4.4: decreaseBound never reads the vault and never checks the bound, with any amount, 0 included", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(PAR);
  const attack = { value: units("1000000") };
  const bound = boundOf(algebra, vault, attack, ZERO_RESERVE);
  bound.createMarket(MARKET, units("100"), T0 + YEAR);
  const reads = vault.reads;
  attack.value = 0n; // the bound is broken now
  bound.decrease(MARKET, 0n);
  bound.decrease(MARKET, units("5"));
  assert.equal(vault.reads, reads);
  assert.equal(bound.boundSharesOf(MARKET), units("95"));
  assert.throws(() => bound.decrease(MARKET, units("96")), { name: "Overflow" }, "more than the market holds cannot happen (I-13); the model says so");
  assert.equal(bound.boundSharesOf(MARKET), units("95"), "a failed decrease changes nothing");
});

test("spec 4.4: increaseBound checks the bound and reverts SecurityBoundExceeded, also with 0 shares, and leaves the ledger and the mark as they were", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(PAR);
  const attack = { value: units("100") }; // allows S1 up to 50 (multiple 2)
  const bound = boundOf(algebra, vault, attack, ZERO_RESERVE);
  bound.createMarket(MARKET, units("40"), T0 + YEAR);
  bound.increase(MARKET, units("10"));
  bound.increase(MARKET, 0n);
  vault.price = units("3");
  expectRevert(() => bound.increase(MARKET, units("1")), "SecurityBoundExceeded");
  assert.equal(bound.boundSharesOf(MARKET), units("50"));
  assert.equal(bound.hwm(), WAD, "a refused increase does not record the price it read");
  attack.value -= 1n;
  vault.price = PAR;
  expectRevert(() => bound.increase(MARKET, 0n), "SecurityBoundExceeded");
  expectRevert(() => bound.createMarket(2n, 1n, T0 + YEAR), "SecurityBoundExceeded");
  assert.equal(bound.boundSharesOf(2n), 0n, "a refused createMarket leaves no entry");
  assert.equal(bound.s1(), units("50"));
});

test("a bound sink snapshot restores the ledger, the sums and the mark", () => {
  const algebra = new IntegerAlgebra();
  const vault = new FakeVault(PAR);
  const bound = boundOf(algebra, vault, { value: units("1000000") });
  bound.createMarket(MARKET, units("100"), T0 + YEAR);
  const restore = bound.snapshot();
  vault.price = units("2");
  bound.increase(MARKET, units("7"));
  bound.createMarket(2n, units("1"), T0 + YEAR);
  bound.finalize(MARKET);
  restore();
  assert.equal(bound.boundSharesOf(MARKET), units("100"));
  assert.equal(bound.boundSharesOf(2n), 0n);
  assert.equal(bound.s1(), units("100"));
  assert.equal(bound.s2(), units("100") * (T0 + YEAR));
  assert.equal(bound.hwm(), WAD);
});

test("spec 4.3: a juror's unstake that would break the bound is refused, one that keeps it is allowed", () => {
  const algebra = new IntegerAlgebra();
  const attack = { value: units("100") };
  const bound = boundOf(algebra, new FakeVault(PAR), attack, ZERO_RESERVE);
  bound.createMarket(MARKET, units("50"), T0 + YEAR);
  bound.assertUnstakeAllowed();
  attack.value -= 1n; // the stake after the unstake no longer covers the bound
  assert.throws(() => bound.assertUnstakeAllowed(), UnstakeBreaksSecurity);
});

// ------------------------------------------------------------------------------------------------ the window cap (OQ-16 (b)), with the bounty engine wired in

interface BoundWorld<N> {
  algebra: Algebra<N>;
  engine: BountyEngine<N>;
  ledger: ShareLedger<N>;
  env: SimpleEnvironment;
  bound: SecurityBound<N>;
  vault: FakeVault;
  attack: { value: bigint };
  num(value: bigint): N;
  initial: Map<string, N>;
}

function boundWorld(kind: "integer" | "exact", params: BoundParams, maxPayout: bigint): BoundWorld<bigint> | BoundWorld<Rational> {
  const vault = new FakeVault(PAR);
  const attack = { value: units("1000000000") };
  const env = new SimpleEnvironment();
  env.addMarket(MARKET, CLOSE_AT);
  for (const who of [A, B, C, D]) env.forecasters.add(who);
  if (kind === "integer") {
    const algebra = new IntegerAlgebra();
    const ledger = new IntegerShareLedger(algebra);
    const bound = boundOf(algebra, vault, attack, params);
    const engine = new IntegerBounty(PARAMS, env, { ledger, bound, algebra });
    const initial = new Map<string, bigint>();
    for (const who of ALL_ACCOUNTS) {
      ledger.mint(who, FUNDS);
      initial.set(who, FUNDS);
    }
    bound.createMarket(MARKET, maxPayout, CLOSE_AT + 30n * DAY);
    return { algebra, engine, ledger, env, bound, vault, attack, num: (v) => v, initial };
  }
  const algebra = new ExactAlgebra();
  const ledger = new ExactShareLedger(algebra);
  const bound = boundOf(algebra, vault, attack, params);
  const engine = new ExactBounty(PARAMS, env, { ledger, bound });
  const initial = new Map<string, Rational>();
  for (const who of ALL_ACCOUNTS) {
    ledger.mint(who, Rational.of(FUNDS));
    initial.set(who, Rational.of(FUNDS));
  }
  bound.createMarket(MARKET, Rational.of(maxPayout), CLOSE_AT + 30n * DAY);
  return { algebra, engine, ledger, env, bound, vault, attack, num: (v) => Rational.of(v), initial };
}

function openWide<N>(world: BoundWorld<N>): void {
  world.engine.openBounty({
    marketId: MARKET,
    sender: S,
    now: T0,
    args: { b0Wad: units("0.50"), entryFeeWad: units("0.0002"), commitStarts: START.slice(0, 2), allowances: [units("40000"), units("30000")], escrow: xMin(units("0.50"), units("40000"), 2n), attributionURI: "ipfs://squat" },
  });
}

function commitWide<N>(world: BoundWorld<N>, who: string) {
  const e = world.engine;
  return () => e.commit({ marketId: MARKET, sender: who, now: commitTime(START[0]!), window: 1n, request: units("40000"), bandWad: units("1.0"), commitment: e.commitmentOf(MARKET, 1n, who, units("0.5"), saltOf(who, 1n)) });
}

for (const kind of ["integer", "exact"] as const) {
  test(`spec OQ-16 (b): three identities that each commit 40,000 with the widest band at b = 50% add 40,000 to the bound together, where each alone would add 80,000 (${kind} engine)`, () => {
    const world = boundWorld(kind, ZERO_RESERVE, units("10000")) as BoundWorld<never>;
    world.attack.value = units("100000"); // S1 may be at most 50,000
    openWide(world);
    const wide = world.engine.formulas.commitBound(world.num(units("40000")), world.num(units("1.0")));
    assert.equal(rational(world as unknown as World<never>, wide).toString(), String(units("80000")), "rule 11 as written: 80,000 for one identity");
    for (const who of [A, B, C]) commitWide(world, who)();
    assert.equal(rational(world as unknown as World<never>, world.bound.boundSharesOf(MARKET)).toString(), String(units("50000")), "10,000 of maxPayout and the window's 40,000 cap");
    assert.equal(rational(world as unknown as World<never>, world.engine.boundContribution(MARKET)).toString(), String(units("40000")));
    assert.equal(world.bound.holds(), true);
    // Under rule 11 as written the first commit alone would have counted 90,000 and been refused at this attack cost.
    assert.ok(units("90000") * 20_000n > units("100000") * 10_000n);
  });

  test(`spec 4.4: a commit that adds nothing to the counted amount is still checked, so I-12 holds after every commit (${kind} engine)`, () => {
    const world = boundWorld(kind, ZERO_RESERVE, units("10000")) as BoundWorld<never>;
    world.attack.value = units("100000");
    openWide(world);
    commitWide(world, A)();
    world.attack.value -= 1n; // now 50,000 of S1 is one base unit over what the attack cost covers
    expectRevert(() => commitWide(world, B)(), "SecurityBoundExceeded");
    assert.equal(world.engine.commitOf(MARKET, 1n, B), undefined, "the refused commit left nothing behind");
  });
}

for (const kind of ["integer", "exact"] as const) {
  test(`I-13: boundShares equals maxPayout plus the windows' counted bounds after every step of the rain example, and the four forecasts count 570 shares (${kind} engine)`, () => {
    const world = boundWorld(kind, ZERO_RESERVE, units("1000")) as BoundWorld<never>;
    const maxPayout = units("1000");
    let counted = Rational.ZERO;
    const asWorld = world as unknown as World<never>;
    // `runScenario` opens its own bounty with the market and the clock of the fixtures.
    runScenario(asWorld, { ...rainScenario(undefined), escrow: RAIN_X_MIN }, (label) => {
      const bound = rational(asWorld, world.bound.boundSharesOf(MARKET));
      const contribution = rational(asWorld, world.engine.boundContribution(MARKET));
      assert.equal(bound.toString(), contribution.add(Rational.of(maxPayout)).toString(), `I-13 after ${label}`);
      counted = contribution;
    });
    assert.equal(cents(counted), "570.00", "spec 4.3: the rain bounty's four forecasts count 570 shares");
    assert.equal(rational(asWorld, world.bound.s1()).toString(), counted.add(Rational.of(maxPayout)).toString());
  });
}

// ------------------------------------------------------------------------------------------------ one clock for the bound and the engine

test("the reserve reads the shared clock: with rho = 4% and times near 1.7e9 a valid commit passes, the reserve matches the hand value, and a bound whose clock stands still refuses it", () => {
  const NOW = 1_700_000_000n;
  const hardDeadline = NOW + 90n * DAY;
  const first = NOW + DAY;
  const commitAt = first + 1n;
  const algebra = new IntegerAlgebra();
  const ledger = new IntegerShareLedger(algebra);
  const env = new SimpleEnvironment();
  env.addMarket(MARKET, NOW + 60n * DAY);
  env.forecasters.add(A);
  env.forecasters.add(B);
  for (const who of [S, A, B]) ledger.mint(who, FUNDS);
  const vault = new FakeVault(PAR);
  // The hand value: S1 = 10,000 + 40,000 (the window's cap), S2 - now x S1 = S1 x (deadline - now), price 1.0.
  const s1 = units("50000");
  const reserve = (units("0.04") * s1 * (hardDeadline - commitAt) + WAD * YEAR - 1n) / (WAD * YEAR);
  const value = s1 + reserve;
  const attack = { value: 2n * value };
  const clock = new ModelClock();
  const bound = boundOf(algebra, vault, attack, BOUND_PARAMS, clock);
  clock.advanceTo(NOW);
  bound.createMarket(MARKET, units("10000"), hardDeadline);
  const engine = new IntegerBounty(PARAMS, env, { ledger, bound, algebra });
  engine.openBounty({ marketId: MARKET, sender: S, now: NOW, args: { b0Wad: units("0.50"), entryFeeWad: units("0.0002"), commitStarts: [first, first + 3n * DAY], allowances: [units("40000"), units("30000")], escrow: xMin(units("0.50"), units("40000"), 2n), attributionURI: "ipfs://clock" } });
  const commit = (who: string) => () => engine.commit({ marketId: MARKET, sender: who, now: commitAt, window: 1n, request: units("40000"), bandWad: units("1.0"), commitment: engine.commitmentOf(MARKET, 1n, who, units("0.5"), saltOf(who, 1n)) });
  // A stopped clock (still at the creation time of a second bound) puts the deadline 90 days out: the reserve is larger and the same commit is refused.
  const stuck = new ModelClock();
  const stuckBound = boundOf(algebra, vault, attack, BOUND_PARAMS, stuck);
  stuckBound.createMarket(MARKET, units("10000"), hardDeadline);
  assert.ok(stuckBound.reserve() > 0n);
  clock.advanceTo(commitAt);
  commit(A)();
  assert.equal(bound.boundSharesOf(MARKET), s1);
  assert.equal(bound.reserve(), reserve, "the reserve equals ceil(rho x S1 x (deadline - now) / (W x YEAR))");
  assert.equal(bound.valueAssets(), value);
  assert.equal(bound.holds(), true);
  attack.value -= 1n;
  expectRevert(() => commit(B)(), "SecurityBoundExceeded");
  attack.value += 1n;
  stuck.advanceTo(NOW);
  const wrong = boundOf(algebra, vault, { value: attack.value }, BOUND_PARAMS, stuck);
  wrong.createMarket(MARKET, units("10000"), hardDeadline);
  expectRevert(() => wrong.increase(MARKET, units("40000")), "SecurityBoundExceeded");
});

test("the clock source of the bound never goes backwards", () => {
  const clock = new ModelClock();
  clock.advanceTo(10n);
  assert.throws(() => clock.advanceTo(9n), { name: "ClockWentBackwards" });
  let t = 100n;
  const bound = new SecurityBound(new IntegerAlgebra(), BOUND_PARAMS, new FakeVault(PAR), () => units("1000000"), () => t);
  bound.createMarket(MARKET, units("1"), 1_000n);
  t = 50n;
  assert.throws(() => bound.reserve(), { name: "ClockWentBackwards" });
});

// ------------------------------------------------------------------------------------------------ a market that was never created

test("increase, decrease and finalize for a market that was never created throw, where a finalized market's calls do nothing", () => {
  const bound = boundOf(new IntegerAlgebra(), new FakeVault(PAR), { value: units("1000000") });
  assert.throws(() => bound.increase(9n, 1n), /never called/);
  assert.throws(() => bound.decrease(9n, 1n), /never called/);
  assert.throws(() => bound.finalize(9n), /never called/);
  bound.createMarket(MARKET, units("10"), T0 + YEAR);
  bound.finalize(MARKET);
  bound.increase(MARKET, 1n);
  bound.decrease(MARKET, 1n);
  bound.finalize(MARKET);
  assert.equal(bound.s1(), 0n);
  const restore = bound.snapshot();
  bound.createMarket(2n, units("1"), T0 + YEAR);
  restore();
  assert.throws(() => bound.increase(2n, 1n), /never called/, "a restored snapshot forgets a market created after it");
});

// ------------------------------------------------------------------------------------------------ the engine owns the time

function clockedWorld(attack: { value: bigint }) {
  const NOW = 1_700_000_000n;
  const hardDeadline = NOW + 90n * DAY;
  const first = NOW + DAY;
  const algebra = new IntegerAlgebra();
  const ledger = new IntegerShareLedger(algebra);
  const env = new SimpleEnvironment();
  env.addMarket(MARKET, NOW + 60n * DAY);
  env.forecasters.add(A);
  env.forecasters.add(B);
  for (const who of [S, A, B]) ledger.mint(who, FUNDS);
  const clock = new ModelClock();
  const bound = boundOf(algebra, new FakeVault(PAR), attack, BOUND_PARAMS, clock);
  const wanted = attack.value;
  attack.value = units("1000000000"); // the creation check runs with the clock at 0, where the reserve is large
  bound.createMarket(MARKET, units("10000"), hardDeadline);
  attack.value = wanted;
  const engine = new IntegerBounty(PARAMS, env, { ledger, bound, algebra, clock });
  const open = () => engine.openBounty({ marketId: MARKET, sender: S, now: NOW, args: { b0Wad: units("0.50"), entryFeeWad: units("0.0002"), commitStarts: [first, first + 3n * DAY], allowances: [units("40000"), units("30000")], escrow: xMin(units("0.50"), units("40000"), 2n), attributionURI: "ipfs://clock" } });
  const commit = (who: string, now: bigint) => engine.commit({ marketId: MARKET, sender: who, now, window: 1n, request: units("40000"), bandWad: units("1.0"), commitment: engine.commitmentOf(MARKET, 1n, who, units("0.5"), saltOf(who, 1n)) });
  return { NOW, hardDeadline, first, clock, bound, engine, open, commit };
}

test("the engine advances the shared clock itself: driven only through its own actions at times near 1.7e9, the reserve equals the hand value and a commit one unit short of the bound is refused", () => {
  const attack = { value: 0n };
  const w = clockedWorld(attack);
  const commitAt = w.first + 1n;
  const s1 = units("50000");
  const reserve = (units("0.04") * s1 * (w.hardDeadline - commitAt) + WAD * YEAR - 1n) / (WAD * YEAR);
  attack.value = 2n * (s1 + reserve);
  w.open();
  attack.value -= 1n;
  expectRevert(() => w.commit(A, commitAt), "SecurityBoundExceeded");
  attack.value += 1n;
  w.commit(A, commitAt);
  assert.equal(w.clock.now(), commitAt);
  assert.equal(w.bound.reserve(), reserve);
  assert.equal(w.bound.valueAssets(), s1 + reserve);
  assert.equal(w.bound.holds(), true);
});

test("a reverted action leaves the shared clock where it was, so a later valid action at an earlier time is not refused by the clock", () => {
  const attack = { value: units("1") }; // far too small: every commit reverts
  const w = clockedWorld(attack);
  w.open();
  assert.equal(w.clock.now(), w.NOW);
  expectRevert(() => w.commit(A, w.first + 500n), "SecurityBoundExceeded");
  assert.equal(w.clock.now(), w.NOW, "the revert restored the clock");
  attack.value = units("1000000");
  w.commit(B, w.first + 10n);
  assert.equal(w.clock.now(), w.first + 10n);
});

test("SecurityBound refuses a backward step of exactly one second", () => {
  let t = 1_000n;
  const bound = new SecurityBound(new IntegerAlgebra(), BOUND_PARAMS, new FakeVault(PAR), () => units("1000000"), () => t);
  bound.createMarket(MARKET, units("1"), 1_000_000n);
  bound.reserve();
  t = 999n;
  assert.throws(() => bound.reserve(), { name: "ClockWentBackwards" });
  t = 1_000n;
  bound.reserve();
});

test("the bound's record of finalized markets is snapshotted: a restore after a finalize brings the entry back, and a restore of a finalize made before the snapshot keeps it a no-op", () => {
  const bound = boundOf(new IntegerAlgebra(), new FakeVault(PAR), { value: units("1000000") });
  bound.createMarket(MARKET, units("10"), T0 + YEAR);
  const beforeFinalize = bound.snapshot();
  bound.finalize(MARKET);
  const afterFinalize = bound.snapshot();
  bound.createMarket(2n, units("1"), T0 + YEAR);
  bound.finalize(2n);
  afterFinalize();
  bound.increase(MARKET, 1n); // still a no-op: it was finalized before the snapshot
  assert.equal(bound.s1(), 0n);
  assert.throws(() => bound.increase(2n, 1n), /never called/, "market 2 was created after the snapshot, so the restore forgets it entirely");
  beforeFinalize();
  assert.equal(bound.s1(), units("10"), "restoring to before the finalize brings the entry back");
  bound.increase(MARKET, 1n);
  assert.equal(bound.s1(), units("10") + 1n);
});

// ------------------------------------------------------------------------------------------------ market duration and schedule shift (issue #61)

test("issue #61: createMarket refuses a hard deadline beyond the class duration by one second, and takes one exactly at it", () => {
  const clock = new ModelClock();
  clock.advanceTo(T0);
  const bound = boundOf(new IntegerAlgebra(), new FakeVault(PAR), { value: units("1000000") }, BOUND_PARAMS, clock);
  const limit = 30n * DAY;
  expectRevert(() => bound.createMarket(1n, units("1"), T0 + limit + 1n, limit), "InvalidSchedule");
  assert.equal(bound.boundSharesOf(1n), 0n, "a refused createMarket leaves no entry");
  bound.createMarket(1n, units("1"), T0 + limit, limit);
  assert.equal(bound.boundSharesOf(1n), units("1"));
  expectRevert(() => checkDuration(T0, T0 + limit + 1n, limit), "InvalidSchedule");
  checkDuration(T0, T0 + limit, limit);
});

test("issue #61: open is refused from the hard deadline on", () => {
  assert.equal(canOpen(999n, 1_000n), true);
  assert.equal(canOpen(1_000n, 1_000n), false);
  assert.equal(canOpen(2_000n, 1_000n), false);
});

test("issue #61: a rejected creation challenge shifts the schedule by the trading time lost, or cancels when the bound is passed", () => {
  const market = { openAt: 1_000n, closeAt: 5_000n, proposalDeadline: 6_000n, hardDeadline: 20_000n };
  // Before openAt, and exactly at it, nothing is lost.
  assert.deepEqual(rejectedCreationRuling(market, 0n, 900n, 20_000n), { kind: "open", schedule: market });
  assert.deepEqual(rejectedCreationRuling(market, 0n, 1_000n, 20_000n), { kind: "open", schedule: market });
  // 300 s late: everything moves 300 s later and the market opens now.
  assert.deepEqual(rejectedCreationRuling(market, 0n, 1_300n, 20_300n), {
    kind: "open",
    schedule: { openAt: 1_300n, closeAt: 5_300n, proposalDeadline: 6_300n, hardDeadline: 20_300n },
  });
  // One second short of the bound still shifts; at the bound plus one second the market is cancelled.
  assert.equal(rejectedCreationRuling(market, 0n, 1_300n, 20_300n).kind, "open");
  assert.deepEqual(rejectedCreationRuling(market, 0n, 1_300n, 20_299n), { kind: "cancel" });
});

test("issue #61: a shift adds the entry's shares x shift to S2 and checks nothing", () => {
  const bound = boundOf(new IntegerAlgebra(), new FakeVault(PAR), { value: units("1000000") });
  bound.createMarket(1n, units("100"), 1_000n);
  bound.increase(1n, units("10"));
  bound.shiftHardDeadline(1n, 300n);
  assert.equal(bound.s1(), units("110"));
  assert.equal(bound.s2(), units("110") * 1_300n);
  bound.decrease(1n, units("10"));
  assert.equal(bound.s2(), units("100") * 1_300n, "later calls use the shifted deadline");
  bound.finalize(1n);
  assert.equal(bound.s2(), 0n, "a cancelled or finalized market leaves with its shifted share-seconds");
  bound.shiftHardDeadline(1n, 5n);
  assert.equal(bound.s2(), 0n, "a shift for a market that has left does nothing");
});
