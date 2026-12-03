import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelClock, Rational } from "../packages/mechanism-model/src/index.ts";
import { PairWorld } from "../scripts/q13/scenarios.ts";
import { loadRegistration, rowOf, gateG1 } from "../scripts/q13/report.ts";
import { amount, fraction, judgeBound, judgeExact, strategyOf, type BoundCell, type ExactCell, type Fraction, type Verdict } from "../scripts/q13/verdict.ts";
import { REGISTRATION_FEE, exactText, toUnits, WAD } from "../scripts/q13/strategies/g1-arena.ts";
import { ROLE_STAKE, TimedMarket, TimedWorld, hoursToSeconds, judgeCurve, type BoundRun } from "../scripts/q13/strategies/g3-arena.ts";
import * as t9 from "../scripts/q13/strategies/t-9.ts";
import * as t10 from "../scripts/q13/strategies/t-10.ts";
import * as t18 from "../scripts/q13/strategies/t-18.ts";
import * as t26 from "../scripts/q13/strategies/t-26.ts";
import * as t49 from "../scripts/q13/strategies/t-49.ts";

// Q13 plan, Task 6, group 3 (T-9, T-10, T-18, T-26, T-49). Each strategy first has to make the model reproduce the figure the spec
// states for its row (red), and then the pre-registered verdict function has to give the expected class. Judged under the amended
// registration (`loadRegistration().amended`), with no threshold in any strategy.

const registration = loadRegistration();
const criteria = registration.amended;
const boundOf = (run: { bound: BoundCell | undefined; cellId: string }): BoundCell => {
  if (run.bound === undefined) throw new Error(`${run.cellId} has no bound`);
  return run.bound;
};
// A gate cell carries a judged bound; a curve cell carries none, and is judged for the curve only (`judgeCurve`: a plain verdict that no row can be made from).
const boundVerdict = (run: { bound: BoundCell | undefined; cellId: string }): Verdict => judgeBound(boundOf(run), criteria).verdict;
const curveVerdict = (run: BoundRun): Verdict => judgeCurve(run, criteria).verdict;
// The entry fee at which T-26 and T-49 are gated in these tests; the controller sets the real one from section 5's `entryFeeRate` sweep.
const GATE_FEE = "0.0002";
const TOLERANCE = Number(strategyOf(criteria, "T-26").constants!["workingOutageToleranceHours"]);
/** The gate of T-49: the phase T-26 picks, the fee, and the smallest agent settings that pass at every drop probability of the grid. */
let gate49Memo: t49.Gate | undefined;
function gate49(entryFeeRate: string = GATE_FEE): t49.Gate {
  const { revealHours } = gate26(entryFeeRate);
  if (gate49Memo?.entryFeeRate === entryFeeRate && gate49Memo.revealHours === revealHours) return gate49Memo;
  const rows = t49.agentCurve(t49.cellOf({ entryFeeRate, revealHours }), {}, criteria);
  const picked = t49.chooseAgent(rows);
  if (picked === undefined) throw new Error("no agent setting of the grid passes");
  return (gate49Memo = { entryFeeRate, revealHours, ...picked });
}
/** The gate of T-26 and T-49: the fee, the tolerance and the phase the section 5 rule picks at that tolerance (nothing typed here but the fee). */
function gate26(entryFeeRate: string = GATE_FEE): t26.Gate {
  const constants = (criteria.sweeps.forecastRevealHours as unknown as { constants: { resendIntervals: number; outageToleranceHours: number } }).constants;
  const rule = { outageToleranceHours: constants.outageToleranceHours, resendIntervals: constants.resendIntervals };
  const revealHours = t26.chooseRevealHours(t26.revealCurve(t26.cellOf({ entryFeeRate }), criteria.sweeps.forecastRevealHours.grid, rule, criteria));
  if (revealHours === undefined) throw new Error("the rule picks no phase of the grid");
  return { entryFeeRate, outageHours: rule.outageToleranceHours, revealHours };
}
const measuredVerdict = (cell: ExactCell): Verdict => judgeExact(cell, criteria).verdict;
const fig = (run: { figures: Readonly<Record<string, string>> }, key: string): string => {
  const value = run.figures[key];
  if (value === undefined) throw new Error(`the run reports no figure ${key}`);
  return value;
};
const same = (a: Fraction, b: Fraction): boolean => a.num * b.den === b.num * a.den;
const rat = (num: bigint, den: bigint): Fraction => fraction(num, den);
const shares = (text: string): Rational => Rational.of(toUnits(text));

// ---------------------------------------------------------------------------------------------------------------------
// T-18: an honest operator misses reveals (spec 8.2 T-18, rule 9; proposals 2.4 T9)
// ---------------------------------------------------------------------------------------------------------------------

test("T-18 reproduces the spec's first-order ratio: 4.8% at a 5-point edge, 9.1% at 10 and 16.7% at 20, from the engine's own gain and forfeit", () => {
  const five = t18.run(t18.cellOf());
  // The engine's numbers at b = 0.5, a report of 0.55 in a band of 0.05, B = 1,000: the worst loss per share is 0.0525.
  assert.equal(fig(five, "deposit"), "52.5");
  assert.equal(fig(five, "forfeit"), "52.5", "a missed commit forfeits its whole deposit (it would have filled alone)");
  assert.equal(fig(five, "lock"), "52.5", "a revealed commit keeps the same worst loss as its lock");
  assert.equal(fig(five, "grossGain"), "2.5", "d^2 x 1,000 = 0.0025 x 1,000, before the entry fee");
  assert.equal(fig(five, "specRatio"), "0.047619", "2.5 / 52.5, the script's 4.8%");
  assert.equal(fig(t18.run(t18.cellOf({ edgePoints: "10" })), "specRatio"), "0.090909", "the script's 9.1%");
  assert.equal(fig(t18.run(t18.cellOf({ edgePoints: "20" })), "specRatio"), "0.166667", "the script's 16.7%");
});

test("T-18: the exact break-even is net-zero over the engine's four runs, 23/550 = 4.1818% at the 0.02% fee, and every net is the engine's", () => {
  const run = t18.run(t18.cellOf());
  assert.equal(fig(run, "fee"), "0.2", "ceil(phi x) = 0.0002 x 1,000");
  assert.equal(fig(run, "netReveal"), "2.3", "0.55 x 47.3 + 0.45 x (-52.7)");
  assert.equal(fig(run, "netMiss"), "-52.7", "the forfeit and the fee, at either outcome");
  assert.equal(run.breakEven.toString(), "23/550", "R / (R - M) = 2.3 / 55");
  assert.equal(fig(run, "breakEven"), "0.041818");
  // The curve over the miss rate: (1 - m) R + m M, exactly.
  assert.equal(fig(run, "net@0%"), "2.3");
  assert.equal(fig(run, "net@4%"), "0.1");
  assert.equal(fig(run, "net@5%"), "-0.45");
  assert.equal(fig(run, "net@10%"), "-3.2", "0.9 x 2.3 + 0.1 x (-52.7)");
  const economics = t18.economics(t18.cellOf());
  assert.equal(economics.net.revealYes, toUnits("47.3"));
  assert.equal(economics.net.revealNo, toUnits("-52.7"));
  assert.equal(economics.net.missYes, toUnits("-52.7"));
  assert.equal(economics.net.missNo, toUnits("-52.7"));
  assert.deepEqual(run.calls, { commit: 4, reveal: 2, release: 4, claim: 4 });
  assert.ok(run.shadowChecks > 0, "the I-23 shadow check ran on the integer engine");
});

test("T-18 is judged at the fee of the spec's figure, phi = 0, where the exact break-even is 1/22 = 4.5455% and PASSes 4.8% within 0.5 points", () => {
  const gate = t18.run(t18.gateCell());
  assert.equal(gate.role, "gate");
  assert.equal(t18.gateCell().entryFeeRate, "0");
  assert.equal(fig(gate, "fee"), "0", "no entry fee");
  assert.equal(fig(gate, "netReveal"), "2.5", "the whole gross gain: d^2 x 1,000");
  assert.equal(fig(gate, "netMiss"), "-52.5", "the forfeit alone");
  assert.equal(fig(gate, "specRatio"), "0.047619", "the first-order figure at the same cell");
  assert.equal(gate.breakEven.toString(), "1/22", "2.5 / (2.5 + 52.5) = 5/110");
  assert.ok(same(boundOf(gate).value as Fraction, rat(1n, 22n)));
  assert.equal(boundOf(gate).metric, "breakEvenMissRate");
  assert.equal(boundVerdict(gate), "PASS");
  const reason = judgeBound(boundOf(gate), criteria).reason;
  assert.ok(reason.includes("0.045455") && reason.includes("0.048000") && reason.includes("0.005000"), reason);
  // The amended registration says so; the raw registration keeps the registered sentence.
  assert.ok(strategyOf(criteria, "T-18").passRule.includes("judged at an entry fee phi = 0"));
  assert.ok(!strategyOf(registration.criteria, "T-18").passRule.includes("phi = 0"));
  // The bound is still the registered one: 0.048 within 0.005 (a break-even of 0.05 fails it).
  assert.equal(judgeBound({ ...boundOf(gate), value: rat(1n, 18n) }, criteria).verdict, "FAIL", "5.5556% is more than 0.5 points above 4.8%");
});

test("T-18 over the fee grid is a curve of reported figures: the break-even falls with the fee, and no fee of the grid carries a judged bound", () => {
  const expected: Record<string, string> = {
    "0.00005": "0.044545",
    "0.0001": "0.043636",
    "0.0002": "0.041818",
    "0.0005": "0.036364",
    "0.001": "0.027273",
    "0.002": "0.009091",
    "0.005": "0.000000",
  };
  let cells = 0;
  let previous = Rational.of(1n, 22n);
  for (const cell of t18.cells()) {
    const run = t18.run(cell);
    assert.equal(fig(run, "breakEven"), expected[cell.entryFeeRate]!, cell.entryFeeRate);
    assert.equal(run.role, "curve", cell.entryFeeRate);
    assert.equal(run.bound, undefined, `${cell.entryFeeRate}: a curve cell carries no bound for the gate`);
    assert.throws(() => judgeCurve(run, criteria), /no judged measure/, "T-18 off phi = 0 is reported, not judged");
    assert.equal(fig(run, "specRatio"), "0.047619", "the spec's ratio does not depend on the fee");
    assert.ok(run.breakEven.lte(previous), "the break-even never rises with the fee");
    previous = run.breakEven;
    cells++;
  }
  assert.equal(cells, 7);
  assert.equal(t18.run(t18.cellOf({ entryFeeRate: "0.0002" })).breakEven.toString(), "23/550");
  // The grid holds no phi = 0 cell: the gate cell is its own.
  assert.ok(!t18.grid.entryFeeRate.includes("0"));
});

test("T-18 judges only the registered cell family at phi = 0 (5-point edge, band equal to the edge, baseline 0.5); other cells are reported, not judged", () => {
  const at0 = (over: Partial<t18.Cell>) => t18.run(t18.cellOf({ entryFeeRate: "0", ...over }));
  assert.equal(at0({ edgePoints: "10" }).bound, undefined);
  assert.equal(at0({ edgePoints: "10" }).role, "curve");
  assert.equal(fig(at0({ edgePoints: "10" }), "registeredCell"), "no");
  assert.equal(at0({ baselineProbability: "0.3" }).bound, undefined);
  assert.equal(at0({ bandPoints: "10" }).bound, undefined);
  assert.notEqual(at0({ bandPoints: "5" }).bound, undefined, "an explicit band equal to the edge is the registered cell");
  // A wider band means a larger deposit lost on a miss, so a lower break-even: the spec's "when the band equals the edge" matters.
  const wide = t18.run(t18.cellOf({ bandPoints: "10", entryFeeRate: "0.0001" }));
  assert.equal(fig(wide, "forfeit"), "110", "0.1 x 1.1 x 1,000 at b = 0.5: the worst loss inside a band of 10 points");
  // At a baseline of 0.3 the worse side of the band costs 72.5 per 1,000.
  assert.equal(fig(t18.run(t18.cellOf({ baselineProbability: "0.3" })), "forfeit"), "72.5");
});

test("T-18 judgeBound is refused an unknown metric and fails a doctored cell with an invariant violation", () => {
  const bound = boundOf(t18.run(t18.gateCell()));
  assert.equal(judgeBound(bound, criteria).verdict, "PASS");
  assert.equal(judgeBound({ ...bound, invariantViolations: 1 }, criteria).verdict, "FAIL");
  assert.throws(() => judgeBound({ ...bound, metric: "breakEven" }, criteria), /no bound named/);
});

// ---------------------------------------------------------------------------------------------------------------------
// T-26: a sequencer outage during a reveal phase (spec 8.2 T-26, OQ-19; plan section 5)
// ---------------------------------------------------------------------------------------------------------------------

/** An oracle for `outageCases` built a different way: second-resolution tables for the outage and the retry grid. */
function oracle(phase: number, outage: number, retry: number, slot: number, offsets: number) {
  let cases = 0;
  let misses = 0;
  let latest = -1;
  let worst = 0;
  for (let start = slot - outage; start < phase; start += slot) {
    if (start + outage <= 0) continue;
    let missesHere = 0;
    for (let i = 0; i < offsets; i++) {
      const offset = Math.floor((i * retry) / offsets);
      const down = new Set<number>();
      for (let t = Math.max(start, -1); t < start + outage && t < phase; t++) down.add(t);
      let landed = -1;
      for (let t = offset; t < phase; t += retry) {
        if (!down.has(t)) {
          landed = t;
          break;
        }
      }
      cases++;
      if (landed < 0) {
        misses++;
        missesHere++;
      } else latest = Math.max(latest, landed);
    }
    worst = Math.max(worst, missesHere);
  }
  return { cases, misses, latest, worst };
}

test("T-26 outageCases agrees with an independent second-by-second oracle on a grid of phases, outages and retry intervals", () => {
  for (const [phase, outage, retry, slot, offsets] of [
    [3600, 1800, 900, 300, 4],
    [3600, 3600, 900, 300, 4],
    [7200, 3600, 600, 300, 3],
    [1800, 5400, 900, 300, 4],
    [2400, 600, 300, 300, 1],
    [3000, 3000, 1200, 300, 5],
  ] as const) {
    const got = t26.outageCases({ phase: BigInt(phase), outage: BigInt(outage), retry: BigInt(retry), slot: BigInt(slot), offsets });
    const want = oracle(phase, outage, retry, slot, offsets);
    assert.equal(got.cases, want.cases, `${phase}/${outage}/${retry}`);
    assert.equal(got.misses, want.misses, `${phase}/${outage}/${retry}`);
    assert.equal(got.latestLanding === undefined ? -1 : Number(got.latestLanding), want.latest, `${phase}/${outage}/${retry}`);
    assert.equal(got.worstStartMisses, want.worst, `${phase}/${outage}/${retry}: the retry offsets that miss at the worst start`);
    assert.equal(got.offsets, offsets);
  }
});

test("T-26 gate cell: a 6-hour outage (SQ2) against a 12-hour phase and 15-minute retries misses nothing, and the engine takes the latest reveal and refuses revealEnd", () => {
  const gate = gate26();
  assert.deepEqual(gate, { entryFeeRate: GATE_FEE, outageHours: 6, revealHours: 12 });
  const run = t26.run(t26.gateCell(gate), gate);
  assert.equal(run.role, "gate");
  assert.equal(fig(run, "phaseSeconds"), "43200", "the phase length is the engine's");
  assert.equal(fig(run, "cases"), "860", "(6 h + 12 h) / 5 min - 1 start slots x 4 retry offsets");
  assert.equal(fig(run, "misses"), "0");
  assert.equal(fig(run, "worstStartMisses"), "0");
  assert.equal(fig(run, "missRate"), "0.000000");
  assert.equal(fig(run, "latestLandingSeconds"), "22275", "6 h plus the agent's 11 m 15 s offset: the last retry that survives the worst outage");
  assert.equal(fig(run, "refusedAtRevealEnd"), "NotRevealPhase");
  assert.equal(fig(run, "forfeitReplayed"), "none", "no case misses, so no miss is replayed");
  assert.equal(boundVerdict(run), "PASS");
  assert.equal(run.bound!.zeroToleranceViolations, 0);
  assert.deepEqual(run.calls, { commit: 1, reveal: 1, release: 0, claim: 0 });
  assert.ok(run.shadowChecks > 0);
  // The reference is the T-18 break-even at the gate's own fee, computed from the model (not the 1/22 of T-18's phi = 0 gate cell).
  assert.ok(same(run.bound!.reference as Fraction, rat(23n, 550n)));
  assert.equal(fig(run, "reference"), "0.041818");
  assert.equal(run.reference.toString(), t18.economics(t18.cellOf({ entryFeeRate: GATE_FEE })).breakEven.toString());
  // The gate's fee is a parameter: at another fee the reference is that fee's break-even.
  const other = { ...gate, entryFeeRate: "0.0005" };
  const dear = t26.run(t26.gateCell(other), other);
  assert.equal(dear.role, "gate");
  assert.equal(dear.reference.toString(), t18.economics(t18.cellOf({ entryFeeRate: "0.0005" })).breakEven.toString());
  assert.equal(fig(dear, "reference"), "0.036364");
});

test("T-26 reproduces the spec's reading: no forfeit when the phase exceeds the outage by the retry interval, and some forfeit when it exceeds it by less", () => {
  // Outage 3 h, retry 15 min: a phase of 3 h 15 min is enough, 3 h 10 min and 3 h are not.
  const exact = t26.run(t26.cellOf({ outageHours: 3, revealHours: 3.25 }));
  assert.equal(fig(exact, "misses"), "0");
  const short = t26.run(t26.cellOf({ outageHours: 3, revealHours: 3 + 10 / 60 }));
  assert.ok(Number(fig(short, "misses")) > 0, "a phase 10 minutes above the outage still loses some retry grids");
  const equal = t26.run(t26.cellOf({ outageHours: 3, revealHours: 3 }));
  assert.equal(fig(equal, "cases"), "284", "(3 h + 3 h) / 5 min - 1 start slots x 4 retry offsets");
  assert.equal(fig(equal, "misses"), "12", "only the starts within one retry interval of the phase's start cover every retry: 3 slots x 4 offsets");
  assert.equal(fig(equal, "worstStartMisses"), "4", "and at such a start every one of the 4 retry offsets misses");
  assert.equal(fig(equal, "missRate"), "1.000000", "an outage as long as the phase can take every honest forecaster's reveal at once (spec 8.2 T-26)");
  const want = oracle(10_800, 10_800, 900, 300, 4);
  assert.deepEqual([want.cases, want.misses, want.worst], [284, 12, 4], "the second-by-second oracle agrees");
});

test("T-26 where the bound binds: a 6-hour outage against a 6-hour phase misses at the worst start in every offset, far above a tenth of the T-18 break-even, and the engine's forfeit is replayed", () => {
  const run = t26.run(t26.cellOf({ revealHours: 6 }));
  assert.equal(run.role, "curve", "a sweep cell is a curve cell: its figures are reported, its FAIL never reaches the gate");
  assert.equal(run.bound, undefined);
  assert.equal(fig(run, "cases"), "572");
  assert.equal(fig(run, "misses"), "12", "3 slots x 4 offsets across all the starts: the total, which dilutes as the span grows");
  assert.equal(fig(run, "worstStartMisses"), "4");
  assert.equal(fig(run, "missRate"), "1.000000", "the worst start: all 4 retry offsets of the same outage miss");
  assert.equal(run.missRate.toString(), "1");
  assert.equal(curveVerdict(run), "FAIL", "1 against 0.1 x 0.041818 = 0.0041818");
  assert.ok(judgeCurve(run, criteria).reason.includes("1.000000"));
  assert.equal(fig(run, "forfeitPerMiss"), "52.5");
  assert.equal(fig(run, "forfeitReplayed"), "52.5", "the engine's own forfeit for a commit that was never revealed");
  assert.equal(fig(run, "expectedForfeit"), "52.5", "every offset of the worst start forfeits the whole deposit");
  assert.equal(fig(run, "grossReward"), "2.5");
  assert.equal(fig(run, "forfeitShareOfReward"), "21.000000", "the expected forfeit (52.5) as a share of the 2.5 gross reward");
  assert.equal(fig(run, "latestLandingSeconds"), "21375");
  assert.deepEqual(run.calls, { commit: 2, reveal: 1, release: 1, claim: 1 });
  // The same cell as the gate cell is judged: its FAIL is a judged row.
  const gate = { entryFeeRate: GATE_FEE, outageHours: 6, revealHours: 6 };
  const judged = t26.run(t26.gateCell(gate), gate);
  assert.equal(judged.role, "gate");
  assert.equal(boundVerdict(judged), "FAIL");
});

test("T-26 sweep (outage 0.5 to 48 hours, reveal phase 1 to 48): the miss rate falls as the phase grows, every cell whose phase is under the outage plus the retry interval FAILs, and the first PASS of each row is the first clean phase", () => {
  const rows = new Map<number, Map<number, { rate: Rational; verdict: Verdict }>>();
  let cells = 0;
  for (const cell of t26.cells()) {
    const run = t26.run(cell);
    cells++;
    const verdict = curveVerdict(run);
    rows.set(cell.outageHours, (rows.get(cell.outageHours) ?? new Map()).set(cell.revealHours, { rate: run.missRate, verdict }));
    assert.equal(run.role, "curve", run.cellId);
    assert.equal(run.bound, undefined, run.cellId);
    if (cell.revealHours <= cell.outageHours) assert.equal(run.missRate.toString(), "1", `${run.cellId}: a phase no longer than the outage misses at the worst start, at every length`);
    if (cell.revealHours * 60 >= cell.outageHours * 60 + cell.retryMinutes) assert.equal(run.missRate.toString(), "0", `${run.cellId}: no miss when the phase exceeds the outage by a retry interval`);
    if (cell.revealHours <= cell.outageHours) assert.equal(verdict, "FAIL", run.cellId);
  }
  assert.equal(cells, 42);
  for (const [outage, row] of rows) {
    const hours = [...row.keys()].sort((a, b) => a - b);
    for (let i = 1; i < hours.length; i++) assert.ok(row.get(hours[i]!)!.rate.lte(row.get(hours[i - 1]!)!.rate), `outage ${outage}: the miss rate never rises with the phase`);
  }
  // The rows the plan names: 6 h is clean from 12 h; 24 h from 48 h; 48 h is not clean at any phase of the grid.
  const clean = (outage: number) => [...rows.get(outage)!].filter(([, v]) => v.verdict === "PASS").map(([h]) => h);
  assert.deepEqual(clean(0.5), [1, 3, 6, 12, 24, 48]);
  assert.deepEqual(clean(6), [12, 24, 48]);
  assert.deepEqual(clean(24), [48]);
  // An outage as long as the phase covers every retry from the starts at the phase's start, however long the span: the worst start
  // misses in every offset, so the 48-hour row fails at 48 hours (the share over all starts, 12 of 4,604, would have passed it).
  assert.deepEqual(clean(48), []);
  assert.equal(rows.get(48)!.get(48)!.rate.toString(), "1");
  assert.equal(rows.get(24)!.get(24)!.rate.toString(), "1");
  assert.equal(rows.get(6)!.get(6)!.rate.toString(), "1");
});

test("T-26 picks forecastRevealSeconds by the rule of section 5: 12 hours at the 6-hour tolerance, for every retry interval of the grid", () => {
  const constants = (criteria.sweeps.forecastRevealHours as unknown as { constants: { resendIntervals: number; outageToleranceHours: number; missRateFractionOfBreakEven: string } }).constants;
  const rule = { outageToleranceHours: constants.outageToleranceHours, resendIntervals: constants.resendIntervals };
  assert.equal(rule.outageToleranceHours, criteria.decisions.SQ2.revealOutageToleranceHours, "the rule's tolerance is the SQ2 decision");
  assert.equal(rule.outageToleranceHours, 6);
  assert.equal(strategyOf(criteria, "T-26").constants!["workingOutageToleranceHours"], 6);
  assert.equal(strategyOf(criteria, "T-26").bounds![0]!.fraction, constants.missRateFractionOfBreakEven, "the picking rule and the bound use one fraction");
  const hours = criteria.sweeps.forecastRevealHours.grid;
  for (const retryMinutes of t26.grid.retryMinutes) {
    const curve = t26.revealCurve(t26.cellOf({ retryMinutes }), hours, rule, criteria);
    assert.deepEqual(curve.map((row) => row.verdict), ["FAIL", "FAIL", "FAIL", "PASS", "PASS", "PASS"], `retry ${retryMinutes} minutes`);
    assert.deepEqual(curve.map((row) => row.marginOk), [false, false, false, true, true, true], `retry ${retryMinutes} minutes`);
    assert.equal(t26.chooseRevealHours(curve), 12, `retry ${retryMinutes} minutes`);
  }
  // A phase that passes the bound but not the margin is not chosen: 6 h 15 min misses nothing (one retry interval above the outage)
  // but is not two intervals above it; 6 h 30 min is exactly two intervals above, and is.
  const curve = t26.revealCurve(t26.cellOf(), [6, 6.25, 6.5, 12], rule, criteria);
  assert.deepEqual(curve.map((row) => row.verdict), ["FAIL", "PASS", "PASS", "PASS"]);
  assert.deepEqual(curve.map((row) => row.marginOk), [false, false, true, true]);
  assert.deepEqual(curve.map((row) => row.ok), [false, false, true, true]);
  assert.equal(t26.chooseRevealHours(curve), 6.5);
  assert.equal(t26.chooseRevealHours([...curve].reverse()), 6.5, "the pick does not depend on the order of the rows");
  assert.equal(t26.chooseRevealHours(curve.slice(0, 2)), undefined, "no value of the grid: the report says so");
});

test("T-26 and T-49 count a reveal the engine takes at or after revealEnd as a zero-tolerance violation, through the real run path (a patched engine answer)", () => {
  const original = TimedMarket.prototype.reveal;
  const g26 = gate26();
  const g49 = gate49();
  try {
    // An engine that takes every reveal, whatever the time: its refusal at revealEnd is gone.
    TimedMarket.prototype.reveal = function (this: TimedMarket) {
      return "ok";
    };
    const late26 = t26.run(t26.gateCell(g26), g26);
    assert.equal(late26.bound!.zeroToleranceViolations, 1, "the reveal at revealEnd was taken");
    assert.equal(boundVerdict(late26), "FAIL", "the bound that passed with a true engine now fails, whatever the miss rate");
    // A curve cell counts it too (its figure), and its curve verdict fails.
    const curve26 = t26.run(t26.cellOf());
    assert.equal(fig(curve26, "lateReveals"), "1");
    assert.equal(curveVerdict(curve26), "FAIL");
    const late49 = t49.run(t49.cellOf({ marginBlocks: 0, resends: 1 }));
    assert.equal(fig(late49, "lateSends"), "2", "both sends land at or after revealEnd and were taken");
    assert.equal(curveVerdict(late49), "FAIL");
    const gated49 = t49.run(t49.gateCell(g49), g49);
    assert.equal(gated49.bound!.zeroToleranceViolations, 0, "the gate's sends are inside the phase");
    // A send inside the phase that the engine takes is not a violation.
    assert.equal(fig(t49.run(t49.cellOf()), "lateSends"), "0", "both sends are inside the phase");
  } finally {
    TimedMarket.prototype.reveal = original;
  }
  assert.equal(t26.run(t26.gateCell(g26), g26).bound!.zeroToleranceViolations, 0);
  assert.equal(boundVerdict(t26.run(t26.gateCell(g26), g26)), "PASS");
});

test("T-26 refuses a cell with no start slot that touches the phase, and a doctored zero-tolerance count FAILs the bound", () => {
  assert.throws(() => t26.outageCases({ phase: 3600n, outage: 0n, retry: 900n, slot: 300n, offsets: 4 }), RangeError);
  const gate = gate26();
  const bound = t26.run(t26.gateCell(gate), gate).bound!;
  assert.equal(judgeBound(bound, criteria).verdict, "PASS");
  assert.equal(judgeBound({ ...bound, zeroToleranceViolations: 1 }, criteria).verdict, "FAIL");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-49: a reorganization or a sequencer delay near a phase end (spec 8.2 T-49, rule 9, I-19)
// ---------------------------------------------------------------------------------------------------------------------

test("T-49 with the agent's margin and one resend: both sends land inside the phase, the miss rate is the drop probability squared, and it passes", () => {
  const gate = gate49();
  assert.deepEqual(gate, { entryFeeRate: GATE_FEE, revealHours: 12, marginBlocks: 3, resends: 1 });
  const run = t49.run(t49.gateCell(gate), gate);
  assert.equal(run.role, "gate");
  assert.equal(fig(run, "engineAnswers"), "ok,ok");
  assert.equal(fig(run, "landingsFromRevealEnd"), "-6,-2", "3 blocks of 2 seconds before revealEnd, then 2 blocks later");
  assert.equal(fig(run, "sendsInPhase"), "2");
  assert.ok(same(run.bound!.value as Fraction, rat(1n, 400n)));
  assert.equal(fig(run, "missRate"), "0.002500000");
  assert.ok(same(run.bound!.reference as Fraction, rat(23n, 550n)), "the T-18 break-even at the gate's own fee");
  assert.equal(run.reference.toString(), t18.economics(t18.cellOf({ entryFeeRate: GATE_FEE })).breakEven.toString());
  assert.equal(boundVerdict(run), "PASS");
  // The gate's fee is a parameter: its reference follows.
  const dear = { ...gate, entryFeeRate: "0.0005" };
  assert.equal(fig(t49.run(t49.gateCell(dear), dear), "reference"), "0.036364");
  assert.equal(fig(run, "expectedForfeit"), "0.13125", "1/400 of the 52.5 forfeit");
  assert.deepEqual(run.calls, { commit: 2, reveal: 2, release: 0, claim: 0 });
  assert.ok(run.shadowChecks > 0);
});

test("T-49 where the bound binds: with no resend a 5% drop probability misses 5%, above the 4.18% break-even; with no margin the engine refuses every send", () => {
  const noResend = t49.run(t49.cellOf({ resends: 0 }));
  assert.equal(fig(noResend, "missRate"), "0.050000000");
  assert.equal(noResend.role, "curve");
  assert.equal(curveVerdict(noResend), "FAIL", "0.05 against 0.041818");
  assert.ok(judgeCurve(noResend, criteria).reason.includes("0.050000"));
  const atOne = t49.run(t49.cellOf({ resends: 0, dropProbability: "0.01" }));
  assert.equal(curveVerdict(atOne), "PASS", "1% is under the break-even even with no resend");
  const noMargin = t49.run(t49.cellOf({ marginBlocks: 0 }));
  assert.equal(fig(noMargin, "engineAnswers"), "NotRevealPhase,NotRevealPhase", "a send at revealEnd is too late, and so is the resend");
  assert.equal(fig(noMargin, "sendsInPhase"), "0");
  assert.equal(fig(noMargin, "missRate"), "1.000000000");
  assert.equal(curveVerdict(noMargin), "FAIL");
});

test("T-49: a resend that does not fit in the margin is refused by the engine, and a sequencer delay moves every landing", () => {
  // Margin 2 blocks, the resend 2 blocks later: it lands at revealEnd, and the engine refuses it.
  const tight = t49.run(t49.cellOf({ marginBlocks: 2 }));
  assert.equal(fig(tight, "engineAnswers"), "ok,NotRevealPhase");
  assert.equal(fig(tight, "landingsFromRevealEnd"), "-4,0");
  assert.equal(fig(tight, "missRate"), "0.050000000", "only the first send was inside the phase");
  assert.equal(curveVerdict(tight), "FAIL");
  // A delay of 3 blocks pushes a send 3 blocks before revealEnd onto revealEnd.
  const delayed = t49.run(t49.cellOf({ delayBlocks: 3 }));
  assert.equal(fig(delayed, "engineAnswers"), "NotRevealPhase,NotRevealPhase");
  assert.equal(fig(delayed, "landingsFromRevealEnd"), "0,4");
  assert.equal(curveVerdict(delayed), "FAIL");
  assert.equal(fig(t49.run(t49.cellOf({ delayBlocks: 2 })), "engineAnswers"), "ok,NotRevealPhase");
  // 12-second blocks: the same margin of 3 blocks is 36 seconds, the resend 24 seconds after the first.
  const slow = t49.run(t49.cellOf({ blockSeconds: 12 }));
  assert.equal(fig(slow, "landingsFromRevealEnd"), "-36,-12");
  assert.equal(fig(slow, "engineAnswers"), "ok,ok");
});

test("T-49 clamps a margin that reaches back past the phase's start to commitEnd, where the engine takes the reveal", () => {
  // A 10-second phase and a 20-second margin: the send would be before commitEnd, so it is sent at commitEnd.
  const run = t49.run(t49.cellOf({ revealHours: 10 / 3600, marginBlocks: 10, resends: 0 }));
  assert.equal(fig(run, "engineAnswers"), "ok");
  assert.equal(fig(run, "landingsFromRevealEnd"), "-10", "commitEnd is 10 seconds before revealEnd");
});

test("T-49 sweep: the agents' settings are the smallest that pass at every drop probability, 1 resend and a 3-block margin, and the curve is monotone", () => {
  const rows = t49.agentCurve(t49.cellOf(), {}, criteria);
  assert.equal(rows.length, 3 * 4 * 21);
  assert.deepEqual(t49.chooseAgent(rows), { resends: 1, marginBlocks: 3 });
  const at = (drop: string, resends: number, margin: number) => rows.find((r) => r.dropProbability === drop && r.resends === resends && r.marginBlocks === margin)!;
  // The picks' neighbours: the margin below fails at 5% (the resend lands at revealEnd), and no resend fails at 5% at any margin.
  assert.equal(at("0.05", 1, 2).verdict, "FAIL");
  assert.equal(at("0.05", 1, 3).verdict, "PASS");
  for (const margin of t49.grid.marginBlocks) assert.equal(at("0.05", 0, margin).verdict, "FAIL", `margin ${margin}`);
  // At 1% and 0.1% a single send with a margin is enough.
  assert.equal(at("0.01", 0, 1).verdict, "PASS");
  assert.equal(at("0.001", 0, 1).verdict, "PASS");
  assert.equal(at("0.001", 0, 0).verdict, "FAIL", "no margin: every send is too late");
  // More resends (each needing 2 more blocks of margin) lower the miss rate: p^n at margin 2n + 1.
  assert.equal(at("0.05", 2, 5).missRate.toString(), "1/8000");
  assert.equal(at("0.05", 3, 7).missRate.toString(), "1/160000");
  assert.equal(at("0.05", 3, 6).missRate.toString(), "1/8000");
  // The pick takes the smallest resend count first: a pass with no resend and a long margin beats one with a resend and a short one.
  const row = (resends: number, marginBlocks: number, verdict: Verdict) => ({ resends, marginBlocks, dropProbability: "0.05", missRate: Rational.ZERO, reference: Rational.ONE, verdict }) as t49.AgentRow;
  assert.deepEqual(t49.chooseAgent([row(1, 3, "PASS"), row(0, 9, "PASS"), row(0, 4, "FAIL")]), { resends: 0, marginBlocks: 9 });
  assert.deepEqual(t49.chooseAgent([row(1, 5, "PASS"), row(1, 3, "PASS"), row(2, 1, "PASS")]), { resends: 1, marginBlocks: 3 });
  // A setting passes only if every drop probability passes.
  assert.deepEqual(t49.chooseAgent([row(0, 2, "PASS"), { ...row(0, 2, "FAIL"), dropProbability: "0.01" }, row(1, 3, "PASS")]), { resends: 1, marginBlocks: 3 });
  // Nothing passes when no row does.
  assert.equal(t49.chooseAgent(rows.filter((row) => row.resends === 0)), undefined);
});

test("T-49 at the phase T-26 picks: the gate cell passes at every drop probability, and a doctored zero-tolerance count FAILs it", () => {
  const gate = gate49();
  assert.equal(gate.revealHours, gate26().revealHours, "the gate's phase is the one T-26 picks");
  for (const dropProbability of t49.grid.dropProbability) {
    const run = t49.run(t49.gateCell(gate, { dropProbability }), gate);
    assert.equal(run.role, "gate", dropProbability);
    assert.equal(boundVerdict(run), "PASS", dropProbability);
  }
  // A cell off the gate (another margin, resend count, phase or fee) is a curve cell, whatever its numbers.
  for (const off of [{ ...gate, marginBlocks: gate.marginBlocks - 1 }, { ...gate, resends: gate.resends - 1 }, { ...gate, revealHours: 24 }, { ...gate, entryFeeRate: "0.0005" }])
    assert.equal(t49.run(t49.gateCell(gate), off).role, "curve", JSON.stringify(off));
  const bound = t49.run(t49.gateCell(gate), gate).bound!;
  assert.equal(judgeBound({ ...bound, zeroToleranceViolations: 1 }, criteria).verdict, "FAIL");
  assert.equal(judgeBound({ ...bound, invariantViolations: 1 }, criteria).verdict, "FAIL");
});

// ---------------------------------------------------------------------------------------------------------------------
// The shared world: one clock, and the engine's phase gate
// ---------------------------------------------------------------------------------------------------------------------

test("the timed world drives every action from its one ModelClock, and the engine's phase gate is the world's only judge of a reveal's time", () => {
  const world = new TimedWorld({ entryFeeRate: "0.0002", commitSeconds: hoursToSeconds(1), revealSeconds: hoursToSeconds(2) });
  const market = world.market({ b0: "0.5", firstAllowance: "1000" });
  assert.equal(market.commitEnd - market.commitStart, 3600n);
  assert.equal(market.revealEnd - market.commitEnd, 7200n);
  market.commit(toUnits("1000"), toUnits("0.55"), toUnits("0.05"));
  assert.equal(world.clock.now(), market.commitStart + 1n, "the commit moved the clock");
  assert.equal(market.reveal(market.commitEnd - 1n), "NotRevealPhase", "a reveal before the phase is too early");
  assert.equal(world.clock.now(), market.commitEnd - 1n);
  assert.equal(market.reveal(market.revealEnd - 1n), "ok", "the last second of the phase");
  assert.throws(() => market.reveal(market.commitEnd), /ClockWentBackwards|backwards/i, "the clock never goes back: a model error, not a strategy revert");
  // A second market starts after the first one's clock, and the phases are the world's parameters.
  const next = world.market({ b0: "0.5", firstAllowance: "1000" });
  assert.ok(next.commitStart > market.closeAt);
  assert.equal(world.params.forecastRevealSeconds, 7200n);
  assert.throws(() => new PairWorld({ clock: new ModelClock() }), /exact engine off/, "two engines would move the one clock twice");
  assert.throws(() => new PairWorld({ clock: new ModelClock(), exact: true }), /exact engine off/);
  assert.throws(() => new TimedWorld({ entryFeeRate: "0.0002", commitSeconds: 3600n, revealSeconds: 3600n }).world.step({ type: "audit", marketId: 99n }, { kind: "ok" }), /./, "a step on a market that does not exist is a model error");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-9: sybil identities copy the baseline to qualify for credit (spec 8.2 T-9, 4.9)
// ---------------------------------------------------------------------------------------------------------------------

test("T-9 reproduces the spec's cost: with no minimum exposure an identity qualifies for 10 bUSD plus its entry fees, and 100 bUSD of refundable stake", () => {
  const run = t9.run(t9.cellOf({ identities: 4, nMin: 1600 }));
  assert.equal(fig(run, "qualified"), "4");
  assert.equal(fig(run, "registration"), "10");
  assert.equal(fig(run, "entryFee"), "0.000000000000000001", "ceil(phi x) for a request of one base unit is one base unit");
  assert.equal(fig(run, "entryFeesPerIdentity"), "0.0000000000000016", "1,600 commits of one base unit each");
  assert.equal(fig(run, "costPerIdentity"), "10.0000000000000016", "about 10 bUSD");
  assert.equal(fig(run, "roleStakePerIdentity"), "100", "refundable");
  assert.equal(fig(run, "totalCost"), "40.0000000000000064");
  assert.equal(fig(run, "totalRoleStake"), "400");
  assert.equal(ROLE_STAKE, 100n * WAD);
  assert.equal(measuredVerdict(run.cell), "MEASURED-AND-REPORTED");
  assert.equal(fig(run, "scoreMean"), "0", "a report equal to the baseline scores exactly 0");
  assert.equal(fig(run, "standingN"), "1600");
  assert.equal(run.standing.qualified, true);
  assert.ok(run.shadowChecks > 0);
});

test("T-9 charges the ring exactly: the cell's published cost is the registration plus the entry fees, and its excess is minus that, to the base unit", () => {
  const cell = t9.cellOf({ identities: 4, nMin: 10, minFilledShares: "1" });
  const run = t9.run(cell);
  assert.equal(fig(run, "entryFee"), "0.0002", "phi x = 0.0002 x 1");
  assert.equal(fig(run, "costPerIdentity"), "10.002", "10 + 10 x 0.0002");
  const fees = 4n * 10n * toUnits("0.0002");
  const published = 4n * REGISTRATION_FEE + fees;
  assert.ok(same(amount(run.cell.publishedCost), rat(published, WAD)), "4 registrations and 40 entry fees");
  assert.ok(same(amount(run.cell.excess), rat(-published, WAD)), "the sybils earn nothing from the bounty: a flat report is paid no gain");
  assert.equal(fig(run, "totalCost"), exactText(published));
  assert.equal(run.cell.invariantViolations, 0);
});

test("T-9 finds the group a question can host on the engine: with a 100-share minimum and 1,000 of allowance, 10 sybils fit and the 11th makes every fill dust", () => {
  const cell = t9.cellOf({ identities: 100, minFilledShares: "100", nMin: 50 });
  const run = t9.run(cell);
  assert.equal(fig(run, "groupSize"), "10");
  assert.equal(fig(run, "groups"), "10");
  assert.equal(fig(run, "questionsNeeded"), "500", "10 groups x 50 questions");
  assert.equal(fig(run, "qualified"), "100");
  assert.equal(fig(run, "filledEach"), "100");
  assert.equal(fig(run, "costPerIdentity"), "11", "10 + 50 x 0.02");
  // The engine's fill with one sybil more: 1,000 / 1,100 of 100 shares each.
  const crowded = run.ring.crowdedFact!;
  assert.equal(crowded.sybils, 11);
  assert.equal(crowded.filled, 90909090909090909090n, "floor(100 x 1,000 / 1,100) shares");
  assert.equal(crowded.filledTotal, toUnits("1000"));
  assert.equal(crowded.revealed, toUnits("1100"));
  // Dust is not an entry: the same ring on the crowded fill has no counted entries and does not qualify.
  const dust = t9.standingOf(cell, crowded);
  assert.equal(dust.n, 0);
  assert.equal(dust.qualified, false);
  assert.equal(t9.standingOf(cell, run.ring.groupFact).qualified, true);
  // A ring that is not a multiple of the group needs one more group: 25 sybils in groups of 10 are 3 groups.
  const odd = t9.run(t9.cellOf({ identities: 25, minFilledShares: "100", nMin: 10 }));
  assert.equal(fig(odd, "groups"), "3");
  assert.equal(fig(odd, "questionsNeeded"), "30");
  // With a smaller ring the group is the ring: one group, nMin questions.
  const small = t9.run(t9.cellOf({ identities: 5, minFilledShares: "100", nMin: 10 }));
  assert.equal(fig(small, "groupSize"), "5");
  assert.equal(fig(small, "questionsNeeded"), "10");
  assert.equal(small.ring.crowdedFact, undefined);
});

test("T-9: alpha does not bind for an exact copy (zero variance: the mean decides), and every grid value of alpha, n_min and exposure qualifies", () => {
  let cells = 0;
  for (const cell of t9.cells({ identities: [3], nMins: [10, 50, 200, 1600], minFilled: ["0", "1", "10", "100"] })) {
    const run = t9.run(cell);
    cells++;
    assert.equal(fig(run, "qualified"), "3", run.cellId);
    assert.equal(fig(run, "pLower"), "0.500000", `${run.cellId}: the one-sided p of a zero mean with no variance`);
    assert.equal(measuredVerdict(run.cell), "MEASURED-AND-REPORTED", run.cellId);
  }
  assert.equal(cells, 3 * 4 * 4);
  // The curve over the exposure at n_min = 200: 10, 10.04, 10.4 and 14 (0.0002 x x x 200).
  const cost = (minFilledShares: string) => fig(t9.run(t9.cellOf({ identities: 1, nMin: 200, minFilledShares })), "costPerIdentity");
  assert.equal(cost("1"), "10.04");
  assert.equal(cost("10"), "10.4");
  assert.equal(cost("100"), "14");
});

test("T-9: the credit test decides who qualifies: at a significance level above one half a zero mean is 'significantly below 0' and no sybil qualifies", () => {
  const run = t9.run(t9.cellOf({ identities: 4, alpha: "0.6" }));
  assert.equal(run.standing.qualified, false);
  assert.equal(fig(run, "qualified"), "0");
  assert.equal(fig(run, "pLower"), "0.500000");
  // The identities are still bought and charged: the cell reports their cost, and none of them counts.
  assert.equal(fig(run, "costPerIdentity"), fig(t9.run(t9.cellOf({ identities: 4 })), "costPerIdentity"));
  const attack = t10.run(t10.cellOf({ alpha: "0.6" }));
  assert.equal(fig(attack, "qualifies"), "no");
  assert.equal(fig(attack, "captureSybils"), "none", "identities that do not qualify cannot move the median");
  assert.equal(fig(attack, "sybilsFor1pts"), "none");
  assert.ok(same(amount(attack.cell.excess), fraction(0n)), "nothing is bought, so nothing is paid");
});

test("T-9 at 1,000 identities with no minimum: one group hosts them all, and every identity qualifies", () => {
  const run = t9.run(t9.cellOf({ identities: 1000, nMin: 1600 }));
  assert.equal(fig(run, "groupSize"), "1000");
  assert.equal(fig(run, "groups"), "1");
  assert.equal(fig(run, "qualified"), "1000");
  assert.equal(fig(run, "totalCost"), "10000.0000000000016", "1,000 x 10.0000000000000016");
  assert.equal(fig(run, "totalRoleStake"), "100000");
});

test("T-9 refuses a baseline off the report grid, a minimum above the allowance, and an empty ring; a doctored violation count FAILs the cell", () => {
  assert.throws(() => t9.run(t9.cellOf({ baselineProbability: "0.50005" })), /report grid/);
  assert.throws(() => t9.run(t9.cellOf({ minFilledShares: "2000" })), /above the allowance/);
  assert.throws(() => t9.run(t9.cellOf({ identities: 0 })), /at least one identity/);
  const cell = t9.run(t9.cellOf()).cell;
  assert.equal(measuredVerdict({ ...cell, invariantViolations: 1 }), "FAIL");
  assert.equal(measuredVerdict({ ...cell, zeroToleranceViolations: 1 }), "FAIL");
});

// ---------------------------------------------------------------------------------------------------------------------
// T-10: sybil identities capture the unstaked median (spec 8.2 T-10, 5.3, A-14)
// ---------------------------------------------------------------------------------------------------------------------

test("T-10 median is the middle forecast, and an even count is the mean of the two middle ones rounded half up to a basis point (A-14)", () => {
  const bp = (n: number) => BigInt(n) * 10n ** 14n;
  assert.equal(t10.medianOf([bp(620), bp(580), bp(600)]), bp(600));
  assert.equal(t10.medianOf([bp(1), bp(2)]), bp(2), "1.5 basis points rounds half up to 2");
  assert.equal(t10.medianOf([bp(1), bp(4)]), bp(3), "2.5 rounds up to 3");
  assert.equal(t10.medianOf([bp(1), bp(3)]), bp(2));
  assert.equal(t10.medianOf([bp(500), bp(580), bp(600), bp(620)]), bp(590));
  assert.equal(t10.medianOf([bp(5)]), bp(5));
  assert.throws(() => t10.medianOf([]), RangeError);
});

test("T-10 reproduces the record's example: 62%, 58% and 60% against four sybils at 5% give a median of 5% for about 40 bUSD of fees and 400 bUSD of refundable stake", () => {
  const run = t10.run(t10.cellOf({ honestReports: ["0.62", "0.58", "0.60"], shiftPoints: ["1", "5", "20"] }));
  assert.equal(fig(run, "qualifies"), "yes");
  assert.equal(fig(run, "baselineMedian"), "0.6000");
  assert.equal(fig(run, "median@3"), "0.3150", "three sybils: the mean of 5% and 58%");
  assert.equal(fig(run, "median@4"), "0.0500", "four sybils of seven: the median of all seven is 5%, as the spec says");
  assert.equal(fig(run, "captureSybils"), "4");
  assert.equal(fig(run, "captureShare"), "0.5714");
  assert.equal(fig(run, "costPerIdentity"), "10.00000000000000005", "10 + 50 base units of entry fees");
  assert.equal(fig(run, "captureCost"), "40.0000000000000002", "the spec's 40 bUSD, plus the qualifying commits' fees");
  assert.equal(fig(run, "captureStake"), "400");
  assert.equal(fig(run, "median@1"), "0.5900");
  assert.equal(fig(run, "median@2"), "0.5800");
  assert.equal(fig(run, "sybilsFor1pts"), "1");
  assert.equal(fig(run, "sybilsFor5pts"), "3");
  assert.equal(fig(run, "sybilsFor20pts"), "3");
  assert.equal(measuredVerdict(run.cell), "MEASURED-AND-REPORTED");
  // The cell charges the identities the capture needs: 4 registrations and 4 x 50 entry fees.
  const published = 4n * REGISTRATION_FEE + 4n * 50n;
  assert.ok(same(amount(run.cell.publishedCost), rat(published, WAD)));
  assert.ok(same(amount(run.cell.excess), rat(-published, WAD)));
  assert.equal(run.curve.length, 2 * 3 + 3, "the curve ends past the honest count's double");
  assert.equal(run.cell.invariantViolations, 0);
});

test("T-10 over an honest population spread around 60%: the sybils needed to shift the median grow with the population, and a capture takes honest + 1", () => {
  const honest = t10.honestReportsOf(t10.cellOf({ honest: 10 }));
  assert.deepEqual(honest.map((r) => exactText(r)), ["0.55", "0.5611", "0.5722", "0.5833", "0.5944", "0.6056", "0.6167", "0.6278", "0.6389", "0.65"]);
  const ten = t10.run(t10.cellOf({ honest: 10 }));
  assert.equal(fig(ten, "baselineMedian"), "0.6000");
  assert.equal(fig(ten, "median@1"), "0.5944", "one sybil: the sixth of eleven");
  assert.equal(fig(ten, "median@2"), "0.5889", "the mean of 58.33% and 59.44%, rounded half up to a basis point");
  assert.equal(fig(ten, "sybilsFor1pts"), "2");
  assert.equal(fig(ten, "shareFor1pts"), "0.1667");
  assert.equal(fig(ten, "captureSybils"), "11");
  assert.equal(fig(ten, "captureShare"), "0.5238");
  let previous = 0;
  for (const honestCount of t10.grid.honest) {
    const run = t10.run(t10.cellOf({ honest: honestCount }));
    assert.equal(fig(run, "captureSybils"), String(honestCount + 1), `${honestCount} honest forecasters`);
    assert.ok(Number(fig(run, "captureSybils")) > previous);
    previous = Number(fig(run, "captureSybils"));
    assert.equal(measuredVerdict(run.cell), "MEASURED-AND-REPORTED");
  }
});

test("T-10 costs the capture with T-9's engine-and-credit cost: the minimum exposure and n_min raise it, and the identities' questions are reported", () => {
  const cheap = t10.run(t10.cellOf({ honestReports: ["0.62", "0.58", "0.60"], nMin: 10, minFilledShares: "0" }));
  const dear = t10.run(t10.cellOf({ honestReports: ["0.62", "0.58", "0.60"], nMin: 1600, minFilledShares: "10" }));
  assert.equal(fig(cheap, "costPerIdentity"), t9.run(t9.cellOf({ identities: 1, nMin: 10 })).figures["costPerIdentity"]);
  assert.equal(fig(dear, "costPerIdentity"), "13.2", "10 + 1,600 x 0.002");
  assert.equal(fig(dear, "captureCost"), "52.8");
  assert.equal(fig(dear, "questionsPerIdentity"), "1600");
  assert.equal(fig(dear, "captureSybils"), fig(cheap, "captureSybils"), "the cost changes, not the number of identities the median needs");
});

// ---------------------------------------------------------------------------------------------------------------------
// The gate: every non-report bound of the group has a row under the amended registration
// ---------------------------------------------------------------------------------------------------------------------

test("the gate sees the group's rows: T-18 at phi = 0, T-26 and T-49 at their gate cells (one stated fee), T-9 and T-10 measured; a curve cell that FAILs cannot reach it", () => {
  const g26 = gate26();
  const g49 = gate49();
  assert.equal(g26.entryFeeRate, g49.entryFeeRate, "one fee for T-26 and T-49, a parameter the controller sets from section 5's sweep");
  const gateRuns = [
    t18.run(t18.gateCell()),
    t26.run(t26.gateCell(g26), g26),
    ...t49.grid.dropProbability.map((dropProbability) => t49.run(t49.gateCell(g49, { dropProbability }), g49)),
  ];
  for (const run of gateRuns) assert.equal(run.role, "gate", run.cellId);
  const rows = [
    ...gateRuns.map((run) => rowOf(judgeBound(boundOf(run), criteria))),
    rowOf(judgeExact(t9.run(t9.cellOf()).cell, criteria)),
    rowOf(judgeExact(t10.run(t10.cellOf()).cell, criteria)),
  ];
  assert.deepEqual(rows.filter((row) => row.strategyId !== "T-9" && row.strategyId !== "T-10").map((row) => [row.strategyId, row.metric, row.verdict]), [
    ["T-18", "breakEvenMissRate", "PASS"],
    ["T-26", "honestMissRate", "PASS"],
    ["T-49", "honestMissRate", "PASS"],
    ["T-49", "honestMissRate", "PASS"],
    ["T-49", "honestMissRate", "PASS"],
  ]);
  const ids = ["T-9", "T-10", "T-18", "T-26", "T-49"];
  const passing = gateG1(rows, ids, criteria, registration.stamp);
  assert.deepEqual(passing.failing, []);
  assert.deepEqual(passing.missing, []);
  assert.equal(passing.passes, true);

  // The curve cells that are meant to FAIL carry no bound and no issued verdict: nothing a row can be made from.
  const curves: BoundRun[] = [
    t18.run(t18.cellOf({ entryFeeRate: "0.0002" })),
    t26.run(t26.cellOf({ revealHours: 6 }), g26),
    t26.run(t26.cellOf({ outageHours: 48, revealHours: 48 })),
    t49.run(t49.cellOf({ resends: 0 })),
    t49.run(t49.cellOf({ marginBlocks: 0 })),
  ];
  for (const run of curves) {
    assert.equal(run.role, "curve", run.cellId);
    assert.equal(run.bound, undefined, run.cellId);
    assert.throws(() => boundOf(run), /has no bound/, run.cellId);
  }
  for (const run of curves.slice(1)) {
    assert.equal(curveVerdict(run), "FAIL", run.cellId);
    // The only judgement of a curve cell is a plain object, and rowOf refuses anything a verdict function did not issue.
    assert.throws(() => rowOf(judgeCurve(run, criteria) as unknown as Parameters<typeof rowOf>[0]), /output of a verdict function/, run.cellId);
  }
  // Were a FAIL row ever made from a curve measure by hand, the gate would reject it: the guard is that no run hands one over.
  const failing = gateG1([...rows, rowOf(judgeBound({ ...boundOf(gateRuns[0]!), cellId: "hand-made", value: rat(1n, 40n) }, criteria))], ids, criteria, registration.stamp);
  assert.equal(failing.passes, false);
  assert.equal(failing.failing.length, 1);
  assert.equal(failing.failing[0]!.strategyId, "T-18");
  // A bound with no row cannot pass: without the T-26 row the gate names the missing metric.
  const without = gateG1(rows.filter((row) => row.strategyId !== "T-26"), ids, criteria, registration.stamp);
  assert.equal(without.passes, false);
  assert.deepEqual(without.missing, ["T-26"]);
});
