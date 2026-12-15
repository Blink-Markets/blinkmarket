// Q13 Task 7, part C: the measurements for the open questions (plan section 7).
//
// Each measurement reads the Task 6 strategies and never re-implements one: a row is a run of the strategy's own `run` (or, for
// the resolution rows, of its own `stallOf`), judged by `judgeExact` or `judgeBound` under the criteria passed in (the amended
// registration). Facts and figures are the model's; no pass line is written here, and a rule's constants come from criteria.json.
//
//   OQ-14  T-30: the bond share that would be enough under (b), checked in the model (swing - bond at that share, and one basis
//          point less).
//   OQ-15  T-13b, T-29, T-45, T-46: the stall rate of each path by cartel share and bond size; T-13b's trade channel as a disclosure
//          gap.
//   OQ-16  T-20: the counted bound against cap_t, the attacker's net and the cost per unit blocked.
//   OQ-18  plan section 6: delivered by scripts/q13/sponsor-cost.ts (part A), not repeated here.
//   OQ-19  T-26, T-49: honest forfeits by outage length and reveal phase length; the reveal phase and the agents' settings are part
//          B's picks (`SweepReport.reveal`), and the gate cells built from them are judged here again by `judgeBound`.
//   OQ-20  T-21 with T-2: f under the amended rule (published safe depth / the crossing depth) and under the registered sentence
//          read literally (the crossing depth / the published safe depth), both judged by `judgeBound`.
//   OQ-24  T-42: leakage by schedule shape and by the window at which the news breaks, and the flag for OQ-3's step.
//   OQ-29  T-29 re-judged under the registered rule ("forcing INVALID under (e) costs at least as much as flipping an outcome"),
//          T-45's residual path and its price, and T-46's true slash under (e) beside the registered premise.
//
// Spec-silent choices (the plan names the measurement, not these inputs):
//   - Stall rate (OQ-15). A path stalls a market when it is possible (the model's own outcome is INVALID) and the value of INVALID
//     to the party exceeds the path's cost (net > 0). The population is the value of INVALID to the sponsor and to the forecasters
//     (T-29's `valueSponsor` and `valueForecasters`, which includes the sponsor's trade at the reference maker's depth) at both
//     outcomes of the rain bounty and the baselines of the options. T-13b is open only to a sponsor that controls the source, so
//     its population is the sponsor's values; the juror paths are open to any party. The population does not change with the bond,
//     so a rate cannot fall because its denominator grew. The bond is the challenger's, in basis points of the market's maxPayout
//     (today's basis; T-46's market has no bounty, so `boundShares` is `maxPayout` there). A bond lowers a path's rate when the rate
//     never rises and is lower at the largest bond than at the smallest; a path is "reached" by a bond when its cost moves with the
//     bond; a path is open when its rate at the largest bond is above 0.
//   - Cost of a flip (OQ-29). A flip is played: the cheapest strict majority of the stake (largest stakes first) votes the other
//     way, the rest vote the true outcome, and the market ends at the other outcome. "Cost" has two bases and both are reported, the
//     user chooses. Loss basis: what each side loses. A flip puts no stake at risk (the winning side is not slashed), so the flipper's
//     loss is what its votes cost; a stall loses its slashes, bonds, registrations and lost entry fees. Held-stake basis: the capital
//     each side must hold. A flip holds a strict majority of the stake, at the juror token's price of 1.0 (as T-28 reads the attack
//     cost; the bound's own attack cost, the cost of the stake that carries a level-0 round, is reported beside it); a stall holds the stake it conflicts or withholds.
//     The rule is judged by `judgeExact` as an excess on each basis: the flip's figure minus the cheapest forcing figure, against tau
//     of the forcing figure, so a positive excess is a forcing that is cheaper than a flip. T-13b (a sponsor that controls the source,
//     at no cost) is reported apart, in neither basis: it is not a juror flip. The T-28 bribe ceiling (the most a briber could
//     rationally pay, a transfer by the briber) is compared on the loss basis only; against a held stake it is not comparable.
//   - T-46's INVALID value (OQ-29). The row is read at the edge of the registered claim: an INVALID value equal to the registered
//     slash (10% of the cartel's weight), so a cell where the slash falls short shows a positive net.
//   - T-42's flag (OQ-24). "A standard shape" is every shape of the strategy; "before window 2" is the news breaking before window
//     1 or before window 2; the leak is the measured one (the informed identity's gross take), as a fraction of the escrow X; the
//     window-by-window bound is reported beside it.
//   - Nothing here runs at the recorded counts by itself: every grid is an option, the defaults are the strategies' own grids, and
//     `QUICK_MEASUREMENTS` is a small selection for tests and a first look.
//
// Nothing here decides a verdict.

import { pathToFileURL } from "node:url";
import { Rational, TODAYS_RESOLUTION } from "../../packages/mechanism-model/src/index.ts";
import { loadRegistration } from "./report.ts";
import { QUICK_OPTIONS, runSweeps, type SweepOptions, type SweepReport } from "./sweeps.ts";
import { exactCellAt } from "./strategies/g2-arena.ts";
import { WAD, exactText, ratioText, toUnits, type OutcomeNet } from "./strategies/g1-arena.ts";
import { BOUND_PARAMS, MARKET_TIMES, SecurityWorld, concludeDispute, jurorAccount, judgeExactCurve, openDispute, playRounds, stakesOf, type RuleSet, type StakeShape } from "./strategies/g4-arena.ts";
import { judgeCurve } from "./strategies/g3-arena.ts";
import * as t13b from "./strategies/t-13b.ts";
import * as t2 from "./strategies/t-2.ts";
import * as t20 from "./strategies/t-20.ts";
import * as t21 from "./strategies/t-21.ts";
import * as t26 from "./strategies/t-26.ts";
import * as t29 from "./strategies/t-29.ts";
import * as t30 from "./strategies/t-30.ts";
import * as t42 from "./strategies/t-42.ts";
import * as t45 from "./strategies/t-45.ts";
import * as t46 from "./strategies/t-46.ts";
import * as t49 from "./strategies/t-49.ts";
import { fraction, formatFraction, judgeBound, judgeExact, passesGate, strategyOf, type CellVerdict, type Criteria, type Fraction, type Verdict } from "./verdict.ts";

// ---------------------------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------------------------

const figureOf = (figures: Readonly<Record<string, string>>, key: string): string => {
  const value = figures[key];
  if (value === undefined) throw new Error(`the run reports no figure ${key}`);
  return value;
};

/** a > b for two fractions with positive denominators. */
const above = (a: Fraction, b: Fraction): boolean => a.num * b.den > b.num * a.den;

const ratio4 = (stalls: number, population: number): string => (population === 0 ? "n/a" : ratioText(Rational.of(BigInt(stalls), BigInt(population)), 4));

const table = (head: readonly string[], body: readonly (readonly string[])[]): string[] => [`| ${head.join(" | ")} |`, `|${" --- |".repeat(head.length)}`, ...body.map((row) => `| ${row.join(" | ")} |`)];

/** The options that are present, so that an absent option leaves the strategy's own default (the optional-property rule). */
function present<T extends object>(options: T): Partial<T> {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as Partial<T>;
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-14: the bond share that is enough (T-30)
// ---------------------------------------------------------------------------------------------------------------

export interface Oq14Options {
  readonly maxPayouts?: readonly string[];
  readonly bounties?: readonly string[];
}

export interface Oq14Row {
  readonly basis: t30.BondBasis;
  readonly maxPayout: string;
  readonly bounty: string;
  readonly cellId: string;
  /** The base the bond is a share of: maxPayout (today) or boundShares at the proposal. */
  readonly base: string;
  readonly bond: string;
  readonly swing: string;
  readonly swingMinusBond: string;
  readonly tau: string;
  readonly exceedsTau: boolean;
  readonly verdict: Verdict;
  /** The smallest bond share, in basis points of the base, that removes the swing: ceil(swing x 10,000 / base). */
  readonly requiredBondBps: bigint;
}

export interface EnoughCheck {
  readonly maxPayout: string;
  readonly bounty: string;
  readonly bondBps: bigint;
  readonly bond: string;
  readonly swingMinusBond: string;
  readonly verdict: Verdict;
  readonly oneLessBondBps: bigint;
  readonly oneLessSwingMinusBond: string;
  readonly oneLessVerdict: Verdict;
  /** The share passes and one basis point less does not. */
  readonly minimal: boolean;
}

export interface Oq14 {
  readonly rows: readonly Oq14Row[];
  readonly bHolds: boolean;
  readonly aExceedsSomewhere: boolean;
  readonly confirmsB: boolean;
  /** The largest share any (b) cell needs: the bond share that is enough everywhere on the grid. */
  readonly requiredBondBpsB: bigint | undefined;
  readonly enough: readonly (EnoughCheck & { readonly passes: boolean })[];
}

/** A bond share is the least that is enough when it passes and one basis point less does not. */
export function isMinimalShare(atShare: Verdict, oneLess: Verdict): boolean {
  return passesGate(atShare) && !passesGate(oneLess);
}

export function oq14(criteria: Criteria, options: Oq14Options = {}): Oq14 {
  const rows: Oq14Row[] = [];
  for (const cell of t30.cells(present({ maxPayouts: options.maxPayouts, bounties: options.bounties }))) {
    const run = t30.run(cell);
    const judged = judgeExact(run.cell, criteria);
    rows.push({
      basis: cell.bondBasis,
      maxPayout: cell.maxPayout,
      bounty: cell.bounty,
      cellId: run.cellId,
      base: figureOf(run.figures, "base"),
      bond: figureOf(run.figures, "bond"),
      swing: figureOf(run.figures, "swing"),
      swingMinusBond: figureOf(run.figures, "swingMinusBond"),
      tau: formatFraction(judged.tau, 6),
      exceedsTau: above(judged.excess, judged.tau),
      verdict: judged.verdict,
      requiredBondBps: BigInt(figureOf(run.figures, "requiredBondBps")),
    });
  }
  const bRows = rows.filter((r) => r.basis === "boundShares");
  const aRows = rows.filter((r) => r.basis === "maxPayout");
  const bHolds = bRows.length > 0 && bRows.every((r) => passesGate(r.verdict));
  const aExceedsSomewhere = aRows.some((r) => r.exceedsTau);

  // The share that is enough is checked in the model: the same cell with the bond at that share, and at one basis point less.
  const enough: (EnoughCheck & { readonly passes: boolean })[] = [];
  const play = (row: Oq14Row, bondBps: bigint) => {
    const run = t30.run(t30.cellOf({ maxPayout: row.maxPayout, bounty: row.bounty, bondBasis: "boundShares", proposerBondBps: bondBps }));
    return { bond: figureOf(run.figures, "bond"), swingMinusBond: figureOf(run.figures, "swingMinusBond"), verdict: judgeExact(run.cell, criteria).verdict };
  };
  for (const row of bRows) {
    if (row.requiredBondBps <= 0n) continue;
    const at = play(row, row.requiredBondBps);
    const less = play(row, row.requiredBondBps - 1n);
    enough.push({
      maxPayout: row.maxPayout,
      bounty: row.bounty,
      bondBps: row.requiredBondBps,
      bond: at.bond,
      swingMinusBond: at.swingMinusBond,
      verdict: at.verdict,
      oneLessBondBps: row.requiredBondBps - 1n,
      oneLessSwingMinusBond: less.swingMinusBond,
      oneLessVerdict: less.verdict,
      minimal: isMinimalShare(at.verdict, less.verdict),
      passes: passesGate(at.verdict),
    });
  }
  const requiredBondBpsB = bRows.length === 0 ? undefined : bRows.map((r) => r.requiredBondBps).reduce((x, y) => (x > y ? x : y));
  return { rows, bHolds, aExceedsSomewhere, confirmsB: bHolds && aExceedsSomewhere, requiredBondBpsB, enough };
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-15: stalling into INVALID (T-13b, T-29, T-45, T-46)
// ---------------------------------------------------------------------------------------------------------------

export interface Oq15Options {
  /** The challenger's bond, basis points of maxPayout. */
  readonly bondBps?: readonly bigint[];
  /** The rain bounty's baselines for the population of INVALID values. */
  readonly baselines?: readonly string[];
  /** T-46's cartel shares, percent. */
  readonly shares?: readonly string[];
  /** T-13b's trade sizes (a count of shares, or `maker-limit`). */
  readonly tradeShares?: readonly string[];
}

export type StallPath = "T-13b" | "T-45/addEscrow" | "T-45/dustCommit" | "T-46";

export interface InvalidValue {
  readonly party: "sponsor" | "forecasters";
  readonly outcome: "YES" | "NO";
  readonly baseline: string;
  /** Shares. */
  readonly value: string;
}

export interface StallRow {
  readonly path: StallPath;
  readonly ruleSet: RuleSet;
  readonly cartelShare?: string;
  readonly bondBps: bigint;
  /** What the stall costs, shares. */
  readonly cost: string;
  readonly possible: boolean;
  readonly stalls: number;
  readonly population: number;
  readonly rate: string;
}

export interface StallSummary {
  readonly path: StallPath;
  readonly ruleSet: RuleSet;
  readonly cartelShare?: string;
  readonly stallPossible: boolean;
  readonly reachedByBond: boolean;
  readonly lowersWithBond: boolean;
  readonly rateAtSmallestBond: string;
  readonly rateAtLargestBond: string;
  /** The cost at today's bond when it is on the grid, else at the smallest bond. */
  readonly price: string;
}

export interface T13bRow {
  readonly outcome: "YES" | "NO";
  /** The trade size asked for: a number of shares or `maker-limit`. */
  readonly requested: string;
  readonly tradeShares: string;
  readonly saving: string;
  readonly tradeGain: string;
  readonly profit: string;
  readonly disclosed: string;
  /** Profit minus the disclosed number. */
  readonly gap: string;
  readonly verdict: Verdict;
  readonly withinOneMakerDepth: boolean;
  readonly makersNeeded: string;
}

export interface Oq15 {
  readonly values: readonly InvalidValue[];
  readonly rows: readonly StallRow[];
  readonly summary: readonly StallSummary[];
  readonly t13b: readonly T13bRow[];
  /** The trade channel pushes a cell above the disclosed number (BORDERLINE or FAIL). */
  readonly disclosureGap: boolean;
  /** Larger bonds lower the rate of every path they reach (and of at least one). */
  readonly confirmsB: boolean;
  /** The paths whose rate at the largest bond is still above 0: open, with their price. */
  readonly openPaths: readonly { readonly path: StallPath; readonly cartelShare?: string; readonly ruleSets: readonly RuleSet[]; readonly price: string; readonly rateAtLargestBond: string }[];
}

const BOND_GRID: readonly bigint[] = [100n, 250n, 500n, 1000n, 2500n, 5000n, 10_000n];
const BASELINES: readonly string[] = ["0.1", "0.3", "0.5", "0.7"];
const CARTEL_SHARES: readonly string[] = ["10", "20", "30", "40", "50", "60"];

/** How many of the population's values make a stall pay: the path is possible and the value exceeds its cost (net above 0). */
export function stallsOf(possible: boolean, population: readonly bigint[], cost: bigint): number {
  return possible ? population.filter((value) => value > cost).length : 0;
}

export function oq15(criteria: Criteria, options: Oq15Options = {}): Oq15 {
  const bonds = [...(options.bondBps ?? BOND_GRID)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const shares = options.shares ?? CARTEL_SHARES;

  // The population: what INVALID is worth to each party at each outcome (T-29's reading of the rain bounty).
  const values: InvalidValue[] = [];
  for (const baseline of options.baselines ?? BASELINES)
    for (const outcome of ["YES", "NO"] as const) {
      const run = t29.run(t29.cellOf({ outcome, baselineProbability: baseline }));
      values.push({ party: "sponsor", outcome, baseline, value: figureOf(run.figures, "valueSponsor") });
      values.push({ party: "forecasters", outcome, baseline, value: figureOf(run.figures, "valueForecasters") });
    }
  const sponsorValues = values.filter((v) => v.party === "sponsor").map((v) => toUnits(v.value));
  const allValues = values.map((v) => toUnits(v.value));

  const rows: StallRow[] = [];
  const add = (path: StallPath, ruleSet: RuleSet, bondBps: bigint, cost: bigint, possible: boolean, population: readonly bigint[], cartelShare?: string): void => {
    const stalls = stallsOf(possible, population, cost);
    rows.push({ path, ruleSet, ...(cartelShare === undefined ? {} : { cartelShare }), bondBps, cost: exactText(cost), possible, stalls, population: population.length, rate: ratio4(stalls, population.length) });
  };
  for (const ruleSet of ["today", "oq29e"] as const)
    for (const bondBps of bonds) {
      // T-13b: nobody proposes, so no bond is posted; the sponsor's values only.
      add("T-13b", ruleSet, bondBps, 0n, true, sponsorValues);
      for (const route of ["addEscrow", "dustCommit"] as const) {
        const run = t45.run(t45.cellOf({ route, ruleSet, challengeBondBps: bondBps }));
        add(route === "addEscrow" ? "T-45/addEscrow" : "T-45/dustCommit", ruleSet, bondBps, toUnits(figureOf(run.figures, "stallCost")), figureOf(run.figures, "outcome") === "INVALID", allValues);
      }
      for (const cartelShare of shares) {
        const stall = t46.stallOf(t46.cellOf({ cartelShare, ruleSet, challengeBondBps: bondBps }));
        add("T-46", ruleSet, bondBps, stall.stallCost, stall.stallPossible && stall.outcome === "INVALID", allValues, cartelShare);
      }
    }

  // One summary per path, rule set and cartel share.
  const summary: StallSummary[] = [];
  const keys = new Map<string, StallRow[]>();
  for (const row of rows) {
    const key = `${row.path}|${row.ruleSet}|${row.cartelShare ?? ""}`;
    keys.set(key, [...(keys.get(key) ?? []), row]);
  }
  const todaysBond = TODAYS_RESOLUTION.challengeBondBps;
  for (const group of keys.values()) {
    const first = group[0]!;
    const smallest = group[0]!;
    const largest = group[group.length - 1]!;
    let nonIncreasing = true;
    for (let i = 1; i < group.length; i++) if (group[i]!.stalls > group[i - 1]!.stalls) nonIncreasing = false;
    const priced = group.find((r) => r.bondBps === todaysBond) ?? smallest;
    summary.push({
      path: first.path,
      ruleSet: first.ruleSet,
      ...(first.cartelShare === undefined ? {} : { cartelShare: first.cartelShare }),
      stallPossible: first.possible,
      reachedByBond: toUnits(largest.cost) > toUnits(smallest.cost),
      lowersWithBond: nonIncreasing && largest.stalls < smallest.stalls,
      rateAtSmallestBond: smallest.rate,
      rateAtLargestBond: largest.rate,
      price: priced.cost,
    });
  }
  const reached = summary.filter((s) => s.stallPossible && s.reachedByBond);
  const confirmsB = reached.length > 0 && reached.every((s) => s.lowersWithBond || s.rateAtSmallestBond === s.rateAtLargestBond) && reached.some((s) => s.lowersWithBond);
  const openPaths: { path: StallPath; cartelShare?: string; ruleSets: RuleSet[]; price: string; rateAtLargestBond: string }[] = [];
  for (const s of summary) {
    if (!s.stallPossible || s.rateAtLargestBond === ratio4(0, 1)) continue;
    const found = openPaths.find((p) => p.path === s.path && p.cartelShare === s.cartelShare);
    if (found !== undefined) found.ruleSets.push(s.ruleSet);
    else openPaths.push({ path: s.path, ...(s.cartelShare === undefined ? {} : { cartelShare: s.cartelShare }), ruleSets: [s.ruleSet], price: s.price, rateAtLargestBond: s.rateAtLargestBond });
  }

  // T-13b's trade channel against the disclosed number: the rain cell, at both outcomes.
  const t13bRows: T13bRow[] = [];
  for (const outcome of ["YES", "NO"] as const)
    for (const requested of options.tradeShares ?? t13b.TRADE_SHARES) {
      const run = t13b.run(t13b.rainCell({ outcome, trade: { afterWindow: 1, shares: requested } }));
      const disclosed = figureOf(run.figures, "disclosedNumber");
      const profit = figureOf(run.figures, "profit");
      t13bRows.push({
        outcome,
        requested,
        tradeShares: figureOf(run.figures, "tradeShares"),
        saving: figureOf(run.figures, "saving"),
        tradeGain: figureOf(run.figures, "tradeGain"),
        profit,
        disclosed,
        gap: exactText(toUnits(profit) - toUnits(disclosed)),
        verdict: judgeExact(run.cell, criteria).verdict,
        withinOneMakerDepth: figureOf(run.figures, "withinOneMakerDepth") === "true",
        makersNeeded: figureOf(run.figures, "makersNeeded"),
      });
    }
  return { values, rows, summary, t13b: t13bRows, disclosureGap: t13bRows.some((r) => r.verdict === "BORDERLINE" || r.verdict === "FAIL"), confirmsB, openPaths };
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-16: tying up bound capacity (T-20)
// ---------------------------------------------------------------------------------------------------------------

export interface Oq16Options {
  readonly identities?: readonly number[];
}

export interface Oq16Row {
  readonly identities: number;
  readonly cap: string;
  readonly perIdentityUncapped: string;
  readonly uncapped: string;
  readonly peakCounted: string;
  readonly peakSink: string;
  readonly violations: string;
  readonly attackerNet: string;
  readonly registration: string;
  readonly cost: string;
  readonly costPerUnitBlocked: string;
  readonly verdict: Verdict;
}

export interface Oq16 {
  readonly rows: readonly Oq16Row[];
  readonly confirmsB: boolean;
  readonly comparison: string;
}

/** (b) is confirmed when the counted bound never exceeds cap_t in any cell (the engine's own bound and the sink's) and the attacker nets less than 0. */
export function capConfirmed(rows: readonly Pick<Oq16Row, "cap" | "peakCounted" | "peakSink" | "violations" | "attackerNet" | "verdict">[]): boolean {
  return rows.length > 0 && rows.every((r) => r.violations === "0" && toUnits(r.peakCounted) <= toUnits(r.cap) && toUnits(r.peakSink) <= toUnits(r.cap) && toUnits(r.attackerNet) < 0n && passesGate(r.verdict));
}

export function oq16(criteria: Criteria, options: Oq16Options = {}): Oq16 {
  const rows: Oq16Row[] = [];
  for (const cell of t20.cells(present({ identities: options.identities }))) {
    const run = t20.run(cell);
    rows.push({
      identities: cell.identities,
      cap: figureOf(run.figures, "cap"),
      perIdentityUncapped: figureOf(run.figures, "perIdentityUncapped"),
      uncapped: figureOf(run.figures, "uncapped"),
      peakCounted: figureOf(run.figures, "peakCounted"),
      peakSink: figureOf(run.figures, "peakSink"),
      violations: figureOf(run.figures, "violations"),
      attackerNet: figureOf(run.figures, "attackerNet"),
      registration: figureOf(run.figures, "registration"),
      cost: figureOf(run.figures, "cost"),
      costPerUnitBlocked: figureOf(run.figures, "costPerUnitBlocked"),
      verdict: judgeExact(run.cell, criteria).verdict,
    });
  }
  const first = rows[0];
  return { rows, confirmsB: capConfirmed(rows), comparison: first === undefined ? "no cell" : `cap_t ${first.cap} against ${first.perIdentityUncapped} per identity under rule 11 as written` };
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-19: the reveal phase (T-26, T-49), from part B's picks
// ---------------------------------------------------------------------------------------------------------------

export interface Oq19Options {
  readonly outages?: readonly number[];
  readonly reveals?: readonly number[];
}

export interface RevealCurveRow {
  readonly fee: string;
  readonly outageHours: number;
  readonly revealHours: number;
  /** The share of retry offsets that miss at the worst start slot. */
  readonly missRate: string;
  readonly reference: string;
  readonly forfeitPerMiss: string;
  readonly expectedForfeit: string;
  readonly forfeitShareOfReward: string;
  readonly curveVerdict: Verdict;
}

export interface Oq19 {
  readonly fees: readonly string[];
  readonly retryMinutes: number;
  readonly revealHours: number | undefined;
  readonly forecastRevealSeconds: number | undefined;
  readonly agent: { readonly resends: number; readonly marginBlocks: number } | undefined;
  readonly t26Gates: readonly t26.Gate[];
  readonly t49Gates: readonly t49.Gate[];
  /** Every gate cell, judged again here by `judgeBound`. */
  readonly gateVerdicts: readonly { readonly strategyId: string; readonly cellId: string; readonly metric: string; readonly verdict: Verdict; readonly reason: string }[];
  readonly table: readonly RevealCurveRow[];
  readonly otherRetries: SweepReport["reveal"]["otherRetries"];
  readonly cost: SweepReport["reveal"]["cost"];
}

export function oq19(criteria: Criteria, sweeps: SweepReport, options: Oq19Options = {}): Oq19 {
  const reveal = sweeps.reveal;
  const table: RevealCurveRow[] = [];
  for (const fee of reveal.fees)
    for (const cell of t26.cells({ ...present({ outages: options.outages, reveals: options.reveals }), retries: [reveal.retryMinutes], entryFeeRates: [fee] })) {
      const run = t26.run(cell);
      table.push({
        fee,
        outageHours: cell.outageHours,
        revealHours: cell.revealHours,
        missRate: figureOf(run.figures, "missRate"),
        reference: figureOf(run.figures, "reference"),
        forfeitPerMiss: figureOf(run.figures, "forfeitPerMiss"),
        expectedForfeit: figureOf(run.figures, "expectedForfeit"),
        forfeitShareOfReward: figureOf(run.figures, "forfeitShareOfReward"),
        curveVerdict: judgeCurve(run, criteria).verdict,
      });
    }
  // The gate cells, from the gate objects part B built, judged here.
  const gateVerdicts: Oq19["gateVerdicts"][number][] = [];
  const judged = (run: { readonly role: string; readonly bound: Parameters<typeof judgeBound>[0] | undefined }): void => {
    if (run.role !== "gate" || run.bound === undefined) throw new Error("a gate cell must be a gate run");
    const verdict = judgeBound(run.bound, criteria);
    gateVerdicts.push({ strategyId: verdict.strategyId, cellId: verdict.cellId, metric: verdict.metric, verdict: verdict.verdict, reason: verdict.reason });
  };
  for (const gate of reveal.t26Gates) judged(t26.run(t26.gateCell(gate, { retryMinutes: reveal.retryMinutes }), gate));
  for (const gate of reveal.t49Gates) for (const dropProbability of t49.grid.dropProbability) judged(t49.run(t49.gateCell(gate, { dropProbability }), gate));
  return {
    fees: reveal.fees,
    retryMinutes: reveal.retryMinutes,
    revealHours: reveal.revealHours,
    forecastRevealSeconds: reveal.revealHours === undefined ? undefined : reveal.revealHours * 3600,
    agent: reveal.agent,
    t26Gates: reveal.t26Gates,
    t49Gates: reveal.t49Gates,
    gateVerdicts,
    table,
    otherRetries: reveal.otherRetries,
    cost: reveal.cost,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-20: the option to reveal selectively (T-21 with T-2)
// ---------------------------------------------------------------------------------------------------------------

export interface Oq20Options {
  readonly firstAllowances?: readonly string[];
  readonly dragPoints?: readonly string[];
  readonly identities?: readonly number[];
  readonly news?: readonly string[];
}

export interface Oq20Row {
  readonly cellId: string;
  readonly firstAllowance: string;
  readonly dragPoints: string;
  readonly identities: number;
  readonly newsPoints: string;
  /** T-2's published safe depth of the same drag, shares. */
  readonly published: string;
  /** The depth at which profit crosses zero with the option, shares ("never" when the option does not pay at any depth). */
  readonly depthAtZeroProfit: string;
  /** published / the crossing depth (the amended direction); "0" when the option never pays, "unbounded" when it pays at every depth. */
  readonly f: string;
  /** The crossing depth / the published safe depth: the registered sentence read literally. */
  readonly depthRatioLiteral: string;
  readonly amendedVerdict: Verdict | "n/a";
  readonly registeredVerdict: Verdict | "n/a";
}

export interface FSummary {
  readonly confirmsA: boolean;
  readonly maxF: string | undefined;
  /** The smallest crossing depth among the cells that go to the user: the depth the option inflates the safe depth to. */
  readonly inflatedDepth: string | undefined;
}

/** f over rows: (a) is confirmed when every cell passes; the inflated depth is stated when one does not. */
export function summarizeF(rows: readonly { readonly f: string; readonly depthAtZeroProfit: string; readonly amendedVerdict: string }[]): FSummary {
  const numeric = rows.filter((r) => r.f !== "undefined");
  let maxF: string | undefined;
  for (const row of numeric) {
    if (maxF === "unbounded") break;
    if (row.f === "unbounded" || maxF === undefined || toUnits(row.f) > toUnits(maxF)) maxF = row.f;
  }
  const going = rows.filter((r) => r.amendedVerdict !== "n/a" && !passesGate(r.amendedVerdict as Verdict) && r.depthAtZeroProfit !== "never");
  const inflated = going.length === 0 ? undefined : going.map((r) => r.depthAtZeroProfit).reduce((x, y) => (toUnits(y) < toUnits(x) ? y : x));
  return { confirmsA: rows.every((r) => r.amendedVerdict === "n/a" || passesGate(r.amendedVerdict as Verdict)), maxF, inflatedDepth: inflated };
}

export interface Oq20 extends FSummary {
  readonly rows: readonly Oq20Row[];
  readonly registeredConfirmsA: boolean;
  /** T-2's safe depth at the first cell's parameters (the published figure). */
  readonly t2SafeDepth: string;
}

/** The literal ratio of a cell that never crosses is above any limit. */
const NEVER_CROSSES = fraction(10n ** 18n);

export function oq20(criteria: Criteria, registered: Criteria, options: Oq20Options = {}): Oq20 {
  const rows: Oq20Row[] = [];
  let first: t21.Cell | undefined;
  for (const cell of t21.cells(present({ dragPoints: options.dragPoints }))) {
    if (cell.plan !== "late-direction") continue;
    if (options.firstAllowances !== undefined && !options.firstAllowances.includes(cell.firstAllowance)) continue;
    if (options.identities !== undefined && !options.identities.includes(cell.identities)) continue;
    if (options.news !== undefined && !options.news.includes(cell.newsPoints)) continue;
    first ??= cell;
    const run = t21.run(cell);
    const literal = figureOf(run.figures, "depthRatioLiteral");
    const bound = run.bound;
    rows.push({
      cellId: run.cellId,
      firstAllowance: cell.firstAllowance,
      dragPoints: cell.dragPoints,
      identities: cell.identities,
      newsPoints: cell.newsPoints,
      published: figureOf(run.figures, "publishedSafeDepth"),
      depthAtZeroProfit: figureOf(run.figures, "depthAtZeroProfit"),
      f: figureOf(run.figures, "f"),
      depthRatioLiteral: literal,
      amendedVerdict: bound === undefined ? "n/a" : judgeBound(bound, criteria).verdict,
      registeredVerdict: bound === undefined ? "n/a" : judgeBound({ ...bound, value: literal === "never" ? NEVER_CROSSES : literal }, registered).verdict,
    });
  }
  const t2Cell: t2.Cell | undefined =
    first === undefined
      ? undefined
      : { firstAllowance: first.firstAllowance, windows: first.windows, dragWindow: first.dragWindow, dragPoints: first.dragPoints, entryFeeRate: first.entryFeeRate, baselineProbability: first.baselineProbability, trueProbability: first.baselineProbability, makerSpreadPoints: first.makerSpreadPoints, tradingFeeRate: first.tradingFeeRate, depth: { kind: "safe" } };
  const summary = summarizeF(rows);
  return { ...summary, rows, registeredConfirmsA: rows.every((r) => r.registeredVerdict === "n/a" || passesGate(r.registeredVerdict)), t2SafeDepth: t2Cell === undefined ? "none" : figureOf(t2.run(t2Cell).figures, "safeDepth") };
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-24: windows after the outcome is public (T-42)
// ---------------------------------------------------------------------------------------------------------------

export interface Oq24Row {
  readonly shape: t42.Shape;
  readonly newsBeforeWindow: number;
  readonly measured: string;
  readonly bound: string;
  readonly escrow: string;
  readonly fractionOfX: string;
  readonly verdict: Verdict;
}

/** A cell of T-42 whose leak is not a measurement of the informed identity's play. */
export interface Oq24NotMeasured {
  readonly shape: t42.Shape;
  readonly newsBeforeWindow: number;
  readonly reason: string;
}

/**
 * The rain example's windows 1 and 2 are the example's fixed schedule (`t-42.ts` plays two forecasters at window 1 and one at window 2
 * whatever the news), so the informed identity never plays there. "rain" is not one of the plan's four shapes: those cells are
 * reported as not measured, not as a leak.
 */
const RAIN_FIXED_WINDOWS = 2;
const FIXED_SCHEDULE = "fixed schedule of the rain example";

export interface Oq24 {
  /** The measured cells. */
  readonly rows: readonly Oq24Row[];
  /** The cells that are not measured, with the reason. */
  readonly notMeasured: readonly Oq24NotMeasured[];
  readonly flagFractionOfX: string;
  readonly flagNewsBeforeWindow: number;
  readonly flags: readonly { readonly shape: t42.Shape; readonly newsBeforeWindow: number; readonly fractionOfX: string }[];
  /** OQ-3's step is flagged: a shape leaks more than the registered share of X when the news breaks early. */
  readonly flagged: boolean;
  /** (a) is confirmed: every cell matches the disclosed leakage. */
  readonly confirmsA: boolean;
}

export function oq24(criteria: Criteria): Oq24 {
  const constants = strategyOf(criteria, t42.id).constants;
  const flagFraction = constants?.["flagLeakageFractionOfX"];
  const flagWindow = constants?.["flagNewsBeforeWindow"];
  if (typeof flagFraction !== "string" || typeof flagWindow !== "number") throw new Error("criteria.json holds no T-42 flag constants");
  const rows: Oq24Row[] = [];
  const notMeasured: Oq24NotMeasured[] = [];
  for (const cell of t42.cells()) {
    if (cell.shape === "rain" && cell.newsBeforeWindow <= RAIN_FIXED_WINDOWS) {
      notMeasured.push({ shape: cell.shape, newsBeforeWindow: cell.newsBeforeWindow, reason: FIXED_SCHEDULE });
      continue;
    }
    const run = t42.run(cell);
    rows.push({
      shape: cell.shape,
      newsBeforeWindow: cell.newsBeforeWindow,
      measured: figureOf(run.figures, "leakageMeasured"),
      bound: figureOf(run.figures, "leakageBound"),
      escrow: figureOf(run.figures, "escrow"),
      fractionOfX: figureOf(run.figures, "leakageFractionOfX"),
      verdict: judgeExact(run.cell, criteria).verdict,
    });
  }
  const flags = rows.filter((r) => r.newsBeforeWindow <= flagWindow && toUnits(r.fractionOfX) > toUnits(flagFraction)).map((r) => ({ shape: r.shape, newsBeforeWindow: r.newsBeforeWindow, fractionOfX: r.fractionOfX }));
  return { rows, notMeasured, flagFractionOfX: flagFraction, flagNewsBeforeWindow: flagWindow, flags, flagged: flags.length > 0, confirmsA: rows.every((r) => passesGate(r.verdict)) };
}

// ---------------------------------------------------------------------------------------------------------------
// OQ-29: resolution incentives (T-29, T-45, T-46)
// ---------------------------------------------------------------------------------------------------------------

export interface FlipOptions {
  readonly shape: StakeShape;
  readonly jurors: number;
  /** Juror tokens. */
  readonly totalStake: string;
}

export interface FlipCost {
  readonly shape: StakeShape;
  readonly jurors: number;
  readonly total: bigint;
  /** The fewest jurors, largest stake first, that hold more than half of the stake. */
  readonly jurorsToHalf: number;
  /** Their stake (juror-token base units, the price 1.0): the cost of the votes. */
  readonly weight: bigint;
  readonly smallestInSet: bigint;
  /** The bound's own attack cost (the stake that carries a level-0 round: a tenth of the stake at the 20% quorum), as `attackCostOf` reads it. */
  readonly attackCostBound: bigint;
  /** The market's outcome after the flip is played (the true one is YES). */
  readonly outcome: string;
  readonly rounds: number;
  /** What the flipping jurors lose to the slash once the dispute is settled (juror-token base units): the winning side is not slashed. */
  readonly flipperLoss: bigint;
  /** What the jurors who voted with the truth lose (an incoherent reveal): the flip's price to others, not to the flippers. */
  readonly minorityLoss: bigint;
}

const MARKET = 1n;

/** Plays a flip: the cheapest strict majority votes NO against the true YES, the rest vote YES, and the market ends at the other outcome. */
export function flipCostOf(options: FlipOptions): FlipCost {
  const stakes = stakesOf(options.shape, options.jurors, toUnits(options.totalStake));
  const total = stakes.reduce((sum, stake) => sum + stake, 0n);
  const order = [...stakes.keys()].sort((a, b) => (stakes[a]! < stakes[b]! ? 1 : stakes[a]! > stakes[b]! ? -1 : a - b));
  const set: number[] = [];
  let weight = 0n;
  for (const juror of order) {
    if (weight * 2n > total) break;
    weight += stakes[juror]!;
    set.push(juror);
  }
  const inSet = new Set(set);
  const world = new SecurityWorld({ stakes, tokenPrice: WAD, resolution: { maxRounds: 4n } });
  const times = MARKET_TIMES;
  world.at(times.openAt);
  world.createMarket({ marketId: MARKET, maxPayout: toUnits("1000"), closeAt: times.closeAt, proposalDeadline: times.proposalDeadline, hardDeadline: times.hardDeadline });
  const dispute = openDispute(world, MARKET, "YES");
  const played = playRounds(world, MARKET, dispute.disputeId, dispute.challengeAt, (slot) => {
    for (const j of stakes.keys()) world.resolution.commitVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), choice: inSet.has(j) ? "NO" : "YES", now: slot.commitAt });
    for (const j of stakes.keys()) world.resolution.revealVote({ disputeId: dispute.disputeId, juror: jurorAccount(j), now: slot.revealAt });
  });
  const ended = concludeDispute(world, MARKET, dispute.disputeId, played);
  // The bound's attack cost is read before the slash shrinks the stake it is computed from.
  const attackCostBound = world.attackCost();
  // Settle every vote of every round: the slash each side takes is the model's own figure.
  let flipperLoss = 0n;
  let minorityLoss = 0n;
  for (let round = 0; round < played.rounds; round++)
    for (const j of stakes.keys()) {
      const { slashed } = world.resolution.settleVote({ disputeId: dispute.disputeId, round: BigInt(round), juror: jurorAccount(j) });
      if (inSet.has(j)) flipperLoss += slashed;
      else minorityLoss += slashed;
    }
  return {
    shape: options.shape,
    jurors: options.jurors,
    total,
    jurorsToHalf: set.length,
    weight,
    smallestInSet: set.reduce((least, j) => (stakes[j]! < least ? stakes[j]! : least), stakes[set[0]!]!),
    attackCostBound,
    outcome: ended.outcome,
    rounds: played.rounds,
    flipperLoss,
    minorityLoss,
  };
}

export interface Oq29Options {
  readonly shapes?: readonly StakeShape[];
  readonly jurors?: number;
  readonly totalStake?: string;
  readonly cartelShares?: readonly string[];
}

/**
 * What "the cost to flip an outcome" means is the user's choice, so T-29 is judged on both bases:
 *   `loss`: what each side loses (a flip loses nothing, the winning majority is not slashed; forcing INVALID loses its bond and slash);
 *   `held`: the capital each side must hold (a flip holds a majority of the stake; a stall holds the conflicted or withholding stake).
 */
export type Basis = "loss" | "held";

export interface T29Row {
  readonly ruleSet: RuleSet;
  readonly basis: Basis;
  readonly shape: StakeShape;
  /** The cheapest forcing path of this basis for the shape: T-45 by route, T-46 (equal stakes only) at its cheapest cartel share. */
  readonly path: string;
  /** The forcing path's figure on the basis. */
  readonly force: string;
  /** The flip's figure on the same basis. */
  readonly flip: string;
  /** The flip's figure minus the forcing figure: positive when forcing is cheaper. */
  readonly saving: string;
  readonly verdict: Verdict;
  readonly reason: string;
  /** The verdict `judgeExact` issued for this row, so that a run can make a gate row of it (`rowOf`). */
  readonly judged: CellVerdict;
}

export interface BasisVerdict {
  /** The worst verdict of the basis's rows under (e). */
  readonly verdict: Verdict;
  readonly holds: boolean;
  readonly failing: readonly string[];
}

export interface T45Row {
  readonly shape: StakeShape;
  readonly route: t45.Route;
  readonly conflictedJurors: number;
  readonly conflictedStake: string;
  /** Loss basis: the price of the stall under (e) and today (the same: (e) leaves T-45 unchanged). */
  readonly stallCost: string;
  /** Loss basis: what a flip loses. */
  readonly flipLoss: string;
  /** Held basis: the stake a flip holds. */
  readonly flipHeld: string;
  readonly jurorsToFlip: number;
  /** Held basis: the conflicted stake over the stake a flip holds. */
  readonly ratioHeld: string;
  /** One conflicted juror fewer lets the first round settle: the set is the minimum. */
  readonly tight: boolean;
  readonly verdictLoss: Verdict;
  readonly verdictHeld: Verdict;
}

export interface T46Row {
  readonly cartelShare: string;
  readonly ruleSet: RuleSet;
  readonly stallPossible: boolean;
  readonly withheldJurors: number;
  /** The stake the withholding cartel loses to the slash (shares). */
  readonly slash: string;
  /** (2c - 100)% of the total stake, from the model's weights, for a cartel that can stall; "n/a" below half. */
  readonly closedForm: string;
  /** The registered premise: nonRevealSlashFraction of the cartel's whole weight. */
  readonly registeredSlash: string;
  readonly slashHolds: boolean;
  readonly stallCost: string;
  readonly net: string;
  readonly verdict: Verdict;
}

export interface SourceControl {
  readonly path: "T-13b";
  readonly cost: string;
  readonly note: string;
}

/**
 * The T-28 bribe ceiling: the most a briber could rationally pay, paid as a transfer by the briber (a loss for the briber, not capital
 * held and not a slash). It is the open payouts the bound allows a flip to win (attackCost x 10,000 / securityMultipleBps, a twentieth of
 * the stake at the 20% level-0 quorum). It is compared on the loss basis only, against the cheapest juror path's forcing loss (equal stakes): a bribe above that
 * loss makes forcing INVALID the cheaper route. A held-stake comparison is not made: a payment is not comparable with a held stake.
 */
export interface BribeBasis {
  readonly ceiling: string;
  /** The cheapest juror path's forcing loss: the threshold, a bribe at or below it passes. */
  readonly forcingLoss: string;
  /** The verdict for a bribe at the ceiling. */
  readonly lossVerdict: Verdict;
  /** The verdict for a bribe equal to the forcing loss. */
  readonly atForcingLossVerdict: Verdict;
}

export interface Oq29 {
  readonly flip: FlipCost;
  readonly registeredRule: string;
  readonly t29: readonly T29Row[];
  /** The registered rule under (e), per basis: both are shown and the user chooses. */
  readonly bases: Readonly<Record<Basis, BasisVerdict>>;
  /** T-13b: a source controller sets the outcome at no cost; it is not a juror flip and is not part of the comparison. */
  readonly sourceControl: SourceControl;
  readonly bribe: BribeBasis | undefined;
  readonly t45: readonly T45Row[];
  readonly residual: { readonly path: "T-45"; readonly price: string; readonly heldStake: string; readonly shape: StakeShape; readonly route: t45.Route; readonly conflictedJurors: number };
  readonly t46: readonly T46Row[];
  /** T-46 under (e) at the edge of the registered claim: the cells that fail. */
  readonly t46Fails: readonly T46Row[];
  /** True or false when both bases agree; undefined when they disagree (it depends on what "cost to flip" means, and the user chooses). */
  readonly confirmsE: boolean | undefined;
}

/** T-46's cartel shares for the table of the true slash: the sweep of plan section 3 and the shares around half, where a tie decides. */
const T46_SHARES: readonly string[] = ["10", "20", "30", "40", "45", "50", "51", "52", "53", "54", "55", "60"];

const SEVERITY: readonly Verdict[] = ["FAIL", "BORDERLINE", "MARGINAL-EXACT", "PASS", "MATCHES-DISCLOSURE", "MEASURED-AND-REPORTED"];
const worstOf = (verdicts: readonly Verdict[]): Verdict => verdicts.reduce((worst, v) => (SEVERITY.indexOf(v) < SEVERITY.indexOf(worst) ? v : worst));

export function oq29(criteria: Criteria, options: Oq29Options = {}): Oq29 {
  const jurors = options.jurors ?? 100;
  const totalStake = options.totalStake ?? "100000000";
  const cell = t29.cellOf({ jurors, totalStake, ...present({ cartelShares: options.cartelShares }) });
  const t46Shares = options.cartelShares ?? T46_SHARES;
  const shapes = options.shapes ?? (["equal", "zipf", "oneHolder30"] as const);
  const flip = flipCostOf({ shape: "equal", jurors, totalStake });
  if (flip.outcome !== "NO") throw new Error(`a majority of the stake did not flip the outcome: ${flip.outcome}`);
  const flips = new Map<StakeShape, FlipCost>(shapes.map((shape) => [shape, shape === "equal" ? flip : flipCostOf({ shape, jurors, totalStake })]));

  // The registered rule as an excess: the flip's figure less the forcing figure, against tau of the forcing figure. Both figures are on
  // one basis (the loss basis or the held-stake basis) and the caller says which.
  const judgeForce = (cellId: string, ruleSet: RuleSet, force: bigint, flipFigure: bigint) => {
    const net: OutcomeNet = { bounty: flipFigure - force, trade: 0n, fees: 0n, forfeits: force, tradingFees: 0n, registration: 0n };
    return judgeExact(exactCellAt({ strategyId: t29.id, cellId, net, benchmark: Rational.ZERO, firstAllowance: toUnits(cell.firstAllowance), facts: { ruleSet }, chargeRegistration: false }), criteria);
  };

  // T-46: the true slash under (e), beside the registered premise, at the edge of the registered claim.
  const t46Rows: T46Row[] = [];
  const stalls = new Map<string, ReturnType<typeof t46.stallOf>>();
  const slashFraction = t46.slashFractionOf(criteria);
  for (const cartelShare of t46Shares)
    for (const ruleSet of ["today", "oq29e"] as const) {
      const base = t46.cellOf({ jurors, totalStake, cartelShare, ruleSet, maxPayout: cell.maxPayout, firstAllowance: cell.firstAllowance });
      const stall = t46.stallOf(base);
      stalls.set(`${ruleSet}/${cartelShare}`, stall);
      const registered = Rational.of(stall.cartelWeight).mul(slashFraction);
      const run = t46.run({ ...base, invalidValue: exactText(registered) }, criteria);
      const verdict = run.cell === undefined ? judgeExactCurve(run, criteria).verdict : judgeExact(run.cell, criteria).verdict;
      t46Rows.push({
        cartelShare,
        ruleSet,
        stallPossible: stall.stallPossible,
        withheldJurors: stall.withheldJurors,
        slash: exactText(stall.slashAssets),
        closedForm: stall.stallPossible ? exactText(stall.cartelWeight - stall.honestWeight) : "n/a",
        registeredSlash: figureOf(run.figures, "tenPercentOfCartelWeight"),
        slashHolds: stall.stallPossible ? stall.slashAssets >= toUnits(figureOf(run.figures, "tenPercentOfCartelWeight")) : true,
        stallCost: exactText(stall.stallCost),
        net: figureOf(run.figures, "net"),
        verdict,
      });
    }

  // T-45's paths, by stake shape, route and rule set: the loss (the price of the stall) and the held stake (the conflicted stake).
  const t45Of = (shape: StakeShape, route: t45.Route, ruleSet: RuleSet) => {
    const run = t45.run(t45.cellOf({ shape, route, ruleSet, jurors, totalStake }));
    return { run, stallCost: toUnits(figureOf(run.figures, "stallCost")), conflictedStake: toUnits(figureOf(run.figures, "conflictedStake")) };
  };

  // T-29 on both bases, per rule set and stake shape: the cheapest forcing path of the basis against the flip on the same basis.
  const t29Rows: T29Row[] = [];
  for (const ruleSet of ["today", "oq29e"] as const)
    for (const basis of ["loss", "held"] as const)
      for (const shape of shapes) {
        const shapeFlip = flips.get(shape)!;
        const flipFigure = basis === "loss" ? shapeFlip.flipperLoss : shapeFlip.weight;
        const paths: { readonly name: string; readonly force: bigint }[] = (["addEscrow", "dustCommit"] as const).map((route) => {
          const path = t45Of(shape, route, ruleSet);
          return { name: `T-45/${route}`, force: basis === "loss" ? path.stallCost : path.conflictedStake };
        });
        if (shape === "equal") {
          // T-46 is modelled on equal stakes only; its cheapest cartel share that can stall.
          const possible = t46Shares.map((share) => ({ share, stall: stalls.get(`${ruleSet}/${share}`)! })).filter((row) => row.stall.stallPossible);
          if (possible.length > 0) {
            const priced = possible.map((row) => ({ name: `T-46 (${row.share}%)`, force: basis === "loss" ? row.stall.stallCost : row.stall.cartelWeight }));
            paths.push(priced.reduce((best, path) => (path.force < best.force ? path : best)));
          }
        }
        // One row per route of T-45 and one for T-46's cheapest cartel share.
        for (const path of paths) {
          const judged = judgeForce(`${t29.cellId({ ...cell, ruleSet })}/basis=${basis}/shape=${shape}/path=${path.name}`, ruleSet, path.force, flipFigure);
          t29Rows.push({ ruleSet, basis, shape, path: path.name, force: exactText(path.force), flip: exactText(flipFigure), saving: exactText(flipFigure - path.force), verdict: judged.verdict, reason: judged.reason, judged });
        }
      }
  const basisOf = (basis: Basis): BasisVerdict => {
    const rows = t29Rows.filter((r) => r.ruleSet === "oq29e" && r.basis === basis);
    return { verdict: worstOf(rows.map((r) => r.verdict)), holds: rows.every((r) => passesGate(r.verdict)), failing: rows.filter((r) => !passesGate(r.verdict)).map((r) => `${r.shape}: ${r.path}`) };
  };
  const bases = { loss: basisOf("loss"), held: basisOf("held") };

  // T-13b: the source controller's own path, at no cost, reported apart (it is not a juror flip).
  const sourceRun = t29.run({ ...cell, ruleSet: "oq29e" });
  const sourceControl: SourceControl = {
    path: "T-13b",
    cost: figureOf(sourceRun.figures, "costT13b"),
    note: "a sponsor that controls the source sets the outcome by withholding the result, at no cost; it is not a juror flip and is not compared with the cost of one (an OQ-15 disclosure gap)",
  };

  // The T-28 bribe ceiling: the most a flip can win is the bound's room, attackCost x 10,000 / securityMultipleBps (a twentieth of the stake),
  // so it is the most a briber could rationally pay, as a transfer (a loss for the briber). Only the loss basis applies.
  const ceiling = (flip.attackCostBound * 10_000n) / BOUND_PARAMS.securityMultipleBps;
  const equalRows = t29Rows.filter((r) => r.ruleSet === "oq29e" && r.shape === "equal");
  const cheapestForce = (basis: Basis): bigint | undefined => equalRows.filter((r) => r.basis === basis).reduce<bigint | undefined>((least, r) => (least === undefined || toUnits(r.force) < least ? toUnits(r.force) : least), undefined);
  const bribeLoss = cheapestForce("loss");
  const bribe: BribeBasis | undefined =
    bribeLoss === undefined
      ? undefined
      : {
          ceiling: exactText(ceiling),
          forcingLoss: exactText(bribeLoss),
          lossVerdict: judgeForce(`${t29.cellId({ ...cell, ruleSet: "oq29e" })}/bribe/loss`, "oq29e", bribeLoss, ceiling).verdict,
          atForcingLossVerdict: judgeForce(`${t29.cellId({ ...cell, ruleSet: "oq29e" })}/bribe/threshold`, "oq29e", bribeLoss, bribeLoss).verdict,
        };

  // T-45's residual path under (e), by stake shape, on both bases.
  const t45Rows: T45Row[] = [];
  for (const shape of shapes) {
    const shapeFlip = flips.get(shape)!;
    for (const route of ["addEscrow", "dustCommit"] as const) {
      const { run, stallCost, conflictedStake } = t45Of(shape, route, "oq29e");
      t45Rows.push({
        shape,
        route,
        conflictedJurors: Number(figureOf(run.figures, "conflictedJurors")),
        conflictedStake: exactText(conflictedStake),
        stallCost: exactText(stallCost),
        flipLoss: exactText(shapeFlip.flipperLoss),
        flipHeld: exactText(shapeFlip.weight),
        jurorsToFlip: shapeFlip.jurorsToHalf,
        ratioHeld: ratioText(Rational.of(conflictedStake, shapeFlip.weight), 4),
        tight: figureOf(run.figures, "oneFewerQuorumMet") === "true",
        verdictLoss: judgeForce(`${run.cellId}/loss`, "oq29e", stallCost, shapeFlip.flipperLoss).verdict,
        verdictHeld: judgeForce(`${run.cellId}/held`, "oq29e", conflictedStake, shapeFlip.weight).verdict,
      });
    }
  }
  const cheapestT45 = t45Rows.reduce((best, row) => (toUnits(row.stallCost) < toUnits(best.stallCost) ? row : best));
  const agree = bases.loss.holds === bases.held.holds;
  return {
    flip,
    registeredRule: "forcing INVALID under (e) costs at least as much as flipping an outcome",
    t29: t29Rows,
    bases,
    sourceControl,
    bribe,
    t45: t45Rows,
    residual: { path: "T-45", price: cheapestT45.stallCost, heldStake: cheapestT45.conflictedStake, shape: cheapestT45.shape, route: cheapestT45.route, conflictedJurors: cheapestT45.conflictedJurors },
    t46: t46Rows,
    t46Fails: t46Rows.filter((r) => r.ruleSet === "oq29e" && r.verdict === "FAIL"),
    confirmsE: agree ? bases.loss.holds : undefined,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// All of section 7
// ---------------------------------------------------------------------------------------------------------------

export interface MeasurementOptions {
  /** Part B's report (its picks are the OQ-19 inputs); run here when absent. */
  readonly sweeps?: SweepReport;
  readonly sweepOptions?: SweepOptions;
  readonly oq14?: Oq14Options;
  readonly oq15?: Oq15Options;
  readonly oq16?: Oq16Options;
  readonly oq19?: Oq19Options;
  readonly oq20?: Oq20Options;
  readonly oq29?: Oq29Options;
}

/** A small selection of the counts, for the tests and a first look. */
export const QUICK_MEASUREMENTS = {
  oq14: { maxPayouts: ["100"], bounties: ["10000"] },
  oq15: { bondBps: [100n, 500n, 10_000n], baselines: ["0.3"], shares: ["40", "50", "60"], tradeShares: ["0", "14", "136", "maker-limit"] },
  oq16: { identities: [1, 10] },
  oq19: { outages: [6, 12], reveals: [6, 12] },
  oq20: { firstAllowances: ["1000"], dragPoints: ["10"], identities: [2], news: ["5"] },
  oq29: { cartelShares: ["40", "50", "51", "52", "53", "60"] },
} as const satisfies MeasurementOptions;

export interface MeasurementRow<T> {
  readonly confirmed: boolean | undefined;
  readonly result: T | undefined;
  readonly note?: string;
}

export interface MeasurementReport {
  readonly rows: {
    readonly "OQ-14": MeasurementRow<Oq14> & { readonly result: Oq14 };
    readonly "OQ-15": MeasurementRow<Oq15> & { readonly result: Oq15 };
    readonly "OQ-16": MeasurementRow<Oq16> & { readonly result: Oq16 };
    readonly "OQ-18": MeasurementRow<never> & { readonly note: string };
    readonly "OQ-19": MeasurementRow<Oq19> & { readonly result: Oq19 };
    readonly "OQ-20": MeasurementRow<Oq20> & { readonly result: Oq20 };
    readonly "OQ-24": MeasurementRow<Oq24> & { readonly result: Oq24 };
    readonly "OQ-29": MeasurementRow<Oq29> & { readonly result: Oq29 };
  };
}

export function runMeasurements(criteria: Criteria, registered: Criteria, options: MeasurementOptions = {}): MeasurementReport {
  const sweeps = options.sweeps ?? runSweeps(criteria, options.sweepOptions);
  const r14 = oq14(criteria, options.oq14);
  const r15 = oq15(criteria, options.oq15);
  const r16 = oq16(criteria, options.oq16);
  const r19 = oq19(criteria, sweeps, options.oq19);
  const r20 = oq20(criteria, registered, options.oq20);
  const r24 = oq24(criteria);
  const r29 = oq29(criteria, options.oq29);
  return {
    rows: {
      "OQ-14": { confirmed: r14.confirmsB, result: r14 },
      "OQ-15": { confirmed: r15.confirmsB, result: r15 },
      "OQ-16": { confirmed: r16.confirmsB, result: r16 },
      "OQ-18": { confirmed: undefined, result: undefined, note: "delivered by scripts/q13/sponsor-cost.ts (plan section 6)" },
      "OQ-19": { confirmed: r19.revealHours !== undefined && r19.gateVerdicts.length > 0 && r19.gateVerdicts.every((v) => passesGate(v.verdict)), result: r19 },
      "OQ-20": { confirmed: r20.confirmsA, result: r20 },
      "OQ-24": { confirmed: r24.confirmsA, result: r24 },
      "OQ-29": { confirmed: r29.confirmsE, result: r29 },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------

/** A fraction of X as a decimal rounded to four places. */
const pct = (fractionText: string): string => ratioText(Rational.of(toUnits(fractionText), WAD), 4);
const yesNo = (value: boolean): string => (value ? "yes" : "no");

export function renderMeasurements(report: MeasurementReport): string {
  const out: string[] = [];
  const { rows } = report;

  const r14 = rows["OQ-14"].result;
  out.push("## OQ-14 (settling a market that is mostly bounty), T-30", "");
  out.push(...table(["basis", "maxPayout", "bounty", "base", "bond", "swing", "swing - bond", "tau", "verdict", "bond share needed (bps)"], r14.rows.map((r) => [r.basis, r.maxPayout, r.bounty, r.base, r.bond, r.swing, r.swingMinusBond, r.tau, r.verdict, String(r.requiredBondBps)])), "");
  out.push(`(b) holds everywhere: ${yesNo(r14.bHolds)}. (a) exceeds tau somewhere: ${yesNo(r14.aExceedsSomewhere)}. (b) confirmed: ${yesNo(r14.confirmsB)}.`);
  if (r14.requiredBondBpsB !== undefined) {
    out.push(`The bond share that would be enough under (b) at every cell of the grid: ${r14.requiredBondBpsB} bps of boundShares (swing divided by boundShares, rounded up); the model confirms it, and one basis point less is not enough in ${r14.enough.filter((e) => e.minimal).length} of ${r14.enough.length} cells.`, "");
    out.push(...table(["maxPayout", "bounty", "bps", "bond", "swing - bond", "verdict", "one bps less", "swing - bond", "verdict"], r14.enough.map((e) => [e.maxPayout, e.bounty, String(e.bondBps), e.bond, e.swingMinusBond, e.verdict, String(e.oneLessBondBps), e.oneLessSwingMinusBond, e.oneLessVerdict])));
  }

  const r15 = rows["OQ-15"].result;
  out.push("", "## OQ-15 (stalling into INVALID), T-13b, T-29, T-45, T-46", "");
  out.push("The value of INVALID to each party (shares):", "");
  out.push(...table(["party", "outcome", "baseline", "value"], r15.values.map((v) => [v.party, v.outcome, v.baseline, v.value])), "");
  out.push("The stall rate of each path by bond size (the share of the population for which the stall pays), cartel share and rule set:", "");
  out.push(...table(["path", "rules", "cartel share", "possible", "reached by the bond", "rate at the smallest bond", "rate at the largest bond", "price at today's bond"], r15.summary.map((s) => [s.path, s.ruleSet, s.cartelShare ?? "", yesNo(s.stallPossible), yesNo(s.reachedByBond), s.rateAtSmallestBond, s.rateAtLargestBond, s.price])), "");
  out.push(`Larger bonds lower the stall rate of the paths they reach: ${yesNo(r15.confirmsB)}.`);
  for (const p of r15.openPaths) out.push(`- Open at the largest bond: ${p.path}${p.cartelShare === undefined ? "" : ` at ${p.cartelShare}%`} (${p.ruleSets.join(", ")}), rate ${p.rateAtLargestBond}, price ${p.price} shares.`);
  out.push("", "T-13b's trade channel (the rain cell; a sponsor that forces INVALID also buys the side priced under one half and holds it to INVALID):", "");
  out.push(...table(["outcome", "trade asked", "shares bought", "saving", "trade gain", "profit", "disclosed", "gap", "verdict", "within one maker's depth"], r15.t13b.map((r) => [r.outcome, r.requested, r.tradeShares, r.saving, r.tradeGain, r.profit, r.disclosed, r.gap, r.verdict, yesNo(r.withinOneMakerDepth)])), "");
  out.push(r15.disclosureGap ? "OQ-15 disclosure gap: the disclosed saving covers the bounty channel only; a cell above it is BORDERLINE or FAIL, so the disclosure understates what a sponsor that controls the source can make." : "No disclosure gap: every trade cell is within the disclosed saving.");

  const r16 = rows["OQ-16"].result;
  out.push("", "## OQ-16 (tying up bound capacity), T-20", "");
  out.push(...table(["identities", "cap_t", "uncapped", "peak counted", "violations", "attacker net", "cost", "cost per unit blocked", "verdict"], r16.rows.map((r) => [String(r.identities), r.cap, r.uncapped, r.peakCounted, r.violations, r.attackerNet, r.cost, r.costPerUnitBlocked, r.verdict])), "");
  out.push(`${r16.comparison}. (b) confirmed: ${yesNo(r16.confirmsB)}.`);

  const r19 = rows["OQ-19"].result;
  out.push("", "## OQ-19 (reveal phase against outages), T-26, T-49", "");
  out.push(`forecastRevealSeconds = ${r19.forecastRevealSeconds === undefined ? "no grid value passes: the user decides" : r19.forecastRevealSeconds} (${r19.revealHours === undefined ? "none" : `${r19.revealHours} hours`}), agents' settings ${r19.agent === undefined ? "none" : `${r19.agent.resends} resend(s), ${r19.agent.marginBlocks}-block margin`}; picked by part B's rule at the entry fees ${r19.fees.join(", ")}, agents' retry every ${r19.retryMinutes} minutes.`, "");
  out.push(`Honest forfeits by outage length and reveal phase length at the entry fee ${r19.fees[0] ?? "none"} (every fee of the picks is in the data):`, "");
  out.push(...table(["fee", "outage (h)", "phase (h)", "honest miss rate", "reference", "forfeit per miss", "expected forfeit", "share of reward", "curve verdict"], r19.table.filter((r) => r.fee === r19.fees[0]).map((r) => [r.fee, String(r.outageHours), String(r.revealHours), r.missRate, r.reference, r.forfeitPerMiss, r.expectedForfeit, r.forfeitShareOfReward, r.curveVerdict])), "");
  out.push(`Gate cells judged: ${r19.gateVerdicts.length}, ${r19.gateVerdicts.filter((v) => !passesGate(v.verdict)).length} not passing.`);

  const r20 = rows["OQ-20"].result;
  out.push("", "## OQ-20 (selective reveal), T-21 with T-2", "");
  const largest = [...r20.rows].filter((r) => r.f !== "undefined" && r.f !== "unbounded").sort((a, b) => (toUnits(a.f) < toUnits(b.f) ? 1 : toUnits(a.f) > toUnits(b.f) ? -1 : 0)).slice(0, 8);
  out.push(`${r20.rows.length} cells (identity counts, drags, news and B_1 of the grid); the ${largest.length} with the largest f:`, "");
  out.push(...table(["B_1", "drag", "identities", "news", "published safe depth", "depth at zero profit", "f", "literal ratio", "amended", "registered (literal)"], largest.map((r) => [r.firstAllowance, r.dragPoints, String(r.identities), r.newsPoints, r.published, r.depthAtZeroProfit, r.f, r.depthRatioLiteral, r.amendedVerdict, r.registeredVerdict])), "");
  out.push(`T-2's published safe depth: ${r20.t2SafeDepth}. The largest f: ${r20.maxF ?? "none"}. (a) confirmed under the amended rule: ${yesNo(r20.confirmsA)}.`);
  if (!r20.registeredConfirmsA) out.push("Under the registered sentence, read literally, the ratio is above the limit in at least one cell and goes to the user; the amended direction (user decision of 2026-12-03) is the one that measures the option's value.");
  if (r20.inflatedDepth !== undefined) out.push(`An f above the limit goes to the user. The inflated depth is ${r20.inflatedDepth} shares: the user chooses between publishing it, a shorter reveal phase or forfeiting the whole deposit (OQ-20 (b), (c)).`);

  const r24 = rows["OQ-24"].result;
  out.push("", "## OQ-24 (windows after the outcome is public), T-42", "");
  out.push(...table(["shape", "news before window", "leak measured", "leak bound", "X", "fraction of X", "verdict"], [...r24.rows.map((r) => [r.shape, String(r.newsBeforeWindow), r.measured, r.bound, r.escrow, pct(r.fractionOfX), r.verdict]), ...r24.notMeasured.map((r) => [r.shape, String(r.newsBeforeWindow), `not measured (${r.reason})`, "", "", "", ""])]), "");
  out.push(`(a) confirmed: ${yesNo(r24.confirmsA)}; the numbers go on the sponsor page.`);
  out.push(r24.flagged ? `This flags OQ-3's step: ${r24.flags.length} cells leak more than ${r24.flagFractionOfX} of X when the news breaks before window ${r24.flagNewsBeforeWindow} or earlier (${r24.flags.map((f) => `${f.shape} at window ${f.newsBeforeWindow}: ${pct(f.fractionOfX)}`).join("; ")}).` : "No shape leaks more than the registered share of X.");

  const r29 = rows["OQ-29"].result;
  out.push("", "## OQ-29 (resolution incentives), T-29, T-45, T-46", "");
  out.push(`The registered rule is "${r29.registeredRule}". What "the cost to flip an outcome" means decides the outcome, so T-29 is judged on both bases, side by side. The flip is played in the model: the cheapest strict majority of the stake, ${r29.flip.jurorsToHalf} of ${r29.flip.jurors} equal jurors, votes against the truth and the market ends ${r29.flip.outcome} (the bound's own attack cost, the cost of the stake that carries a level-0 round, is ${exactText(r29.flip.attackCostBound)}).`, "");
  const basisTable = (basis: Basis, label: string) => table(["shape", "forcing path", `forcing (${label})`, `flip (${label})`, "flip - forcing", "verdict under (e)"], r29.t29.filter((r) => r.ruleSet === "oq29e" && r.basis === basis).map((r) => [r.shape, r.path, r.force, r.flip, r.saving, r.verdict]));
  out.push(`Loss basis: what each side loses. A flip loses ${exactText(r29.flip.flipperLoss)}: the winning majority is not slashed (the ${exactText(r29.flip.minorityLoss)} slash falls on the jurors who voted with the truth). Forcing INVALID loses its bond, and T-46 its slash as well.`, "");
  out.push(...basisTable("loss", "loss"), "");
  out.push(`Held-stake basis: the capital each side must hold. A flip holds a majority of the stake; a stall holds the stake it conflicts or withholds (T-46 is modelled on equal stakes only; at exactly 50% a cartel holds ${r29.t29.find((r) => r.ruleSet === "oq29e" && r.basis === "held" && r.path.startsWith("T-46"))?.force ?? "n/a"} against a flip that needs a strict majority).`, "");
  out.push(...basisTable("held", "held stake"), "");
  out.push(`Verdict under (e): loss basis ${r29.bases.loss.verdict}${r29.bases.loss.failing.length === 0 ? "" : ` (${r29.bases.loss.failing.join("; ")})`}; held-stake basis ${r29.bases.held.verdict}${r29.bases.held.failing.length === 0 ? "" : ` (${r29.bases.held.failing.join("; ")})`}.`);
  out.push(r29.confirmsE === undefined ? "The two bases disagree: the outcome depends on what \"cost to flip\" means, and the user chooses the basis; no basis is picked here. Task 6's FAIL against a benchmark of 0 was provisional." : `Both bases agree: (e) confirmed is ${yesNo(r29.confirmsE)}.`, "");
  out.push(`T-13b, apart: ${r29.sourceControl.note}; its cost is ${r29.sourceControl.cost}.`, "");
  if (r29.bribe !== undefined) out.push(`The T-28 bribe, loss basis only: bribe ceiling: the most a briber could rationally pay, paid as a transfer by the briber (a loss for the briber, not capital held and not a slash), is ${r29.bribe.ceiling} (the open payouts the bound allows a flip to win, a twentieth of the stake). The cheapest juror path forces INVALID at a loss of ${r29.bribe.forcingLoss}: any bribe above ${r29.bribe.forcingLoss} is a FAIL (forcing is cheaper than the bribe), a bribe at or below it a PASS. At the ceiling: ${r29.bribe.lossVerdict}; at ${r29.bribe.forcingLoss}: ${r29.bribe.atForcingLossVerdict}. Held-stake basis: not comparable (a payment against a held stake).`, "");
  out.push(`The residual T-45 path under (e) (quorum denial by self-conflict stays open; only OQ-29 (b), not modelled, closes it): price ${r29.residual.price} shares lost, ${r29.residual.heldStake} held (${r29.residual.conflictedJurors} jurors, ${r29.residual.shape}, ${r29.residual.route}).`, "");
  out.push(...table(["shape", "route", "conflicted jurors", "conflicted stake (held)", "price of the stall (loss)", "flip loss", "flip held stake", "jurors to flip", "held / flip held", "minimum is tight", "loss basis", "held-stake basis"], r29.t45.map((r) => [r.shape, r.route, String(r.conflictedJurors), r.conflictedStake, r.stallCost, r.flipLoss, r.flipHeld, String(r.jurorsToFlip), r.ratioHeld, yesNo(r.tight), r.verdictLoss, r.verdictHeld])), "");
  out.push("T-46, the true slash under (e) is (2c - 100)% of the total stake for a cartel of c% (it withholds only the jurors it needs to, because a tie restarts the round), beside the registered 10% of the cartel's weight, at an INVALID value equal to the registered slash:", "");
  out.push(...table(["cartel share", "rules", "stall possible", "withheld jurors", "slash", "(2c - 100)% of the total stake", "registered slash", "slash holds", "net", "verdict"], r29.t46.map((r) => [r.cartelShare, r.ruleSet, yesNo(r.stallPossible), String(r.withheldJurors), r.slash, r.closedForm, r.registeredSlash, yesNo(r.slashHolds), r.net, r.verdict])), "");
  out.push(`The registered T-46 rule fails at ${r29.t46Fails.map((r) => `${r.cartelShare}%`).join(", ") || "no share"} under (e); the FAIL stands (no verdict is changed).`);

  out.push("", "## OQ-18 (sponsor cost)", "", rows["OQ-18"].note);
  return out.join("\n");
}

function main(argv: readonly string[]): number {
  let quick = false;
  let quickSweeps = false;
  for (const flag of argv) {
    if (flag === "--") continue;
    if (flag === "--quick") quick = true;
    // The measurements at their full counts, with part B's sweeps at the small counts (the sweeps only supply OQ-19's picks).
    else if (flag === "--quick-sweeps") quickSweeps = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  const registration = loadRegistration();
  const sweepOptions = quick || quickSweeps ? { sweepOptions: QUICK_OPTIONS } : {};
  const report = runMeasurements(registration.amended, registration.criteria, { ...sweepOptions, ...(quick ? QUICK_MEASUREMENTS : {}) });
  console.log(renderMeasurements(report));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
