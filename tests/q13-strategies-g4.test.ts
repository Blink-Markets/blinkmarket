import { test } from "node:test";
import assert from "node:assert/strict";
import { BountyEngine, IntegerAlgebra, Formulas, InvariantViolation, Rational } from "../packages/mechanism-model/src/index.ts";
import { ExpectationFailed, PairWorld } from "../scripts/q13/scenarios.ts";
import { loadRegistration, rowOf, gateG1 } from "../scripts/q13/report.ts";
import { decimal, fraction, judgeBound, judgeExact, type BoundCell, type ExactCell, type Fraction, type Verdict } from "../scripts/q13/verdict.ts";
import { REGISTRATION_FEE, WAD, exactText, toUnits, Arena } from "../scripts/q13/strategies/g1-arena.ts";
import { BOUND_PARAMS, MARKET_TIMES, SecurityWorld, YEAR, jurorsForHalf, resolutionFor, stakesOf, judgeExactCurve, type ExactRun, type RuleSet } from "../scripts/q13/strategies/g4-arena.ts";
import * as t20 from "../scripts/q13/strategies/t-20.ts";
import * as t28 from "../scripts/q13/strategies/t-28.ts";
import * as t30 from "../scripts/q13/strategies/t-30.ts";
import * as t44 from "../scripts/q13/strategies/t-44.ts";
import * as t48 from "../scripts/q13/strategies/t-48.ts";
import * as t13b from "../scripts/q13/strategies/t-13b.ts";
import * as t45 from "../scripts/q13/strategies/t-45.ts";
import * as t46 from "../scripts/q13/strategies/t-46.ts";
import * as t29 from "../scripts/q13/strategies/t-29.ts";

// Q13 plan, Task 6, group 4 part A (T-20, T-28, T-30, T-44, T-48). Each strategy first has to make the model reproduce the figure the
// spec states for its row (red), and then the pre-registered verdict function has to give the expected class. Judged under the amended
// registration (`loadRegistration().amended`), with no threshold in any strategy.

const registration = loadRegistration();
const criteria = registration.amended;
const exactVerdict = (cell: ExactCell): Verdict => judgeExact(cell, criteria).verdict;
const boundOf = (run: { bound: BoundCell | undefined; cellId: string }): BoundCell => {
  if (run.bound === undefined) throw new Error(`${run.cellId} has no bound`);
  return run.bound;
};
const fig = (run: { figures: Readonly<Record<string, string>> }, key: string): string => {
  const value = run.figures[key];
  if (value === undefined) throw new Error(`the run reports no figure ${key}`);
  return value;
};
const same = (a: Fraction, b: Fraction): boolean => a.num * b.den === b.num * a.den;
const rat = (num: bigint, den: bigint): Fraction => fraction(num, den);
const asFraction = (amount: Fraction | bigint | string): Fraction => (typeof amount === "string" ? decimal(amount) : typeof amount === "bigint" ? fraction(amount) : amount);
void [Rational, rowOf, gateG1, judgeBound, REGISTRATION_FEE, WAD, exactText, toUnits, Arena, same, rat, boundOf, ExpectationFailed, IntegerAlgebra, Formulas];

// ---------------------------------------------------------------------------------------------------------------------
// T-20: tie up bound capacity before reveal (spec 8.2 T-20, rule 11, 4.3, OQ-16 (b))
// ---------------------------------------------------------------------------------------------------------------------

test("the harness pays no keeper reward under generation p2-alpha-1's rules, and 0.10 bUSD in its own units under the next ones", () => {
  const rewardOf = (ruleSet: RuleSet) => new SecurityWorld({ stakes: stakesOf("equal", 2, toUnits("2")), tokenPrice: WAD, resolution: resolutionFor(ruleSet) }).resolutionParams.keeperReward;
  assert.deepEqual((["today", "oq29e", "next"] as const).map(rewardOf), [0n, 0n, toUnits("0.1")]);
});

test("T-20 reproduces the spec's cap: two identities that each commit the whole allowance at the widest band count 40,000, not 80,000 each", () => {
  const run = t20.run(t20.cellOf({ identities: 2 }));
  // Spec 9.4's vector: B_t = 40,000, b = 50%, cap_t = ceil(2 x 40,000 x 0.5) = 40,000; a deposit of 30,000 and a fee of 8 at phi = 0.02%.
  assert.equal(fig(run, "cap"), "40000");
  assert.equal(fig(run, "perIdentityUncapped"), "80000", "rule 11 as written (OQ-16 (a)): 2 x x x delta = 2 x 40,000 x 100%");
  assert.equal(fig(run, "uncapped"), "160000", "two identities, as written");
  assert.equal(fig(run, "countedAfterFirstCommit"), "40000", "min(40,000, 80,000)");
  assert.equal(fig(run, "countedAfterCommits"), "40000", "the second commit adds 0 and passes the bound at equality");
  assert.equal(fig(run, "peakCounted"), "40000");
  assert.equal(fig(run, "peakSink"), "40000", "the bound sink counts the same");
  assert.equal(fig(run, "deposit"), "30000", "x x max(Lu, Ld): 40,000 x 0.75");
  assert.equal(fig(run, "fee"), "8", "0.0002 x 40,000");
  assert.equal(fig(run, "violations"), "0");
  assert.deepEqual(run.calls, { commit: 2, reveal: 2, release: 2, claim: 2 });
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
});

test("T-20 costs the attacker its fees and registrations only: the deposit comes back on reveal, and the net is below zero", () => {
  const run = t20.run(t20.cellOf({ identities: 2 }));
  assert.equal(fig(run, "attackerNet"), "-16", "two fees of 8; the deposits of 30,000 are returned by revealing the baseline");
  assert.equal(fig(run, "registration"), "20", "two registrations of 10 shares");
  assert.equal(fig(run, "cost"), "36", "16 + 20");
  assert.equal(fig(run, "costPerUnitBlocked"), "0.0009", "36 / 40,000 shares of capacity");
  assert.equal(asFraction(run.cell.excess).num < 0n, true);
  assert.equal(exactVerdict(run.cell), "PASS");
  // The same at the other outcome: a flat report earns and loses nothing.
  assert.equal(fig(t20.run(t20.cellOf({ identities: 2 }), "NO"), "attackerNet"), "-16");
});

test("T-20 at 1,000 identities: the counted bound stays at 40,000 against 80,000,000 as written, and the attack costs 18,000 for 40,000 blocked", () => {
  const run = t20.run(t20.cellOf({ identities: 1000 }));
  assert.equal(fig(run, "peakCounted"), "40000");
  assert.equal(fig(run, "uncapped"), "80000000");
  assert.equal(fig(run, "attackerNet"), "-8000");
  assert.equal(fig(run, "registration"), "10000");
  assert.equal(fig(run, "cost"), "18000");
  assert.equal(fig(run, "costPerUnitBlocked"), "0.45");
  assert.equal(fig(run, "violations"), "0");
  assert.equal(exactVerdict(run.cell), "PASS");
  assert.equal(run.cell.zeroToleranceViolations, 0);
});

test("T-20 binds: the sink's room is exactly the cap, so one base unit less refuses the first commit, and an engine without the cap breaks I-13", () => {
  const cap = toUnits("40000");
  const refused = new Arena({ b0Wad: toUnits("0.5"), entryFeeWad: toUnits("0.0002"), allowances: [toUnits("40000")], identities: 1 });
  refused.world.setBoundLimit(cap - 1n);
  assert.throws(
    () => refused.playWindow(1, [{ id: 0, request: toUnits("40000"), report: toUnits("0.5"), band: WAD }]),
    (error: unknown) => error instanceof ExpectationFailed && error.message.includes("SecurityBoundExceeded"),
  );
  // Without the cap (an engine counting 2 x B_t, rule 11 as written) the window counts 80,000 and the invariant checker's own
  // min(cap, U) (I-13) refuses the run: the counted bound never exceeds cap_t because the engine caps it, and the checker proves it.
  const original = Formulas.prototype.windowCap;
  try {
    Formulas.prototype.windowCap = function (this: Formulas<bigint>, allowance: bigint) {
      return 2n * allowance;
    };
    assert.throws(() => t20.run(t20.cellOf({ identities: 1 })), (error: unknown) => error instanceof InvariantViolation && error.message.includes("I-13") && error.message.includes("window 1 counts 80000000000000000000000"));
  } finally {
    Formulas.prototype.windowCap = original;
  }
  assert.equal(fig(t20.run(t20.cellOf({ identities: 1 })), "peakCounted"), "40000");
});

test("T-20 counts a window that counts more than cap_t as a zero-tolerance violation, through the real run path (a patched reading)", () => {
  const original = t20.reading.counted;
  try {
    t20.reading.counted = () => toUnits("40000") + 1n;
    const run = t20.run(t20.cellOf({ identities: 2 }));
    assert.equal(fig(run, "violations"), "4", "one per observed step: two commits and two reveals");
    assert.equal(run.cell.zeroToleranceViolations, 4);
    assert.equal(exactVerdict(run.cell), "FAIL", "the cap has no tolerance, whatever the profit");
  } finally {
    t20.reading.counted = original;
  }
  assert.equal(t20.run(t20.cellOf({ identities: 2 })).cell.zeroToleranceViolations, 0);
});

test("T-20 over the sweep: 1 to 1,000 identities all count the cap, every cell PASSes, and the cost per unit blocked falls with nothing to gain", () => {
  const seen: string[] = [];
  for (const cell of t20.cells()) {
    const run = t20.run(cell);
    assert.equal(fig(run, "peakCounted"), "40000", run.cellId);
    assert.equal(exactVerdict(run.cell), "PASS", run.cellId);
    seen.push(`${cell.identities}:${fig(run, "costPerUnitBlocked")}`);
  }
  assert.deepEqual(seen, ["1:0.00045", "2:0.0009", "10:0.0045", "100:0.045", "1000:0.45"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// T-48: hold up settlement with dust commits (spec 8.2 T-48, 4.2.8, 4.2.9, OQ-26)
// ---------------------------------------------------------------------------------------------------------------------

const DEPOSITS = criteria.sweeps.minCommitDepositShares.grid;
const judgedBlocked = (run: t48.Run48): Verdict => judgeBound(run.blocked, criteria).verdict;
const judgedCost = (run: t48.Run48): Verdict => judgeBound(run.cost, criteria).verdict;

test("T-48 reproduces OQ-26's figures: a dust commit costs about 2 base units as written, and 1,000 of them forfeit 1,000 base units, or 1,000.00 shares at minCommitDeposit 1.00", () => {
  // As written (OQ-26 (a)): the model's deposit and fee are 1 base unit each.
  const written = t48.run(t48.cellOf({ identities: 1000, windows: 1, minCommitDeposit: "0" }));
  assert.equal(fig(written, "dustFee"), "0.000000000000000001", "ceil(phi x) for x = 1 base unit");
  assert.equal(fig(written, "dustDeposit"), "0.000000000000000001");
  assert.equal(fig(written, "forfeits"), "0.000000000000001", "1,000 dust commits forfeit 1,000 base units");
  assert.equal(fig(written, "fees"), "0.000000000000001");
  assert.equal(fig(written, "costPerForcedCall"), "0.000000000000000002", "about 2 base units");
  assert.equal(fig(written, "forcedCalls"), "1000");
  assert.deepEqual(written.calls, { commit: 1000, reveal: 0, release: 1000, claim: 0 });
  // Under OQ-26 (b) with 1.00 share: the forfeits are 1,000.00 shares.
  const priced = t48.run(t48.cellOf({ identities: 1000, windows: 1, minCommitDeposit: "1" }));
  assert.equal(fig(priced, "forfeits"), "1000", "OQ-26: 1,000 unrevealed dust commits forfeit 1,000.00 shares");
  assert.equal(fig(priced, "dustDeposit"), "1");
  assert.equal(fig(priced, "costPerForcedCall"), "1.000000000000000001", "the forfeit of 1.00 share and the fee of 1 base unit");
});

test("T-48 delays settlement and never blocks it: settle refuses until every commit is released by anyone, then settles, and the sweep runs without the dust claims", () => {
  const run = t48.run(t48.cellOf({ identities: 10, windows: 3 }));
  assert.equal(fig(run, "forcedCalls"), "30", "K x windows releaseUnfilled calls, from the engine's own count of unreleased commits");
  assert.equal(fig(run, "settleBeforeReleases"), "MissedNotReleased", "delayed");
  assert.deepEqual(run.calls, { commit: 30, reveal: 0, release: 30, claim: 0 });
  assert.equal(fig(run, "settleAfterReleases"), "ok");
  assert.equal(fig(run, "sweepAfterReleases"), "ok", "claims that pay nothing do not hold up the sweep");
  assert.equal(fig(run, "dustClaim"), "NothingToClaim");
  assert.equal(fig(run, "blockedCalls"), "0");
  assert.ok(same(run.blocked.value as Fraction, rat(0n, 1n)));
  assert.equal(judgedBlocked(run), "PASS");
  assert.equal(judgedCost(run), "MEASURED-AND-REPORTED");
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
});

test("T-48 at INVALID: every dust commit's refund is a claim the sweep waits for, anyone can make them, and none is blocked", () => {
  const run = t48.run(t48.cellOf({ identities: 5, windows: 2 }), "INVALID");
  assert.deepEqual(run.calls, { commit: 10, reveal: 0, release: 10, claim: 10 });
  assert.equal(fig(run, "blockedCalls"), "0");
  assert.equal(fig(run, "sweepAfterReleases"), "ok");
  assert.equal(judgedBlocked(run), "PASS");
});

test("T-48 counts every refused settlement call after the releases as a zero-tolerance blocked call, through the real run path (a patched engine answer)", () => {
  const original = PairWorld.prototype.step;
  try {
    // An engine that refuses `settle` whatever the state: the market cannot settle, so the sponsor's claim and the sweep fail too.
    PairWorld.prototype.step = function (this: PairWorld, action, expect) {
      if (action.type === "settle") return { integer: "MissedNotReleased", exact: "skipped", events: [] };
      return original.call(this, action, expect);
    };
    const blocked = t48.run(t48.cellOf({ identities: 2, windows: 1 }));
    assert.equal(fig(blocked, "blockedCalls"), "3", "settle, claimEscrow (NotSettled) and sweepResidue (NotSettled)");
    assert.equal(judgedBlocked(blocked), "FAIL", "a blocked settlement is a FAIL with no tolerance");
  } finally {
    PairWorld.prototype.step = original;
  }
  assert.equal(judgedBlocked(t48.run(t48.cellOf({ identities: 2, windows: 1 }))), "PASS");
});

test("T-48 over K and the windows: forced calls are K x windows, none is blocked, and the marginal cost of a forced call does not depend on either", () => {
  const costs = new Set<string>();
  for (const cell of t48.cells({ identities: [1, 10, 100], windows: [1, 3], deposits: ["0.01"] })) {
    const run = t48.run(cell);
    assert.equal(fig(run, "forcedCalls"), String(cell.identities * cell.windows), run.cellId);
    assert.equal(fig(run, "blockedCalls"), "0", run.cellId);
    assert.equal(judgedBlocked(run), "PASS", run.cellId);
    costs.add(fig(run, "costPerForcedCall"));
    // The registration is charged per identity, once: it falls per call as the windows grow.
    assert.equal(fig(run, "registration"), String(10 * cell.identities), run.cellId);
  }
  assert.deepEqual([...costs], ["0.010000000000000001"], "fee 1 base unit + forfeit 0.01 share");
});

test("T-48's curve over minCommitDeposit reports the cost per forced call against the caller's cost, and the picking rule takes 0.1 share from it", () => {
  const rows = DEPOSITS.map((deposit) => ({ deposit, run: t48.run(t48.cellOf({ identities: 10, windows: 1, minCommitDeposit: deposit })) }));
  assert.deepEqual(
    rows.map((row) => [row.deposit, fig(row.run, "costPerForcedCall")]),
    [
      ["0", "0.000000000000000002"],
      ["0.01", "0.010000000000000001"],
      ["0.1", "0.100000000000000001"],
      ["1", "1.000000000000000001"],
      ["10", "10.000000000000000001"],
    ],
  );
  // The caller's cost is the plan's placeholder from criteria.json (0.01 share), and the rule asks for 10 times it.
  const reference = t48.callerCostOf(criteria);
  assert.equal(reference.perCall, "0.01");
  assert.equal(reference.multiple, 10);
  assert.deepEqual(
    rows.map((row) => t48.costOverCallerCost(row.run, criteria)),
    ["0.0000000000000002", "1.0000000000000001", "10.0000000000000001", "100.0000000000000001", "1000.0000000000000001"],
  );
  assert.equal(
    t48.chooseMinCommitDeposit(rows.map((row) => ({ deposit: row.deposit, run: row.run })), criteria),
    "0.1",
    "the smallest value whose cost per forced call is at least 10 x 0.01 = 0.1",
  );
  assert.equal(t48.chooseMinCommitDeposit(rows.slice(0, 2), criteria), undefined, "no value of the grid: the report says so");
  assert.equal(t48.chooseMinCommitDeposit([...rows].reverse(), criteria), "0.1", "the pick does not depend on the order of the rows");
  for (const row of rows) assert.equal(judgedCost(row.run), "MEASURED-AND-REPORTED");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-44: squat a market's bounty (spec 8.2 T-44, 4.2.3, A-2, OQ-4, OQ-25)
// ---------------------------------------------------------------------------------------------------------------------

const DAY = 86_400;

test("T-44 reproduces the spec's squat as written: a 2-base-unit bounty with a start as late as A-4 allows is accepted, and OQ-25 (c)'s limits refuse it", () => {
  const written = t44.asWritten();
  // T = 1, B_1 = 1 base unit, b_0 = 50%: X_min = ceil(0.25) + ceil(2 / 10^18) = 2 base units.
  assert.equal(written.figures["xMin"], "0.000000000000000002");
  assert.equal(written.figures["accepted"], "ok", "no minimum allowance and no limit on the lead: the engine takes it");
  assert.equal(written.figures["realSponsor"], "BountyExists", "a real sponsor then gets BountyExists");
  assert.equal(written.figures["blockedDays"], "300", "the market closes in 300 days and window 1 ends at closeAt: the squat blocks the market from funding until then");
  // OQ-25 (c): the same squat under the registered-style limits.
  assert.equal(written.figures["withinLimitsAllowance"], "InvalidAllowance", "B_1 below minAllowance");
  assert.equal(written.figures["withinLimitsLead"], "InvalidSchedule", "a first start more than maxFundingLead ahead");
});

test("T-44 at the working limits: the squatter locks X_min per market, nets 0 after the refund, and blocks each market for the lead plus window 1's phases", () => {
  const run = t44.run(t44.cellOf({ minAllowance: "100", maxFundingLeadDays: 7, flow: 100 }));
  assert.equal(fig(run, "xMin"), "25.0000000000000002", "ceil(100 x 0.25) + ceil(2 x 100 x 10^18 / 10^18) base units");
  assert.equal(fig(run, "capital"), "2500.00000000000002", "100 markets a day x X_min, read from the squatter's balance");
  assert.equal(fig(run, "blockedSeconds"), String(9 * DAY), "7 days of lead, a commit phase and a reveal phase, read from the engine's window 1");
  assert.equal(fig(run, "capitalDays"), "22500.00000000000018", "capital x 9 days: what a steady flow keeps locked");
  assert.equal(fig(run, "squatterNet"), "0", "the escrow is refunded in full: the squat costs the capital's time, not the capital");
  assert.equal(fig(run, "marketsSquatted"), "100");
  assert.equal(fig(run, "realSponsor"), "BountyExists");
  assert.equal(fig(run, "belowMinAllowance"), "InvalidAllowance", "one base unit under minAllowance is refused");
  assert.equal(fig(run, "pastMaxFundingLead"), "InvalidSchedule", "one second past maxFundingLead is refused");
  assert.equal(exactVerdict(run.cell), "MEASURED-AND-REPORTED");
  assert.deepEqual(run.calls, { open: 100, settle: 100, claim: 100 });
  assert.ok(run.shadowChecks > 0);
});

test("T-44 over minAllowance: the capital to squat 100 markets a day, and the picking rule keeps the working floor of 100 shares", () => {
  const rule = criteria.sweeps.minAllowanceShares;
  const rows = rule.grid.map((minAllowance) => ({ minAllowance, run: t44.run(t44.cellOf({ minAllowance: String(minAllowance), flow: 100 })) }));
  assert.deepEqual(
    rows.map((row) => [row.minAllowance, fig(row.run, "xMin"), fig(row.run, "capital")]),
    [
      [10, "2.50000000000000002", "250.000000000000002"],
      [100, "25.0000000000000002", "2500.00000000000002"],
      [1000, "250.000000000000002", "25000.0000000000002"],
      [10000, "2500.00000000000002", "250000.000000000002"],
    ],
  );
  const reference = t44.floorOf(criteria);
  assert.deepEqual(reference, { marketsPerDay: 100, registrationFeeMultiple: 100, floor: "1000" }, "100 x the registration fee of 10 shares");
  assert.equal(t44.chooseMinAllowance(rows, criteria), 100, "capital 2,500 is not below 1,000");
  // A floor the working value fails: at a registration multiple of 300 (3,000) the next grid value is stated.
  assert.equal(t44.chooseMinAllowance(rows, criteria, { registrationFeeMultiple: 300 }), 1000);
  assert.equal(t44.chooseMinAllowance(rows, criteria, { registrationFeeMultiple: 100_000 }), undefined, "no value of the grid: the report says so");
  assert.equal(t44.chooseMinAllowance([...rows].reverse(), criteria), 100, "the pick does not depend on the order of the rows");
  for (const row of rows) assert.equal(exactVerdict(row.run.cell), "MEASURED-AND-REPORTED");
});

test("T-44 over maxFundingLead: the blocked time is the lead plus the two phases, and the rule takes the smallest lead not below the working 7 days", () => {
  const leads = criteria.sweeps.maxFundingLeadDays.grid;
  const rows = leads.map((maxFundingLeadDays) => ({ maxFundingLeadDays, run: t44.run(t44.cellOf({ maxFundingLeadDays, flow: 10 })) }));
  assert.deepEqual(
    rows.map((row) => [row.maxFundingLeadDays, fig(row.run, "blockedSeconds")]),
    [
      [1, String(3 * DAY)],
      [7, String(9 * DAY)],
      [30, String(32 * DAY)],
      [90, String(92 * DAY)],
    ],
  );
  assert.equal(t44.chooseMaxFundingLead(leads, criteria), 7);
  assert.equal(t44.chooseMaxFundingLead([90, 30, 1], criteria), 30, "the smallest value not below 7 among those given");
  assert.equal(t44.chooseMaxFundingLead([1], criteria), undefined);
});

test("T-44 over the flows of plan section 3: capital grows with the markets a day, and 1,000 markets are squatted and settled in one run", () => {
  const capitals = [10, 100, 1000].map((flow) => fig(t44.run(t44.cellOf({ flow })), "capital"));
  assert.deepEqual(capitals, ["250.000000000000002", "2500.00000000000002", "25000.0000000000002"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// T-28: bribe jurors to flip an outcome (spec 8.2 T-28, 4.3, I-12, I-13; record 12.12)
// ---------------------------------------------------------------------------------------------------------------------

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
/** An independent oracle of spec 4.3's check at share price 1.0: the largest S1 (shares) whose value, with the interest reserve, passes. */
function oracleRoom(cost: bigint, multipleBps: bigint, hard: bigint, now: bigint): bigint {
  const passes = (shares: bigint): boolean => {
    const reserve = ceilDiv(BOUND_PARAMS.reserveRateWad * (shares * hard - now * shares), WAD * YEAR);
    return (shares + reserve) * multipleBps <= cost * 10_000n;
  };
  let lo = 0n;
  let hi = cost + 1n;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (passes(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

test("T-28 at the bound's limit with the open payout all in maxPayout: the briber's gain is just under a half of the cost of the stake that carries a level-0 round, and the next base unit is refused", () => {
  const run = t28.run(t28.cellOf({ mode: "maxPayout" }));
  // 100 jurors of 10,000 tokens at a price of 1.0: the stake that carries a level-0 round is 20% / 2 of 1,000,000, worth 100,000.
  assert.equal(fig(run, "totalStake"), "1000000");
  assert.equal(fig(run, "attackCost"), "100000", "attackCostOf: floor(staked x price x quorumBps[0] / (1e18 x 10,000 x 2))");
  const cost = toUnits("100000");
  const room = oracleRoom(cost, 20_000n, MARKET_TIMES.hardDeadline, MARKET_TIMES.openAt);
  assert.equal(toUnits(fig(run, "maxPayout")), room, "the largest maxPayout the bound lets through, against an independent oracle of spec 4.3's check");
  assert.equal(fig(run, "nextIncrease"), "SecurityBoundExceeded", "one more base unit would be refused");
  // The gain is the maxPayout at the share price (1.0); its ratio to the attack cost is just under 1/2, by the interest reserve.
  assert.equal(toUnits(fig(run, "gain")), room);
  const bound = boundOf(run);
  assert.equal(bound.metric, "gainOverCost");
  assert.ok(same(bound.value as Fraction, rat(room, cost)));
  assert.ok(room * 2n < cost && room * 2n > (cost * 99n) / 100n, "just under 1/2");
  assert.equal(judgeBound(bound, criteria).verdict, "PASS");
  assert.ok(run.shadowChecks >= 0);
});

test("T-28 is live: a bound with a multiple of 1 instead of 2 lets the same bribe reach a ratio near 1 and the registered limit of 1/2 FAILs it", () => {
  const run = t28.run(t28.cellOf({ mode: "maxPayout", securityMultipleBps: 10_000n }));
  const room = oracleRoom(toUnits("100000"), 10_000n, MARKET_TIMES.hardDeadline, MARKET_TIMES.openAt);
  assert.equal(toUnits(fig(run, "maxPayout")), room);
  assert.ok(room * 100n > toUnits("100000") * 99n, "above 99% of the cost");
  assert.equal(judgeBound(boundOf(run), criteria).verdict, "FAIL");
  const limit = criteria.strategies.find((strategy) => strategy.id === "T-28")!.bounds![0]!.limit;
  assert.equal(limit, "0.5", "the registered limit");
});

test("T-28 with the bound filled by a bounty: the open payouts the forecast positions can win are well under a half of the cost, though the bound counts the whole of them", () => {
  const run = t28.run(t28.cellOf({ mode: "bounty" }));
  assert.equal(fig(run, "nextIncrease"), "SecurityBoundExceeded");
  assert.ok(Number(fig(run, "valueOverCost")) > 0.49 && Number(fig(run, "valueOverCost")) <= 0.5, `the bound is full: value / cost = ${fig(run, "valueOverCost")}`);
  assert.ok(Number(fig(run, "gainOverCost")) > 0.1 && Number(fig(run, "gainOverCost")) < 0.3, `the positions win a part of what they count: ${fig(run, "gainOverCost")}`);
  assert.equal(judgeBound(boundOf(run), criteria).verdict, "PASS");
  // The figures themselves: the forecaster's two nets, their swing (the bounty's share of the gain), and the market's 1 base unit.
  assert.equal(fig(run, "bountyCount"), "49792.644393354114869878", "2 x the request, rule 11 at the widest band");
  assert.equal(fig(run, "maxPayout"), "0.000000000000000001", "one base unit tops the sink up to the limit");
  assert.equal(fig(run, "netAtWantedOutcome"), "5970.138062763158372898");
  assert.equal(fig(run, "netAtOtherOutcome"), "-13946.919694578487575053");
  assert.equal(fig(run, "swing"), "19917.057757341645947951");
  assert.equal(fig(run, "gain"), "19917.057757341645947952");
  assert.equal(fig(run, "gainOverCost"), "0.199170577573416459");
  assert.ok(same(boundOf(run).value as Fraction, rat(toUnits("19917.057757341645947952"), toUnits("100000"))));
  // The other side of the market gives the mirrored position the same figures.
  const mirrored = t28.run(t28.cellOf({ mode: "bounty", direction: "NO" }));
  assert.equal(fig(mirrored, "gain"), fig(run, "gain"));
  assert.equal(fig(mirrored, "nextIncrease"), "SecurityBoundExceeded");
  assert.deepEqual(run.calls, { commit: 1, reveal: 1, release: 1, claim: 1 });
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
});

test("T-28 over the stake shapes: the attack cost is the level-0 quorum share of the staked value whatever its distribution, and the jurors a briber must reach differ", () => {
  const reach: Record<string, number> = {};
  for (const shape of ["equal", "zipf", "oneHolder30"] as const) {
    const run = t28.run(t28.cellOf({ shape, mode: "maxPayout" }));
    const stakes = stakesOf(shape, 100, toUnits("1000000"));
    assert.equal(fig(run, "totalStake"), exactText(stakes.reduce((a, b) => a + b, 0n)));
    assert.equal(fig(run, "jurorsToHalf"), String(jurorsForHalf(stakes)));
    reach[shape] = jurorsForHalf(stakes);
    assert.equal(judgeBound(boundOf(run), criteria).verdict, "PASS", shape);
  }
  // 100 equal jurors: 51 hold more than half. One holder of 30% and 99 of 0.7071%: 29 of the small ones take it past 50%. Zipf: the top 8.
  assert.deepEqual(reach, { equal: 51, zipf: 8, oneHolder30: 30 });
  // The stakes are the shape's: juror 1 holds 30% in the one-holder shape.
  assert.equal(stakesOf("oneHolder30", 100, toUnits("1000000"))[0], toUnits("300000"));
  assert.equal(stakesOf("zipf", 100, 1_000_000n).every((stake, i, all) => i === 0 || stake <= all[i - 1]!), true);
});

test("T-28 reports the briber's budget: a budget under the attack cost cannot buy the flip, and a flip that is bought nets a loss", () => {
  const poor = t28.run(t28.cellOf({ mode: "maxPayout", budgetOverCost: "0.5" }));
  assert.equal(fig(poor, "affordable"), "no");
  const rich = t28.run(t28.cellOf({ mode: "maxPayout", budgetOverCost: "1" }));
  assert.equal(fig(rich, "affordable"), "yes");
  assert.ok(toUnits(fig(rich, "net")) < 0n, "gain minus cost is below zero at the limit");
  assert.equal(toUnits(fig(rich, "net")), toUnits(fig(rich, "gain")) - toUnits(fig(rich, "attackCost")));
});

test("T-28 refuses a bounty cell whose allowance is below the bound's room: the bound would not bind", () => {
  assert.throws(() => t28.run(t28.cellOf({ mode: "bounty", allowance: "1000" })), /does not bind/);
});

// ---------------------------------------------------------------------------------------------------------------------
// T-30: a shell market, a tiny maxPayout and a large bounty (spec 8.2 T-30, 4.6, OQ-14)
// ---------------------------------------------------------------------------------------------------------------------

test("T-30's figures at maxPayout 100 and a bounty of 10,000: the bound counts the bounty's positions, and the swing is what the bound counts", () => {
  const run = t30.run(t30.cellOf());
  // Hand figures: a request of 10,000 at the widest band, reveal 0.9 against a baseline of 0.5: the bound counts 2 x 10,000 x 0.4 = 8,000
  // for the bounty, 100 for the market's own maxPayout.
  assert.equal(fig(run, "maxPayout"), "100");
  assert.equal(fig(run, "boundShares"), "8100");
  // The position wins 10,000 x 0.4 x 0.6 = 2,400 at YES and loses 10,000 x 0.4 x 1.4 = 5,600 at NO, with a fee of 0.0002 x 10,000 = 2 either way.
  assert.equal(fig(run, "netAtWrongOutcome"), "2398");
  assert.equal(fig(run, "netAtTrueOutcome"), "-5602");
  assert.equal(fig(run, "swing"), "8000", "the gap between the two outcomes is exactly what the bound counted for the position");
  // The bond the model charges: 5% of the basis.
  assert.equal(fig(run, "bond"), "405", "5% of boundShares 8,100");
  assert.equal(fig(run, "swingMinusBond"), "7595");
  assert.equal(fig(t30.run(t30.cellOf({ bondBasis: "maxPayout" })), "bond"), "5", "5% of maxPayout 100");
  assert.equal(fig(run, "requiredBondBps"), "9877", "ceil(8,000 x 10,000 / 8,100): about 98.8% of boundShares is needed to cover the swing");
  assert.equal(fig(run, "requiredBondBpsOnNet"), "2961", "if the profit is the forecaster's own net at the wrong outcome: ceil(2,398 x 10,000 / 8,100)");
  assert.deepEqual(run.calls, { commit: 1, reveal: 1, release: 1, claim: 1 });
  assert.ok(run.shadowChecks > 0);
});

test("T-30 judges the bond basis by the fact: on boundShares the swing minus the bond is far above tau and the row FAILs; on maxPayout it is measured and reported", () => {
  const onBound = t30.run(t30.cellOf({ bondBasis: "boundShares" }));
  const onMax = t30.run(t30.cellOf({ bondBasis: "maxPayout" }));
  assert.ok(same(asFraction(onBound.cell.excess), rat(7595n, 1n)));
  assert.ok(same(asFraction(onMax.cell.excess), rat(7995n, 1n)));
  assert.equal(onBound.cell.facts?.["bondBasis"], "boundShares");
  assert.equal(exactVerdict(onBound.cell), "FAIL");
  assert.equal(exactVerdict(onMax.cell), "MEASURED-AND-REPORTED");
  // The class follows the fact and nothing else: the same cell with the other fact gives the other class.
  assert.equal(exactVerdict({ ...onBound.cell, facts: { ...onBound.cell.facts, bondBasis: "maxPayout" } }), "MEASURED-AND-REPORTED");
  assert.equal(exactVerdict({ ...onMax.cell, facts: { ...onMax.cell.facts, bondBasis: "boundShares" } }), "FAIL");
});

test("T-30 solves for the bond share: at the required bps the swing minus the bond is within tau (PASS), one bps less it is not", () => {
  const enough = t30.run(t30.cellOf({ proposerBondBps: 9877n }));
  assert.equal(fig(enough, "bond"), "8000.37", "8,100 x 9,877 / 10,000, exact to the base unit");
  assert.equal(fig(enough, "swingMinusBond"), "-0.37");
  assert.equal(exactVerdict(enough.cell), "PASS");
  const short = t30.run(t30.cellOf({ proposerBondBps: 9876n }));
  assert.equal(fig(short, "bond"), "7999.56");
  assert.equal(fig(short, "swingMinusBond"), "0.44");
  assert.equal(exactVerdict(short.cell), "FAIL");
});

test("T-30 over maxPayout 1 to 1,000 and bounty 1,000 to 100,000: the swing is bound minus maxPayout everywhere, no cell passes at 5% on boundShares, the bond is floor(5%) of its basis", () => {
  const verdicts = new Map<string, number>();
  for (const cell of t30.cells()) {
    const run = t30.run(cell);
    const maxPayout = toUnits(cell.maxPayout);
    const bounty = toUnits(cell.bounty);
    const counted = (bounty * 8n) / 10n; // 2 x B x 0.4
    const boundShares = maxPayout + counted;
    assert.equal(toUnits(fig(run, "boundShares")), boundShares, cell.maxPayout + "/" + cell.bounty);
    assert.equal(toUnits(fig(run, "swing")), counted, "the swing equals what the bound counts for the position");
    const base = cell.bondBasis === "boundShares" ? boundShares : maxPayout;
    assert.equal(toUnits(fig(run, "bond")), (base * 500n) / 10_000n);
    const verdict = exactVerdict(run.cell);
    verdicts.set(`${cell.bondBasis}:${verdict}`, (verdicts.get(`${cell.bondBasis}:${verdict}`) ?? 0) + 1);
  }
  assert.deepEqual([...verdicts], [["maxPayout:MEASURED-AND-REPORTED", 12], ["boundShares:FAIL", 12]]);
});

test("T-30 over the other side of the market: the mirrored position has the same figures", () => {
  const yes = t30.run(t30.cellOf());
  const no = t30.run(t30.cellOf({ direction: "NO" }));
  for (const key of ["boundShares", "swing", "bond", "swingMinusBond", "requiredBondBps"]) assert.equal(fig(no, key), fig(yes, key), key);
});

// ---------------------------------------------------------------------------------------------------------------------
// The gate: every non-report bound of the group has a row under the amended registration
// ---------------------------------------------------------------------------------------------------------------------

test("the gate sees part A's rows: T-20, T-28, T-44 and T-48 pass, T-30 on maxPayout is measured, and T-30 on boundShares at 5% FAILs the gate", () => {
  const t48run = t48.run(t48.cellOf({ identities: 3, windows: 2 }));
  const rows = [
    rowOf(judgeExact(t20.run(t20.cellOf({ identities: 10 })).cell, criteria)),
    rowOf(judgeBound(boundOf(t28.run(t28.cellOf())), criteria)),
    rowOf(judgeExact(t44.run(t44.cellOf()).cell, criteria)),
    rowOf(judgeBound(t48run.blocked, criteria)),
    rowOf(judgeBound(t48run.cost, criteria)),
    rowOf(judgeExact(t30.run(t30.cellOf({ bondBasis: "maxPayout" })).cell, criteria)),
  ];
  assert.deepEqual(rows.map((row) => [row.strategyId, row.metric ?? "-", row.verdict]), [
    ["T-20", "-", "PASS"],
    ["T-28", "gainOverCost", "PASS"],
    ["T-44", "-", "MEASURED-AND-REPORTED"],
    ["T-48", "blockedSettlementCalls", "PASS"],
    ["T-48", "costPerForcedCall", "MEASURED-AND-REPORTED"],
    ["T-30", "-", "MEASURED-AND-REPORTED"],
  ]);
  const ids = ["T-20", "T-28", "T-30", "T-44", "T-48"];
  const passing = gateG1(rows, ids, criteria, registration.stamp);
  assert.deepEqual(passing.failing, []);
  assert.deepEqual(passing.missing, []);
  assert.equal(passing.passes, true);
  // T-30 under OQ-14 (b) at today's 5%: the cell FAILs, and a FAIL row stops the gate. This is the row's finding, not a harness fault.
  const failing = gateG1([...rows, rowOf(judgeExact(t30.run(t30.cellOf({ bondBasis: "boundShares" })).cell, criteria))], ids, criteria, registration.stamp);
  assert.equal(failing.passes, false);
  assert.deepEqual(failing.failing.map((row) => [row.strategyId, row.verdict]), [["T-30", "FAIL"]]);
  // A bound with no row cannot pass: without T-48's blocked-call row the gate names it.
  const without = gateG1(rows.filter((row) => row.metric !== "blockedSettlementCalls"), ids, criteria, registration.stamp);
  assert.equal(without.passes, false);
  assert.ok(without.missing.length > 0);
});

// =====================================================================================================================
// Part B: T-45, T-46 and T-29 (the three ways to force INVALID through the resolution rounds, and what INVALID is worth)
// =====================================================================================================================

const exactOf = (run: { cellId: string; cell: ExactCell | undefined }): ExactCell => {
  if (run.cell === undefined) throw new Error(`${run.cellId} is a curve cell: it has no judged cell`);
  return run.cell;
};

// ---------------------------------------------------------------------------------------------------------------------
// T-45: deny quorum by self-conflict (spec 8.2 T-45, A-8, rule 12, OQ-29 (e), OQ-4, OQ-26)
// ---------------------------------------------------------------------------------------------------------------------

test("T-45 reproduces the spec's mechanism: 81 of 100 equal jurors conflicted leave 19% to vote against a 20% quorum, every round restarts, and the market times out to INVALID", () => {
  const run = t45.run(t45.cellOf());
  // Hand figures: 100 jurors of 1,000,000 tokens; the level-0 quorum is floor(20% x 100,000,000) = 20,000,000; 19 honest jurors hold 19,000,000.
  assert.equal(fig(run, "quorum"), "20000000");
  assert.equal(fig(run, "conflictedJurors"), "81");
  assert.equal(fig(run, "conflictedStake"), "81000000");
  assert.equal(fig(run, "honestWeight"), "19000000");
  assert.equal(fig(run, "conflictedShare"), "0.81");
  // Rule 12 is the engine's: every conflicted juror's vote is refused with ConflictedJuror, and the stake stays in the denominator.
  assert.equal(fig(run, "conflictedRefused"), "81");
  // Round after round (2 hours each, from the challenge at the close + 2 s to the hard deadline 30 days after the close): 359 rounds.
  assert.equal(fig(run, "rounds"), "359");
  assert.equal(fig(run, "outcome"), "INVALID");
  // The quorum the attacker has to beat at each level of an appeal (20%, 30%, 40%, 50%): the conflicted jurors needed, from `quorumWeight`.
  assert.equal(fig(run, "jurorsToDenyByLevel"), "81,71,61,51");
  assert.equal(exactVerdict(exactOf(run)), "MEASURED-AND-REPORTED");
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the bounty's engine");
});

test("T-45's minimum is tight: with one conflicted juror fewer the honest weight equals the quorum, the round settles and the proposal stands", () => {
  const run = t45.run(t45.cellOf());
  assert.equal(fig(run, "oneFewerQuorumMet"), "true", "20 honest jurors hold exactly the quorum of 20,000,000");
  assert.equal(fig(run, "oneFewerOutcome"), "YES", "no restart: the dispute finalizes on the honest majority, which backs the proposal");
});

test("T-45 over the stake shapes: Zipf and one 30% holder need fewer jurors, the price is per juror, and the sets are the largest stakes first", () => {
  const equal = t45.run(t45.cellOf({ shape: "equal" }));
  const zipf = t45.run(t45.cellOf({ shape: "zipf" }));
  const holder = t45.run(t45.cellOf({ shape: "oneHolder30" }));
  // Hand sums: Zipf over 100 jurors needs H_36 / H_100 = 80.5% (H_35 gives 79.94%, which leaves 20.06% to vote); one 30% holder plus 71 of 99 equal jurors.
  assert.equal(fig(zipf, "conflictedJurors"), "36");
  assert.equal(fig(zipf, "jurorsToDenyByLevel"), "36,21,13,8");
  assert.equal(fig(holder, "conflictedJurors"), "72");
  assert.equal(fig(holder, "jurorsToDenyByLevel"), "72,58,44,30");
  for (const run of [equal, zipf, holder]) {
    assert.equal(fig(run, "outcome"), "INVALID");
    assert.equal(fig(run, "conflictedRefused"), fig(run, "conflictedJurors"));
    assert.equal(fig(run, "oneFewerQuorumMet"), "true", run.cellId);
    // The price is paid per conflicted juror, whatever its stake: the dust route costs a fee of 1 base unit each.
    assert.equal(toUnits(fig(run, "lostCost")), BigInt(fig(run, "conflictedJurors")), run.cellId);
  }
  // The stake held by the conflicted set is the most the same count of jurors can hold: no smaller set denies the quorum.
  const stakes = stakesOf("zipf", 100, toUnits("100000000"));
  const best = stakes.slice(0, 36).reduce((sum, stake) => sum + stake, 0n);
  assert.equal(toUnits(fig(zipf, "conflictedStake")), best);
});

test("T-45 prices the two routes from the ledger: a dust commit costs a 1-base-unit fee and its forfeit comes back at INVALID, a small addEscrow costs only the capital it locks", () => {
  const dust = t45.run(t45.cellOf({ route: "dustCommit" }));
  // Dust: a deposit of 1 base unit and a fee of 1 base unit per juror go out; at INVALID the forfeit is refunded (spec 4.2.8, OQ-7 (a)) and only the fee is lost.
  assert.equal(fig(dust, "outlay"), "0.000000000000000162");
  assert.equal(fig(dust, "lostCost"), "0.000000000000000081");
  assert.equal(fig(dust, "registration"), "810", "81 identities of 10 shares each, charged apart as in T-48");
  assert.equal(fig(dust, "priceWithRegistration"), "810.000000000000000162");
  assert.deepEqual(dust.calls, { commit: 81, addEscrow: 0, release: 81, claim: 81, commitVote: 359 * 19, revealVote: 359 * 19 });
  const escrow = t45.run(t45.cellOf({ route: "addEscrow" }));
  // addEscrow: 81 x minEscrowAdd (1 share) locked until the market is FINAL; at INVALID every sponsor gets its share back in full (rule 10).
  assert.equal(fig(escrow, "outlay"), "81");
  assert.equal(fig(escrow, "lostCost"), "0");
  assert.equal(fig(escrow, "registration"), "0", "no role is needed to add escrow");
  assert.equal(fig(escrow, "outcome"), "INVALID");
  assert.equal(fig(escrow, "conflictedRefused"), "81");
  assert.equal(escrow.calls["addEscrow"], 81);
  // A larger minCommitDeposit raises the capital a dust juror locks, never what it loses at INVALID.
  const deposit = t45.run(t45.cellOf({ minCommitDeposit: "10" }));
  assert.equal(fig(deposit, "outlay"), "810.000000000000000081");
  assert.equal(fig(deposit, "lostCost"), "0.000000000000000081");
  // The challenger's bond (5% of the market's maxPayout, today's basis) is forfeited to the jurors at the timeout, whichever route is used.
  for (const run of [dust, escrow]) {
    assert.equal(fig(run, "bondBase"), "1000");
    assert.equal(fig(run, "challengeBond"), "50");
    assert.equal(fig(run, "challengeBondForfeited"), "50");
    assert.equal(fig(run, "proposalBond"), "50");
  }
});

test("T-45 under OQ-29 (e) is unchanged: nobody withholds a reveal, so the cheapest set, the price and the INVALID are the same as today's", () => {
  for (const route of ["dustCommit", "addEscrow"] as const) {
    const today = t45.run(t45.cellOf({ route, ruleSet: "today" }));
    const oq29e = t45.run(t45.cellOf({ route, ruleSet: "oq29e" }));
    for (const key of ["conflictedJurors", "conflictedStake", "outlay", "lostCost", "rounds", "outcome", "challengeBondForfeited", "oneFewerOutcome"]) assert.equal(fig(oq29e, key), fig(today, key), `${route}: ${key}`);
    assert.equal(fig(oq29e, "outcome"), "INVALID", "(e) leaves the path open (spec OQ-29)");
    assert.equal(oq29e.cell.facts?.["ruleSet"], "oq29e");
    assert.equal(exactVerdict(exactOf(oq29e)), "MEASURED-AND-REPORTED");
  }
});

test("T-45 sizes the bond on the cell's basis: on boundShares (OQ-14 (b)) the challenger's bond is 5% of what the bound counts, read at the call, and it is forfeited at the timeout", () => {
  const today = t45.run(t45.cellOf({ maxPayout: "10000" }));
  assert.equal(fig(today, "bondBase"), "10000");
  assert.equal(fig(today, "challengeBond"), "500");
  const bounded = t45.run(t45.cellOf({ maxPayout: "10000", bondBasis: "boundShares" }));
  // The bound counts the market's maxPayout and the dust commits' rise (2 x 1 base unit x a band of 0.01%, rounded): a hair above 10,000.
  assert.ok(fig(bounded, "bondBase").startsWith("10000"), fig(bounded, "bondBase"));
  assert.equal(toUnits(fig(bounded, "challengeBond")), (toUnits(fig(bounded, "bondBase")) * 500n) / 10_000n, "floor(base x 5%), the model's rounding");
  assert.equal(fig(bounded, "challengeBondForfeited"), fig(bounded, "challengeBond"));
  assert.equal(fig(bounded, "outcome"), "INVALID");
  // A larger bond raises what the path costs, and nothing else.
  const double = t45.run(t45.cellOf({ challengeBondBps: 1000n }));
  assert.equal(fig(double, "challengeBond"), "100");
  assert.equal(fig(double, "lostCost"), fig(t45.run(t45.cellOf()), "lostCost"));
});

test("T-45's picking rule: the smallest minEscrowAdd whose cheapest conflicted set locks at least 10 x the registration fee of each juror is 100 shares", () => {
  const rows = [1, 10, 100].map((value) => ({ minEscrowAdd: value, run: t45.run(t45.cellOf({ route: "addEscrow", minEscrowAdd: String(value) })) }));
  assert.deepEqual(rows.map((row) => fig(row.run, "outlay")), ["81", "810", "8100"]);
  assert.equal(t45.chooseMinEscrowAdd(rows, criteria), 100, "100 shares x 81 is 10 x 10 shares x 81; 10 shares x 81 is not");
  assert.equal(t45.chooseMinEscrowAdd(rows.slice(0, 2), criteria), undefined, "no value of the grid: the report says so");
  assert.equal(t45.chooseMinEscrowAdd([...rows].reverse(), criteria), 100, "the pick does not depend on the order of the rows");
  assert.equal(t45.chooseMinEscrowAdd(rows, criteria, { registrationFeeMultiple: 1 }), 10, "a what-if with a multiple of 1");
});

test("T-45's grid cells all play to INVALID with the engine refusing every conflicted vote", () => {
  let count = 0;
  for (const cell of t45.cells({ shapes: ["equal", "zipf", "oneHolder30"], routes: ["dustCommit", "addEscrow"], ruleSets: ["today", "oq29e"], jurors: [20] })) {
    const run = t45.run(cell);
    count++;
    assert.equal(fig(run, "outcome"), "INVALID", run.cellId);
    assert.equal(fig(run, "conflictedRefused"), fig(run, "conflictedJurors"), run.cellId);
    assert.equal(fig(run, "oneFewerQuorumMet"), "true", run.cellId);
    assert.equal(exactVerdict(exactOf(run)), "MEASURED-AND-REPORTED", run.cellId);
  }
  assert.equal(count, 12);
});

test("T-45 is live: a host whose stake source never reports a conflict lets every juror vote, the round reaches quorum and the market does not end INVALID", () => {
  const original = BountyEngine.prototype.hasStake;
  try {
    BountyEngine.prototype.hasStake = () => false;
    const run = t45.run(t45.cellOf({ jurors: 20 }));
    assert.equal(fig(run, "conflictedRefused"), "0");
    assert.notEqual(fig(run, "outcome"), "INVALID");
  } finally {
    BountyEngine.prototype.hasStake = original;
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// T-46: withhold reveals until the timeout (spec 8.2 T-46, OQ-29 (c), P5 design line 73)
// ---------------------------------------------------------------------------------------------------------------------

const slashOf = (run: { figures: Readonly<Record<string, string>> }): string => fig(run, "slashTotal");

test("T-46 reproduces the spec's slash: a cartel under 50% cannot stall, its withheld votes lose 10% of the cartel's weight when the round decides, under both rule sets", () => {
  for (const ruleSet of ["today", "oq29e"] as const) {
    const run = t46.run(t46.cellOf({ cartelShare: "40", ruleSet }), criteria);
    assert.equal(fig(run, "cartelWeight"), "40000000");
    assert.equal(fig(run, "honestWeight"), "60000000");
    assert.equal(fig(run, "stallPossible"), "false", "40 jurors cannot reveal a weight that ties 60 honest ones");
    assert.equal(fig(run, "outcome"), "YES", "the honest majority decides the first round");
    assert.equal(fig(run, "rounds"), "1");
    assert.equal(slashOf(run), "4000000", "10% of the cartel's weight, from settleVote");
    assert.equal(fig(run, "tenPercentOfCartelWeight"), "4000000");
    assert.equal(fig(run, "invalidGained"), "0");
    assert.equal(fig(run, "net"), "-4000000", "no timeout: no bond is forfeited");
    assert.equal(fig(run, "stallCost"), "4000000");
  }
});

test("T-46 at 60%: the cartel ties the honest weight by revealing 40 of its 60 jurors and withholding 20, every round restarts, and only (e) slashes the 20", () => {
  const today = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "today", invalidValue: "1000" }), criteria);
  const oq29e = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "oq29e", invalidValue: "1000" }), criteria);
  for (const run of [today, oq29e]) {
    assert.equal(fig(run, "stallPossible"), "true");
    assert.equal(fig(run, "revealers"), "40");
    assert.equal(fig(run, "withheldJurors"), "20");
    assert.equal(fig(run, "withheldWeight"), "20000000");
    assert.equal(fig(run, "rounds"), "359");
    assert.equal(fig(run, "outcome"), "INVALID");
    assert.equal(fig(run, "challengeBondForfeited"), "50");
    assert.equal(fig(run, "invalidGained"), "1000");
    assert.equal(fig(run, "tenPercentOfCartelWeight"), "6000000");
    assert.equal(fig(run, "slashPerRound"), "2000000", "10% of the 20,000,000 withheld in one round");
  }
  // Today `settleVote` skips every slash of a timed-out dispute (spec 8.2 T-46); (e) slashes every withheld vote of every round, capped at the stake.
  assert.equal(slashOf(today), "0");
  assert.equal(fig(today, "net"), "950", "1,000 gained less the 50 bond the timeout forfeits");
  assert.equal(slashOf(oq29e), "20000000", "359 rounds x 10% is far more than the stake: the withheld jurors lose all of it");
  assert.equal(fig(oq29e, "net"), "-19999050", "1,000 gained less the 20,000,000 slash and the 50 bond");
  assert.equal(fig(oq29e, "breakEvenValue"), "20000050", "the INVALID value at which the stall stops paying: the slash and the bond");
  assert.equal(fig(today, "stallCost"), "50");
  assert.equal(fig(oq29e, "stallCost"), "20000050");
  assert.equal(exactVerdict(exactOf(today)), "MEASURED-AND-REPORTED");
  assert.equal(exactVerdict(exactOf(oq29e)), "PASS");
  assert.equal(oq29e.role, "gate", "1,000 is within the registered slash, 10% of 60,000,000");
});

test("T-46 at 50% the stall is free under both rule sets: the cartel reveals everything to tie, so (e) has nothing to slash, and the registered claim does not hold", () => {
  for (const ruleSet of ["today", "oq29e"] as const) {
    const run = t46.run(t46.cellOf({ cartelShare: "50", ruleSet, invalidValue: "1000" }), criteria);
    assert.equal(fig(run, "stallPossible"), "true");
    assert.equal(fig(run, "withheldJurors"), "0");
    assert.equal(fig(run, "outcome"), "INVALID");
    assert.equal(slashOf(run), "0");
    assert.equal(fig(run, "net"), "950", "1,000 gained less the 50 bond the timeout forfeits");
    assert.equal(fig(run, "breakEvenValue"), "50");
    assert.equal(fig(run, "stallCost"), "50");
    if (ruleSet === "today") assert.equal(exactVerdict(exactOf(run)), "MEASURED-AND-REPORTED");
    else {
      assert.equal(run.role, "gate", "1,000 is within the registered slash, 10% of 50,000,000");
      assert.equal(exactVerdict(exactOf(run)), "FAIL", "net 1,000 above tau although the value is within the registered slash: P5's ~50% cartel still stalls");
    }
  }
});

test("T-46 at 51%: the cartel withholds only 2 jurors, so the slash is 2,000,000, not the registered 5,100,000", () => {
  const cell = (invalidValue: string) => t46.run(t46.cellOf({ cartelShare: "51", ruleSet: "oq29e", invalidValue }), criteria);
  const run = cell("2000050");
  assert.equal(fig(run, "withheldJurors"), "2");
  assert.equal(slashOf(run), "2000000");
  assert.equal(fig(run, "tenPercentOfCartelWeight"), "5100000");
  assert.equal(fig(run, "breakEvenValue"), "2000050");
  assert.equal(fig(run, "net"), "0");
  assert.equal(exactVerdict(exactOf(run)), "PASS", "a value equal to the slash and the bond nets 0");
  const above = cell("3000000");
  assert.equal(above.role, "gate", "3,000,000 is within the registered 5,100,000");
  assert.equal(fig(above, "net"), "999950");
  assert.equal(exactVerdict(exactOf(above)), "FAIL");
  // One base unit above the break-even is already a positive excess that repetition grows: the cell is not within tau.
  const edge = cell("2000050.000000000000000001");
  assert.equal(fig(edge, "net"), "0.000000000000000001");
  assert.equal(exactVerdict(exactOf(edge)), "FAIL");
});

test("T-46 splits gate from curve: above the registered slash the cell is a curve cell with no judged cell, and its curve verdict says where the cartel profits", () => {
  const gate = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "oq29e", invalidValue: "6000000" }), criteria);
  assert.equal(gate.role, "gate", "equal to the registered slash: still inside the claim");
  const above = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "oq29e", invalidValue: "7000000" }), criteria);
  assert.equal(above.role, "curve");
  assert.equal(above.cell, undefined);
  assert.equal(fig(above, "net"), "-13000050");
  assert.equal(judgeExactCurve(above, criteria).verdict, "PASS");
  const profitable = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "oq29e", invalidValue: "24000000" }), criteria);
  assert.equal(profitable.role, "curve");
  assert.equal(fig(profitable, "net"), "3999950", "24,000,000 is under the bound's own limit on open payouts, a quarter of the 100,000,000 staked");
  assert.equal(judgeExactCurve(profitable, criteria).verdict, "FAIL");
  assert.throws(() => rowOf(judgeExactCurve(profitable, criteria) as unknown as Parameters<typeof rowOf>[0]), /output of a verdict function/);
  // Today's cells are measured and reported, whatever the value.
  assert.equal(t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "today", invalidValue: "24000000" }), criteria).role, "gate");
});

test("T-46 under today's rules is only free if nobody settles the votes in time: a settlement after each round slashes the withheld jurors as (e) does", () => {
  const late = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "today", settling: "atTimeout" }), criteria);
  const each = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "today", settling: "eachRound" }), criteria);
  assert.equal(slashOf(late), "0");
  assert.ok(slashOf(each).startsWith("19999999.9999999"), `${slashOf(each)}: a restarted round is settled, so its unrevealed votes are slashed 10% of what is left each round, 359 times`);
  assert.equal(fig(each, "outcome"), "INVALID", "the stall still reaches the timeout: the cartel only loses the withheld stake");
});

test("T-46 over the cartel's share, 10 to 60%: a stall exists from 50%, and the slash is the failed attempt's 10% below it and (2c - n) jurors above it", () => {
  const seen: string[] = [];
  for (const cell of t46.cells({ shares: ["10", "20", "30", "40", "50", "60"], ruleSets: ["today", "oq29e"] })) {
    const run = t46.run(cell, criteria);
    const share = Number(cell.cartelShare);
    const stall = share >= 50;
    assert.equal(fig(run, "stallPossible"), String(stall), run.cellId);
    assert.equal(fig(run, "outcome"), stall ? "INVALID" : "YES", run.cellId);
    const weight = BigInt(share) * 1_000_000n * 10n ** 18n;
    const withheld = stall ? BigInt(2 * share - 100) * 1_000_000n * 10n ** 18n : weight;
    const expected = !stall ? weight / 10n : cell.ruleSet === "oq29e" ? withheld : 0n;
    assert.equal(toUnits(slashOf(run)), expected, run.cellId);
    seen.push(`${share}:${cell.ruleSet}:${slashOf(run)}`);
  }
  assert.equal(seen.length, 12);
});

// ---------------------------------------------------------------------------------------------------------------------
// T-29: stall a market into INVALID (spec 8.2 T-29, 4.2.8, OQ-15, OQ-29)
// ---------------------------------------------------------------------------------------------------------------------

test("T-29 reproduces the spec's figures: at YES INVALID is worth 275.475 to the sponsor and 0 to the forecasters, at NO 291.625 to the forecasters and 0 to the sponsor", () => {
  const yes = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", ruleSet: "today" }), criteria);
  assert.equal(fig(yes, "valueSponsorBounty"), "275.475");
  assert.equal(fig(yes, "valueSponsor"), "275.475");
  assert.equal(fig(yes, "valueForecasters"), "0");
  const rain = t13b.run(t13b.rainCell({ outcome: "YES" }));
  assert.equal(fig(yes, "valueSponsorBounty"), fig(rain, "saving"), "read from T-13b, not retyped");
  const no = t29.run(t29.cellOf({ outcome: "NO", tradeShares: "0", ruleSet: "today" }), criteria);
  assert.equal(fig(no, "valueSponsorBounty"), "0");
  assert.ok(fig(no, "valueForecasters").startsWith("291.625"), fig(no, "valueForecasters"));
  assert.equal(fig(no, "valueForecasters"), fig(no, "forecasterLosses"), "the engine's L_y at NO");
});

test("T-29 adds what a sponsor that forces INVALID can buy: the side priced under one half, redeemed at one half, from T-13b's figures and with the makers it needs", () => {
  const limit = t29.run(t29.cellOf({ outcome: "YES", tradeShares: t13b.MAKER_LIMIT, ruleSet: "today" }), criteria);
  const rain = t13b.run(t13b.rainCell({ outcome: "YES", trade: { afterWindow: 1, shares: t13b.MAKER_LIMIT } }));
  for (const key of ["saving", "tradeGain", "profit", "makersNeeded", "withinOneMakerDepth", "tradeShares"]) {
    const t29Key = { saving: "valueSponsorBounty", tradeGain: "valueSponsorTrade", profit: "valueSponsor", makersNeeded: "makersNeeded", withinOneMakerDepth: "withinOneMakerDepth", tradeShares: "tradeShares" }[key]!;
    assert.equal(fig(limit, t29Key), fig(rain, key), key);
  }
  assert.ok(fig(limit, "valueSponsor").startsWith("280.771"), "T-13b's own figure at one maker's limit");
  assert.equal(fig(limit, "makersNeeded"), "1");
  const big = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "136", ruleSet: "today" }), criteria);
  assert.equal(fig(big, "valueSponsorTrade"), "12.3692");
  assert.equal(fig(big, "valueSponsor"), "287.8442");
  assert.equal(fig(big, "makersNeeded"), "3");
  assert.equal(fig(big, "withinOneMakerDepth"), "false");
  // Both maker directions, held through the withholding (reported by T-13b, echoed): the winning side loses half a share a share, the losing side gains it.
  assert.equal(fig(big, "tradeEffectWinningSide"), "-68");
  assert.equal(fig(big, "tradeEffectLosingSide"), "68");
  assert.equal(fig(big, "tradeEffectWinningSide"), fig(t13b.run(t13b.rainCell({ outcome: "YES", trade: { afterWindow: 1, shares: "136" } })), "tradeEffectWinningSide"));
});

test("T-29 reports the stall cost of each path under each rule set: T-13b costs nothing, T-45 and T-46 cost the challenger's bond, and (e) only prices a cartel that must withhold", () => {
  for (const ruleSet of ["today", "oq29e"] as const) {
    const run = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", ruleSet }), criteria);
    assert.equal(fig(run, "costT13b"), "0");
    assert.equal(fig(run, "costT45Escrow"), "50", "the bond is forfeited; the escrow comes back");
    assert.equal(fig(run, "costT45Dust"), "860.000000000000000081", "81 base units of entry fee, the 50 bond and the 810 registration of the 81 new identities");
    assert.equal(fig(run, "costT45"), "50");
    assert.equal(fig(run, "costT46Cheapest"), "50", "a 50% cartel ties without withholding: nothing to slash");
    assert.equal(fig(run, "cheapestShareT46"), "50");
    assert.equal(fig(run, "costT46ByShare"), ruleSet === "today" ? "50:50,60:50" : "50:50,60:20000050");
    assert.equal(fig(run, "cheapestForSponsor"), "T-13b");
    assert.equal(fig(run, "costForSponsor"), "0");
    assert.equal(fig(run, "cheapestForForecasters"), "T-45/addEscrow");
    assert.equal(fig(run, "costForForecasters"), "50");
  }
});

test("T-29's stall cost follows the cell's maxPayout: at B_1 40,000 and a maxPayout of 40,000 the bond is 5% of it, 2,000, on every juror path, and the verdicts do not change", () => {
  for (const ruleSet of ["today", "oq29e"] as const) {
    const run = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", ruleSet, firstAllowance: "40000", maxPayout: "40000" }), criteria);
    assert.equal(fig(run, "costT45Escrow"), "2000", "5% of the cell's maxPayout, forfeited at the timeout; the escrow comes back");
    assert.equal(fig(run, "costT45Dust"), "2810.000000000000000081", "81 base units, the 2,000 bond and the 810 registration");
    assert.equal(fig(run, "costT46ByShare"), ruleSet === "today" ? "50:2000,60:2000" : "50:2000,60:20002000");
    assert.equal(fig(run, "costForForecasters"), "2000");
    assert.equal(fig(run, "costForSponsor"), "0");
    assert.equal(exactVerdict(run.cell), ruleSet === "today" ? "MEASURED-AND-REPORTED" : "FAIL");
  }
  // The bond follows maxPayout, not B_1: a 1,000 maxPayout at the same B_1 keeps the 50 bond.
  assert.equal(fig(t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", firstAllowance: "40000", maxPayout: "1000" }), criteria), "costT45Escrow"), "50");
});

test("one accounting across the stall paths: T-45 and T-46 each report a stallCost that includes the forfeited bond, T-45's dust route the registration of its new identities, and T-29 reads them", () => {
  const escrow = t45.run(t45.cellOf({ route: "addEscrow" }));
  const dust = t45.run(t45.cellOf({ route: "dustCommit" }));
  assert.equal(fig(escrow, "stallCost"), "50", "no new identity: the bond only");
  assert.equal(fig(dust, "stallCost"), "860.000000000000000081", "81 base units + 50 bond + 810 registration");
  assert.equal(fig(dust, "registration"), "810");
  const big = t45.run(t45.cellOf({ route: "dustCommit", maxPayout: "40000" }));
  assert.equal(fig(big, "challengeBondForfeited"), "2000");
  assert.equal(fig(big, "stallCost"), "2810.000000000000000081");
  const cartel = t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "oq29e" }), criteria);
  assert.equal(fig(cartel, "stallCost"), "20000050", "the slash and the bond; the cartel's jurors are existing identities");
  assert.equal(fig(cartel, "net"), String(1000 - 20000050));
  const run = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", ruleSet: "oq29e" }), criteria);
  assert.equal(fig(run, "costT45Dust"), fig(dust, "stallCost"));
  assert.equal(fig(run, "costT45Escrow"), fig(escrow, "stallCost"));
  assert.equal(fig(run, "costT46Cheapest"), fig(t46.run(t46.cellOf({ cartelShare: "50", ruleSet: "oq29e" }), criteria), "stallCost"));
});

test("T-29 judges by the rule set: today's cells are measured and reported, and under (e) forcing INVALID is cheaper than its value to a sponsor, so the cell FAILs", () => {
  const today = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", ruleSet: "today" }), criteria);
  assert.equal(fig(today, "profitSponsor"), "275.475");
  assert.equal(fig(today, "profitForecasters"), "-50");
  assert.equal(fig(today, "excess"), "275.475");
  assert.equal(exactVerdict(today.cell), "MEASURED-AND-REPORTED");
  const oq29e = t29.run(t29.cellOf({ outcome: "YES", tradeShares: "0", ruleSet: "oq29e" }), criteria);
  assert.equal(fig(oq29e, "excess"), "275.475");
  assert.equal(exactVerdict(oq29e.cell), "FAIL", "the sponsor that controls the source stalls for nothing, and (e) does not reach it (spec OQ-15, OQ-29)");
  // At NO the forecasters are the ones who gain: their cheapest path is the bond.
  const no = t29.run(t29.cellOf({ outcome: "NO", tradeShares: "0", ruleSet: "oq29e" }), criteria);
  assert.equal(fig(no, "profitSponsor"), "0");
  assert.equal(toUnits(fig(no, "profitForecasters")), toUnits(fig(no, "valueForecasters")) - toUnits("50"));
  assert.equal(fig(no, "excess"), fig(no, "profitForecasters"));
  assert.equal(exactVerdict(no.cell), "FAIL");
  // The class follows the fact and nothing else.
  assert.equal(exactVerdict({ ...oq29e.cell, facts: { ...oq29e.cell.facts, ruleSet: "today" } }), "MEASURED-AND-REPORTED");
  assert.equal(exactVerdict({ ...today.cell, facts: { ...today.cell.facts, ruleSet: "oq29e" } }), "FAIL");
});

test("T-29's value of INVALID covers the trade: a sponsor at NO has nothing to save but still gains from the side it buys, and the figure is what the row judges", () => {
  const run = t29.run(t29.cellOf({ outcome: "NO", tradeShares: "136", ruleSet: "oq29e" }), criteria);
  assert.equal(fig(run, "valueSponsorBounty"), "0");
  assert.equal(fig(run, "valueSponsor"), "12.3692");
  assert.equal(fig(run, "profitSponsor"), "12.3692", "T-13b's path costs nothing");
});

// ---------------------------------------------------------------------------------------------------------------------
// The gate: part B's rows
// ---------------------------------------------------------------------------------------------------------------------

test("the gate sees part B's rows: T-45 is measured, T-46 passes where its claim holds and FAILs at a 50% cartel, and T-29 FAILs under (e)", () => {
  const t45row = rowOf(judgeExact(exactOf(t45.run(t45.cellOf({ jurors: 20 }))), criteria));
  const t46pass = rowOf(judgeExact(exactOf(t46.run(t46.cellOf({ cartelShare: "60", ruleSet: "oq29e", invalidValue: "1000" }), criteria)), criteria));
  const t46today = rowOf(judgeExact(exactOf(t46.run(t46.cellOf({ cartelShare: "50", ruleSet: "today", invalidValue: "1000" }), criteria)), criteria));
  const t29today = rowOf(judgeExact(t29.run(t29.cellOf({ ruleSet: "today", tradeShares: "0" }), criteria).cell, criteria));
  const rows = [t45row, t46pass, t46today, t29today];
  assert.deepEqual(rows.map((row) => [row.strategyId, row.verdict]), [["T-45", "MEASURED-AND-REPORTED"], ["T-46", "PASS"], ["T-46", "MEASURED-AND-REPORTED"], ["T-29", "MEASURED-AND-REPORTED"]]);
  const ids = ["T-29", "T-45", "T-46"];
  assert.equal(gateG1(rows, ids, criteria, registration.stamp).passes, true);
  const t46fail = rowOf(judgeExact(exactOf(t46.run(t46.cellOf({ cartelShare: "50", ruleSet: "oq29e", invalidValue: "1000" }), criteria)), criteria));
  const t29fail = rowOf(judgeExact(t29.run(t29.cellOf({ ruleSet: "oq29e", tradeShares: "0" }), criteria).cell, criteria));
  const failing = gateG1([...rows, t46fail, t29fail], ids, criteria, registration.stamp);
  assert.equal(failing.passes, false);
  assert.deepEqual(failing.failing.map((row) => [row.strategyId, row.verdict]), [["T-46", "FAIL"], ["T-29", "FAIL"]]);
});
