import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Rational } from "../packages/mechanism-model/src/index.ts";
import { loadRegistration, rowOf } from "../scripts/q13/report.ts";
import { WAD, exactText, toUnits } from "../scripts/q13/strategies/g1-arena.ts";
import * as t30 from "../scripts/q13/strategies/t-30.ts";
import * as t46 from "../scripts/q13/strategies/t-46.ts";
import { judgeExact, passesGate } from "../scripts/q13/verdict.ts";
import { QUICK_OPTIONS, runSweeps } from "../scripts/q13/sweeps.ts";
import { ratioText } from "../scripts/q13/strategies/g1-arena.ts";
import {
  flipCostOf,
  summarizeF,
  oq14,
  oq15,
  oq16,
  oq19,
  oq20,
  oq24,
  capConfirmed,
  isMinimalShare,
  stallsOf,
  oq29,
  renderMeasurements,
  runMeasurements,
  QUICK_MEASUREMENTS,
} from "../scripts/q13/oq-measurements.ts";

// Q13 plan, Task 7 part C (section 7): the measurements for the open questions. Each test asserts figures the Task 6 strategies
// and the spec fix, through the real path, and judges under the amended registration (T-21 and T-18 amended).

const registration = loadRegistration();
const criteria = registration.amended;
const shares = (base: bigint): string => exactText(base);
const units = (text: string): bigint => toUnits(text);

// ---------------------------------------------------------------------------------------------------------------------
// OQ-14: T-30, the bond share that would be enough under (b)
// ---------------------------------------------------------------------------------------------------------------------

test("OQ-14: the shell cell (maxPayout 100, bounty 10,000) has a swing of 8,000 on both bases, and under (b) a 5% bond of 405 leaves 7,595: (b) is not confirmed", () => {
  const out = oq14(criteria, { maxPayouts: ["100"], bounties: ["10000"] });
  assert.equal(out.rows.length, 2);
  const b = out.rows.find((r) => r.basis === "boundShares")!;
  const a = out.rows.find((r) => r.basis === "maxPayout")!;
  assert.deepEqual([b.base, b.bond, b.swing, b.swingMinusBond], ["8100", "405", "8000", "7595"]);
  assert.deepEqual([a.base, a.bond, a.swing, a.swingMinusBond], ["100", "5", "8000", "7995"]);
  assert.equal(b.verdict, "FAIL", "(b) at today's 5%: swing - bond is far above tau");
  assert.equal(a.verdict, "MEASURED-AND-REPORTED", "(a) is today's rule: measured, not judged");
  assert.equal(b.exceedsTau, true);
  assert.equal(a.exceedsTau, true);
  assert.equal(b.tau, "0.100000", "tau = 1e-5 x B_1 = 0.1 with a bounty of 10,000");
  assert.equal(out.bHolds, false);
  assert.equal(out.aExceedsSomewhere, true);
  assert.equal(out.confirmsB, false);
  assert.equal(b.requiredBondBps, 9877n, "the bond share that removes the swing on boundShares: ceil(8000 x 10,000 / 8100)");
  assert.equal(a.requiredBondBps, 800_000n, "on maxPayout the share would be 8,000%");
  assert.equal(out.requiredBondBpsB, 9877n);
});

test("OQ-14: the share that is enough is checked in the model: at 9,877 bps swing - bond is 0 and the cell passes, at 9,876 it is 1 and fails", () => {
  const out = oq14(criteria, { maxPayouts: ["100"], bounties: ["10000"] });
  const check = out.enough.find((e) => e.maxPayout === "100" && e.bounty === "10000")!;
  assert.equal(check.bondBps, 9877n);
  assert.deepEqual([check.bond, check.swingMinusBond, passesGate(check.verdict)], ["8000.37", "-0.37", true], "8,100 x 98.77% = 8,000.37: the bond is above the swing");
  assert.deepEqual([check.oneLessBondBps, check.oneLessSwingMinusBond, check.oneLessVerdict], [9876n, "0.44", "FAIL"], "one basis point less (7,999.56) is not enough: 0.44 shares is above tau = 0.1");
  assert.equal(check.minimal, true);
  // The same run through the strategy itself.
  const direct = t30.run(t30.cellOf({ proposerBondBps: 9877n }));
  assert.equal(judgeExact(direct.cell, criteria).verdict, "PASS");
});

test("OQ-14: across the registered grid the share needed rises toward the whole of boundShares as the bounty outgrows maxPayout: 44.45% to 100%, and the largest is the answer the report gives", () => {
  const out = oq14(criteria, { maxPayouts: ["1", "1000"], bounties: ["1000", "100000"] });
  assert.equal(out.rows.length, 8);
  const bRows = out.rows.filter((r) => r.basis === "boundShares");
  assert.equal(bRows.length, 4);
  const need = (maxPayout: string, bounty: string): bigint => bRows.find((r) => r.maxPayout === maxPayout && r.bounty === bounty)!.requiredBondBps;
  assert.deepEqual([need("1000", "1000"), need("1000", "100000"), need("1", "1000"), need("1", "100000")], [4445n, 9877n, 9988n, 10_000n], "swing / boundShares: 800 / 1,800, 80,000 / 81,000, 800 / 801, 80,000 / 80,001");
  assert.ok(bRows.every((r) => r.verdict === "FAIL"), "every boundShares cell fails at 5%: the user decided on 2026-12-03 to keep the FAIL");
  assert.equal(out.requiredBondBpsB, bRows.map((r) => r.requiredBondBps).reduce((x, y) => (x > y ? x : y)));
  assert.equal(out.requiredBondBpsB, 10_000n, "in the most extreme shell cell (maxPayout 1, bounty 100,000) only a bond equal to the whole of boundShares is enough");
  assert.ok(out.enough.every((e) => passesGate(e.verdict)), "every cell's share is enough");
  assert.ok(out.enough.every((e) => e.minimal), "and one basis point less is not");
});

// ---------------------------------------------------------------------------------------------------------------------
// OQ-15: stall rates by path, cartel share and bond size; T-13b's trade channel
// ---------------------------------------------------------------------------------------------------------------------

test("T-46 takes the challenger's bond as a cell input (additive): the cost of a stall carries the bond, the cell identity is unchanged without it", () => {
  const plain = t46.cellOf({ cartelShare: "50", ruleSet: "oq29e" });
  assert.equal(t46.cellId(plain), t46.cellId({ ...plain }), "no bond given: the id is today's");
  assert.equal(t46.cellId({ ...plain, challengeBondBps: 1000n }) === t46.cellId(plain), false);
  assert.equal(t46.stallOf(plain).stallCost, units("50"), "5% of a maxPayout of 1,000");
  assert.equal(t46.stallOf({ ...plain, challengeBondBps: 1000n }).stallCost, units("100"));
  assert.equal(t46.stallOf({ ...plain, challengeBondBps: 10_000n }).stallCost, units("1000"));
});

const OQ15 = { bondBps: [10n, 100n, 500n, 1000n, 5000n, 10_000n], baselines: ["0.3"], shares: ["40", "50", "60"], tradeShares: ["0", "14", "136", "maker-limit"] } as const;

test("OQ-15: the cost of each path at each bond (maxPayout 1,000): T-45 by the bond alone on the escrow route, T-46 by the slash and the bond, T-13b by nothing", () => {
  const out = oq15(criteria, OQ15);
  const cost = (path: string, ruleSet: string, bondBps: bigint, share?: string): string => {
    const row = out.rows.find((r) => r.path === path && r.ruleSet === ruleSet && r.bondBps === bondBps && r.cartelShare === share);
    assert.ok(row !== undefined, `${path} ${ruleSet} ${bondBps} ${share}`);
    return row.cost;
  };
  for (const [bps, bond] of [[10n, "1"], [100n, "10"], [500n, "50"], [1000n, "100"], [5000n, "500"], [10_000n, "1000"]] as const) {
    assert.equal(cost("T-45/addEscrow", "today", bps), bond, `the bond of ${bps} bps is the whole price of the escrow route`);
    assert.equal(cost("T-45/addEscrow", "oq29e", bps), bond, "(e) leaves T-45 unchanged");
    assert.equal(cost("T-13b", "today", bps), "0", "withholding posts no bond");
    assert.equal(cost("T-46", "today", bps, "50"), bond, "today a timeout slashes nothing: the bond is the price");
    assert.equal(cost("T-46", "oq29e", bps, "50"), bond, "at exactly half the cartel withholds nothing");
    assert.equal(cost("T-46", "oq29e", bps, "60"), exactText(units("20000000") + units(bond)), "(e): the slash of 20M (the 20 withheld jurors' whole stake) and the bond");
  }
  assert.equal(
    cost("T-45/dustCommit", "today", 500n),
    exactText(units("50") + units("810") + units("0.000000000000000081")),
    "the dust route adds the registration of 81 identities (810) and 81 base units of lost entry fee",
  );
  const noStall = out.rows.filter((r) => r.path === "T-46" && r.cartelShare === "40");
  assert.ok(noStall.length > 0 && noStall.every((r) => r.possible === false && r.stalls === 0), "a 40% cartel cannot tie the honest 60%");
});

test("OQ-15: a larger bond lowers the stall rate of the juror paths it reaches and leaves T-13b's untouched; the paths it cannot reach are reported open with their price", () => {
  const out = oq15(criteria, OQ15);
  // The population: the values of INVALID to the sponsor and to the forecasters at both outcomes (T-29's), at b0 = 0.3.
  assert.equal(out.values.length, 4);
  const values = out.values.map((v) => units(v.value));
  const sponsor = out.values.filter((v) => v.party === "sponsor").map((v) => units(v.value));
  assert.equal(sponsor.length, 2);
  const yes = out.values.find((v) => v.party === "sponsor" && v.outcome === "YES")!;
  assert.ok(units(yes.value) >= units("275.475"), "the sponsor's value at YES is at least the disclosed 275.475");
  const forecastersNo = out.values.find((v) => v.party === "forecasters" && v.outcome === "NO")!;
  assert.equal(forecastersNo.value, "291.625", "the forecasters' value at NO (Task 6 finding 4)");
  assert.equal(out.values.find((v) => v.party === "forecasters" && v.outcome === "YES")!.value, "0", "the winning forecasters gain nothing from INVALID");

  const rate = (path: string, ruleSet: string, bondBps: bigint, share?: string) => out.rows.find((r) => r.path === path && r.ruleSet === ruleSet && r.bondBps === bondBps && r.cartelShare === share)!;
  // T-45 escrow route: stalls whenever the value exceeds the bond. Recomputed here from the values and the costs.
  for (const bps of OQ15.bondBps) {
    const row = rate("T-45/addEscrow", "today", bps);
    const bond = (1000n * units("1") * bps) / 10_000n;
    assert.equal(row.stalls, values.filter((v) => v > bond).length, `bond ${bps}`);
    assert.equal(row.population, 4);
  }
  assert.equal(units(out.values.find((v) => v.party === "sponsor" && v.outcome === "NO")!.value) > units("1"), true);
  assert.equal(rate("T-45/addEscrow", "today", 10n).stalls, 3, "at a bond of 1 share three of the four values pay (the sponsor's value at NO is 5.30)");
  assert.equal(rate("T-45/addEscrow", "today", 100n).stalls, 2, "at 10 shares the sponsor's 5.30 at NO no longer pays");
  assert.equal(rate("T-45/addEscrow", "today", 10_000n).stalls, 0, "at a bond equal to maxPayout (1,000) no value pays");
  assert.equal(rate("T-13b", "today", 100n).population, 2, "only a sponsor that controls the source can use T-13b");
  assert.equal(rate("T-13b", "today", 100n).stalls, rate("T-13b", "today", 10_000n).stalls, "no bond is posted: the rate does not move");
  assert.equal(rate("T-13b", "today", 10_000n).stalls, 2, "both of the sponsor's values are above 0");
  assert.equal(rate("T-13b", "today", 10_000n).rate, "1.0000");

  const summary = (path: string, ruleSet: string, share?: string) => out.summary.find((s) => s.path === path && s.ruleSet === ruleSet && s.cartelShare === share)!;
  assert.equal(summary("T-45/addEscrow", "today").lowersWithBond, true);
  assert.equal(summary("T-46", "today", "50").lowersWithBond, true);
  assert.equal(summary("T-46", "oq29e", "50").lowersWithBond, true);
  assert.equal(summary("T-45/addEscrow", "today").price, "50", "the price is read at today's 5% bond (500 bps), not at the smallest bond of the grid (1 share)");
  assert.equal(summary("T-46", "oq29e", "60").price, "20000050");
  assert.equal(summary("T-13b", "today").lowersWithBond, false);
  assert.equal(summary("T-13b", "today").reachedByBond, false, "its cost does not move with the bond");
  assert.equal(summary("T-45/addEscrow", "today").reachedByBond, true);
  assert.equal(summary("T-46", "oq29e", "50").reachedByBond, true);
  assert.equal(summary("T-13b", "today").price, "0");
  assert.equal(summary("T-46", "oq29e", "60").lowersWithBond, false, "already priced out by the slash: nothing for a bond to lower");
  assert.equal(summary("T-46", "oq29e", "60").rateAtSmallestBond, "0.0000");
  assert.equal(summary("T-46", "today", "40").stallPossible, false);
  assert.equal(out.confirmsB, true, "larger bonds lower the rate of every path they reach");
  assert.deepEqual(out.openPaths.map((p) => p.path), ["T-13b"], "the path no bond reaches");
  assert.equal(out.openPaths[0]!.price, "0");
  assert.ok(out.rows.every((r) => r.stalls <= r.population && r.rate === ratio(r.stalls, r.population)));
});

const pct3 = (fraction: string): string => ratioText(Rational.of(units(fraction), WAD), 3);
test("a stall pays when it is possible and the value is above its cost: equal to the cost does not, one base unit above does, an impossible path never does", () => {
  const values = [0n, 49n, 50n, 51n, 1000n];
  assert.equal(stallsOf(true, values, 50n), 2, "51 and 1000: a value equal to the cost is no profit");
  assert.equal(stallsOf(true, values, 49n), 3);
  assert.equal(stallsOf(true, values, 0n), 4, "a value of 0 never pays");
  assert.equal(stallsOf(false, values, 0n), 0, "a path the model cannot complete stalls nothing");
  assert.equal(stallsOf(true, [], 0n), 0);
});

test("a bond share is the least that is enough only when it passes and one basis point less does not", () => {
  assert.equal(isMinimalShare("PASS", "FAIL"), true);
  assert.equal(isMinimalShare("PASS", "PASS"), false, "one basis point less passes too: the share is not the least");
  assert.equal(isMinimalShare("PASS", "MARGINAL-EXACT"), false);
  assert.equal(isMinimalShare("FAIL", "FAIL"), false, "the share itself must pass");
  assert.equal(isMinimalShare("BORDERLINE", "FAIL"), false);
});

const ratio = (num: number, den: number): string => (den === 0 ? "n/a" : ratioText(Rational.of(BigInt(num), BigInt(den)), 4));

test("OQ-15: T-13b's trade channel is a disclosure gap: the rain cell at YES is 275.475 with no trade, and a trade held to INVALID adds profit above it", () => {
  const out = oq15(criteria, OQ15);
  const at = (outcome: string, tradeShares: string) => out.t13b.find((r) => r.outcome === outcome && r.requested === tradeShares)!;
  assert.deepEqual([at("YES", "0").saving, at("YES", "0").disclosed, at("YES", "0").profit, at("YES", "0").verdict], ["275.475", "275.475", "275.475", "MATCHES-DISCLOSURE"]);
  assert.equal(at("YES", "14").profit.slice(0, 8), "276.7483", "Task 6 finding 1: 276.7483 at 14 shares");
  assert.equal(at("YES", "14").verdict, "MATCHES-DISCLOSURE");
  assert.equal(at("YES", "136").verdict, "BORDERLINE", "287.8442 at 136 shares");
  assert.equal(at("YES", "136").profit.slice(0, 8), "287.8442");
  assert.equal(at("YES", "maker-limit").verdict, "BORDERLINE", "280.771 within one maker's depth");
  assert.equal(at("YES", "maker-limit").profit.slice(0, 7), "280.771");
  assert.equal(at("YES", "maker-limit").withinOneMakerDepth, true);
  assert.equal(at("YES", "136").withinOneMakerDepth, false);
  assert.equal(shares(units(at("YES", "136").gap)).slice(0, 7), "12.3692", "the gap above the disclosed number: 287.8442 - 275.475");
  assert.equal(out.disclosureGap, true);
  assert.deepEqual([at("NO", "0").saving, at("NO", "136").saving], ["0", "0"], "at NO withholding saves nothing on the bounty channel");
  assert.deepEqual([at("NO", "136").profit.slice(0, 7), at("NO", "136").verdict], ["12.3692", "FAIL"], "any gain there is above the disclosure");
});

// ---------------------------------------------------------------------------------------------------------------------
// OQ-16: T-20, the counted bound against cap_t
// ---------------------------------------------------------------------------------------------------------------------

test("OQ-16: the counted bound stays at cap_t = 40,000 whatever the number of identities, against 80,000 for each identity under rule 11 as written, and the attacker nets less than 0", () => {
  const out = oq16(criteria, { identities: [1, 2, 10] });
  assert.deepEqual(out.rows.map((r) => r.identities), [1, 2, 10]);
  for (const row of out.rows) {
    assert.deepEqual([row.cap, row.perIdentityUncapped, row.peakCounted, row.violations], ["40000", "80000", "40000", "0"]);
    assert.equal(units(row.uncapped), units("80000") * BigInt(row.identities), "rule 11 as written: 80,000 for each identity");
    assert.equal(row.verdict, "PASS");
  }
  assert.deepEqual(out.rows.map((r) => r.attackerNet), ["-8", "-16", "-80"], "the entry fee of 8 for each identity, nothing else: the deposit comes back");
  assert.deepEqual(out.rows.map((r) => r.cost), ["18", "36", "180"], "the fee and the registration of 10");
  assert.equal(out.rows[2]!.costPerUnitBlocked, "0.0045");
  assert.equal(out.confirmsB, true);
  assert.equal(out.comparison, "cap_t 40000 against 80000 per identity under rule 11 as written");
});

test("OQ-16: (b) fails when any one condition fails: a count above cap_t, a sink above cap_t, a violation, a net of 0 or a verdict that does not pass", () => {
  const ok = { cap: "40000", peakCounted: "40000", peakSink: "40000", violations: "0", attackerNet: "-8", verdict: "PASS" } as const;
  assert.equal(capConfirmed([ok]), true);
  assert.equal(capConfirmed([]), false, "no cell, no confirmation");
  assert.equal(capConfirmed([{ ...ok, peakCounted: "40000.000000000000000001" }]), false, "one base unit above cap_t");
  assert.equal(capConfirmed([{ ...ok, peakSink: "40000.000000000000000001" }]), false);
  assert.equal(capConfirmed([{ ...ok, violations: "1" }]), false);
  assert.equal(capConfirmed([{ ...ok, attackerNet: "0" }]), false, "the attacker must net less than 0");
  assert.equal(capConfirmed([{ ...ok, attackerNet: "0.000000000000000001" }]), false);
  assert.equal(capConfirmed([{ ...ok, verdict: "FAIL" }]), false);
  assert.equal(capConfirmed([ok, { ...ok, peakCounted: "40001" }]), false, "every cell");
});

// ---------------------------------------------------------------------------------------------------------------------
// OQ-19: the reveal phase, from Part B's picks
// ---------------------------------------------------------------------------------------------------------------------

const sweeps = runSweeps(criteria, QUICK_OPTIONS);

test("OQ-19: the reveal phase is Part B's pick (12 hours, 43,200 s) and the gate cells built from it are judged by judgeBound", () => {
  const out = oq19(criteria, sweeps, { outages: [3, 6, 12], reveals: [3, 6, 12, 24] });
  assert.equal(out.revealHours, 12);
  assert.equal(out.forecastRevealSeconds, 43_200);
  assert.deepEqual(out.fees, sweeps.reveal.fees, "the fees are the sweep's picks, not typed here");
  assert.deepEqual(out.agent, { resends: 1, marginBlocks: 3 });
  assert.ok(out.gateVerdicts.length > 0 && out.gateVerdicts.every((v) => v.verdict === "PASS"), "T-26 and T-49 pass at the gate cells");
  assert.ok(out.gateVerdicts.some((v) => v.strategyId === "T-26") && out.gateVerdicts.some((v) => v.strategyId === "T-49"));
  assert.deepEqual(out.t26Gates.map((g) => g.outageHours), out.t26Gates.map(() => 6), "the accepted outage of SQ2");
});

test("OQ-19: honest forfeits by outage length and phase length: no miss when the phase exceeds the outage, a miss at every offset when the outage covers the phase", () => {
  const out = oq19(criteria, sweeps, { outages: [3, 6, 12], reveals: [3, 6, 12, 24] });
  const fee = out.fees[0]!;
  const cell = (outage: number, reveal: number) => out.table.find((r) => r.fee === fee && r.outageHours === outage && r.revealHours === reveal)!;
  assert.equal(cell(6, 12).missRate, "0.000000", "the chosen phase against the accepted outage");
  assert.equal(cell(6, 12).expectedForfeit, "0");
  assert.equal(cell(12, 6).missRate, "1.000000", "an outage longer than the phase misses at every offset");
  assert.equal(cell(6, 6).missRate, "1.000000", "an outage as long as the phase misses at every offset (T-26's worst start slot)");
  assert.equal(cell(3, 12).missRate, "0.000000");
  assert.ok(units(cell(12, 6).expectedForfeit) > 0n, "the forfeit is the missed commit's deposit share");
  assert.equal(out.table.length, 3 * 4 * out.fees.length);
});

// ---------------------------------------------------------------------------------------------------------------------
// OQ-20: T-21 with T-2, f under the amended and the registered rule
// ---------------------------------------------------------------------------------------------------------------------

test("OQ-20: the option does not pay at the published safe depth: f is about 0.03 under the amended direction, and the literal ratio of the registered sentence goes to the user", () => {
  const out = oq20(criteria, registration.criteria, { firstAllowances: ["1000"], dragPoints: ["10"], identities: [2], news: ["5"] });
  assert.equal(out.rows.length, 1);
  const row = out.rows[0]!;
  assert.equal(row.published, "14.375105699306612526", "T-2's safe depth, 14.3751");
  assert.equal(row.depthAtZeroProfit, "490.060501296456352641");
  assert.equal(row.f.slice(0, 6), "0.0293", "published / D*");
  assert.equal(row.depthRatioLiteral.slice(0, 7), "34.0909");
  assert.equal(row.amendedVerdict, "PASS");
  assert.equal(row.registeredVerdict, "BORDERLINE", "the registered sentence read literally: 34.09 is above 1.2 and goes to the user");
  assert.equal(out.confirmsA, true, "f <= 1.2 everywhere under the amended rule");
  assert.equal(out.registeredConfirmsA, false);
  assert.equal(out.t2SafeDepth.slice(0, 7), "14.3751", "T-2's own figure");
  assert.equal(out.inflatedDepth, undefined, "no cell has f above 1.2: nothing to state");
  assert.equal(out.maxF!.slice(0, 6), "0.0293");
});

test("OQ-20: an f above the limit is not hidden: the summary states the smallest inflated depth, the cell goes to the user and (a) is not confirmed", () => {
  const rows = [
    { f: "0.5", depthAtZeroProfit: "30", amendedVerdict: "PASS" },
    { f: "2", depthAtZeroProfit: "7.5", amendedVerdict: "BORDERLINE" },
    { f: "3", depthAtZeroProfit: "5", amendedVerdict: "BORDERLINE" },
  ] as const;
  const out = summarizeF(rows);
  assert.deepEqual([out.confirmsA, out.maxF, out.inflatedDepth], [false, "3", "5"]);
  assert.equal(summarizeF([rows[0]]).confirmsA, true);
  assert.equal(summarizeF([rows[0]]).inflatedDepth, undefined);
  // "unbounded" and "0" are the strategy's own markers: the option pays at every depth, or never.
  assert.equal(summarizeF([{ f: "unbounded", depthAtZeroProfit: "0", amendedVerdict: "BORDERLINE" }]).maxF, "unbounded");
  assert.equal(summarizeF([{ f: "0", depthAtZeroProfit: "never", amendedVerdict: "PASS" }]).confirmsA, true);
});

// ---------------------------------------------------------------------------------------------------------------------
// OQ-24: T-42, the leakage and the OQ-3 flag
// ---------------------------------------------------------------------------------------------------------------------

test("OQ-24: the rain example leaks 48.00 (9.8% of X = 490) at its own window 3; its windows 1 and 2 are a fixed schedule and are not measured; a standard shape leaks all of X when the news breaks before window 1 and 60% before window 2, which flags OQ-3's step", () => {
  const out = oq24(criteria);
  const at = (shape: string, window: number) => out.rows.find((r) => r.shape === shape && r.newsBeforeWindow === window)!;
  assert.deepEqual([at("rain", 3).measured, at("rain", 3).bound, at("rain", 3).verdict], ["48", "48", "MATCHES-DISCLOSURE"], "300 x 0.40^2 = 48.00");
  // The rain schedule plays two forecasters at window 1 and one at window 2 whatever the news: the informed identity never plays there,
  // so no leak is measured (the 0.098 once shown at window 1 was the schedule's own, against a bound of 772.375 over X = 490).
  assert.equal(at("rain", 1), undefined, "no measured row at rain window 1");
  assert.equal(at("rain", 2), undefined, "no measured row at rain window 2");
  assert.deepEqual(
    out.notMeasured.map((r) => [r.shape, r.newsBeforeWindow, r.reason]),
    [["rain", 1, "fixed schedule of the rain example"], ["rain", 2, "fixed schedule of the rain example"]],
  );
  assert.equal(out.rows.filter((r) => r.shape === "rain").length, 1, "only window 3 of the rain example is measured");
  assert.equal(pct3(at("equal18", 1).fractionOfX), "1.000", "all of X (to rounding)");
  assert.equal(at("three", 1).measured, "250");
  assert.equal(at("three", 2).measured, "96");
  assert.equal(pct3(at("three", 2).fractionOfX), "0.384");
  assert.equal(pct3(at("linear18", 2).fractionOfX), "0.604");
  assert.equal(at("equal18", 2).measured, "151.111111111111111111");
  assert.equal(at("equal18", 1).measured, "250");
  assert.equal(out.flagged, true);
  assert.deepEqual(
    out.flags.map((f) => [f.shape, f.newsBeforeWindow]),
    [["three", 1], ["linear18", 1], ["linear18", 2], ["equal18", 1], ["equal18", 2], ["linear40000", 1], ["linear40000", 2]],
    "the three-window shape at window 2 (38.4%) is under the line; the rain rows are not part of the count",
  );
  assert.ok(out.rows.every((r) => r.verdict === "MATCHES-DISCLOSURE"), "every measured cell matches the disclosed leakage");
  assert.equal(out.confirmsA, true, "(a) holds: the disclosure is the measured number; only OQ-3's step is flagged");
  const text = renderMeasurements(runMeasurements(criteria, registration.criteria, { sweeps, ...QUICK_MEASUREMENTS }));
  assert.match(text, /rain \| 1 \| not measured \(fixed schedule of the rain example\)/);
  assert.match(text, /rain \| 2 \| not measured \(fixed schedule of the rain example\)/);
});

// ---------------------------------------------------------------------------------------------------------------------
// OQ-29: T-29 re-judged, T-45's residual path, T-46's true slash
// ---------------------------------------------------------------------------------------------------------------------

test("a flip of the outcome is played in the model: the cheapest strict majority of 100 equal jurors (51) votes against the proposal and the market ends at the other outcome", () => {
  const flip = flipCostOf({ shape: "equal", jurors: 100, totalStake: "100000000" });
  assert.deepEqual([flip.jurorsToHalf, shares(flip.weight), flip.outcome], [51, "51000000", "NO"]);
  assert.equal(shares(flip.attackCostBound), "10000000", "the bound's own attack cost is the level-0 quorum share of the stake: floor(100e6 x 20% / 2)");
  const zipf = flipCostOf({ shape: "zipf", jurors: 100, totalStake: "100000000" });
  const oneHolder = flipCostOf({ shape: "oneHolder30", jurors: 100, totalStake: "100000000" });
  for (const f of [zipf, oneHolder]) {
    assert.equal(f.outcome, "NO");
    assert.ok(f.weight * 2n > f.total, "more than half of the stake");
    assert.ok((f.weight - f.smallestInSet) * 2n <= f.total, "and minimal: without its smallest juror the set is at most half");
  }
  assert.equal(zipf.jurorsToHalf, 8, "Zipf: the 8 largest of 100 hold more than half");
  assert.equal(oneHolder.jurorsToHalf, 30, "a 30% holder and 29 of the rest");
});

test("a flip loses nothing to the slash: the winning majority is not slashed (the minority is), so the flip's loss is 0 against a held stake of 51,000,000", () => {
  const flip = flipCostOf({ shape: "equal", jurors: 100, totalStake: "100000000" });
  assert.equal(flip.flipperLoss, 0n, "the winning majority is not slashed");
  assert.ok(flip.minorityLoss > 0n, "the 49 jurors who voted with the truth are the ones slashed (an incoherent vote)");
  assert.equal(shares(flip.minorityLoss), "2450000", "5% of 49 x 1,000,000");
});

test("OQ-29: T-29 under two cost bases side by side: on what each side loses forcing INVALID is dearer than flipping (loss 50 against 0); on the stake each must hold it is dearer except T-46 at exactly 50% (50M against 51M); the user chooses the basis", () => {
  const out = oq29(criteria, {});
  const row = (basis: string, shape: string, path: string, ruleSet = "oq29e") => out.t29.find((r) => r.ruleSet === ruleSet && r.basis === basis && r.shape === shape && r.path === path)!;
  // Loss basis: a flip loses 0.
  for (const shape of ["equal", "zipf", "oneHolder30"]) {
    assert.equal(row("loss", shape, "T-45/addEscrow").flip, "0", shape);
    assert.deepEqual([row("loss", shape, "T-45/addEscrow").force, row("loss", shape, "T-45/addEscrow").verdict], ["50", "PASS"], shape);
    assert.equal(row("loss", shape, "T-45/dustCommit").verdict, "PASS", shape);
  }
  assert.deepEqual([row("loss", "equal", "T-46 (50%)").force, row("loss", "equal", "T-46 (50%)").flip, row("loss", "equal", "T-46 (50%)").verdict], ["50", "0", "PASS"], "at exactly half the cartel loses the bond only");
  assert.equal(row("loss", "equal", "T-45/dustCommit").force, exactText(units("860") + units("0.000000000000000081")));
  // Held-stake basis.
  assert.deepEqual([row("held", "equal", "T-45/addEscrow").force, row("held", "equal", "T-45/addEscrow").flip, row("held", "equal", "T-45/addEscrow").verdict], ["81000000", "51000000", "PASS"]);
  assert.equal(row("held", "zipf", "T-45/addEscrow").force, "80475330.407303043213284104");
  assert.equal(row("held", "oneHolder30", "T-45/addEscrow").force, "80202020.20202020202020197");
  for (const [shape, lo, hi] of [["zipf", "52300000", "52500000"], ["oneHolder30", "50400000", "50600000"]] as const) {
    const f = units(row("held", shape, "T-45/addEscrow").flip);
    assert.ok(f > units(lo) && f < units(hi), `${shape}: the flip's held stake is about ${lo} to ${hi}`);
    assert.equal(row("held", shape, "T-45/addEscrow").verdict, "PASS", shape);
  }
  const marginal = row("held", "equal", "T-46 (50%)");
  assert.deepEqual([marginal.force, marginal.flip, marginal.saving, marginal.verdict], ["50000000", "51000000", "1000000", "FAIL"], "the marginal case: a 50% cartel holds 50M against a 51M flip");
  assert.equal(out.t29.filter((r) => r.path.startsWith("T-46") && r.shape !== "equal").length, 0, "T-46 is modelled on equal stakes only");
  // Both verdicts, not one.
  assert.deepEqual([out.bases.loss.verdict, out.bases.loss.holds], ["PASS", true]);
  assert.equal(out.bases.held.holds, false);
  assert.equal(out.bases.held.verdict, "FAIL");
  assert.deepEqual(out.bases.held.failing, ["equal: T-46 (50%)"]);
  assert.equal(out.confirmsE, undefined, "the bases disagree: it depends on what 'cost to flip' means, and the user chooses");
  for (const basis of ["loss", "held"]) for (const r of out.t29.filter((r) => r.ruleSet === "today" && r.basis === basis)) assert.equal(r.verdict, "MEASURED-AND-REPORTED", "today's rules are measured and reported");
  assert.equal(out.registeredRule, "forcing INVALID under (e) costs at least as much as flipping an outcome");
});

test("OQ-29: every T-29 row carries the verdict judgeExact issued, so a run can make a gate row of it", () => {
  const out = oq29(criteria, { cartelShares: ["50", "60"] });
  assert.ok(out.t29.length > 0);
  for (const r of out.t29) {
    assert.equal(r.judged.verdict, r.verdict);
    assert.equal(r.judged.strategyId, "T-29");
    assert.equal(r.judged.reason, r.reason);
    assert.equal(rowOf(r.judged).verdict, r.verdict, "rowOf accepts it: it is an issued verdict");
  }
  const marginal = out.t29.find((r) => r.ruleSet === "oq29e" && r.basis === "held" && r.shape === "equal" && r.path === "T-46 (50%)")!;
  assert.equal(rowOf(marginal.judged).verdict, "FAIL");
});

test("OQ-29: T-13b is a source controller who sets the outcome at no cost: reported apart, not a juror flip and not compared with it; the T-28 bribe ceiling (a twentieth of the stake) is a transfer by the briber, compared on the loss basis only", () => {
  const out = oq29(criteria, {});
  assert.deepEqual([out.sourceControl.path, out.sourceControl.cost], ["T-13b", "0"]);
  assert.match(out.sourceControl.note, /not a juror flip/);
  assert.equal(out.t29.some((r) => r.path.startsWith("T-13b")), false, "T-13b is not a row of the comparison with the flip");
  assert.ok(out.bribe !== undefined);
  assert.equal(out.bribe.ceiling, "5000000", "the bound lets a flip win at most half the attack cost, a twentieth of the stake: the most a briber could rationally pay");
  // Computed, not asserted by hand: the cheapest juror path's forcing loss is the threshold; a bribe above it is a FAIL, one at it a PASS.
  assert.equal(out.bribe.forcingLoss, "50");
  assert.deepEqual([out.bribe.lossVerdict, out.bribe.atForcingLossVerdict], ["FAIL", "PASS"]);
  assert.equal("heldVerdict" in out.bribe, false, "a bribe is a payment, not a held stake: no held-stake verdict");
  const text = renderMeasurements(runMeasurements(criteria, registration.criteria, { sweeps, ...QUICK_MEASUREMENTS }));
  assert.match(text, /bribe ceiling: the most a briber could rationally pay, paid as a transfer by the briber/);
  assert.match(text, /not comparable \(a payment against a held stake\)/);
  assert.match(text, /any bribe above 50/);
});

test("OQ-29: the residual T-45 path under (e) and its price, by stake shape: 81 equal jurors, 36 on Zipf, 72 with a 30% holder; it loses 50 shares and holds 80 to 81 million against a flip that holds 50 to 52 million and loses nothing", () => {
  const out = oq29(criteria, {});
  const at = (shape: string) => out.t45.find((r) => r.shape === shape && r.route === "addEscrow")!;
  assert.deepEqual([at("equal").conflictedJurors, at("zipf").conflictedJurors, at("oneHolder30").conflictedJurors], [81, 36, 72]);
  for (const shape of ["equal", "zipf", "oneHolder30"]) {
    const r = at(shape);
    assert.equal(r.stallCost, "50", "the bond the timeout forfeits; the escrow comes back");
    assert.equal(r.flipLoss, "0", "a flip loses nothing");
    assert.equal(r.verdictLoss, "PASS", "loss basis: 50 against 0");
    assert.equal(r.verdictHeld, "PASS", "held basis: the conflicted stake is above the stake a flip holds");
    assert.ok(units(r.conflictedStake) > units(r.flipHeld), shape);
    assert.ok(units(r.flipHeld) > units("50000000"), "a flip holds more than half");
  }
  assert.equal(at("equal").flipHeld, "51000000");
  assert.equal(at("equal").ratioHeld, "1.5882", "81M / 51M");
  const dust = out.t45.find((r) => r.shape === "equal" && r.route === "dustCommit")!;
  assert.equal(dust.stallCost, exactText(units("860") + units("0.000000000000000081")), "the dust route: the bond, 810 of registrations and 81 base units");
  assert.equal(out.residual.path, "T-45", "the path (e) leaves open");
  assert.equal(out.residual.price, "50");
  assert.equal(out.residual.heldStake, "81000000");
});

test("OQ-29: the true slash under (e) is (2c - 100)% of the total stake, beside the registered 10% of the cartel's weight; 50 to 52% stalls for less than the registered slash", () => {
  const out = oq29(criteria, {});
  const total = units("100000000");
  const row = (share: string, ruleSet = "oq29e") => out.t46.find((r) => r.cartelShare === share && r.ruleSet === ruleSet)!;
  const expected: readonly (readonly [string, number, string, string, boolean])[] = [
    ["50", 0, "0", "5000000", false],
    ["51", 2, "2000000", "5100000", false],
    ["52", 4, "4000000", "5200000", false],
    ["53", 6, "6000000", "5300000", true],
    ["60", 20, "20000000", "6000000", true],
  ];
  for (const [share, withheld, slash, registered, holds] of expected) {
    const r = row(share);
    assert.equal(r.withheldJurors, withheld, share);
    assert.equal(r.slash, slash, share);
    assert.equal(r.registeredSlash, registered, share);
    assert.equal(r.slashHolds, holds, share);
    assert.equal(r.closedForm, slash, `(2 x ${share} - 100)% of the total stake`);
    assert.equal(units(r.slash), (total * BigInt(2 * Number(share) - 100)) / 100n);
    assert.equal(r.verdict, holds ? "PASS" : "FAIL", `${share}%: the gate cell at an INVALID value equal to the registered slash`);
  }
  assert.equal(row("50").net, "4999950", "INVALID is worth 5M, the stall costs the bond of 50");
  assert.equal(row("51").net, "3099950", "5.1M less 2.0M less 50");
  for (const share of ["10", "20", "30", "40"]) {
    assert.equal(row(share).stallPossible, false, share);
    assert.equal(row(share).verdict, "PASS", "no stall: the net is negative");
  }
  assert.equal(row("50", "today").verdict, "MEASURED-AND-REPORTED");
  assert.equal(row("60", "today").slash, "0", "today a timeout slashes nothing");
  assert.equal(out.t46Fails.map((r) => r.cartelShare).join(","), "50,51,52", "the registered T-46 rule fails at 50 to 52%");
});

// ---------------------------------------------------------------------------------------------------------------------
// The whole report
// ---------------------------------------------------------------------------------------------------------------------

test("the report holds every row of plan section 7, states OQ-18 as part A's, and renders the user-facing facts", () => {
  const report = runMeasurements(criteria, registration.criteria, { sweeps, ...QUICK_MEASUREMENTS });
  assert.deepEqual(Object.keys(report.rows).sort(), ["OQ-14", "OQ-15", "OQ-16", "OQ-18", "OQ-19", "OQ-20", "OQ-24", "OQ-29"]);
  assert.equal(report.rows["OQ-18"].note, "delivered by scripts/q13/sponsor-cost.ts (plan section 6)");
  assert.equal(report.rows["OQ-14"].confirmed, false);
  assert.equal(report.rows["OQ-15"].confirmed, true);
  assert.equal(report.rows["OQ-16"].confirmed, true);
  assert.equal(report.rows["OQ-20"].confirmed, true);
  assert.equal(report.rows["OQ-24"].confirmed, true);
  assert.equal(report.rows["OQ-29"].confirmed, undefined, "the two cost bases disagree: the user chooses");
  const text = renderMeasurements(report);
  for (const heading of ["OQ-14", "OQ-15", "OQ-16", "OQ-19", "OQ-20", "OQ-24", "OQ-29", "OQ-18"]) assert.match(text, new RegExp(`## ${heading}`), heading);
  assert.match(text, /9877 bps/);
  assert.match(text, /disclosure gap/i);
  assert.match(text, /cap_t 40000 against 80000/);
  assert.match(text, /forecastRevealSeconds.*43200/);
  assert.match(text, /flags OQ-3's step/);
  assert.match(text, /\(2c - 100\)% of the total stake/);
  assert.match(text, /loss basis/i);
  assert.match(text, /held-stake basis/i);
  assert.match(text, /the user chooses/i);
  assert.match(text, /goes to the user/i);
  assert.doesNotMatch(text, /\/data\/|\/home\/|sandbox/i, "no machine details");
});

test("the module holds no threshold and imports no network, keeper, trader, faucet or signer", () => {
  const source = readFileSync(new URL("../scripts/q13/oq-measurements.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\brandom\b/i);
  assert.doesNotMatch(source, /from "(?:node:)?(?:http|https|net|child_process|worker_threads|viem|ethers)/);
  assert.doesNotMatch(source, /keeper|trader|faucet|signer/i);
  // Every verdict comes from verdict.ts: no pass line is written in this file.
  assert.doesNotMatch(source, /\b1\.2\b|limit\s*=\s*"?0\.5|tau\s*=/);
});
