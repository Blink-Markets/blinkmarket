import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  BountyRevert,
  ClockWentBackwards,
  INVARIANT_IDS,
  MalformedCommitment,
  Overflow,
  Rational,
  ShadowMismatch,
  checkTrajectoryDrift,
  type Observation,
} from "../packages/mechanism-model/src/index.ts";
import { Prng, scenarioSeed } from "../scripts/q13/prng.ts";
import {
  COVERAGE_BRANCHES,
  ExpectationFailed,
  KNOWN_DIVERGENCE_CLASSES,
  PairWorld,
  Q13_ACCOUNTS,
  Q13_PARAMS,
  ScenarioFailure,
  coverageFloor,
  foldDigests,
  revertNameOf,
  runInvariantScenarios,
  runOneScenario,
  type RunReport,
  type RunState,
} from "../scripts/q13/scenarios.ts";
import { exitVerdict, parseArguments, progressLine } from "../scripts/q13/run-invariants.ts";
import {
  A,
  B,
  PARAMS,
  S,
  S2,
  MARKET,
  exactWorld,
  integerWorld,
  runScenario,
  units,
  type LogEntry,
  type Scenario,
} from "./mechanism-model-fixtures.ts";
import { PICKS, reportWith } from "./helpers/q13-scenarios.ts";

// Plan section 2.6: a seeded generator that reaches every branch of the list, so that a run which never reaches the
// interesting cases fails. This file runs 1,500 scenarios to keep `pnpm check` short; the 10^4 run is the CI job
// `q13-invariants` (`pnpm q13:invariants -- --scenarios 10000 --seed 1`), with every invariant on and both engines.

// ------------------------------------------------------------------------------------------------ the seeded generator

test("the PRNG is deterministic, and different seeds and different forks give different streams", () => {
  const draw = (prng: Prng, n = 8) => Array.from({ length: n }, () => prng.nextUint());
  assert.deepEqual(draw(new Prng(1n)), draw(new Prng(1n)));
  assert.notDeepEqual(draw(new Prng(1n)), draw(new Prng(2n)));
  const parent = new Prng(9n);
  const first = draw(parent.fork("a"));
  draw(parent, 50); // consuming the parent changes nothing about a fork
  assert.deepEqual(draw(parent.fork("a")), first);
  assert.notDeepEqual(draw(parent.fork("a")), draw(parent.fork("b")));
  assert.notEqual(scenarioSeed(1n, 0), scenarioSeed(1n, 1));
  assert.equal(scenarioSeed(1n, 7), scenarioSeed(1n, 7));
});

test("the PRNG ranges: below(n) is in [0, n), bigBelow and between cover their bounds, and the buckets are about even", () => {
  const prng = new Prng(5n);
  const buckets = new Array<number>(10).fill(0);
  for (let i = 0; i < 20_000; i++) {
    const v = prng.below(10);
    assert.ok(v >= 0 && v < 10 && Number.isInteger(v));
    buckets[v]!++;
  }
  for (const count of buckets) assert.ok(count > 1700 && count < 2300, `bucket ${count}`);
  const seen = new Set<bigint>();
  for (let i = 0; i < 400; i++) {
    const v = prng.between(5n, 8n);
    assert.ok(v >= 5n && v <= 8n);
    seen.add(v);
    assert.ok(prng.bigBelow(2n ** 96n) < 2n ** 96n);
  }
  assert.equal(seen.size, 4);
  assert.ok([...Array(200)].some(() => prng.bigBelow(2n ** 96n) > 2n ** 90n), "bigBelow reaches the top of its range");
  assert.throws(() => prng.below(0));
  assert.throws(() => prng.bigBelow(0n));
  assert.equal(prng.below(1), 0);
});

test("the PRNG has no source of nondeterminism and no method called random", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../scripts/q13/prng.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Math\.random|Date\.now|performance|crypto/);
  assert.equal(typeof (new Prng(1n) as unknown as Record<string, unknown>)["random"], "undefined");
});

// ------------------------------------------------------------------------------------------------ the 1,500-scenario run

const BIG_SCENARIOS = 1_500;
const BIG_FLOOR = coverageFloor(BIG_SCENARIOS);
let big: { report: RunReport; at300: RunState } | undefined;
/** The run, and its state after the first 300 scenarios, which is what a run of 300 reports. */
function bigRunWithState(): { report: RunReport; at300: RunState } {
  if (big === undefined) {
    const states: RunState[] = [];
    const report = runInvariantScenarios({ scenarios: BIG_SCENARIOS, seed: 1n, checkpointEvery: 300, onCheckpoint: (state) => states.push(JSON.parse(JSON.stringify(state)) as RunState) });
    assert.equal(states[0]!.done, 300);
    big = { report, at300: states[0]! };
  }
  return big;
}
const bigRun = (): RunReport => bigRunWithState().report;

/** A run of 150 scenarios at seed 7: its digest is recorded, and a second run must give the same report. */
let seedSeven: RunReport | undefined;
const seedSevenRun = (): RunReport => (seedSeven ??= runInvariantScenarios({ scenarios: 150, seed: 7n }));

const PLAN_BRANCHES = [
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
] as const;

test("the coverage floor lists every branch of plan section 2.6, and is 1,000 hits for a run of 10^4 scenarios or more", () => {
  for (const branch of PLAN_BRANCHES) assert.ok(COVERAGE_BRANCHES.includes(branch), branch);
  assert.equal(coverageFloor(10_000), 1000);
  assert.equal(coverageFloor(1_000_000), 1000);
  assert.ok(coverageFloor(100) < 1000 && coverageFloor(100) >= 1);
});

test("1,500 scenarios reach every coverage-floor branch at least 150 times, with no invariant violated on either engine", () => {
  const report = bigRun();
  assert.equal(BIG_FLOOR, 150);
  assert.equal(report.scenarios, BIG_SCENARIOS);
  assert.equal(report.floor, BIG_FLOOR);
  assert.deepEqual(report.belowFloor, []);
  for (const branch of COVERAGE_BRANCHES) assert.ok((report.coverage[branch] ?? 0) >= BIG_FLOOR, `${branch}: ${report.coverage[branch]}`);
  assert.ok(report.steps > 30_000, `${report.steps} steps`);
});

test("every invariant I-1 to I-25 was evaluated in the 1,500-scenario run", () => {
  const report = bigRun();
  for (const id of INVARIANT_IDS) assert.ok((report.invariants[id] ?? 0) > 0, `${id} was never evaluated`);
});

test("shadow checks were made at every rounding site the engine reaches, and the checker saw every one (I-23)", () => {
  const report = bigRun();
  assert.ok(report.shadow.checks > 15_000, `${report.shadow.checks} shadow checks`);
  assert.equal(report.shadow.seenByChecker, report.shadow.checks, "every shadow check of the integer engine reached the checker");
  for (const site of [
    "escrowRisk",
    "escrowReserve",
    "allowanceScale",
    "deposit",
    "fee",
    "boundCommit",
    "lockFull",
    "boundReveal",
    "baseline",
    "windowGain",
    "windowLoss",
    "closedBound",
    "windowMean",
    "windowCap",
    "lockPartial",
    "forfeit",
    "gainClaim",
    "sponsorShare",
  ])
    assert.ok((report.shadow.bySite[site] ?? 0) > 0, `${site} was never checked`);
});

test("the solvency guard never fires, and a model error never occurs, in the 1,500-scenario run", () => {
  const report = bigRun();
  assert.equal(report.solvencyGuard, 0);
  assert.ok(Object.keys(report.reverts).length > 5, "the generator provokes strategy reverts of many kinds");
  for (const name of ["NotForecaster", "AlreadyCommitted", "InvalidRequest", "WindowNotOpen", "NotRevealPhase", "BadPreimage", "WindowNotOver", "FundingClosed", "NotSettled", "MarketNotFinal", "NothingToClaim", "SecurityBoundExceeded"])
    assert.ok((report.reverts[name] ?? 0) > 0, `${name} was never provoked`);
});

test("integer-against-exact divergences are counted by class and not hidden, and only the four known rounding-edge classes occur", () => {
  const report = bigRun();
  assert.ok(report.divergence.scenarios >= 0);
  assert.equal(KNOWN_DIVERGENCE_CLASSES.length, 4);
  const allowed = new Set<string>(KNOWN_DIVERGENCE_CLASSES);
  for (const key of Object.keys(report.divergence.classes)) assert.ok(allowed.has(key), `unexpected divergence class ${key}`);
  const total = Object.values(report.divergence.classes).reduce((a, b) => a + b, 0);
  assert.ok(total >= report.divergence.scenarios, "every diverged scenario is counted in at least one class");
  assert.ok(report.divergence.scenarios < report.scenarios * 0.2, `${report.divergence.scenarios} of ${report.scenarios} scenarios diverged`);
  assert.equal(report.drift.scenarios + report.divergence.scenarios + report.drift.skipped, report.scenarios, "every scenario is either compared, diverged or skipped");
});

test("the trajectory drift of the integer engine stays within the derived bound in every comparable scenario, and the comparison is not vacuous", () => {
  const report = bigRun();
  assert.ok(report.drift.scenarios > 750, `${report.drift.scenarios} scenarios compared`);
  assert.ok(report.drift.maxAccountDrift > 0n, "the engines do differ");
  assert.ok(report.drift.maxAccountDrift <= report.drift.maxAccountBound);
  assert.ok(report.drift.maxRatio <= 1 && report.drift.maxRatio > 0);
  assert.ok(report.drift.maxBaselineDrift > 0n);
  assert.ok(report.drift.maxBaselineDrift <= report.drift.maxBaselineBound);
});

/** Records the steps per second of a checked integer-and-exact run, and holds a loose floor. */
function recordBenchmark(t: TestContext, report: RunReport, seconds: number): void {
  const stepsPerSecond = Math.round(report.steps / seconds);
  t.diagnostic(`${report.steps} steps in ${seconds.toFixed(2)} s: ${stepsPerSecond} steps per second (integer and exact engine, every invariant on both)`);
  mkdirSync("tmp/q13", { recursive: true });
  writeFileSync("tmp/q13/benchmark-invariants.json", `${JSON.stringify({ scenarios: report.scenarios, seed: String(report.seed), steps: report.steps, seconds: Number(seconds.toFixed(3)), stepsPerSecond }, null, 2)}\n`);
  assert.ok(report.steps > 1000);
  assert.ok(stepsPerSecond > 200, `${stepsPerSecond} steps per second is below the loose floor of 200`);
}

test("the first scenario index of each divergence class is reported, and it replays that class", (t) => {
  // Another seed than the 1,500-scenario run, so these 400 scenarios are checked too. The run is also the benchmark.
  const scenarios = 400;
  const started = performance.now();
  const report = runInvariantScenarios({ scenarios, seed: 3n, first: 50 });
  recordBenchmark(t, report, (performance.now() - started) / 1000);
  assert.deepEqual(Object.keys(report.divergence.first).sort(), Object.keys(report.divergence.classes).sort());
  assert.ok(Object.keys(report.divergence.first).length > 0, "this run diverges");
  for (const [key, index] of Object.entries(report.divergence.first)) {
    assert.ok(index >= 50 && index < 450, `${key} first seen at ${index}, outside the run`);
    const replay = runInvariantScenarios({ scenarios: 1, seed: 3n, first: index });
    assert.ok((replay.divergence.classes[key] ?? 0) > 0, `scenario ${index} shows ${key}`);
  }
});

// ------------------------------------------------------------------------------------------------ the command line gate

test("the command line exits 1 on a divergence class that is not known, and names the class and its first index", () => {
  const known = KNOWN_DIVERGENCE_CLASSES[0]!;
  assert.deepEqual(exitVerdict(reportWith({ [known]: 3 }, { [known]: 7 })), { code: 0, messages: [] });
  const bad = exitVerdict(reportWith({ [known]: 3, "claim:ok>Overflow": 2 }, { [known]: 7, "claim:ok>Overflow": 12 }));
  assert.equal(bad.code, 1);
  assert.equal(bad.messages.length, 1);
  assert.match(bad.messages[0]!, /claim:ok>Overflow/);
  assert.match(bad.messages[0]!, /index 12/);
  assert.doesNotMatch(bad.messages[0]!, new RegExp(known));
  const floor = exitVerdict(reportWith({}, {}, ["forfeit"]));
  assert.equal(floor.code, 1);
  assert.match(floor.messages[0]!, /forfeit/);
});

test("exitVerdict takes the params of the run: the step class is exit 0 at the picks and exit 1 without params or at a flat step", () => {
  const step = "addEscrow:InvalidAllowance>ok";
  const report = reportWith({ [step]: 2 }, { [step]: 9 });
  assert.deepEqual(exitVerdict(report, PICKS), { code: 0, messages: [] });
  const bare = exitVerdict(report);
  assert.equal(bare.code, 1);
  assert.match(bare.messages[0]!, /addEscrow:InvalidAllowance>ok/);
  assert.equal(exitVerdict(report, { ...PICKS, minAllowanceStepBps: 0n }).code, 1);
});

test("the progress line gives the done count, the elapsed seconds and the estimated seconds left, and the run reports it every N scenarios without changing the report", () => {
  assert.equal(progressLine(10_000, 1_000_000, 50), "progress 10000 of 1000000 scenarios, 50.0 s elapsed, about 4950 s left");
  assert.equal(progressLine(1_000_000, 1_000_000, 4_000), "progress 1000000 of 1000000 scenarios, 4000.0 s elapsed, about 0 s left");
  const done: number[] = [];
  const quiet = runInvariantScenarios({ scenarios: 25, seed: 2n });
  const loud = runInvariantScenarios({ scenarios: 25, seed: 2n, progressEvery: 10, onProgress: (n) => done.push(n) });
  assert.deepEqual(done, [10, 20]);
  assert.deepEqual(loud, quiet);
});

// ------------------------------------------------------------------------------------------------ the fourth class, by hand

// `claim:ok>NothingToClaim`: after addEscrow the exact window-1 quotient lands on the report grid while the floored
// integer allowance makes the integer ceil add one unit, so the exact baseline b_2 is on the grid and the integer one is a
// unit lower. On an INVALID outcome a window-2 forecaster reporting the exact baseline is flat on the exact engine and
// gets a 10-unit lock back on the integer engine. A rounding edge of under one unit, not a model error.
test("claim:ok>NothingToClaim is a rounding edge: the integer engine returns a 10-unit lock the exact engine does not, and the drift stays under one unit", () => {
  const jPrime = 10n ** 13n + 1n;
  const added = 100_000n * jPrime;
  const b0 = units("0.50");
  const baselineGrid = b0 - 3n * 10n ** 14n;
  const scenario: Scenario = {
    b0,
    phi: units("0.001"),
    allowances: [10n ** 20n, 5n * 10n ** 19n],
    escrow: 3n * 10n ** 22n,
    sponsor: S,
    coSponsors: [{ who: S2, amount: added }],
    participants: [
      { who: A, window: 1n, request: 3n * 10n ** 17n + jPrime, band: units("0.3"), report: units("0.40") },
      { who: B, window: 2n, request: units("10"), band: units("0.2"), report: baselineGrid },
    ],
    outcome: "INVALID",
  };
  const integer = integerWorld(PARAMS);
  const exact = exactWorld(PARAMS);
  const integerLog = runScenario(integer, scenario);
  const exactLog = runScenario(exact, scenario);
  const entry = <N>(log: LogEntry<N>[], label: string): LogEntry<N> => log.find((l) => l.label === label)!;
  const baselineAfter = <N>(log: LogEntry<N>[]): N => (entry(log, "close:1").events.find((e) => e.name === "WindowClosed") as unknown as { baselineAfterWad: N }).baselineAfterWad;

  const integerClaim = entry(integerLog, `claim:${B}`);
  assert.equal(integerClaim.reverted, undefined);
  assert.equal((integerClaim.events[0] as unknown as { amount: bigint }).amount, 10n);
  assert.equal(entry(exactLog, `claim:${B}`).reverted, "NothingToClaim");

  assert.equal(baselineAfter(integerLog), 499_699_999_999_999_999n);
  assert.equal(baselineAfter(exactLog).equals(Rational.of(499_700_000_000_000_000n)), true);

  const balances = <N>(world: typeof integer | typeof exact) => new Map<string, N>(world.ledger.accounts().map((account: string) => [account, world.ledger.balanceOf(account) as N] as const));
  const drift = checkTrajectoryDrift({
    integer: { views: new Map([[MARKET, integer.engine.bountyOf(MARKET)]]), balances: balances<bigint>(integer) },
    exact: { views: new Map([[MARKET, exact.engine.bountyOf(MARKET)]]), balances: balances<Rational>(exact) },
    escrowHistory: new Map([[MARKET, [scenario.escrow, scenario.escrow + added]]]),
    params: PARAMS,
  });
  assert.ok(drift.maxAccountDrift.lt(Rational.of(1n)), `account drift ${drift.maxAccountDrift} is under one unit`);
  assert.ok(drift.maxAccountDrift.gt(Rational.ZERO), "the engines do differ here");
  assert.ok(drift.maxRatio <= 1, "and within the derived bound");
});

// ------------------------------------------------------------------------------------------------ reproducibility

test("a seeded run is reproducible: the same seed gives the same report, and a different seed a different one", () => {
  const a = seedSevenRun();
  const b = runInvariantScenarios({ scenarios: 150, seed: 7n });
  assert.deepEqual(a, b);
  assert.match(a.digest, /^[0-9a-f]{16}$/);
  const c = runInvariantScenarios({ scenarios: 150, seed: 8n });
  assert.notEqual(a.digest, c.digest);
  assert.notDeepEqual(a.coverage, c.coverage);
});

test("one scenario can be replayed alone from the seed and its index, and the run's digest is the fold of its scenarios' digests", () => {
  const whole = runInvariantScenarios({ scenarios: 12, seed: 3n });
  const parts = Array.from({ length: 12 }, (_, index) => runOneScenario(3n, index, {}));
  assert.equal(foldDigests(parts.map((p) => p.digest)), whole.digest);
  const tail = runInvariantScenarios({ scenarios: 4, seed: 3n, first: 8 });
  assert.equal(foldDigests(parts.slice(8).map((p) => p.digest)), tail.digest);
  assert.equal(runOneScenario(3n, 5, {}).digest, parts[5]!.digest);
});

test("the digest is a running fold: the fold of the first part, continued over the rest, is the digest of the whole", () => {
  const parts = Array.from({ length: 12 }, (_, index) => runOneScenario(3n, index, {}).digest);
  const head = foldDigests(parts.slice(0, 5));
  assert.equal(foldDigests(parts.slice(5), head), foldDigests(parts));
  assert.equal(foldDigests([], head), head, "an empty continuation leaves the digest as it was");
});

// A run that stops after a checkpoint and continues from it (the saved state goes through JSON, as a file would) reports exactly what an
// uninterrupted run reports: every counter, the largest drifts, the first index of each class, the floor and the digest.
test("a run interrupted after a checkpoint and resumed from its JSON gives the same report and digest as an uninterrupted run", () => {
  for (const options of [{ scenarios: 36, seed: 5n }, { scenarios: 30, seed: 9n, first: 4 }, { scenarios: 12, seed: 5n, exact: false }]) {
    const whole = runInvariantScenarios(options);
    const saved: string[] = [];
    const doneAt: number[] = [];
    assert.throws(
      () =>
        runInvariantScenarios({
          ...options,
          checkpointEvery: 10,
          onCheckpoint: (state) => {
            saved.push(JSON.stringify(state));
            doneAt.push(state.done);
            if (saved.length === 1) throw new Error("interrupted");
          },
        }),
      /interrupted/,
    );
    assert.deepEqual(doneAt, [10].filter((n) => n < options.scenarios), "the first checkpoint is after 10 scenarios (none is written at the end of a run)");
    if (saved.length === 0) continue;
    const resumed = runInvariantScenarios({ ...options, resume: JSON.parse(saved[0]!) });
    assert.deepEqual(resumed, whole);
    assert.equal(resumed.digest, whole.digest);
  }
});

test("a run resumed twice (three parts) still gives the digest and the report of the uninterrupted run, and later checkpoints continue the count", () => {
  const options = { scenarios: 30, seed: 5n } as const;
  const whole = runInvariantScenarios(options);
  const states: RunState[] = [];
  runInvariantScenarios({ ...options, checkpointEvery: 10, onCheckpoint: (state) => states.push(JSON.parse(JSON.stringify(state)) as RunState) });
  assert.deepEqual(states.map((s) => s.done), [10, 20], "a checkpoint every 10 scenarios, none at the end");
  const later: number[] = [];
  const fromFirst = runInvariantScenarios({ ...options, resume: states[0]!, checkpointEvery: 10, onCheckpoint: (state) => later.push(state.done) });
  assert.deepEqual(later, [20], "a resumed run's checkpoints count from the start of the whole run");
  assert.deepEqual(fromFirst, whole);
  assert.deepEqual(runInvariantScenarios({ ...options, resume: states[1]! }), whole);
});

// At Q13_PARAMS no run has a step-rounding divergence, so the counter of the verified step edges is 0 in every test above. With a minimum
// allowance step it is not: seed 1 gives 3 verified edges in the first 100 scenarios and 13 in 200. The solvency guard stays 0 at these
// params (also in 400 scenarios), so its equality is checked here only as a zero.
test("a resume at params that give step-rounding divergences carries the verified step edges: the same count as an uninterrupted run", () => {
  const options = { scenarios: 200, seed: 1n, params: { ...Q13_PARAMS, minAllowanceStepBps: 300n, maxWindows: 12n } } as const;
  const whole = runInvariantScenarios(options);
  assert.ok(whole.divergence.stepEdgesVerified > 0, `the run has verified step edges: ${whole.divergence.stepEdgesVerified}`);
  const states: RunState[] = [];
  assert.throws(
    () =>
      runInvariantScenarios({
        ...options,
        checkpointEvery: 100,
        onCheckpoint: (state) => {
          states.push(JSON.parse(JSON.stringify(state)) as RunState);
          throw new Error("interrupted");
        },
      }),
    /interrupted/,
  );
  assert.equal(states[0]!.done, 100);
  assert.ok(states[0]!.stepEdgesVerified > 0 && states[0]!.stepEdgesVerified < whole.divergence.stepEdgesVerified, "the checkpoint holds part of the count, and the resumed part adds the rest");
  const resumed = runInvariantScenarios({ ...options, resume: states[0]! });
  assert.equal(resumed.divergence.stepEdgesVerified, whole.divergence.stepEdgesVerified);
  assert.equal(resumed.solvencyGuard, whole.solvencyGuard);
  assert.deepEqual(resumed, whole);
});

test("a resume state of another run is refused: another seed, first index, scenario count, a state past the end, or a malformed one", () => {
  const states: RunState[] = [];
  runInvariantScenarios({ scenarios: 20, seed: 5n, checkpointEvery: 10, onCheckpoint: (state) => states.push(JSON.parse(JSON.stringify(state)) as RunState) });
  const state = states[0]!;
  assert.throws(() => runInvariantScenarios({ scenarios: 20, seed: 6n, resume: state }), /seed/);
  assert.throws(() => runInvariantScenarios({ scenarios: 20, seed: 5n, first: 1, resume: state }), /first/);
  assert.throws(() => runInvariantScenarios({ scenarios: 20, seed: 5n, exact: false, resume: state }), /exact/);
  assert.throws(() => runInvariantScenarios({ scenarios: 20, seed: 5n, keccak: true, resume: state }), /keccak/);
  assert.throws(() => runInvariantScenarios({ scenarios: 8, seed: 5n, resume: state }), /past the end/);
  assert.throws(() => runInvariantScenarios({ scenarios: 20, seed: 5n, resume: { ...state, digest: "zz" } }), /malformed/);
  assert.throws(() => runInvariantScenarios({ scenarios: 20, seed: 5n, resume: { ...state, coverage: undefined } as unknown as RunState }), /malformed/);
});

test("a run without the exact engine reaches the same integer states, and with real keccak commitments reaches the same coverage counters", () => {
  const both = runInvariantScenarios({ scenarios: 60, seed: 11n });
  const integerOnly = runInvariantScenarios({ scenarios: 60, seed: 11n, exact: false });
  assert.deepEqual(integerOnly.coverage, both.coverage);
  assert.equal(integerOnly.steps, both.steps);
  const keccak = runInvariantScenarios({ scenarios: 20, seed: 11n, keccak: true });
  const packed = runInvariantScenarios({ scenarios: 20, seed: 11n });
  assert.deepEqual(keccak.coverage, packed.coverage);
});

// ------------------------------------------------------------------------------------------------ harness bugs and divergences are explicit

test("a model error is a harness bug: it is rethrown, and only a BountyRevert is a strategy revert", () => {
  assert.equal(revertNameOf(new BountyRevert("NoBounty")), "NoBounty");
  for (const error of [new ClockWentBackwards("x"), new MalformedCommitment("x"), new ShadowMismatch("x"), new Overflow("x"), new RangeError("x"), new Error("x")])
    assert.throws(() => revertNameOf(error), (thrown) => thrown === error, error.name);
});

function findAddEscrowDivergence(): { b1: bigint; added: bigint } {
  const b0 = 5n * 10n ** 17n;
  const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
  const xMin = (b1: bigint) => ceil(b1 * (b0 * b0), 10n ** 36n) + ceil(2n * b1, 10n ** 18n);
  // B_1 just below a multiple of W / 2 makes the reserve term of X_min round up by almost a whole unit, so X_min is nearly tight.
  for (let i = 1n; i < 4_000n; i++) {
    const b1 = 2n * 10n ** 20n - i;
    const added = 10n ** 18n + i * 12_345_678_901n;
    const x = xMin(b1);
    const scaled = (b1 * (x + added)) / x;
    if (xMin(scaled) > x + added) return { b1, added };
  }
  throw new Error("no divergence found");
}

test("an addEscrow onto X = X_min that only the integer engine refuses is counted as a divergence, and the exact engine stops following", () => {
  const { b1, added } = findAddEscrowDivergence();
  const pair = new PairWorld({});
  const now = 1_000_000n;
  const day = 86_400n;
  pair.addMarket(1n, now + 60n * day);
  const sponsor = Q13_ACCOUNTS.sponsors[0]!;
  const b0 = 5n * 10n ** 17n;
  const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
  const escrow = ceil(b1 * (b0 * b0), 10n ** 36n) + ceil(2n * b1, 10n ** 18n);
  pair.step(
    { type: "openBounty", marketId: 1n, sender: sponsor, now, args: { b0Wad: b0, entryFeeWad: Q13_PARAMS.minEntryFeeWad, commitStarts: [now + 10n * day], allowances: [b1], escrow, attributionURI: "ipfs://x" } },
    { kind: "ok" },
  );
  const outcome = pair.step({ type: "addEscrow", marketId: 1n, sender: Q13_ACCOUNTS.sponsors[1]!, now: now + day, amount: added }, { kind: "either", names: ["InsufficientEscrow", "InvalidAllowance"] });
  assert.equal(outcome.integer, "InsufficientEscrow");
  assert.equal(outcome.exact, "ok");
  assert.equal(pair.diverged, true);
  assert.deepEqual(pair.divergences.map((d) => ({ ...d })), [{ action: "addEscrow", integer: "InsufficientEscrow", exact: "ok", step: 1 }]);
  assert.equal(pair.exact?.stopped, true, "the exact engine no longer follows once the two differ");
  pair.step({ type: "vote", marketId: 1n, voter: Q13_ACCOUNTS.bystander }, { kind: "ok" });
  assert.equal(pair.divergences.length, 1);
});

test("an expectation that the integer engine does not meet is a harness failure, not a revert to count", () => {
  const pair = new PairWorld({});
  pair.addMarket(1n, 61n * 86_400n + 1_000_000n);
  assert.throws(
    () => pair.step({ type: "commit", marketId: 1n, sender: Q13_ACCOUNTS.forecasters[0]!, now: 1_000_000n, window: 1n, request: 1n, bandWad: 10n ** 14n, commitment: `0x${"11".repeat(32)}` }, { kind: "ok" }),
    ExpectationFailed,
  );
  assert.throws(
    () => pair.step({ type: "claim", marketId: 1n, window: 1n, forecaster: Q13_ACCOUNTS.forecasters[0]! }, { kind: "revert", names: ["NotSettled"] }),
    ExpectationFailed,
    "NoBounty is not the NotSettled the step expected",
  );
});

test("an invariant violation inside a scenario carries the seed and index that replay it in one line", () => {
  const corrupt = (o: Observation<bigint>, scenario: number): Observation<bigint> =>
    scenario === 2 && o.step === 5 && o.bounty ? { ...o, balances: new Map([...o.balances].map(([a, v]) => [a, a === Q13_ACCOUNTS.bystander ? v + 1n : v] as const)) } : o;
  assert.throws(
    () => runInvariantScenarios({ scenarios: 5, seed: 4n, mutate: corrupt }),
    (error: unknown) => {
      assert.ok(error instanceof ScenarioFailure);
      assert.equal(error.index, 2);
      assert.equal(error.seed, 4n);
      assert.match(error.reproduce, /--scenarios 1 --seed 4 --first 2/);
      assert.match(error.message, /I-22/);
      return true;
    },
  );
});

test("I-12 reads an attack cost derived from the scenario's ceiling, so a sink that lets the total pass its ceiling is caught", () => {
  const unlimited = Rational.of(2n ** 200n);
  let limitedReadings = 0;
  const pass = (o: Observation<bigint>): Observation<bigint> => {
    // A total at its ceiling is allowed, so a limited reading must have value x 20,000 <= attack cost x 10,000.
    if (o.security && !o.security.attackCost.equals(unlimited)) {
      limitedReadings++;
      assert.ok(o.security.value.mul(Rational.of(o.security.multipleBps)).lte(o.security.attackCost.mul(Rational.of(10_000n))), "the sink's ceiling is the largest total I-12 allows");
    }
    return o;
  };
  runInvariantScenarios({ scenarios: 200, seed: 1n, mutate: pass });
  assert.ok(limitedReadings > 0, "some scenarios set a ceiling, and their reading carries a finite attack cost");
  // The same reading with the total pushed past its ceiling (a sink that failed to refuse) breaks I-12.
  const overCeiling = (o: Observation<bigint>): Observation<bigint> =>
    o.security && !o.security.attackCost.equals(unlimited) ? { ...o, security: { ...o.security, value: o.security.attackCost } } : o;
  assert.throws(
    () => runInvariantScenarios({ scenarios: 200, seed: 1n, mutate: overCeiling }),
    (error: unknown) => {
      assert.ok(error instanceof ScenarioFailure);
      assert.match(error.message, /I-12/);
      return true;
    },
  );
});

test("the command line: --scenarios, --seed, --first, a leading -- and the flags for the engines", () => {
  assert.deepEqual(parseArguments(["--scenarios", "10000", "--seed", "1"]), { scenarios: 10_000, seed: 1n, first: 0, exact: true, keccak: false });
  assert.deepEqual(parseArguments(["--", "--scenarios", "5", "--seed", "0x10", "--first", "3", "--no-exact", "--keccak"]), { scenarios: 5, seed: 16n, first: 3, exact: false, keccak: true });
  assert.throws(() => parseArguments(["--scenarios", "-1"]), /scenarios/);
  assert.throws(() => parseArguments(["--scenarios", "x"]), /scenarios/);
  assert.throws(() => parseArguments(["--seed"]), /seed/);
  assert.throws(() => parseArguments(["--bogus"]), /bogus/);
});

// ------------------------------------------------------------------------------------------------ the params seam

// Task 9, G3 at the picks: the generator draws every plan, time and amount from the params of the run, and the default stays the
// recorded stream. The digests below were recorded from the generator before the seam existed.

test("at Q13_PARAMS (the default) the generator draws the recorded stream: the digests and counts recorded before the seam are unchanged", () => {
  const a = bigRunWithState().at300;
  assert.deepEqual([a.digest, a.steps], ["d288a2ae2572aed1", 20_770]);
  assert.deepEqual([a.coverage["windows:24"], a.coverage["fill:zero"], a.coverage["escrow:coSponsor"]], [30, 1444, 138]);
  const b = seedSevenRun();
  assert.deepEqual([b.digest, b.steps], ["c8503d73eccb3c11", 10_764]);
  // Naming Q13_PARAMS is the same run as naming nothing.
  assert.deepEqual(runInvariantScenarios({ scenarios: 60, seed: 1n, params: Q13_PARAMS }), runInvariantScenarios({ scenarios: 60, seed: 1n }));
});
