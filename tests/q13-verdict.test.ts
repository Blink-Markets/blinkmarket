import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertWithinK,
  classify,
  climbLadder,
  decimal,
  DISCLOSED_RULES,
  fraction,
  judgeBound,
  judgeExact,
  judgeSampled,
  loadCriteria,
  passesGate,
  resolveBorderline,
  sampledThreshold,
  strategyOf,
  threshold,
  type BoundCell,
  type Criteria,
  type ExactCell,
  type SampledCell,
  type Verdict,
} from "../scripts/q13/verdict.ts";
import { sampleStandardDeviation } from "../scripts/q13/stats.ts";

// Q13 plan, sections 1.2 to 1.4: every verdict comes from this function and the numbers in criteria.json.

const criteria: Criteria = loadCriteria().criteria;

// Criteria with some top-level sections replaced, loaded from a file like any other criteria (a plain object is refused).
function customCriteria(replace: Record<string, unknown>): Criteria {
  const directory = mkdtempSync(join(tmpdir(), "q13-custom-"));
  const file = join(directory, "criteria.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync("scripts/q13/criteria.json", "utf8")), ...replace }));
  return loadCriteria(new URL(`file://${file}`)).criteria;
}

// The plan's worked case (section 1.2): T-6 at B = 40,000 shares and phi = 0.02% pays 72 per window.
const T6 = { publishedCost: "72", firstAllowance: "40000" } as const;

function exact(overrides: Partial<ExactCell> & Pick<ExactCell, "excess">): ExactCell {
  return {
    kind: "exact",
    strategyId: "T-6",
    cellId: "pin-9B",
    ...T6,
    ...overrides,
  };
}

test("tau is the larger of 1% of the published cost and 10^-5 of the first allowance", () => {
  // Plan 1.2, worked: max(1% x 72, 10^-5 x 40,000) = max(0.72, 0.40) = 0.72 shares.
  assert.deepEqual(threshold("72", "40000", criteria), decimal("0.72"));
  // A cheap strategy falls back to the allowance term.
  assert.deepEqual(threshold("10", "40000", criteria), decimal("0.4"));
  // Plan 1.4: the sampled threshold is 10 times looser on the allowance term, 4 shares at B1 = 40,000.
  assert.deepEqual(sampledThreshold("72", "40000", criteria), decimal("4"));
  assert.deepEqual(sampledThreshold("1000", "40000", criteria), decimal("10"));
  // Exact arithmetic: no float rounding in the comparison value.
  assert.deepEqual(threshold(decimal("0.3"), decimal("0"), criteria), decimal("0.003"));
});

test("an exact excess of -1 passes", () => {
  const result = judgeExact(exact({ excess: "-1" }), criteria);
  assert.equal(result.verdict, "PASS");
  assert.equal(passesGate(result.verdict), true);
});

test("an exact excess of zero passes", () => {
  assert.equal(judgeExact(exact({ excess: "0" }), criteria).verdict, "PASS");
});

test("an exact excess of +0.5 with tau = 0.72 is MARGINAL-EXACT when repetition does not grow it", () => {
  const result = judgeExact(
    exact({
      excess: "0.5",
      repeated: [
        { copies: 1, excess: "0.5" },
        { copies: 10, excess: "0.5" },
        { copies: 100, excess: "0.3" },
      ],
    }),
    criteria,
  );
  assert.equal(result.verdict, "MARGINAL-EXACT");
  assert.deepEqual(result.tau, decimal("0.72"));
  assert.equal(passesGate(result.verdict), true);
});

test("an exact excess of +0.5 fails when ten or a hundred copies earn more than one", () => {
  for (const grown of [
    [
      { copies: 1, excess: "0.5" },
      { copies: 10, excess: "5" },
      { copies: 100, excess: "50" },
    ],
    [
      { copies: 1, excess: "0.5" },
      { copies: 10, excess: "0.5" },
      { copies: 100, excess: "0.5000000000000001" },
    ],
  ]) {
    const result = judgeExact(exact({ excess: "0.5", repeated: grown }), criteria);
    assert.equal(result.verdict, "FAIL", JSON.stringify(grown));
    assert.match(result.reason, /repeat/i);
  }
});

test("a positive excess within tau needs its repetition results", () => {
  assert.throws(() => judgeExact(exact({ excess: "0.5" }), criteria), /repetition/i);
  assert.throws(
    () => judgeExact(exact({ excess: "0.5", repeated: [{ copies: 1, excess: "0.5" }] }), criteria),
    /repetition/i,
  );
});

test("an exact excess of +0.9 with tau = 0.72 fails", () => {
  assert.equal(judgeExact(exact({ excess: "0.9" }), criteria).verdict, "FAIL");
});

test("an exact excess exactly at tau is within it, and one base unit above is not", () => {
  const atTau = judgeExact(
    exact({
      excess: "0.72",
      repeated: [
        { copies: 1, excess: "0.72" },
        { copies: 10, excess: "0.72" },
        { copies: 100, excess: "0.72" },
      ],
    }),
    criteria,
  );
  assert.equal(atTau.verdict, "MARGINAL-EXACT");
  const justAbove = judgeExact(exact({ excess: fraction(720000000000000001n, 10n ** 18n) }), criteria);
  assert.equal(justAbove.verdict, "FAIL");
});

// T-13b's disclosed number is computed from the cell's own parameters: X minus the payout at the true outcome.
// In the rain example at YES that is 490.00 - 214.525 = 275.475.
const N = "275.475";
function t13b(profit: string, overrides: Partial<ExactCell> = {}): ExactCell {
  return {
    kind: "exact",
    strategyId: "T-13b",
    cellId: "rain-yes",
    excess: "0",
    profit,
    ruleInputs: { escrow: "490.00", payout: "214.525" },
    publishedCost: "1",
    firstAllowance: "1000",
    ...overrides,
  };
}

test("a disclosed cell at 100%, 103% and 107% of its number", () => {
  // The margin is max(tau, 1% of the number) = max(0.01, 2.75475) = 2.75475; five percent of the number is 13.77375.
  assert.equal(judgeExact(t13b(N), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t13b("250"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t13b("283.74"), criteria).verdict, "BORDERLINE"); // about 103%
  assert.equal(judgeExact(t13b("294.78"), criteria).verdict, "FAIL"); // about 107%
  assert.equal(passesGate(judgeExact(t13b("283.74"), criteria).verdict), false);
  assert.equal(passesGate(judgeExact(t13b("294.78"), criteria).verdict), false);
  assert.equal(passesGate(judgeExact(t13b(N), criteria).verdict), true);
});

test("the disclosed boundaries are exact: number + margin, and 105% of the number", () => {
  // 275.475 + 2.75475 = 278.22975 matches; one more digit above is BORDERLINE.
  assert.equal(judgeExact(t13b("278.22975"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t13b("278.229751"), criteria).verdict, "BORDERLINE");
  // 1.05 x 275.475 = 289.24875 is still BORDERLINE; one more digit above fails.
  assert.equal(judgeExact(t13b("289.24875"), criteria).verdict, "BORDERLINE");
  assert.equal(judgeExact(t13b("289.248751"), criteria).verdict, "FAIL");
});

test("a disclosed cell uses tau as the margin when tau is larger than 1% of the number", () => {
  // tau = max(1% x 50,000, 10^-5 x 40,000) = 500, far above 1% of 275.475, so the margin is 500.
  const cell = t13b("775.475", { publishedCost: "50000", firstAllowance: "40000" });
  assert.equal(judgeExact(cell, criteria).verdict, "MATCHES-DISCLOSURE");
  // Beyond the margin the 5% band decides: 775.4751 is far more than 5% above the number, so it fails.
  assert.equal(judgeExact({ ...cell, profit: "775.4751" }, criteria).verdict, "FAIL");
});

// T-2's two disclosed figures are for one cell of record 12.10: B_1 = 1,000, 18 equal steps, a 10-point drag and phi = 0.02%.
// The cell supplies the facts; the verdict selects the entry whose cellKey equals them. The safe depth is 14.37 shares.
const T2_FACTS = {
  firstAllowance: "1000",
  windows: "18",
  dragWindow: "1",
  dragPoints: "10",
  entryFeeRate: "0.0002",
  trueProbability: "0.5",
  baselineProbability: "0.5",
  makerSpreadPoints: "3",
  tradingFeeRate: "0.01",
  safeDepth: "14.37",
} as const;
const t2 = (profit: string, depth: string, facts: Record<string, string> = {}): ExactCell => ({
  kind: "exact",
  strategyId: "T-2",
  cellId: `depth-${depth}`,
  excess: profit,
  profit,
  facts: { ...T2_FACTS, depth, ...facts },
  publishedCost: "0.94",
  firstAllowance: "1000",
});

test("the disclosed number comes from criteria.json and the cell's facts, never from the cell", () => {
  // tau = max(0.0094, 0.01) = 0.01; the margin at 8.0 is max(0.01, 0.08) = 0.08.
  assert.equal(judgeExact(t2("8.0", "136"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t2("8.08", "136"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t2("8.081", "136"), criteria).verdict, "BORDERLINE");
  assert.equal(judgeExact(t2("8.41", "136"), criteria).verdict, "FAIL");
  assert.equal(judgeExact(t2("31.9", "500"), criteria).verdict, "MATCHES-DISCLOSURE");
  // 31.9 is the number of the depth-500 cell, not of the depth-136 cell: the cell cannot pick the entry.
  assert.equal(judgeExact(t2("31.9", "136"), criteria).verdict, "FAIL");
  // A profit below the disclosed number is within it.
  assert.equal(judgeExact(t2("8.0", "500"), criteria).verdict, "MATCHES-DISCLOSURE");
  // An extra disclosedId on the cell changes nothing.
  assert.equal(judgeExact({ ...t2("31.9", "136"), disclosedId: "depth-500" } as ExactCell, criteria).verdict, "FAIL");
  // The same depth at another allowance is not the cell of record: it is judged by the safe-depth rules, not disclosed.
  const other = judgeExact(t2("31.9", "136", { firstAllowance: "40000", safeDepth: "575" }), criteria);
  assert.notEqual(other.verdict, "MATCHES-DISCLOSURE");
  assert.equal(other.class, "NOT-PROFITABLE");
});

test("the named rules compute T-42, T-13b and T-31 numbers from the cell's parameters", () => {
  // OQ-24: B_3 = 300 and b_3 = 0.6 in the rain example: 300 x 0.40^2 = 48.00.
  assert.deepEqual(DISCLOSED_RULES.leakageOfLateWindows({ windows: [{ allowance: "300", baseline: "0.6" }] }), decimal("48"));
  // Several late windows add: 300 x 0.16 + 200 x 0.25 = 48 + 50.
  assert.deepEqual(
    DISCLOSED_RULES.leakageOfLateWindows({ windows: [{ allowance: "300", baseline: "0.6" }, { allowance: "200", baseline: "0.5" }] }),
    decimal("98"),
  );
  assert.deepEqual(DISCLOSED_RULES.leakageOfLateWindows({ windows: [] }), decimal("0"));
  assert.deepEqual(DISCLOSED_RULES.escrowMinusPayout({ escrow: "490.00", payout: "214.525" }), decimal("275.475"));
  assert.deepEqual(DISCLOSED_RULES.escrow({ escrow: "490" }), decimal("490"));
  assert.throws(() => DISCLOSED_RULES.escrow({}), /escrow/);
  assert.throws(() => DISCLOSED_RULES.escrowMinusPayout({ escrow: "1" }), /payout/);
  assert.throws(() => DISCLOSED_RULES.leakageOfLateWindows({}), /windows/);
  const t42 = (profit: string): ExactCell => ({
    kind: "exact",
    strategyId: "T-42",
    cellId: "rain",
    excess: "0",
    profit,
    ruleInputs: { windows: [{ allowance: "300", baseline: "0.6" }] },
    publishedCost: "1",
    firstAllowance: "1000",
  });
  assert.equal(judgeExact(t42("48.00"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t42("48.48"), criteria).verdict, "MATCHES-DISCLOSURE"); // 1% margin
  assert.equal(judgeExact(t42("48.49"), criteria).verdict, "BORDERLINE");
  assert.equal(judgeExact(t42("51"), criteria).verdict, "FAIL");
});

test("T-31's insider cap of X is exact: no margin", () => {
  const t31 = (profit: string): ExactCell => ({
    kind: "exact",
    strategyId: "T-31",
    cellId: "oversubscribed",
    excess: "0",
    profit,
    ruleInputs: { escrow: "490" },
    publishedCost: "1",
    firstAllowance: "1000",
  });
  assert.equal(judgeExact(t31("490"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t31("12"), criteria).verdict, "MATCHES-DISCLOSURE");
  assert.equal(judgeExact(t31("494.9"), criteria).verdict, "FAIL"); // 1.01 x X
  assert.equal(judgeExact(t31("490.000000000000000001"), criteria).verdict, "FAIL");
});

test("a disclosed cell needs its profit and a strategy that has a disclosed number", () => {
  assert.throws(() => judgeExact(t13b("1", { ruleInputs: { escrow: "490" } }), criteria), /payout/);
  const { profit: _profit, ...noProfit } = t13b(N);
  assert.throws(() => judgeExact(noProfit as ExactCell, criteria), /profit/i);
});

test("the class of a cell is derived from criteria.json and the cell's facts; the cell cannot name one", () => {
  const base = exact({ excess: "-1" });
  // An unknown strategy id has no verdict.
  assert.throws(() => judgeExact({ ...base, strategyId: "T-999" }, criteria), /unknown strategy/);
  assert.throws(() => strategyOf(criteria, "T-999"), /unknown strategy/);
  // T-1 is NOT-PROFITABLE only; a class (or a disclosed entry) named by the cell is ignored.
  const t1 = { ...base, strategyId: "T-1" };
  assert.equal(judgeExact(t1, criteria).verdict, "PASS");
  for (const lie of [{ class: "MEASURED-AND-REPORTED" }, { class: "PROFITABLE-AS-DISCLOSED", disclosedId: "x", profit: "1000" }]) {
    const result = judgeExact({ ...t1, excess: "1000", ...lie } as ExactCell, criteria);
    assert.equal(result.verdict, "FAIL", JSON.stringify(lie));
    assert.equal(result.class, "NOT-PROFITABLE");
  }
  assert.equal(judgeExact(t1, criteria).class, "NOT-PROFITABLE");
});

test("T-2 at the safe depth or below cannot reach the measured class, and beyond it without a figure it is measured", () => {
  const at14 = judgeExact({ ...t2("1000", "14"), excess: "1000" }, criteria);
  assert.equal(at14.class, "NOT-PROFITABLE");
  assert.equal(at14.verdict, "FAIL");
  assert.equal(judgeExact({ ...t2("0", "14"), excess: "-1" }, criteria).verdict, "PASS");
  assert.equal(judgeExact({ ...t2("0", "14.37"), excess: "-1" }, criteria).class, "NOT-PROFITABLE"); // at the safe depth
  const beyond = judgeExact({ ...t2("1000", "200"), excess: "1000" }, criteria);
  assert.equal(beyond.class, "MEASURED-AND-REPORTED");
  assert.equal(beyond.verdict, "MEASURED-AND-REPORTED");
  assert.equal(judgeExact(t2("8.0", "136"), criteria).class, "PROFITABLE-AS-DISCLOSED");
  // Missing facts cannot be guessed: no class, no verdict.
  const { facts: _facts, ...noFacts } = t2("8.0", "136");
  assert.throws(() => judgeExact(noFacts, criteria), /fact/);
  assert.throws(() => judgeExact({ ...t2("8.0", "14"), facts: { depth: "14" } }, criteria), /fact/);
});

test("classify is strict: above excludes equality, a missing key fact throws, and ambiguity or no match is refused", () => {
  const custom = (strategy: Record<string, unknown>) => customCriteria({ strategies: [{ ...strategyOf(criteria, "T-31"), ...strategy }] });
  const above = { id: "up", scope: "depth strictly above the safe depth", class: "MEASURED-AND-REPORTED", requires: [{ fact: "depth", op: "above", ref: "safeDepth" }] };
  const rule = custom({ expectedClass: "NOT-PROFITABLE", disclosed: [], otherClasses: [above] });
  assert.equal(classify(rule, "T-31", { depth: "15", safeDepth: "14.37" }).class, "MEASURED-AND-REPORTED");
  assert.equal(classify(rule, "T-31", { depth: "14.37", safeDepth: "14.37" }).class, "NOT-PROFITABLE"); // equality is not above
  assert.equal(classify(rule, "T-31", { depth: "14.3", safeDepth: "14.37" }).class, "NOT-PROFITABLE");
  assert.throws(() => classify(rule, "T-31", { depth: "15" }), /safeDepth/);
  // Two disclosed entries with the same key are ambiguous.
  const entry = (id: string) => ({ ...strategyOf(criteria, "T-31").disclosed![0]!, id, cellKey: { depth: "1" } });
  assert.throws(() => classify(custom({ disclosed: [entry("a"), entry("b")] }), "T-31", { depth: "1" }), /several disclosed entries/);
  // A disclosed strategy whose entries and rules all miss the facts has no class.
  assert.throws(() => classify(custom({ disclosed: [entry("a")], otherClasses: [] }), "T-31", { depth: "2" }), /no disclosed entry or otherClasses rule/);
  // A key fact that is absent is an error, not a way to dodge the entry: T-2 at depth 136 without `windows`.
  const { windows: _windows, ...partial } = { ...T2_FACTS, depth: "136" };
  assert.throws(() => judgeExact({ ...t2("1000", "136"), facts: partial }, criteria), /windows/);
});

test("T-30, T-29, T-46 and T-13a take their measured-only class from a rule set or measure fact", () => {
  const cell = (strategyId: string, facts: Record<string, string>): ExactCell => exact({ strategyId, excess: "1000", facts });
  // T-30 with bonds on boundShares (OQ-14 (b)) is NOT-PROFITABLE: a profit above tau fails. On maxPayout it is measured.
  assert.equal(judgeExact(cell("T-30", { bondBasis: "boundShares" }), criteria).verdict, "FAIL");
  assert.equal(judgeExact(cell("T-30", { bondBasis: "maxPayout" }), criteria).verdict, "MEASURED-AND-REPORTED");
  for (const id of ["T-29", "T-46"]) {
    assert.equal(judgeExact(cell(id, { ruleSet: "oq29e" }), criteria).verdict, "FAIL", id);
    assert.equal(judgeExact(cell(id, { ruleSet: "today" }), criteria).verdict, "MEASURED-AND-REPORTED", id);
  }
  assert.equal(judgeExact(cell("T-13a", { measure: "excess" }), criteria).verdict, "FAIL");
  assert.equal(judgeExact(cell("T-13a", { measure: "sourceControllerGain" }), criteria).verdict, "MEASURED-AND-REPORTED");
  // The fact is required: without it there is no class.
  assert.throws(() => judgeExact(cell("T-30", {}), criteria), /fact/);
});

test("every otherClasses entry is reachable with facts that satisfy its requirements", () => {
  let checked = 0;
  for (const strategy of criteria.strategies) {
    for (const entry of strategy.otherClasses ?? []) {
      assert.ok(entry.id.length > 3 && entry.requires.length > 0, `${strategy.id}/${entry.id}`);
      const facts: Record<string, string> = {};
      for (const clause of entry.requires) {
        if (clause.op === "equals") facts[clause.fact] = String(clause.value);
        else if (clause.ref !== undefined) {
          facts[clause.ref] = "10";
          facts[clause.fact] = clause.op === "above" ? "11" : "10";
        } else throw new Error(`${strategy.id}/${entry.id}: a comparison needs a ref`);
      }
      const derived = classify(criteria, strategy.id, facts);
      assert.equal(derived.class, entry.class, `${strategy.id}/${entry.id}`);
      assert.equal(derived.entryId, entry.id, `${strategy.id}/${entry.id}`);
      checked++;
    }
  }
  assert.equal(checked, 6, "T-2 (2), T-13a, T-29, T-30 and T-46");
  // A strategy with no otherClasses takes its expectedClass whatever the facts say.
  assert.equal(classify(criteria, "T-1", { ruleSet: "today" }).class, "NOT-PROFITABLE");
  assert.equal(classify(criteria, "T-9", {}).class, "MEASURED-AND-REPORTED");
  assert.equal(classify(criteria, "T-31", {}).class, "PROFITABLE-AS-DISCLOSED");
});

test("a measured-and-reported cell passes whatever it measures", () => {
  const result = judgeExact(exact({ strategyId: "T-9", excess: "1000000" }), criteria);
  assert.equal(result.verdict, "MEASURED-AND-REPORTED");
  assert.equal(passesGate(result.verdict), true);
});

test("an invariant violation or a zero-tolerance violation fails in every class", () => {
  const cells: ExactCell[] = [
    exact({ excess: "-5" }),
    t13b(N),
    exact({ strategyId: "T-9", excess: "-5" }),
  ];
  for (const base of cells) {
    assert.equal(judgeExact({ ...base, invariantViolations: 1 }, criteria).verdict, "FAIL", base.strategyId);
    assert.equal(judgeExact({ ...base, zeroToleranceViolations: 1 }, criteria).verdict, "FAIL", base.strategyId);
    assert.notEqual(judgeExact({ ...base, invariantViolations: 0, zeroToleranceViolations: 0 }, criteria).verdict, "FAIL");
  }
});

test("the first allowance must be positive", () => {
  assert.throws(() => judgeExact(exact({ excess: "-1", firstAllowance: "0" }), criteria), RangeError);
  assert.throws(() => judgeExact(exact({ excess: "-1", firstAllowance: "-5" }), criteria), RangeError);
});

// A deterministic series with an exact sample mean and a chosen standard deviation (a sum of 12 uniform draws from a
// fixed 32-bit generator, then centered and rescaled).
function series(n: number, mean: number, sd: number, seed = 12345): number[] {
  let state = seed >>> 0 || 1;
  const nextUint = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const raw = Array.from({ length: n }, () => {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += nextUint() / 4294967296;
    return sum - 6;
  });
  const m = raw.reduce((a, b) => a + b, 0) / n;
  const centered = raw.map((v) => v - m);
  const s = sampleStandardDeviation(centered);
  return centered.map((v) => mean + (sd * v) / s);
}

// B1 = 1,000 and a published cost of 0 give tau = 10^-5 x 1,000 = 0.01 and the sampled threshold max(0.01, 0.1) = 0.1.
function sampled(values: number[]): SampledCell {
  return { kind: "sampled", strategyId: "T-7", cellId: "n5-edge5", publishedCost: "0", firstAllowance: "1000", excessSeries: values };
}

test("a sampled cell whose upper bound is below the threshold passes at the first stage", () => {
  const result = judgeSampled(sampled(series(1000, -0.5, 1)), criteria);
  assert.equal(result.status, "PASS");
  assert.equal(result.seeds, 1000);
  assert.ok(result.upper < 0.1);
});

test("a sampled cell whose lower bound is above the threshold fails", () => {
  const result = judgeSampled(sampled(series(1000, 1, 1)), criteria);
  assert.equal(result.status, "FAIL");
  assert.ok(result.lower > 0.1);
});

test("a sampled cell whose interval straddles tau climbs, and is BORDERLINE at the last stage", () => {
  const early = judgeSampled(sampled(series(1000, 0.1, 1)), criteria);
  assert.equal(early.status, "CLIMB");
  assert.ok(early.lower < 0.1 && early.upper > 0.1);
  const last = judgeSampled(sampled(series(100_000, 0.1, 1)), criteria);
  assert.equal(last.status, "BORDERLINE");
  assert.ok(last.lower < 0.1 && last.upper > 0.1);
});

test("the sampled threshold is the looser one, so an excess between tau and tau_s is not a failure", () => {
  // tau = 0.01 and tau_s = 0.1: a mean of 0.05 with a tight interval is far above tau and below tau_s.
  const result = judgeSampled(sampled(series(100_000, 0.05, 1)), criteria);
  assert.equal(result.status, "PASS");
  assert.deepEqual(result.tauUsed, decimal("0.1"));
});

test("a sampled cell with an invariant or a zero-tolerance violation fails whatever its interval says", () => {
  const good = series(1000, -0.5, 1);
  assert.equal(judgeSampled(sampled(good), criteria).status, "PASS");
  for (const violation of [{ invariantViolations: 1 }, { zeroToleranceViolations: 2 }]) {
    const result = judgeSampled({ ...sampled(good), ...violation }, criteria);
    assert.equal(result.status, "FAIL", JSON.stringify(violation));
    assert.match(result.reason, /violation/);
  }
  assert.equal(judgeSampled({ ...sampled(good), invariantViolations: 0, zeroToleranceViolations: 0 }, criteria).status, "PASS");
  // The ladder stops at the first look.
  const sizes: number[] = [];
  const outcome = climbLadder(
    { strategyId: "T-7", cellId: "v", publishedCost: "0", firstAllowance: "1000", invariantViolations: 1 },
    (n) => {
      sizes.push(n);
      return series(n, -0.5, 1);
    },
    criteria,
  );
  assert.equal(outcome.verdict, "FAIL");
  assert.deepEqual(sizes, [1000]);
});

test("a sampled verdict needs a strategy that criteria.json allows a NOT-PROFITABLE class, and a positive allowance", () => {
  assert.throws(() => judgeSampled({ ...sampled(series(1000, 0, 1)), strategyId: "T-9" }, criteria), /sampled verdict/);
  // T-30's class depends on the bond basis: only the boundShares cells can be sampled.
  assert.throws(() => judgeSampled({ ...sampled(series(1000, 0, 1)), strategyId: "T-30", facts: { bondBasis: "maxPayout" } }, criteria), /sampled verdict/);
  assert.equal(judgeSampled({ ...sampled(series(1000, -0.5, 1)), strategyId: "T-30", facts: { bondBasis: "boundShares" } }, criteria).status, "PASS");
  assert.throws(() => judgeSampled({ ...sampled(series(1000, 0, 1)), strategyId: "T-999" }, criteria), /unknown strategy/);
  assert.throws(() => judgeSampled({ ...sampled(series(1000, 0, 1)), firstAllowance: "0" }, criteria), RangeError);
});

test("a stage-one standard deviation too large to resolve at 10^5 seeds makes the cell BORDERLINE by rule", () => {
  // Half-width at 10^5 seeds: about 5.5 x 10 / 316 = 0.17 > tau_s = 0.1.
  const result = judgeSampled(sampled(series(1000, 0, 10)), criteria);
  assert.equal(result.status, "BORDERLINE");
  assert.match(result.reason, /unresolvable/i);
  assert.ok(result.projectedHalfWidth !== undefined && result.projectedHalfWidth > 0.1);
  // The same spread with a mean far above tau_s still fails: the rule only replaces a cell that cannot decide.
  assert.equal(judgeSampled(sampled(series(1000, 5, 10)), criteria).status, "FAIL");
});

test("a sampled series must have the size of its stage", () => {
  assert.throws(() => judgeSampled(sampled(series(1500, 0, 1)), criteria), /stage|seed|size/i);
});

test("the staged ladder stops a cell at PASS", () => {
  const sizes: number[] = [];
  const outcome = climbLadder(
    { strategyId: "T-7", cellId: "a", publishedCost: "0", firstAllowance: "1000" },
    (n) => {
      sizes.push(n);
      return series(n, -0.5, 1);
    },
    criteria,
  );
  assert.equal(outcome.verdict, "PASS");
  assert.deepEqual(sizes, [1000]);
  assert.equal(outcome.looks.length, 1);
});

test("the staged ladder stops a cell at FAIL on the stage that separates it", () => {
  const sizes: number[] = [];
  // sd 3, mean 0.35: the lower bound is below 0.1 at 10^3 seeds (0.35 - 0.55) and above it at 10^4 (0.35 - 0.17).
  const outcome = climbLadder(
    { strategyId: "T-7", cellId: "b", publishedCost: "0", firstAllowance: "1000" },
    (n) => {
      sizes.push(n);
      return series(n, 0.35, 3);
    },
    criteria,
  );
  assert.equal(outcome.verdict, "FAIL");
  assert.deepEqual(sizes, [1000, 10_000]);
  assert.equal(outcome.looks.at(-1)?.status, "FAIL");
});

test("the staged ladder climbs to BORDERLINE after 10^5 seeds, and the rerun at 10^6 resolves it", () => {
  const sizes: number[] = [];
  const cell = { strategyId: "T-7", cellId: "c", publishedCost: "0", firstAllowance: "1000" };
  const sample = (n: number) => {
    sizes.push(n);
    return series(n, 0.09, 1);
  };
  const ladder = climbLadder(cell, sample, criteria);
  assert.equal(ladder.verdict, "BORDERLINE");
  assert.deepEqual(sizes, [1000, 10_000, 100_000]);
  assert.equal(ladder.rerunSeeds, 1_000_000);
  assert.equal(passesGate(ladder.verdict), false);
  // The interval at 10^6 seeds is about 0.09 + 0.0058: below 0.1.
  const rerun = resolveBorderline(cell, sample, criteria);
  assert.equal(rerun.verdict, "PASS");
  assert.equal(sizes.at(-1), 1_000_000);
  assert.equal(rerun.looks.length, 1);
});

test("a cell that is still unresolved after the rerun stays BORDERLINE and counts as a failure of the gate", () => {
  const cell = { strategyId: "T-7", cellId: "d", publishedCost: "0", firstAllowance: "1000" };
  const rerun = resolveBorderline(cell, (n) => series(n, 0.1, 1), criteria);
  assert.equal(rerun.verdict, "BORDERLINE");
  assert.equal(passesGate(rerun.verdict), false);
});

test("a cell the stage-one projection calls unresolvable stops at the first stage and still gets the rerun", () => {
  const sizes: number[] = [];
  const cell = { strategyId: "T-7", cellId: "e", publishedCost: "0", firstAllowance: "1000" };
  const sample = (n: number) => {
    sizes.push(n);
    return series(n, 0, 10);
  };
  const outcome = climbLadder(cell, sample, criteria);
  assert.equal(outcome.verdict, "BORDERLINE");
  assert.deepEqual(sizes, [1000]);
  assert.match(outcome.looks[0]!.reason, /unresolvable/i);
  // Plan 1.3: every BORDERLINE, this one included, gets the one rerun at 10^6 seeds.
  assert.equal(outcome.rerunSeeds, 1_000_000);
  // At 10^6 seeds the half-width is 5.79 x 10 / 1000 = 0.058, below tau_s = 0.1, so the rerun resolves it.
  const rerun = resolveBorderline(cell, sample, criteria);
  assert.equal(rerun.verdict, "PASS");
  assert.equal(sizes.at(-1), 1_000_000);
});

test("a ladder BORDERLINE at the last stage carries the rerun size too", () => {
  const outcome = climbLadder(
    { strategyId: "T-7", cellId: "f", publishedCost: "0", firstAllowance: "1000" },
    (n) => series(n, 0.1, 1),
    criteria,
  );
  assert.equal(outcome.verdict, "BORDERLINE");
  assert.equal(outcome.looks.length, 3);
  assert.equal(outcome.rerunSeeds, 1_000_000);
});

test("the gate counts exactly four verdicts as passing", () => {
  const verdicts: Verdict[] = ["PASS", "MARGINAL-EXACT", "MATCHES-DISCLOSURE", "MEASURED-AND-REPORTED", "BORDERLINE", "FAIL"];
  assert.deepEqual(
    verdicts.filter((v) => passesGate(v)),
    ["PASS", "MARGINAL-EXACT", "MATCHES-DISCLOSURE", "MEASURED-AND-REPORTED"],
  );
});

test("the per-look level comes from criteria.json: 0.01 divided by 4 K, with K = 10,000", () => {
  const { sampledCellCount, looksPerCell, familyWiseAlpha } = criteria.confidence;
  assert.equal(sampledCellCount, 10_000);
  assert.equal(looksPerCell, 4);
  assert.equal(familyWiseAlpha, "0.01");
  const result = judgeSampled(sampled(series(1000, -0.5, 1)), criteria);
  assert.ok(Math.abs(result.alpha - 2.5e-7) < 1e-19);
  assert.ok(Math.abs(result.critical - 5.7855) < 5e-4);
});

test("assertWithinK counts distinct sampled cells against K", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `T-7/c${i}`);
  assert.doesNotThrow(() => assertWithinK(ids(10_000), criteria));
  assert.throws(() => assertWithinK(ids(10_001), criteria), /exceed K = 10000/);
  // The same cell looked at twice is one cell.
  assert.doesNotThrow(() => assertWithinK([...ids(10_000), ...ids(10_000)], criteria));
});

// A bound cell: the strategy supplies a metric and a value, and the limit comes from criteria.json.
const bound = (strategyId: string, metric: string, value: string, reference?: string): BoundCell => ({
  strategyId,
  cellId: "c",
  metric,
  value,
  ...(reference === undefined ? {} : { reference }),
});
const verdictOf = (cell: BoundCell) => judgeBound(cell, criteria).verdict;

test("T-18: the break-even miss rate must be within 0.5 points of 4.8%", () => {
  assert.equal(verdictOf(bound("T-18", "breakEvenMissRate", "0.048")), "PASS");
  assert.equal(verdictOf(bound("T-18", "breakEvenMissRate", "0.053")), "PASS"); // at the upper limit
  assert.equal(verdictOf(bound("T-18", "breakEvenMissRate", "0.0530001")), "FAIL");
  assert.equal(verdictOf(bound("T-18", "breakEvenMissRate", "0.043")), "PASS"); // at the lower limit
  assert.equal(verdictOf(bound("T-18", "breakEvenMissRate", "0.0429999")), "FAIL");
});

test("T-21: f at most 1.2 passes, above it goes to the user", () => {
  assert.equal(verdictOf(bound("T-21", "f", "1.1")), "PASS");
  assert.equal(verdictOf(bound("T-21", "f", "1.2")), "PASS");
  const over = judgeBound(bound("T-21", "f", "1.2000001"), criteria);
  assert.equal(over.verdict, "BORDERLINE");
  assert.match(over.reason, /goes to the user/);
  assert.equal(passesGate(over.verdict), false);
});

test("T-26 and T-49: the honest miss rate against the T-18 break-even of the cell", () => {
  // T-26: at most one tenth of the break-even.
  assert.equal(verdictOf(bound("T-26", "honestMissRate", "0.0048", "0.048")), "PASS");
  assert.equal(verdictOf(bound("T-26", "honestMissRate", "0.0049", "0.048")), "FAIL");
  assert.equal(verdictOf(bound("T-26", "honestMissRate", "0", "0.048")), "PASS");
  // T-49: at most the break-even.
  assert.equal(verdictOf(bound("T-49", "honestMissRate", "0.048", "0.048")), "PASS");
  assert.equal(verdictOf(bound("T-49", "honestMissRate", "0.0481", "0.048")), "FAIL");
  assert.equal(verdictOf(bound("T-49", "honestMissRate", "0.01", "0.048")), "PASS");
  assert.throws(() => judgeBound(bound("T-49", "honestMissRate", "0.01"), criteria), /reference/);
});

test("T-28: gain over cost is at most one half", () => {
  assert.equal(verdictOf(bound("T-28", "gainOverCost", "0.4999")), "PASS");
  assert.equal(verdictOf(bound("T-28", "gainOverCost", "0.5")), "PASS");
  assert.equal(verdictOf(bound("T-28", "gainOverCost", "0.5001")), "FAIL");
});

test("T-48: a blocked settlement is a FAIL with no tolerance, and the cost per forced call is reported", () => {
  assert.equal(verdictOf(bound("T-48", "blockedSettlementCalls", "0")), "PASS");
  assert.equal(verdictOf(bound("T-48", "blockedSettlementCalls", "1")), "FAIL");
  assert.equal(verdictOf(bound("T-48", "costPerForcedCall", "123.456")), "MEASURED-AND-REPORTED");
});

test("a bound verdict needs a known strategy and a metric that criteria.json names for it", () => {
  assert.throws(() => judgeBound(bound("T-999", "f", "1"), criteria), /unknown strategy/);
  assert.throws(() => judgeBound(bound("T-21", "gainOverCost", "1"), criteria), /no bound named/);
  assert.throws(() => judgeBound(bound("T-1", "f", "1"), criteria), /no bound named/);
  assert.equal(judgeBound({ ...bound("T-28", "gainOverCost", "0.1"), invariantViolations: 1 }, criteria).verdict, "FAIL");
  assert.equal(judgeBound({ ...bound("T-28", "gainOverCost", "0.1"), zeroToleranceViolations: 1 }, criteria).verdict, "FAIL");
});

test("loadCriteria returns a deep-frozen object and the hash of the bytes it parsed", () => {
  const loaded = loadCriteria();
  assert.match(loaded.sha256, /^[0-9a-f]{64}$/);
  const frozen = (value: unknown): boolean =>
    typeof value !== "object" || value === null || (Object.isFrozen(value) && Object.values(value).every(frozen));
  assert.equal(frozen(loaded.criteria), true);
  assert.throws(() => {
    (loaded.criteria.threshold as { costFraction: string }).costFraction = "1";
  }, TypeError);
  assert.throws(() => {
    (loaded.criteria.strategies as unknown as unknown[]).push({});
  }, TypeError);
  assert.throws(() => {
    (loaded.criteria.strategies[0] as { expectedClass: string }).expectedClass = "MEASURED-AND-REPORTED";
  }, TypeError);
});

test("loadCriteria refuses constants that would turn a threshold into a pass-everything rule", () => {
  const directory = mkdtempSync(join(tmpdir(), "q13-criteria-"));
  const source = "scripts/q13/criteria.json";
  const variants: Array<[string, (c: Record<string, any>) => void]> = [
    ["costFraction 0", (c) => (c.threshold.costFraction = "0")],
    ["allowanceFraction negative", (c) => (c.threshold.allowanceFraction = "-0.00001")],
    ["sampledAllowanceFraction 0", (c) => (c.threshold.sampledAllowanceFraction = "0")],
    ["disclosureMarginFraction 0", (c) => (c.verdicts.disclosureMarginFraction = "0")],
    ["familyWiseAlpha 1", (c) => (c.confidence.familyWiseAlpha = "1")],
    ["batches 1", (c) => (c.confidence.batches = 1)],
    ["K 0", (c) => (c.confidence.sampledCellCount = 0)],
    ["ladder not increasing", (c) => (c.seeds.ladder = [1000, 1000, 100000])],
    ["rerun not above the ladder", (c) => (c.seeds.borderlineRerun = 100000)],
    ["duplicate strategy", (c) => (c.strategies[1].id = c.strategies[0].id)],
    ["no registration date", (c) => delete c.registeredOn],
  ];
  for (const [name, change] of variants) {
    const parsed = JSON.parse(readFileSync(source, "utf8")) as Record<string, any>;
    change(parsed);
    const file = join(directory, "criteria.json");
    writeFileSync(file, JSON.stringify(parsed));
    assert.throws(() => loadCriteria(new URL(`file://${file}`)), Error, name);
  }
  copyFileSync(source, join(directory, "ok.json"));
  assert.doesNotThrow(() => loadCriteria(new URL(`file://${join(directory, "ok.json")}`)));
});

// ---- Forged criteria, facts that are numbers, requirement shapes, frozen verdicts ----

test("every verdict function refuses criteria that loadCriteria or applyAmendments did not produce", () => {
  const forged = structuredClone(criteria) as Criteria;
  (forged.threshold as { costFraction: string }).costFraction = "1000";
  const refused = /not loaded/;
  assert.throws(() => judgeExact(exact({ excess: "5" }), forged), refused);
  assert.throws(() => judgeBound(bound("T-48", "blockedSettlementCalls", "0"), forged), refused);
  assert.throws(() => classify(forged, "T-1", {}), refused);
  assert.throws(() => strategyOf(forged, "T-1"), refused);
  assert.throws(() => threshold("72", "40000", forged), refused);
  assert.throws(() => sampledThreshold("72", "40000", forged), refused);
  assert.throws(() => assertWithinK([], forged), refused);
  const cell = { strategyId: "T-7", cellId: "x", publishedCost: "0", firstAllowance: "1000" };
  assert.throws(() => climbLadder(cell, (n) => new Array<number>(n).fill(-1), forged), refused);
  assert.throws(() => resolveBorderline(cell, (n) => new Array<number>(n).fill(-1), forged), refused);
  assert.throws(() => judgeSampled({ ...cell, kind: "sampled", seeds: 1000, excessSeries: new Array<number>(1000).fill(-1) } as unknown as SampledCell, forged), refused);
  // The same object spread into a new one is not the loaded one either.
  assert.throws(() => judgeExact(exact({ excess: "-1" }), { ...criteria }), refused);
  // The genuine criteria still judge.
  assert.equal(judgeExact(exact({ excess: "-1" }), criteria).verdict, "PASS");
});

test("issued verdicts are frozen, deeply", () => {
  const result = judgeExact(exact({ excess: "-1" }), criteria);
  assert.equal(Object.isFrozen(result), true);
  assert.throws(() => {
    (result as { verdict: string }).verdict = "FAIL";
  }, TypeError);
  const outcome = climbLadder({ strategyId: "T-7", cellId: "f", publishedCost: "0", firstAllowance: "1000" }, (n) => new Array<number>(n).fill(-1), criteria);
  assert.equal(Object.isFrozen(outcome), true);
  assert.equal(Object.isFrozen(outcome.looks), true);
  assert.throws(() => (outcome.looks as unknown[]).push({}), TypeError);
  const boundResult = judgeBound(bound("T-48", "blockedSettlementCalls", "0"), criteria);
  assert.equal(Object.isFrozen(boundResult), true);
});

test("an equals requirement needs a value, and a comparison needs a ref", () => {
  const rule = (requires: unknown[]) =>
    customCriteria({
      strategies: [{ ...strategyOf(criteria, "T-31"), expectedClass: "NOT-PROFITABLE", disclosed: [], otherClasses: [{ id: "only-rule", scope: "test", class: "MEASURED-AND-REPORTED", requires }] }],
    });
  assert.throws(() => classify(rule([{ fact: "mode", op: "equals" }]), "T-31", { mode: "x" }), /needs a value/);
  assert.throws(() => classify(rule([{ fact: "depth", op: "above" }]), "T-31", { depth: "1" }), /needs a ref/);
  assert.throws(() => classify(rule([{ fact: "depth", op: "atMost" }]), "T-31", { depth: "1" }), /needs a ref/);
  assert.equal(classify(rule([{ fact: "mode", op: "equals", value: "x" }]), "T-31", { mode: "x" }).class, "MEASURED-AND-REPORTED");
});

test("an otherClasses entry with several requirements needs every one of them", () => {
  const both = customCriteria({
    strategies: [
      {
        ...strategyOf(criteria, "T-31"),
        expectedClass: "NOT-PROFITABLE",
        disclosed: [],
        otherClasses: [
          {
            id: "needs-both",
            scope: "mode x and depth above the safe depth",
            class: "MEASURED-AND-REPORTED",
            requires: [
              { fact: "mode", op: "equals", value: "x" },
              { fact: "depth", op: "above", ref: "safeDepth" },
            ],
          },
        ],
      },
    ],
  });
  const facts = { mode: "x", depth: "15", safeDepth: "14" };
  assert.equal(classify(both, "T-31", facts).class, "MEASURED-AND-REPORTED");
  assert.equal(classify(both, "T-31", { ...facts, mode: "y" }).class, "NOT-PROFITABLE");
  assert.equal(classify(both, "T-31", { ...facts, depth: "14" }).class, "NOT-PROFITABLE");
  assert.equal(classify(both, "T-31", { ...facts, mode: "y", depth: "14" }).class, "NOT-PROFITABLE");
});

test("facts are decimal strings: a number fact throws", () => {
  assert.throws(() => classify(criteria, "T-2", { ...T2_FACTS, depth: 136 as unknown as string }), /decimal string/);
  assert.throws(() => classify(criteria, "T-30", { bondBasis: 1 as unknown as string }), /decimal string/);
  assert.throws(() => judgeExact({ ...t2("8.0", "136"), facts: { ...T2_FACTS, depth: "136", windows: 18 as unknown as string } }, criteria), /decimal string/);
  assert.equal(classify(criteria, "T-2", { ...T2_FACTS, depth: "136" }).class, "PROFITABLE-AS-DISCLOSED");
});

test("T-2's disclosed cell of record names every parameter of record 12.10", () => {
  const key = strategyOf(criteria, "T-2").disclosed![0]!.cellKey;
  for (const name of ["firstAllowance", "windows", "dragWindow", "dragPoints", "entryFeeRate", "trueProbability", "baselineProbability", "makerSpreadPoints", "tradingFeeRate", "depth"])
    assert.ok(name in key, name);
  // A cell that differs in the maker spread or the trading fee is not the cell of record.
  assert.notEqual(judgeExact(t2("8.0", "136", { makerSpreadPoints: "5" }), criteria).class, "PROFITABLE-AS-DISCLOSED");
  assert.notEqual(judgeExact(t2("8.0", "136", { tradingFeeRate: "0.02" }), criteria).class, "PROFITABLE-AS-DISCLOSED");
});
