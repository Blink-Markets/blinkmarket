// `pnpm q13:run-all [-- --quick] [--out DIR] [--seed N] [--invariants N [--invariants-params q13|picks] [--resume]] [--phases a,b] [--strategies T-1,T-2]`: Q13 plan, Task 9 part A, the scripted run.
//
// What it runs, in this order (each phase writes its own stamped JSON file and its tables into the output directory):
//   strategies  every scripted strategy over its grid, the exact cells first (plan 1.4), except T-26, T-49 and T-29 (below);
//   sweeps      the parameter sweeps of plan section 5 and the open-question measurements of section 7. The strategy rows that depend
//               on them are made here: T-26 and T-49 (their gate objects come from the sweeps' picks, as Task 6 carried forward) and
//               T-29 (re-judged by the OQ-29 measurement, user decision of 2026-12-03);
//   sponsor     the sponsor-cost report of plan section 6 (C-11, OQ-18);
//   invariants  the 10^6-scenario run (G3). By default it is NOT started: the recorded run is reused and printed as such. The
//               controller starts a real run with `--invariants N`;
//   summary     reads the phase files (refusing any whose criteria hash or amendments hash is not the current one) and writes the
//               27-row verdict table, the machine-readable summary, the not-passing cells and the digest.
// The phases are independent files, so the controller may run `strategies`, `sweeps` and `sponsor` in separate processes at once
// and then `summary` (`--phases summary` reads the files and checks that they were made in the same mode and with the same seed).
//
// A long run can be stopped and go on (a machine that stops ends every process):
//   - the strategies phase writes a checkpoint per strategy (`checkpoint-strategies-<id>.json`, written to a temporary file and renamed)
//     as soon as the strategy finishes. A start reuses every valid checkpoint instead of running the strategy again (it prints which)
//     and refuses, and reruns, one whose stamp does not match: criteria and amendments hashes, mode, seed, strategy, and `inputsSha256`,
//     the hash of everything the strategy's result is made from (its source, the shared arenas and model files, the counts, the runner).
//     `phase-strategies.json` is written once all 24 checkpoints exist, with the content an uninterrupted run gives (but for the
//     wall-clock times). `--strategies T-48,...` runs only those, so one slow strategy can run in its own process beside the rest.
//   - `--invariants N --resume` writes `checkpoint-invariants.json` every 10,000 scenarios and, on a start, goes on from it when it is
//     the same run (seed, size, params, code, stamp): the report and the digest are those of an uninterrupted run.
//
// Every results file carries `criteriaSha256` and `amendmentsSha256` (a JSON file as two fields, a table as a header block). They
// come from `loadRegistration()`, the bytes parsed at load time, and every row is judged under `loadRegistration().amended`. This
// file changes no verdict, figure or pass rule: it calls the strategies' own `run`, `judgeExact`, `judgeBound`, `runSweeps`,
// `runMeasurements` and the sponsor-cost functions.
//
// User decisions applied (2026-12-04, USER_DECISIONS): phi_max stays 0.0002 (0.0005 is listed as an option); OQ-29's "cost to
// flip" is the held-stake basis, so (e) is confirmed with the T-46 50% equal-stake cell as a disclosed edge case; the four
// proposals (minAllowance 100, maxFundingLead 7 days, minEscrowAdd 100, minCommitDeposit 0.1) are approved. T-21 and T-18 are judged
// under their amendments; T-30, T-13b and T-46 keep their FAIL (the report says why).
//
// Spec-silent choices:
//   - No strategy has a per-seed excess series, so no cell is sampled in the sense of plan 1.4 and the seed ladder (and K) are unused:
//     the three random searches (T-1, T-8, T-39) judge the best cell they found, exactly, and the summary says "sampled cells: 0".
//   - T-6 and T-7 run the whole fee grid; only the cells inside the picked fee band [phi_min, phi_max] are gate rows. The cells outside
//     it are curve cells (counted and judged, never a gate row), which is the sweeps' own rule ("a row whose cells do not all pass is
//     not a candidate"). The band is a constant here (the strategies phase does not wait for the sweeps phase); the summary checks that
//     it equals the sweeps' picks and refuses to go on when it does not (verdicts.md then opens with the mismatch).
//   - T-3 runs the depth grid of its harness: a cell at the safe depth or by the makers' rule is a gate row; a fixed depth beyond the
//     cell's own safe depth is a curve cell (T-3 claims no profit at or below the published depth, and this shows where the claim
//     stops). Curve cells that do not pass are counted per strategy and listed in verdicts.md (with the cell ids), never hidden.
//   - A FAIL is "decided" only at the cells the user decided (DECIDED_CELLS: T-13b with a trade added, T-30 on boundShares at the 5%
//     bond, T-46 under (e) at 50, 51 and 52% at the registered slash, T-29 at the 50% equal-stake held cell). A failing cell anywhere
//     else makes the strategy undecided, whatever its verdict. A phase file made before this check (no `undecidedCells`) is checked on
//     the failing cells it lists, and the summary says how many it could not see.
//   - `--invariants N` runs the harness's own scenarios (the same generator and checks as `pnpm q13:invariants`), exits 1 for a
//     coverage branch below the floor or an unknown divergence class (the harness's own `exitVerdict`), and at N = 10^6 with seed 1 at
//     Q13_PARAMS compares the digest with the recorded run: a difference exits 1 too.
//   - `--invariants N --invariants-params picks` runs the same scenarios at the picks (user decision 2026-12-05: the recorded run was at
//     Q13_PARAMS, which differs from the picks in 8 of 10 fields). The params are Q13_PARAMS overridden by the ten picks read from
//     phase-sweeps.json (verified like any phase file; a missing pick refuses the run), every draw, both engines and the checker use
//     them, and the phase file and invariants.md record them. `runAtPicks` is true only when every field of the params used equals the
//     pick. The recorded digest is compared only for a Q13_PARAMS run. A divergence class that only a nonzero allowance step produces
//     (`KNOWN_STEP_DIVERGENCE_CLASSES`) is known at the picks and an unknown class at Q13_PARAMS.
//   - T-29's rows are the held-stake basis rows of the OQ-29 measurement (both rule sets), the basis the user chose. The loss-basis
//     rows stay in measurements.md beside them.
//   - T-8 splits its 200,000 searches into 100,000 for each of its two modes. T-39 runs its crowd cells up to 10^4 identities, the
//     extreme cell and a random rounding search. T-46 runs the twelve cartel shares of the OQ-29 measurement under both rule sets,
//     each at the INVALID value equal to the registered slash.
//   - Times are wall-clock seconds and are not part of the digest.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRegistration, gateG1, rowOf, stampResults, verifyResultsHash, SEVERITY, type RegistrationStamp, type VerdictRow } from "./report.ts";
import { judgeBound, judgeExact, strategyOf, passesGate, type BoundCell, type Criteria, type ExactCell, type Verdict } from "./verdict.ts";
import { Q13_PARAMS, checkedResume, runInvariantScenarios, type RunReport, type RunState } from "./scenarios.ts";
import type { BountyParams } from "../../packages/mechanism-model/src/index.ts";
import { exitVerdict, progressLine } from "./run-invariants.ts";
import { QUICK_OPTIONS, runSweeps, renderSweepReport, type SweepReport } from "./sweeps.ts";
import { QUICK_MEASUREMENTS, renderMeasurements, runMeasurements, type MeasurementReport } from "./oq-measurements.ts";
import { SCENARIOS, costTable, rainExample, renderCostTable, renderRainExample, renderScenarioTable, runScenario, type ScenarioResult } from "./sponsor-cost.ts";
import { Rational } from "../../packages/mechanism-model/src/index.ts";
import { exactText, figure, ratioText, toUnits } from "./strategies/g1-arena.ts";
import { judgeExactCurve } from "./strategies/g4-arena.ts";
import * as t1 from "./strategies/t-1.ts";
import * as t2 from "./strategies/t-2.ts";
import * as t3 from "./strategies/t-3.ts";
import * as t5 from "./strategies/t-5.ts";
import * as t6 from "./strategies/t-6.ts";
import * as t7 from "./strategies/t-7.ts";
import * as t8 from "./strategies/t-8.ts";
import * as t9 from "./strategies/t-9.ts";
import * as t10 from "./strategies/t-10.ts";
import * as t13a from "./strategies/t-13a.ts";
import * as t13b from "./strategies/t-13b.ts";
import * as t15 from "./strategies/t-15.ts";
import * as t18 from "./strategies/t-18.ts";
import * as t20 from "./strategies/t-20.ts";
import * as t21 from "./strategies/t-21.ts";
import * as t26 from "./strategies/t-26.ts";
import * as t28 from "./strategies/t-28.ts";
import * as t30 from "./strategies/t-30.ts";
import * as t31 from "./strategies/t-31.ts";
import * as t39 from "./strategies/t-39.ts";
import * as t42 from "./strategies/t-42.ts";
import * as t44 from "./strategies/t-44.ts";
import * as t45 from "./strategies/t-45.ts";
import * as t46 from "./strategies/t-46.ts";
import * as t48 from "./strategies/t-48.ts";
import * as t49 from "./strategies/t-49.ts";

// ---------------------------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------------------------

export const PHASES = ["strategies", "sweeps", "sponsor", "invariants", "summary"] as const;
export type Phase = (typeof PHASES)[number];
export type Mode = "quick" | "full";

export interface RunAllOptions {
  readonly out: string;
  readonly mode: Mode;
  readonly seed: bigint;
  /** 0: reuse the recorded run (nothing is started). N: run N random scenarios on the harness. */
  readonly invariants: number;
  readonly phases: readonly Phase[];
  /** The params of an `--invariants N` run: `q13` (absent: `Q13_PARAMS`, the recorded run's) or `picks` (the sweeps' picks). */
  readonly invariantsParams?: "q13" | "picks";
  /** Only these strategies of the strategies phase run (their checkpoints are written); the phase file is written when all 24 checkpoints exist. */
  readonly strategies?: readonly string[];
  /** With `--invariants N`: write a checkpoint every 10,000 scenarios and go on from a valid one. */
  readonly resume?: boolean;
}

export function parseArguments(argv: readonly string[]): RunAllOptions {
  let out = "tmp/q13/run-all";
  let mode: Mode = "full";
  let seed = 1n;
  let invariants = 0;
  let phases: readonly Phase[] = PHASES;
  let invariantsParams: "q13" | "picks" | undefined;
  let strategies: readonly string[] | undefined;
  let resume = false;
  const list = [...argv];
  const value = (flag: string): string => {
    const next = list.shift();
    if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    return next;
  };
  for (;;) {
    const flag = list.shift();
    if (flag === undefined) break;
    if (flag === "--") continue;
    if (flag === "--quick") mode = "quick";
    else if (flag === "--out") out = value(flag);
    else if (flag === "--seed") {
      const text = value(flag);
      if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(text)) throw new Error(`--seed must be an integer, got ${text}`);
      seed = BigInt(text);
    } else if (flag === "--invariants") {
      const text = value(flag);
      if (!/^\d+$/.test(text)) throw new Error(`--invariants must be a non-negative integer, got ${text}`);
      invariants = Number(text);
    } else if (flag === "--invariants-params") {
      const text = value(flag);
      if (text !== "q13" && text !== "picks") throw new Error(`--invariants-params must be q13 or picks, got ${text}`);
      invariantsParams = text;
    } else if (flag === "--resume") resume = true;
    else if (flag === "--strategies") {
      const ids = value(flag).split(",");
      if (ids.some((id) => id === "")) throw new Error("--strategies is a comma list of strategy ids without an empty entry");
      const twice = ids.find((id, index) => ids.indexOf(id) !== index);
      if (twice !== undefined) throw new Error(`--strategies names ${twice} twice`);
      strategies = ids;
    } else if (flag === "--phases") {
      const names = value(flag).split(",");
      for (const name of names) if (!(PHASES as readonly string[]).includes(name)) throw new Error(`unknown phase ${name} (${PHASES.join(", ")})`);
      phases = PHASES.filter((phase) => names.includes(phase));
    } else throw new Error(`unknown argument ${flag}`);
  }
  if (invariantsParams !== undefined && invariants === 0) throw new Error("--invariants-params needs --invariants N with N above 0");
  if (resume && invariants === 0) throw new Error("--resume needs --invariants N with N above 0");
  return { out, mode, seed, invariants, phases, ...(invariantsParams === undefined ? {} : { invariantsParams }), ...(strategies === undefined ? {} : { strategies }), ...(resume ? { resume } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// What the user decided, and what the controller recorded (docs/Q13_SIMULATION_PROGRESS.md, Tasks 3, 6 and 7)
// ---------------------------------------------------------------------------------------------------------------

export const USER_DECISIONS = {
  recordedOn: "2026-12-04",
  /** phi_max stays at what the registered rules give; 0.0005 is an option the report lists with its reasoning. */
  phiMax: { approved: "0.0002", option: "0.0005" },
  /** The four proposals that needed approval (criteria.json `needsUserApproval`), by the parameter's name in the picks. */
  proposals: { minAllowance: "100", maxFundingLead: "7", minEscrowAdd: "100", minCommitDeposit: "0.1" },
  /** OQ-29's "cost to flip": the held-stake basis. The one disclosed edge case is the cartel at exactly 50% with equal stakes. */
  oq29: { basis: "held", edgeCase: "equal: T-46 (50%)" },
} as const;

/** The strategies whose FAIL the user decided to keep (2026-12-03) or to disclose (2026-12-04). Any other failing strategy is undecided. */
const DECIDED: Readonly<Record<string, string>> = {
  "T-13b": "FAIL kept: a sponsor that controls the source gains beyond the disclosed 275.475 once it also trades; an OQ-15 disclosure gap (user decision 2026-12-03)",
  "T-30": "FAIL kept: under OQ-14 (b) the 5% bond on boundShares leaves the swing above tau (user decision 2026-12-03)",
  "T-46": "FAIL kept at the cartel shares where the registered slash exceeds the true slash (2c - 100)% of the stake; the report gives the true slash formula (user decision 2026-12-03)",
  "T-29": "re-judged by the OQ-29 measurement on the held-stake basis: passes except the T-46 50% equal stake cell (50M held against a 51M flip), a disclosed edge case (user decision 2026-12-04)",
};
/**
 * The cells at which a FAIL was decided (Tasks 6 and 7, user decisions of 2026-12-03 and 2026-12-04). A failing cell of one of these
 * strategies that matches none of the patterns is not decided: the strategy goes to `undecided` whatever its verdict.
 *   T-13b  every cell that adds a trade (the disclosure covers the bounty channel only; the cells without a trade match it);
 *   T-30   every boundShares cell at the 5% bond (12 of 12 in the grid; the maxPayout cells are today's rule, measured);
 *   T-46   the OQ-29 (e) cells at a 50, 51 and 52% cartel at the registered slash (10% of the cartel's weight: 5.0M, 5.1M, 5.2M of a
 *          100M stake), where the true slash (2c - 100)% of the stake is lower; from 53% the registered rule holds;
 *   T-29   the held-stake row of the T-46 50% equal-stake cartel under (e): 50M held against a 51M flip.
 */
export const DECIDED_CELLS: Readonly<Record<string, readonly RegExp[]>> = {
  "T-13b": [/^T-13b\/.*\/trade=(?!0@)/],
  "T-30": [/^T-30\/.*\/basis=boundShares\/bondBps=500\//],
  "T-46": [/^T-46\/.*\/cartel=50%\/.*\/rules=oq29e\/value=5000000\//, /^T-46\/.*\/cartel=51%\/.*\/rules=oq29e\/value=5100000\//, /^T-46\/.*\/cartel=52%\/.*\/rules=oq29e\/value=5200000\//],
  "T-29": [/^T-29\/.*\/rules=oq29e\/.*\/basis=held\/shape=equal\/path=T-46 \(50%\)$/],
};
export const isDecidedCell = (strategyId: string, cellId: string): boolean => (DECIDED_CELLS[strategyId] ?? []).some((pattern) => pattern.test(cellId));

/** What a curve cell of each strategy is (verdicts.md names it beside the count). */
const CURVE_MEANING: Readonly<Record<string, string>> = {
  "T-3": "a fixed depth beyond the cell's own safe depth",
  "T-6": "an entry fee outside the picked band",
  "T-7": "an entry fee outside the picked band",
  "T-46": "a cell the registered claim does not cover",
};
const AMENDED: Readonly<Record<string, string>> = {
  "T-21": "judged under amendment 1 (2026-12-03): f is the published safe depth over the crossing depth; the registered reading is reported by OQ-20",
  "T-18": "judged at phi = 0 under amendment 2 (2026-12-03); the break-even at other fees is a curve, not judged",
};

/** The picked entry-fee band: T-6 and T-7 cells inside it are gate rows (see the header). */
export const FEE_BAND = { min: "0.0001", max: USER_DECISIONS.phiMax.approved } as const;
export const inBand = (fee: string): boolean => toUnits(fee) >= toUnits(FEE_BAND.min) && toUnits(fee) <= toUnits(FEE_BAND.max);

/** The 10^6 run of Task 3 (docs/Q13_SIMULATION_PROGRESS.md). It ran at Q13_PARAMS; `recordedAtCommit` is the commit that records it. */
export const RECORDED_INVARIANT_RUN = {
  scenarios: 1_000_000,
  seed: "1",
  digest: "12637a9fcc90e444",
  steps: 73_004_073,
  seconds: 46_302,
  recordedAtCommit: "e1a25ed",
  params: "Q13_PARAMS",
} as const;

/** The largest a written table may be; a longer one is split into numbered parts. */
export const MAX_TABLE_BYTES = 100_000;
/** The failing cells kept per strategy in a phase file (the counts are always exact). */
const MAX_FAILING_CELLS = 50;
/** Failing cells outside the decided set that are listed beyond the cap (they are the ones a reader needs to see). */
const MAX_UNDECIDED_LISTED = 200;
const MAX_REASON = 300;

// ---------------------------------------------------------------------------------------------------------------
// The counts of each mode
// ---------------------------------------------------------------------------------------------------------------

export interface Counts {
  readonly t1Search: number;
  readonly t8Search: number;
  readonly t39: { readonly samples: number; readonly crowd: readonly number[] };
}

export const COUNTS: Readonly<Record<Mode, Counts>> = {
  // The plan's counts: 300,000 random six-window strategies (T-1), 200,000 searches (T-8, half in each mode), T-39 up to 10^4 identities.
  full: { t1Search: 300_000, t8Search: 100_000, t39: { samples: 5_000, crowd: [3, 10, 100, 1_000, 10_000] } },
  quick: { t1Search: 40, t8Search: 20, t39: { samples: 20, crowd: [3, 10, 60] } },
};

// ---------------------------------------------------------------------------------------------------------------
// Rows and tallies
// ---------------------------------------------------------------------------------------------------------------

export interface FailingCell {
  readonly cellId: string;
  readonly metric?: string;
  readonly verdict: Verdict;
  readonly reason: string;
}

export interface StrategyResult {
  readonly strategyId: string;
  /** The worst verdict over the gate rows (plan 1.3, worst first). */
  readonly verdict: Verdict;
  /** Gate rows (a bound row counts once per bound). */
  readonly cells: number;
  readonly notPassing: number;
  readonly counts: Record<Verdict, number>;
  readonly failingCells: readonly FailingCell[];
  /**
   * Gate rows not passing that no user decision covers (see DECIDED_CELLS). Absent in a phase file made before the check; the summary
   * then derives it from `failingCells`.
   */
  readonly undecidedCells?: number;
  /** Curve cells judged but not gate rows. */
  readonly curveCells: number;
  readonly curveNotPassing: number;
  /** The curve cells that do not pass (the first MAX_FAILING_CELLS); absent in a phase file made before they were listed. */
  readonly curveFailingCells?: readonly FailingCell[];
  /** Cells that are reported, not judged. */
  readonly reportedCells: number;
  readonly notes: readonly string[];
  readonly seconds: number;
}

const VERDICTS: readonly Verdict[] = ["PASS", "MARGINAL-EXACT", "MATCHES-DISCLOSURE", "MEASURED-AND-REPORTED", "BORDERLINE", "FAIL"];
const worstOf = (counts: Readonly<Record<Verdict, number>>): Verdict => SEVERITY.find((v) => counts[v] > 0) ?? "PASS";
const trim = (text: string): string => (text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}...` : text);

/** The rows of one strategy: every judged cell becomes a gate row (issued by `rowOf`), a curve cell is only counted. */
export class Collector {
  readonly rows: VerdictRow[] = [];
  readonly notes: string[] = [];
  private readonly counts = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>;
  private readonly failing: FailingCell[] = [];
  private notPassing = 0;
  private undecided = 0;
  private undecidedListed = 0;
  private curve_ = 0;
  private curveFailing = 0;
  private readonly curveFailingCells: FailingCell[] = [];
  private reported = 0;

  constructor(
    readonly strategyId: string,
    readonly criteria: Criteria,
  ) {}

  /** A gate row from an exact cell. */
  exact(cell: ExactCell): void {
    this.add(judgeExact(cell, this.criteria));
  }

  /** A gate row from a bound. */
  bound(bound: BoundCell): void {
    this.add(judgeBound(bound, this.criteria));
  }

  /** An issued verdict made elsewhere (the OQ-29 measurement judged T-29's rows). */
  add(judged: Parameters<typeof rowOf>[0]): void {
    const row = rowOf(judged);
    this.rows.push(row);
    this.counts[row.verdict] += 1;
    if (passesGate(row.verdict)) return;
    this.notPassing += 1;
    const decided = isDecidedCell(this.strategyId, row.cellId);
    if (!decided) this.undecided += 1;
    // A cell outside the decided set is always listed (up to a bound); the decided ones fill the usual cap.
    const listed = decided ? this.failing.length < MAX_FAILING_CELLS : this.undecidedListed < MAX_UNDECIDED_LISTED;
    if (!listed) return;
    if (!decided) this.undecidedListed += 1;
    this.failing.push({ cellId: row.cellId, ...(row.metric === undefined ? {} : { metric: row.metric }), verdict: row.verdict, reason: trim("reason" in judged ? judged.reason : "") });
  }

  /** A curve cell: judged, counted, never a gate row. */
  curveExact(cell: ExactCell): void {
    const judged = judgeExact(cell, this.criteria);
    this.curve(cell.cellId, judged.verdict, judged.reason);
  }

  /** A curve cell whose verdict was made elsewhere. */
  curve(cellId: string, verdict: Verdict, reason = ""): void {
    this.curve_ += 1;
    if (passesGate(verdict)) return;
    this.curveFailing += 1;
    if (this.curveFailingCells.length < MAX_FAILING_CELLS) this.curveFailingCells.push({ cellId, verdict, reason: trim(reason) });
  }

  /** Cells that are reported and not judged (a curve with no judged measure). */
  report(count = 1): void {
    this.reported += count;
  }

  result(seconds: number): StrategyResult {
    return {
      strategyId: this.strategyId,
      verdict: worstOf(this.counts),
      cells: this.rows.length,
      notPassing: this.notPassing,
      counts: { ...this.counts },
      failingCells: this.failing,
      undecidedCells: this.undecided,
      curveCells: this.curve_,
      curveNotPassing: this.curveFailing,
      curveFailingCells: this.curveFailingCells,
      reportedCells: this.reported,
      notes: this.notes,
      seconds,
    };
  }
}

/** `count` cells spread evenly over `items`, the first and the last included. */
function take<T>(items: Iterable<T>, count: number): T[] {
  const all = [...items];
  if (all.length <= count || count < 2) return all.length <= count ? all : all.slice(0, 1);
  const picked = new Set<number>();
  for (let i = 0; i < count; i++) picked.add(Math.floor((i * (all.length - 1)) / (count - 1)));
  return [...picked].map((i) => all[i]!);
}

const seconds = (since: number): number => Math.round(((performance.now() - since) / 1000) * 10) / 10;

// ---------------------------------------------------------------------------------------------------------------
// The strategies phase
// ---------------------------------------------------------------------------------------------------------------

interface Context {
  readonly criteria: Criteria;
  readonly quick: boolean;
  readonly seed: bigint;
  readonly counts: Counts;
}

type Runner = (c: Collector, x: Context) => void;
const pick = <T>(x: Context, quick: T, full: T): T => (x.quick ? quick : full);

const requireCell = (run: { readonly cell: ExactCell | undefined; readonly cellId: string }): ExactCell => {
  if (run.cell === undefined) throw new Error(`${run.cellId} is a curve cell`);
  return run.cell;
};
const requireBound = (run: { readonly bound?: BoundCell | undefined; readonly cellId: string }): BoundCell => {
  if (run.bound === undefined) throw new Error(`${run.cellId} has no bound`);
  return run.bound;
};

const T46_SHARES: readonly string[] = ["10", "20", "30", "40", "45", "50", "51", "52", "53", "54", "55", "60"];

const RUNNERS: Readonly<Record<string, Runner>> = {
  "T-1": (c, x) => {
    for (const cell of pick(x, take(t1.cells(), 30), [...t1.cells()])) c.exact(t1.run(cell).cell);
    const search = t1.search(x.seed, x.counts.t1Search);
    c.exact(search.best.cell);
    c.notes.push(`${search.strategies} random six-window strategies from seed ${x.seed}; best profit before registration ${search.best.figures["profitBeforeRegistration"] ?? "n/a"}`);
  },
  "T-2": (c, x) => {
    const cells = pick(x, [...t2.cells({ depths: ["14", "136"], dragPoints: ["10"] })], [...t2.cells()]);
    for (const cell of cells) c.exact(t2.run(cell).cell);
  },
  "T-3": (c, x) => {
    // T-3's claim is "no profit at or below the published depth": the cells at the safe depth and by the makers' rule are gate rows;
    // a fixed depth beyond the cell's own safe depth is a curve cell (it shows where the claim stops, as the sweeps' windows rule does).
    const cells = pick(x, [...t3.cells({ depths: ["10", "136"], dragPoints: ["10"] })], [...t3.cells()]);
    for (const cell of cells) {
      const run = t3.run(cell);
      const beyondSafe = cell.depth.kind === "shares" && toUnits(cell.depth.shares) > toUnits(run.figures["safeDepth"] ?? "0");
      if (beyondSafe) c.curveExact(run.cell);
      else c.exact(run.cell);
    }
  },
  "T-5": (c, x) => {
    for (const cell of pick(x, take(t5.cells(), 16), [...t5.cells()])) c.exact(t5.run(cell).cell);
  },
  "T-6": (c, x) => {
    const cells = [...t6.cells()];
    // A quick run plays twelve cells inside the band (gate rows) and four outside it (curve cells), so both kinds are tested.
    const quickCells = [...take(cells.filter((cell) => inBand(cell.entryFeeRate)), 12), ...take(cells.filter((cell) => !inBand(cell.entryFeeRate)), 4)];
    for (const cell of pick(x, quickCells, cells)) {
      const run = t6.run(cell);
      if (inBand(cell.entryFeeRate)) c.exact(run.cell);
      else c.curveExact(run.cell);
    }
  },
  "T-7": (c, x) => {
    const cells = [...t7.cells()];
    // A quick run plays twelve cells inside the band (gate rows) and four outside it (curve cells), so both kinds are tested.
    const quickCells = [...take(cells.filter((cell) => inBand(cell.entryFeeRate)), 12), ...take(cells.filter((cell) => !inBand(cell.entryFeeRate)), 4)];
    for (const cell of pick(x, quickCells, cells)) {
      const run = t7.run(cell);
      if (inBand(cell.entryFeeRate)) c.exact(run.cell);
      else c.curveExact(run.cell);
    }
  },
  "T-8": (c, x) => {
    for (const [offset, beyondCap] of [[1n, false], [2n, true]] as const) {
      const search = t8.search(x.seed + offset, x.counts.t8Search, { beyondCap });
      c.exact(search.best.cell);
      c.notes.push(`${search.searches} searches from seed ${x.seed + offset} (${beyondCap ? "beyond the cap" : "same total"}); best excess over the benchmark ${search.best.figures["excessOverBenchmark"] ?? "n/a"}`);
    }
  },
  "T-21": (c, x) => {
    for (const cell of pick(x, take(t21.cells(), 12), [...t21.cells()])) {
      const run = t21.run(cell);
      c.exact(run.cell);
      // f is judged only on the option plan (see t-21.ts); the other plans keep their exact cell.
      if (cell.plan === "late-direction") c.bound(requireBound(run));
    }
  },
  "T-42": (c) => {
    for (const cell of t42.cells()) c.exact(t42.run(cell).cell);
  },
  "T-13a": (c) => {
    for (const cell of t13a.cells()) c.exact(t13a.run(cell).cell);
  },
  "T-13b": (c, x) => {
    const cells = pick(x, [...t13b.cells({ tradeShares: ["0", "14", "10000"] })], [...t13b.cells()]);
    for (const cell of cells) c.exact(t13b.run(cell).cell);
  },
  "T-15": (c, x) => {
    for (const cell of pick(x, take(t15.cells(), 15), [...t15.cells()])) c.exact(t15.run(cell).cell);
  },
  "T-31": (c, x) => {
    for (const cell of pick(x, take(t31.cells(), 10), [...t31.cells()])) c.exact(t31.run(cell).cell);
  },
  "T-39": (c, x) => {
    const { samples, crowd } = x.counts.t39;
    c.exact(t39.run(t39.extremeCell()).cell);
    for (const n of crowd) c.exact(t39.run(t39.crowdCell(n)).cell);
    const search = t39.search(x.seed + 3n, samples);
    c.exact(search.worst.cell);
    c.notes.push(`crowd cells of ${crowd.join(", ")} identities and the extreme cell; ${search.samples} random samples from seed ${x.seed + 3n}: ${search.operations} operations audited, ${search.violations} against the contract's direction, ${search.divergedSamples} samples with diverging engines, largest dust ${search.maxDustBaseUnits} base units`);
  },
  "T-9": (c, x) => {
    const cells = pick(x, [...t9.cells({ identities: [1, 10], alphas: ["0.05"], nMins: [10, 50], minFilled: ["0", "10"] })], [...t9.cells()]);
    for (const cell of cells) c.exact(t9.run(cell).cell);
  },
  "T-10": (c, x) => {
    const cells = pick(x, [...t10.cells({ honest: [3], nMins: [10], minFilled: ["0", "10"] })], [...t10.cells()]);
    for (const cell of cells) c.exact(t10.run(cell).cell);
  },
  "T-18": (c) => {
    c.bound(requireBound(t18.run(t18.gateCell())));
    c.report([...t18.cells()].length);
    c.notes.push("the break-even at each fee of the grid is a curve: reported, not judged (amendment 2)");
  },
  "T-20": (c, x) => {
    for (const cell of t20.cells(pick(x, { identities: [1, 10] }, {}))) c.exact(t20.run(cell).cell);
  },
  "T-28": (c) => {
    for (const cell of t28.cells()) c.bound(t28.run(cell).bound);
  },
  "T-30": (c) => {
    for (const cell of t30.cells()) c.exact(t30.run(cell).cell);
  },
  "T-44": (c, x) => {
    const grid = x.criteria.sweeps;
    const cells = pick(x, [...t44.cells({ minAllowances: [100], leads: [7], flows: [10, 100] })], [...t44.cells({ minAllowances: grid.minAllowanceShares.grid, leads: grid.maxFundingLeadDays.grid })]);
    for (const cell of cells) c.exact(t44.run(cell).cell);
  },
  "T-45": (c, x) => {
    for (const cell of t45.cells(pick(x, { shapes: ["equal"] as const }, {}))) c.exact(t45.run(cell).cell);
  },
  "T-46": (c, x) => {
    const shares = pick(x, ["10", "50", "60"], T46_SHARES);
    for (const base of t46.cells({ shares })) {
      // The INVALID value is the registered slash itself: the edge of the registered claim (as the OQ-29 measurement plays it).
      const registered = t46.run(base, x.criteria).figures["tenPercentOfCartelWeight"];
      if (registered === undefined) throw new Error("T-46 reports no registered slash");
      const run = t46.run({ ...base, invalidValue: registered }, x.criteria);
      if (run.role === "gate") c.exact(requireCell(run));
      else {
        const judged = judgeExactCurve(run, x.criteria);
        c.curve(run.cellId, judged.verdict, judged.reason);
      }
    }
  },
  "T-48": (c, x) => {
    const deposits = x.criteria.sweeps.minCommitDepositShares.grid;
    const cells = pick(x, [...t48.cells({ identities: [1, 10], windows: [1, 3], deposits: [deposits[0]!, "0.1"] })], [...t48.cells({ deposits })]);
    for (const cell of cells) {
      const run = t48.run(cell);
      c.bound(run.blocked);
      c.bound(run.cost);
    }
  },
};

/** The strategy ids of each phase: the rest are made in the strategies phase. */
const SWEEPS_PHASE_IDS = ["T-26", "T-49", "T-29"] as const;

export interface GateOut {
  readonly passes: boolean;
  readonly failing: readonly { readonly strategyId: string; readonly cellId: string; readonly metric?: string; readonly verdict: Verdict }[];
  readonly missing: readonly string[];
}

export const gateOut = (rows: readonly VerdictRow[], ids: readonly string[], criteria: Criteria, stamp: RegistrationStamp): GateOut => {
  const gate = gateG1(rows, ids, criteria, stamp);
  return {
    passes: gate.passes,
    failing: gate.failing.map((r) => ({ strategyId: r.strategyId, cellId: r.cellId, ...(r.metric === undefined ? {} : { metric: r.metric }), verdict: r.verdict })),
    missing: gate.missing,
  };
};

interface PhaseHeader {
  readonly phase: Phase;
  /** The scale of the run that made the file: quick or full. */
  readonly scale: Mode;
  readonly seed: string;
}

interface StrategiesPhase extends PhaseHeader {
  readonly counts: Counts;
  readonly strategies: readonly StrategyResult[];
  readonly gate: GateOut;
  readonly feeBand: typeof FEE_BAND;
  readonly sampledCells: { readonly cells: 0; readonly note: string };
  readonly seconds: number;
}

/** One strategy of the strategies phase: its gate rows and its tally. The rows are what `gateG1` reads. */
export function runStrategy(id: string, options: { readonly mode: Mode; readonly seed: bigint }, criteria: Criteria): { readonly result: StrategyResult; readonly rows: readonly VerdictRow[] } {
  const runner = RUNNERS[id];
  if (runner === undefined) throw new Error(`no runner for ${id}`);
  const x: Context = { criteria, quick: options.mode === "quick", seed: options.seed, counts: COUNTS[options.mode] };
  const begin = performance.now();
  const collector = new Collector(id, criteria);
  runner(collector, x);
  return { result: collector.result(seconds(begin)), rows: collector.rows };
}

/** Where progress lines go (stderr in the command line; nowhere in a test unless it asks). */
export type Progress = (line: string) => void;

/** The strategies the strategies phase runs, in registered order: every registered one the sweeps phase does not make. */
const strategiesPhaseIds = (criteria: Criteria): string[] => criteria.strategies.map((s) => s.id).filter((id) => !(SWEEPS_PHASE_IDS as readonly string[]).includes(id));

const SOURCE_ROOT = new URL("./", import.meta.url);
const MODEL_ROOT = new URL("../../packages/mechanism-model/src/", import.meta.url);

/** The relative module specifiers a TypeScript source imports or re-exports (`from "./x.ts"`, `import "./x.ts"`, `import("./x.ts")`). */
const relativeImports = (source: string): string[] =>
  [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((match) => match[1]!);

/**
 * The module at `start` and every module under `scripts/q13/` it imports, directly or not, found statically from the sources and
 * keyed by path under `scripts/q13/` (sorted). Imports of the model package or of Node are not followed: the model is hashed whole.
 */
function importClosure(start: readonly URL[], read: (url: URL) => Uint8Array): Map<string, Uint8Array> {
  const found = new Map<string, Uint8Array>();
  const queue = [...start];
  for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
    if (!url.href.startsWith(SOURCE_ROOT.href)) continue;
    const key = url.href.slice(SOURCE_ROOT.href.length);
    if (found.has(key)) continue;
    const bytes = read(url);
    found.set(key, bytes);
    for (const specifier of relativeImports(Buffer.from(bytes).toString("utf8"))) queue.push(new URL(specifier, url));
  }
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The hash of everything a strategy's result is made from besides the criteria: its id, the mode and seed, the counts, the fee band and
 * the decided-cell rules, the source of the runner, of the collector and of the helpers a runner reaches (the shares of T-46, the cell
 * checks, the gate), and the bytes of the strategy's module and of every module under `scripts/q13/` it imports, directly or not (T-3
 * imports T-2, T-10 imports T-9, T-45 imports T-48), the shared arenas, the harness and the model. A checkpoint made under other
 * inputs is stale. `read` is the file reader, replaceable in a test.
 */
export function strategyInputsSha256(id: string, options: { readonly mode: Mode; readonly seed: bigint }, read: (url: URL) => Uint8Array = readFileSync): string {
  const closure = importClosure(
    [
      new URL(`strategies/${id.toLowerCase()}.ts`, SOURCE_ROOT),
      ...readdirSync(new URL("strategies/", SOURCE_ROOT)).filter((name) => /^g\d-arena\.ts$/.test(name)).sort().map((name) => new URL(`strategies/${name}`, SOURCE_ROOT)),
      ...["scenarios.ts", "verdict.ts", "report.ts", "prng.ts", "stats.ts"].map((name) => new URL(name, SOURCE_ROOT)),
    ],
    read,
  );
  const files = [
    ...[...closure].map(([key, bytes]) => [key, sha256(bytes)]),
    ...readdirSync(MODEL_ROOT).filter((name) => name.endsWith(".ts")).sort().map((name) => [`model/${name}`, sha256(read(new URL(name, MODEL_ROOT)))]),
  ];
  const runner = RUNNERS[id];
  if (runner === undefined) throw new Error(`no runner for ${id}`);
  return sha256(
    JSON.stringify({
      id,
      mode: options.mode,
      seed: String(options.seed),
      counts: COUNTS[options.mode],
      feeBand: FEE_BAND,
      decided: Object.entries(DECIDED_CELLS).map(([key, patterns]) => [key, patterns.map((p) => p.source)]),
      limits: [MAX_FAILING_CELLS, MAX_UNDECIDED_LISTED, MAX_REASON],
      runner: runner.toString(),
      collector: Collector.toString(),
      take: take.toString(),
      helpers: [pick.toString(), requireCell.toString(), requireBound.toString(), gateOut.toString(), T46_SHARES],
      files,
    }),
  );
}

/** What the strategies phase keeps of one finished strategy: its tally and its gate (the rows themselves are not kept). */
interface StrategyCheckpoint {
  readonly checkpoint: "strategies";
  readonly strategyId: string;
  readonly scale: Mode;
  readonly seed: string;
  readonly inputsSha256: string;
  readonly result: StrategyResult;
  readonly gate: GateOut;
}

const checkpointPath = (out: string, id: string): string => join(out, `checkpoint-strategies-${id}.json`);

/** A file written whole: to a temporary name first and then renamed, so a stop never leaves half a file under the real name. */
function writeAtomic(path: string, text: string): void {
  const temporary = `${path}.part-${process.pid}`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

const jsonText = (data: object): string => `${JSON.stringify(data, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;

/** The checkpoint of a strategy when it is valid for this run; otherwise why it is not (a missing file is `undefined`). */
function readStrategyCheckpoint(out: string, id: string, options: { readonly mode: Mode; readonly seed: bigint }, stamp: RegistrationStamp): { readonly ok: StrategyCheckpoint } | { readonly refused: string } | undefined {
  const path = checkpointPath(out, id);
  if (!existsSync(path)) return undefined;
  let json: Partial<StrategyCheckpoint> & Partial<RegistrationStamp>;
  try {
    json = JSON.parse(readFileSync(path, "utf8")) as typeof json;
  } catch (error) {
    return { refused: `not readable (${error instanceof Error ? error.message : String(error)})` };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { refused: "not a JSON object" };
  try {
    verifyResultsHash(json, stamp);
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
  if (json.checkpoint !== "strategies" || typeof json.strategyId !== "string") return { refused: "not a strategies checkpoint" };
  if (json.strategyId !== id) return { refused: `it is for ${json.strategyId}` };
  if (json.scale !== options.mode) return { refused: `it was made in mode ${String(json.scale)}, not ${options.mode}` };
  if (json.seed !== String(options.seed)) return { refused: `it was made with seed ${String(json.seed)}, not ${String(options.seed)}` };
  if (json.inputsSha256 !== strategyInputsSha256(id, options)) return { refused: "its inputs (the strategy's code, the shared files, the counts or the rules) are not the current ones" };
  const result = json.result;
  const gate = json.gate;
  if (typeof result !== "object" || result === null || result.strategyId !== id || typeof result.cells !== "number" || typeof result.seconds !== "number" || typeof gate !== "object" || gate === null || typeof gate.passes !== "boolean" || !Array.isArray(gate.failing) || !Array.isArray(gate.missing))
    return { refused: "its result or gate is missing or malformed" };
  return { ok: json as StrategyCheckpoint };
}

/** The gate of the strategies phase from the gate of each strategy: what `gateG1` gives over all of them (a strategy's rows are its own). */
export function composeGates(gates: readonly GateOut[]): GateOut {
  const failing = gates.flatMap((g) => g.failing);
  // `gateG1` lists first the strategies with no row at all, then the bounds with no row, each in registered order.
  const missing = [...gates.flatMap((g) => g.missing.filter((m) => !m.includes(":"))), ...gates.flatMap((g) => g.missing.filter((m) => m.includes(":")))];
  return { passes: failing.length === 0 && missing.length === 0, failing, missing };
}

function strategiesPhase(options: RunAllOptions, registration: ReturnType<typeof loadRegistration>, progress: Progress): StrategiesPhase | undefined {
  const started = performance.now();
  const criteria = registration.amended;
  const ids = strategiesPhaseIds(criteria);
  const chosen = options.strategies ?? ids;
  for (const id of chosen) {
    if ((SWEEPS_PHASE_IDS as readonly string[]).includes(id)) throw new Error(`${id} is made by the sweeps phase, not the strategies phase`);
    if (!ids.includes(id)) throw new Error(`unknown strategy ${id} (${ids.join(", ")})`);
  }
  mkdirSync(options.out, { recursive: true });
  const results = new Map<string, { readonly result: StrategyResult; readonly gate: GateOut }>();
  const reused: string[] = [];
  let finished = 0;
  // Registered order, whatever order --strategies gave.
  for (const id of ids.filter((candidate) => chosen.includes(candidate))) {
    const found = readStrategyCheckpoint(options.out, id, options, registration.stamp);
    if (found !== undefined && "ok" in found) {
      results.set(id, found.ok);
      reused.push(id);
      progress(`strategies: ${id} reused from its checkpoint (made in ${found.ok.result.seconds} s)`);
      continue;
    }
    if (found !== undefined) progress(`strategies: ${id} checkpoint refused: ${found.refused}; the strategy runs again`);
    const done = runStrategy(id, options, criteria);
    const made = { result: done.result, gate: gateOut(done.rows, [id], criteria, registration.stamp) };
    const checkpoint: StrategyCheckpoint = { checkpoint: "strategies", strategyId: id, scale: options.mode, seed: String(options.seed), inputsSha256: strategyInputsSha256(id, options), ...made };
    writeAtomic(checkpointPath(options.out, id), jsonText(stampResults(checkpoint, registration.stamp)));
    results.set(id, made);
    finished += 1;
    progress(`strategies: ${id} done in ${done.result.seconds} s (${finished + reused.length} of ${chosen.length}, ${Math.round(seconds(started))} s elapsed)`);
  }
  if (reused.length > 0) progress(`checkpoints: ${reused.length} of ${ids.length} strategies reused (${reused.join(", ")})`);
  // The phase file needs all 24: those made elsewhere (another process) count when their checkpoints are valid.
  const all: { readonly result: StrategyResult; readonly gate: GateOut }[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const have = results.get(id);
    if (have !== undefined) {
      all.push(have);
      continue;
    }
    const found = readStrategyCheckpoint(options.out, id, options, registration.stamp);
    if (found !== undefined && "ok" in found) all.push(found.ok);
    else missing.push(id);
  }
  if (missing.length > 0) {
    progress(`checkpoints: ${all.length} of ${ids.length} strategies exist; phase-strategies.json is written when all ${ids.length} do (missing: ${missing.join(", ")})`);
    // A phase file an earlier run left is no longer the whole of this run's checkpoints: remove it, so `--phases summary` cannot read it.
    const old = join(options.out, "phase-strategies.json");
    if (existsSync(old)) {
      rmSync(old);
      progress("checkpoints: phase-strategies.json removed (an earlier run left it, and the strategies phase is not complete)");
    }
    return undefined;
  }
  return {
    phase: "strategies",
    scale: options.mode,
    seed: String(options.seed),
    counts: COUNTS[options.mode],
    strategies: all.map((a) => a.result),
    gate: composeGates(all.map((a) => a.gate)),
    feeBand: FEE_BAND,
    sampledCells: { cells: 0, note: "no scripted strategy has a per-seed excess series: every cell is exact, the random searches judge the best cell they found, and the seed ladder and K are unused" },
    // The time the strategies took, over every process that ran them (a resumed run keeps the time of the strategies it reused).
    seconds: Math.round(all.reduce((sum, a) => sum + a.result.seconds, 0) * 10) / 10,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The sweeps phase (with the open-question measurements)
// ---------------------------------------------------------------------------------------------------------------

export interface OqDecision {
  readonly basis: "held";
  readonly confirmsE: boolean;
  readonly disclosedEdgeCases: readonly string[];
}

/**
 * OQ-29 on the basis the user chose (2026-12-04): (e) is confirmed when the held-stake basis fails nowhere but the one disclosed
 * edge case (the T-46 50% equal-stake cell, one juror of granularity). A failure anywhere else is not confirmed.
 */
export function decideOq29(held: { readonly failing: readonly string[] }): OqDecision {
  const edge: string = USER_DECISIONS.oq29.edgeCase;
  return { basis: "held", confirmsE: held.failing.every((cell) => cell === edge), disclosedEdgeCases: held.failing.filter((cell) => cell === edge) };
}

export interface PickOut {
  readonly parameter: string;
  readonly oq: string;
  readonly status: string;
  readonly value: string | undefined;
  readonly unit: string;
  readonly basis: string;
  readonly note?: string;
}

interface SweepsPhase extends PhaseHeader {
  readonly strategies: readonly StrategyResult[];
  readonly gate: GateOut;
  readonly picks: readonly PickOut[];
  readonly phiMaxAlternative: { readonly phi: string; readonly sqrtPhiPoints: string; readonly honestKeep: string; readonly failingCells: number; readonly allNetsNegative: boolean } | undefined;
  readonly measurements: {
    readonly confirmed: Readonly<Record<string, boolean | undefined>>;
    readonly oq29: OqDecision & { readonly heldVerdict: Verdict; readonly lossBasisVerdict: Verdict; readonly t46Fails: readonly string[] };
  };
  readonly tableSha256: Readonly<Record<string, string>>;
  readonly seconds: number;
}

const sha256 = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

function sweepsPhase(options: RunAllOptions, registration: ReturnType<typeof loadRegistration>, write: (name: string, text: string) => void): SweepsPhase {
  const started = performance.now();
  const criteria = registration.amended;
  const quick = options.mode === "quick";
  const sweeps: SweepReport = runSweeps(criteria, quick ? QUICK_OPTIONS : {});
  const measurements: MeasurementReport = runMeasurements(criteria, registration.criteria, { sweeps, ...(quick ? QUICK_MEASUREMENTS : {}) });
  const sweepsText = renderSweepReport(sweeps);
  const measurementsText = renderMeasurements(measurements);
  write("sweeps.md", sweepsText);
  write("measurements.md", measurementsText);

  // T-26 and T-49: their gate objects are the sweeps' own (phi at each pick, the picked reveal phase, the agents' margin and resends).
  const rows: VerdictRow[] = [];
  const results: StrategyResult[] = [];
  const reveal = sweeps.reveal;
  const gateFor = (id: "T-26" | "T-49", run: (c: Collector) => void): void => {
    const begin = performance.now();
    const collector = new Collector(id, criteria);
    run(collector);
    collector.notes.push(`gate cells at the sweeps' picks (${reveal.revealHours === undefined ? "no reveal phase passes" : `${reveal.revealHours}-hour reveal phase`}); the curves are in sweeps.md`);
    rows.push(...collector.rows);
    results.push(collector.result(seconds(begin)));
  };
  gateFor("T-26", (c) => {
    for (const gate of reveal.t26Gates) c.bound(requireBound(t26.run(t26.gateCell(gate, { retryMinutes: reveal.retryMinutes }), gate)));
  });
  gateFor("T-49", (c) => {
    for (const gate of reveal.t49Gates) for (const dropProbability of t49.grid.dropProbability) c.bound(requireBound(t49.run(t49.gateCell(gate, { dropProbability }), gate)));
  });

  // T-29: re-judged by the OQ-29 measurement on the held-stake basis.
  const oq29 = measurements.rows["OQ-29"].result;
  const begin29 = performance.now();
  const c29 = new Collector("T-29", criteria);
  for (const row of oq29.t29) if (row.basis === USER_DECISIONS.oq29.basis) c29.add(row.judged);
  c29.notes.push("the held-stake basis rows of the OQ-29 measurement, both rule sets; the loss basis stays in measurements.md");
  rows.push(...c29.rows);
  results.push(c29.result(seconds(begin29)));

  const decision = decideOq29(oq29.bases.held);
  const confirmed: Record<string, boolean | undefined> = {};
  for (const [oq, row] of Object.entries(measurements.rows)) if (oq !== "OQ-18") confirmed[oq] = oq === "OQ-29" ? decision.confirmsE : row.confirmed;
  const alt = sweeps.entryFee.alternative;
  return {
    phase: "sweeps",
    scale: options.mode,
    seed: String(options.seed),
    strategies: results,
    gate: gateOut(rows, SWEEPS_PHASE_IDS, criteria, registration.stamp),
    picks: sweeps.picks.map((p) => ({ parameter: p.parameter, oq: p.oq, status: p.status, value: p.value, unit: p.unit, basis: p.basis, ...(p.note === undefined ? {} : { note: p.note }) })),
    phiMaxAlternative:
      alt === undefined
        ? undefined
        : { phi: alt.phi, sqrtPhiPoints: alt.sqrtPhiPoints, honestKeep: ratioText(alt.honestKeep.mul(Rational.of(100n)), 2), failingCells: alt.failing.length, allNetsNegative: alt.allNetsNegative },
    measurements: {
      confirmed,
      oq29: { ...decision, heldVerdict: oq29.bases.held.verdict, lossBasisVerdict: oq29.bases.loss.verdict, t46Fails: oq29.t46Fails.map((r) => `${r.cartelShare}%`) },
    },
    tableSha256: { "sweeps.md": sha256(sweepsText), "measurements.md": sha256(measurementsText) },
    seconds: seconds(started),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The sponsor phase
// ---------------------------------------------------------------------------------------------------------------

interface SponsorRow {
  readonly id: string;
  readonly world: string;
  readonly worstCase: string;
  readonly expectedCost: string;
  readonly standardError: string;
  readonly expectedNet: string;
  readonly expectedBurn: string;
}

interface SponsorPhase extends PhaseHeader {
  readonly windows: number;
  readonly paths: number;
  readonly rain: { readonly yesCost: string; readonly noCost: string; readonly expectedCost: string; readonly worstCase: string };
  readonly scenarios: readonly SponsorRow[];
  readonly costTableRows: number;
  readonly tableSha256: Readonly<Record<string, string>>;
  readonly seconds: number;
}

function sponsorPhase(options: RunAllOptions, registration: ReturnType<typeof loadRegistration>, write: (name: string, text: string) => void): SponsorPhase {
  const started = performance.now();
  const quick = options.mode === "quick";
  const windows = quick ? 3 : 18;
  const paths = quick ? 4 : 300;
  const seed = options.seed;
  const rain = rainExample();
  const lines: string[] = ["## The rain example", "", renderRainExample(rain)];
  const scenarios: SponsorRow[] = [];
  for (const world of ["martingale", "revelation"] as const) {
    const results: ScenarioResult[] = SCENARIOS.map((s) => runScenario(s, { world, windows, paths, seed }));
    lines.push("", `## Six scenarios, ${world} world (${windows} windows${world === "martingale" ? `, ${paths} sampled paths, seed ${seed}` : ""})`, "", renderScenarioTable(results));
    for (const r of results)
      scenarios.push({ id: r.scenario.id, world, worstCase: exactText(r.worstCase), expectedCost: figure(r.expected.cost, 4), standardError: r.standardError.cost.toFixed(2), expectedNet: figure(r.expected.net, 4), expectedBurn: figure(r.expected.burn, 4) });
  }
  const grid = registration.amended.sweeps.entryFeeRate.grid;
  const table = costTable({
    base: SCENARIOS[0]!,
    forecasters: quick ? [1, 2] : [1, 2, 5, 10],
    edges: quick ? ["3", "5"] : ["2", "3", "5", "7", "10"],
    entryFees: quick ? grid.slice(0, 2) : grid,
    windows,
    paths,
    seed,
  });
  lines.push("", `## Cost against forecasters, edge and entry fee (scenario A around, ${windows} windows, ${paths} sampled paths)`, "", renderCostTable(table));
  const text = lines.join("\n");
  write("sponsor-cost.md", text);
  return {
    phase: "sponsor",
    scale: options.mode,
    seed: String(seed),
    windows,
    paths,
    rain: { yesCost: exactText(rain.yes.cost), noCost: exactText(rain.no.cost), expectedCost: exactText(rain.expected.cost), worstCase: exactText(rain.worstCase) },
    scenarios,
    costTableRows: table.length,
    tableSha256: { "sponsor-cost.md": sha256(text) },
    seconds: seconds(started),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The invariants phase (G3)
// ---------------------------------------------------------------------------------------------------------------

interface RanInvariants {
  readonly scenarios: number;
  readonly seed: string;
  readonly digest: string;
  readonly steps: number;
  readonly belowFloor: readonly string[];
  readonly floor: number;
  readonly divergenceClasses: Readonly<Record<string, number>>;
  /** The scenarios in which the exact engine stopped following after a divergence: their drift checks are skipped. */
  readonly divergedScenarios?: number;
  /** The `addEscrow:InvalidAllowance>ok` occurrences whose step-rounding cause was verified (an occurrence that fails the check has a class of its own and fails the run). */
  readonly stepEdgesVerified?: number;
  /** The harness's own verdict (`exitVerdict` of run-invariants.ts), plus the comparison with the recorded run when it applies. */
  readonly exitCode: number;
  readonly messages: readonly string[];
  /** Set only for the recorded run's own size and seed (10^6 scenarios, seed 1, at Q13_PARAMS): did the digest come out the same? */
  readonly matchesRecordedDigest?: boolean;
  /** Where the params came from (`Q13_PARAMS`, or the sweeps' `picks`) and the ten fields the run used, as base-unit text (see `paramsStrings`). */
  readonly paramsSource: "Q13_PARAMS" | "picks";
  readonly params: Readonly<Record<string, string>>;
}

interface InvariantsPhase extends PhaseHeader {
  /** `recorded`: the 10^6 run is reused and nothing is started; `run`: this run made `ran`. */
  readonly mode: "recorded" | "run";
  readonly recorded: typeof RECORDED_INVARIANT_RUN;
  readonly ran?: RanInvariants;
  readonly q13Params: Readonly<Record<string, string>>;
  readonly seconds: number;
}

/** The ten generation fields a run at the picks takes from them (the other fields of the params stay `Q13_PARAMS`'s). */
const PICKED_FIELDS = [
  "minEntryFeeWad",
  "maxEntryFeeWad",
  "forecastCommitSeconds",
  "forecastRevealSeconds",
  "maxWindows",
  "minAllowanceStepBps",
  "minAllowance",
  "maxFundingLead",
  "minEscrowAdd",
  "minCommitDeposit",
] as const satisfies readonly (keyof BountyParams)[];

/** The ten fields of `params` as text (base units, seconds, basis points, windows): what a phase file records and the comparison reads. */
export const paramsStrings = (params: BountyParams): Record<string, string> => Object.fromEntries(PICKED_FIELDS.map((field) => [field, String(params[field])]));

const q13ParamsOf = (): Record<string, string> => paramsStrings(Q13_PARAMS);

/**
 * `Q13_PARAMS` overridden by the ten picks (decimal text in the picks' own units, as `paramsComparison` reads them: shares to base
 * units, days to seconds, a 0 deposit as one base unit). A pick that is missing, or has no value, refuses the run.
 */
export function picksParams(picks: readonly PickOut[]): BountyParams {
  const picked = pickedStrings(picks);
  const over: Record<string, bigint> = {};
  for (const field of PICKED_FIELDS) {
    const text = picked[field];
    if (text === undefined || text === "none") throw new Error(`pick ${field} is missing from phase-sweeps.json: a run at the picks needs all ten`);
    if (!/^\d+$/.test(text)) throw new Error(`pick ${field} is not a whole number of its unit (${text})`);
    over[field] = BigInt(text);
  }
  return { ...Q13_PARAMS, ...over };
}

/** How often (in scenarios) a `--invariants` run reports its progress, as `pnpm q13:invariants` does. */
const INVARIANT_PROGRESS_EVERY = 10_000;

/**
 * The message when a run is the recorded run's own size and seed (it runs at Q13_PARAMS, as the recorded one did) and its digest differs.
 * Undefined when the run is not comparable or the digest is the same.
 */
export function recordedDigestMismatch(report: { readonly scenarios: number; readonly seed: bigint; readonly digest: string }): string | undefined {
  const r = RECORDED_INVARIANT_RUN;
  if (report.scenarios !== r.scenarios || String(report.seed) !== r.seed || report.digest === r.digest) return undefined;
  return `the digest ${report.digest} differs from the recorded ${r.digest} of the same ${r.scenarios} scenarios and seed ${r.seed} at ${r.params} (commit ${r.recordedAtCommit}): the harness or the model changed since the recorded run`;
}

/** What an `--invariants N --resume` run keeps: the run's identity (seed, size, params, code) and its state after `state.done` scenarios. */
interface InvariantsCheckpoint {
  readonly checkpoint: "invariants";
  readonly scale: Mode;
  readonly seed: string;
  readonly scenarios: number;
  readonly paramsSource: "Q13_PARAMS" | "picks";
  readonly params: Readonly<Record<string, string>>;
  readonly inputsSha256: string;
  readonly state: RunState;
}

const INVARIANTS_CHECKPOINT = "checkpoint-invariants.json";

/** The hash of what the invariant run is made from: the harness, the generator's stream and the model. */
export function invariantsInputsSha256(): string {
  const files = [
    ...["scenarios.ts", "prng.ts"].map((name) => new URL(name, SOURCE_ROOT)),
    ...readdirSync(MODEL_ROOT).filter((name) => name.endsWith(".ts")).sort().map((name) => new URL(name, MODEL_ROOT)),
  ].map((url) => [url.href.slice(url.href.lastIndexOf("/") + 1), sha256(readFileSync(url))]);
  return sha256(JSON.stringify(files));
}

/** The state to go on from, when the file holds a checkpoint of this very run; otherwise why not (a missing file is `undefined`). */
function readInvariantsCheckpoint(
  out: string,
  run: { readonly mode: Mode; readonly seed: bigint; readonly scenarios: number; readonly paramsSource: "Q13_PARAMS" | "picks"; readonly params: Readonly<Record<string, string>> },
  stamp: RegistrationStamp,
): { readonly ok: RunState } | { readonly refused: string } | undefined {
  const path = join(out, INVARIANTS_CHECKPOINT);
  if (!existsSync(path)) return undefined;
  let json: Partial<InvariantsCheckpoint> & Partial<RegistrationStamp>;
  try {
    json = JSON.parse(readFileSync(path, "utf8")) as typeof json;
  } catch (error) {
    return { refused: `not readable (${error instanceof Error ? error.message : String(error)})` };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { refused: "not a JSON object" };
  try {
    verifyResultsHash(json, stamp);
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
  if (json.checkpoint !== "invariants") return { refused: "not an invariants checkpoint" };
  if (json.scale !== run.mode) return { refused: `it was made in mode ${String(json.scale)}, not ${run.mode}` };
  if (json.seed !== String(run.seed)) return { refused: `it was made with seed ${String(json.seed)}, not ${String(run.seed)}` };
  if (json.scenarios !== run.scenarios) return { refused: `it is for ${String(json.scenarios)} scenarios, not ${run.scenarios}` };
  if (json.paramsSource !== run.paramsSource) return { refused: `it was made at ${String(json.paramsSource)}, not ${run.paramsSource}` };
  if (JSON.stringify(json.params) !== JSON.stringify(run.params)) return { refused: "its params are not the run's params" };
  if (json.inputsSha256 !== invariantsInputsSha256()) return { refused: "its inputs (the harness, the generator or the model) are not the current ones" };
  try {
    return { ok: checkedResume(json.state as RunState, { seed: run.seed, scenarios: run.scenarios }, 0) };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
}

function invariantsPhase(options: RunAllOptions, progress: Progress, runner: typeof runInvariantScenarios, stamp: RegistrationStamp, checkpointEvery: number): InvariantsPhase {
  const started = performance.now();
  const base = { phase: "invariants" as const, seed: String(options.seed), scale: options.mode, recorded: RECORDED_INVARIANT_RUN, q13Params: q13ParamsOf() };
  if (options.invariants === 0) return { ...base, mode: "recorded", seconds: seconds(started) };
  // At the picks: read them from the sweeps' phase file (checked like the summary checks it) before anything is started.
  const params = options.invariantsParams === "picks" ? picksParams(readPhase<SweepsPhase>(options.out, "sweeps", options, stamp).picks) : undefined;
  const identity = { mode: options.mode, seed: options.seed, scenarios: options.invariants, paramsSource: params === undefined ? ("Q13_PARAMS" as const) : ("picks" as const), params: paramsStrings(params ?? Q13_PARAMS) };
  let resume: RunState | undefined;
  if (options.resume === true) {
    const found = readInvariantsCheckpoint(options.out, identity, stamp);
    if (found !== undefined && "ok" in found) {
      resume = found.ok;
      progress(`invariants: resuming from the checkpoint at ${resume.done} of ${options.invariants} scenarios`);
    } else if (found !== undefined) progress(`invariants: checkpoint refused: ${found.refused}; the run starts from zero`);
  }
  const report: RunReport = runner({
    scenarios: options.invariants,
    seed: options.seed,
    ...(params === undefined ? {} : { params }),
    progressEvery: INVARIANT_PROGRESS_EVERY,
    onProgress: (done) => progress(`invariants: ${progressLine(done, options.invariants, (performance.now() - started) / 1000)}`),
    ...(options.resume === true
      ? {
          checkpointEvery,
          onCheckpoint: (state: RunState) => {
            const checkpoint: InvariantsCheckpoint = { checkpoint: "invariants", scale: options.mode, seed: String(options.seed), scenarios: options.invariants, paramsSource: identity.paramsSource, params: identity.params, inputsSha256: invariantsInputsSha256(), state };
            writeAtomic(join(options.out, INVARIANTS_CHECKPOINT), jsonText(stampResults(checkpoint, stamp)));
          },
        }
      : {}),
    ...(resume === undefined ? {} : { resume }),
  });
  const verdict = exitVerdict(report, params);
  // The recorded run was at Q13_PARAMS: another params gives another stream, so its digest is not compared.
  const mismatch = params === undefined ? recordedDigestMismatch(report) : undefined;
  const comparable = params === undefined && report.scenarios === RECORDED_INVARIANT_RUN.scenarios && String(report.seed) === RECORDED_INVARIANT_RUN.seed;
  return {
    ...base,
    mode: "run",
    ran: {
      scenarios: report.scenarios,
      seed: String(report.seed),
      digest: report.digest,
      steps: report.steps,
      belowFloor: report.belowFloor,
      floor: report.floor,
      divergenceClasses: report.divergence.classes,
      divergedScenarios: report.divergence.scenarios,
      stepEdgesVerified: report.divergence.stepEdgesVerified,
      exitCode: mismatch === undefined ? verdict.code : 1,
      messages: mismatch === undefined ? verdict.messages : [...verdict.messages, mismatch],
      ...(comparable ? { matchesRecordedDigest: mismatch === undefined } : {}),
      paramsSource: params === undefined ? "Q13_PARAMS" : "picks",
      params: paramsStrings(params ?? Q13_PARAMS),
    },
    seconds: seconds(started),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The summary
// ---------------------------------------------------------------------------------------------------------------

export interface SummaryStrategy extends StrategyResult {
  readonly expectedClass: string;
  readonly disposition: string;
  /** Gate rows not passing outside the decided cells (`undecidedCells`, or derived from the listed cells in an older phase file). */
  readonly undecidedNotPassing: number;
  /** Not-passing gate rows the summary could not check because an older phase file listed only part of them. */
  readonly unchecked: number;
}

export interface DecisionRow {
  readonly parameter: string;
  readonly approved: string;
  readonly picked: string;
  readonly agrees: boolean;
  readonly note: string;
}

export interface ParamsRow {
  readonly field: string;
  readonly q13Params: string;
  readonly picked: string;
  readonly equal: boolean;
}

export interface Summary {
  readonly schemaVersion: 1;
  readonly criteriaSha256: string;
  readonly amendmentsSha256: string;
  readonly mode: Mode;
  readonly seed: string;
  readonly digest: string;
  readonly strategies: readonly SummaryStrategy[];
  readonly g1: { readonly passes: boolean; readonly failing: readonly string[]; readonly undecided: readonly string[]; readonly missing: readonly string[]; readonly feeBand: typeof FEE_BAND; readonly feeBandAgreesWithPicks: boolean; readonly sampledCells: number };
  readonly picks: readonly PickOut[];
  readonly decisions: readonly DecisionRow[];
  readonly sweeps: { readonly phiMaxAlternative: SweepsPhase["phiMaxAlternative"] };
  readonly measurements: SweepsPhase["measurements"];
  readonly sponsor: Pick<SponsorPhase, "rain" | "scenarios" | "windows" | "paths">;
  readonly invariants: { readonly mode: "recorded" | "run"; readonly recorded: typeof RECORDED_INVARIANT_RUN; readonly ran?: InvariantsPhase["ran"]; readonly paramsComparison: readonly ParamsRow[]; readonly runAtPicks: boolean };
  readonly counts: Counts;
  readonly seconds: { readonly strategies: number; readonly sweeps: number; readonly sponsor: number; readonly invariants: number; readonly total: number };
}

const csvCell = (text: string): string => (/[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

function readPhase<T extends PhaseHeader>(dir: string, phase: Exclude<Phase, "summary">, options: RunAllOptions, stamp: RegistrationStamp): T {
  const name = `phase-${phase}.json`;
  const path = join(dir, name);
  if (!existsSync(path)) throw new Error(`${name} is missing in ${dir}: run the ${phase} phase first`);
  const json = JSON.parse(readFileSync(path, "utf8")) as T & Partial<RegistrationStamp>;
  try {
    verifyResultsHash(json, stamp);
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json.scale !== options.mode || json.seed !== String(options.seed)) throw new Error(`${name} was made in mode ${json.scale} with seed ${json.seed}, not ${options.mode} with seed ${options.seed}`);
  return json;
}

/** Canonical JSON: sorted keys, bigint as text, and no `seconds` (wall-clock times are not part of the digest). */
function canonical(value: unknown): string {
  const strip = (v: unknown): unknown => {
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(strip);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) if (key !== "seconds") out[key] = strip((v as Record<string, unknown>)[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(strip(value));
}

/** The ten picks as `paramsStrings` writes a params: base units, seconds, basis points; "none" for a pick that is missing or has no value. */
function pickedStrings(picks: readonly PickOut[]): Record<string, string> {
  const value = (parameter: string): string | undefined => picks.find((p) => p.parameter === parameter)?.value;
  const units = (text: string | undefined): string => (text === undefined ? "none" : toUnits(text).toString());
  const seconds = (text: string | undefined, per: number): string => (text === undefined ? "none" : String(Number(text) * per));
  return {
    minEntryFeeWad: units(value("minEntryFeeWad")),
    maxEntryFeeWad: units(value("maxEntryFeeWad")),
    forecastCommitSeconds: value("forecastCommitSeconds") ?? "none",
    forecastRevealSeconds: value("forecastRevealSeconds") ?? "none",
    maxWindows: value("maxWindows") ?? "none",
    minAllowanceStepBps: value("minAllowanceStepBps") ?? "none",
    minAllowance: units(value("minAllowance")),
    maxFundingLead: seconds(value("maxFundingLead"), 86_400),
    minEscrowAdd: units(value("minEscrowAdd")),
    // "0" is one base unit in the grid.
    minCommitDeposit: value("minCommitDeposit") === undefined ? "none" : (toUnits(value("minCommitDeposit")!) === 0n ? 1n : toUnits(value("minCommitDeposit")!)).toString(),
  };
}

export function paramsComparison(picks: readonly PickOut[], q13: Readonly<Record<string, string>>): ParamsRow[] {
  const picked = pickedStrings(picks);
  return Object.keys(q13).map((field) => ({ field, q13Params: q13[field]!, picked: picked[field]!, equal: q13[field] === picked[field] }));
}

const header = (stamp: RegistrationStamp, options: RunAllOptions, comment: "md" | "csv"): string =>
  comment === "md"
    ? `---\ncriteriaSha256: ${stamp.criteriaSha256}\namendmentsSha256: ${stamp.amendmentsSha256}\nmode: ${options.mode}\nseed: ${options.seed}\n---\n\n`
    : `# criteriaSha256: ${stamp.criteriaSha256}\n# amendmentsSha256: ${stamp.amendmentsSha256}\n# mode: ${options.mode}, seed: ${options.seed}\n`;

function summaryPhase(options: RunAllOptions, registration: ReturnType<typeof loadRegistration>, write: (name: string, text: string) => void): Summary {
  const stamp = registration.stamp;
  const s = readPhase<StrategiesPhase>(options.out, "strategies", options, stamp);
  const w = readPhase<SweepsPhase>(options.out, "sweeps", options, stamp);
  const p = readPhase<SponsorPhase>(options.out, "sponsor", options, stamp);
  const i = readPhase<InvariantsPhase>(options.out, "invariants", options, stamp);
  const criteria = registration.amended;

  const byId = new Map([...s.strategies, ...w.strategies].map((r) => [r.strategyId, r]));
  const strategies: SummaryStrategy[] = criteria.strategies.map((registered) => {
    const result = byId.get(registered.id);
    if (result === undefined) throw new Error(`no verdict row for ${registered.id}: its phase file does not carry it`);
    // A FAIL is decided only at the decided cells: a failing cell anywhere else leaves the strategy undecided.
    const undecidedNotPassing = result.undecidedCells ?? result.failingCells.filter((cell) => !isDecidedCell(registered.id, cell.cellId)).length;
    const unchecked = result.undecidedCells === undefined ? Math.max(0, result.notPassing - result.failingCells.length) : 0;
    const decided = result.verdict === "FAIL" && undecidedNotPassing === 0 ? DECIDED[registered.id] : undefined;
    const outside = result.notPassing > 0 && undecidedNotPassing > 0 ? `${undecidedNotPassing} of ${result.notPassing} not-passing cells are outside the decided cells${DECIDED_CELLS[registered.id] === undefined ? "" : " (DECIDED_CELLS)"}: ${result.failingCells.find((cell) => !isDecidedCell(registered.id, cell.cellId))?.cellId ?? "none listed"}` : "";
    return { ...result, expectedClass: strategyOf(criteria, registered.id).expectedClass, disposition: decided ?? (outside === "" ? AMENDED[registered.id] ?? "" : `UNDECIDED: ${outside}`), undecidedNotPassing, unchecked };
  });

  const failingIds = new Set([...s.gate.failing, ...w.gate.failing].map((r) => r.strategyId));
  const failing = strategies.map((r) => r.strategyId).filter((id) => failingIds.has(id));
  const undecided = failing.filter((id) => DECIDED[id] === undefined || strategies.find((r) => r.strategyId === id)!.undecidedNotPassing > 0);
  const missing = [...s.gate.missing, ...w.gate.missing];
  const picks = w.picks;
  const pick = (parameter: string) => picks.find((q) => q.parameter === parameter);
  const bandAgrees = pick("minEntryFeeWad")?.value === FEE_BAND.min && pick("maxEntryFeeWad")?.value === FEE_BAND.max && (s.feeBand === undefined || (s.feeBand.min === FEE_BAND.min && s.feeBand.max === FEE_BAND.max));
  if (!bandAgrees) {
    // T-6 and T-7 split their cells into gate rows and curve cells by FEE_BAND: against another band the table would be wrong, so none is made.
    const text = `The fee band T-6 and T-7 were split by [${FEE_BAND.min}, ${FEE_BAND.max}] is not the band the sweeps picked [${pick("minEntryFeeWad")?.value ?? "none"}, ${pick("maxEntryFeeWad")?.value ?? "none"}]. Change FEE_BAND in run-all.ts (a decision, not a fix) and run the strategies phase again.`;
    write("verdicts.md", ["# Q13 scripted run: NOT MADE", "", `**FEE BAND MISMATCH.** ${text}`].join("\n"));
    throw new Error(`fee band mismatch: ${text}`);
  }

  const decisions: DecisionRow[] = [
    {
      parameter: "maxEntryFeeWad",
      approved: USER_DECISIONS.phiMax.approved,
      picked: pick("maxEntryFeeWad")?.value ?? "none",
      agrees: pick("maxEntryFeeWad")?.value === USER_DECISIONS.phiMax.approved,
      note: `phi_max stays ${USER_DECISIONS.phiMax.approved}; ${USER_DECISIONS.phiMax.option} is an option: it is excluded only by the 2-point T-7 cells, a benchmark artifact (the all-honest fair-share profile itself loses money there); honest forecasters keep ${w.phiMaxAlternative?.honestKeep ?? "n/a"}% there`,
    },
    ...(Object.entries(USER_DECISIONS.proposals) as [string, string][]).map(([parameter, approved]) => ({ parameter, approved, picked: pick(parameter)?.value ?? "none", agrees: pick(parameter)?.value === approved, note: "approved by the user, 2026-12-04" })),
  ];

  const comparison = paramsComparison(picks, i.q13Params);
  // At the picks only when a run was made and every field of the params it used equals the pick (a phase file without params is not).
  const runAtPicks = i.ran?.params !== undefined && paramsComparison(picks, i.ran.params).every((row) => row.equal);
  const seconds_ = { strategies: s.seconds, sweeps: w.seconds, sponsor: p.seconds, invariants: i.seconds, total: Math.round((s.seconds + w.seconds + p.seconds + i.seconds) * 10) / 10 };
  const body = {
    schemaVersion: 1 as const,
    mode: options.mode,
    seed: String(options.seed),
    strategies,
    g1: { passes: s.gate.passes && w.gate.passes && failing.length === 0 && missing.length === 0, failing, undecided, missing, feeBand: FEE_BAND, feeBandAgreesWithPicks: bandAgrees, sampledCells: s.sampledCells.cells },
    picks,
    decisions,
    sweeps: { phiMaxAlternative: w.phiMaxAlternative },
    measurements: w.measurements,
    sponsor: { rain: p.rain, scenarios: p.scenarios, windows: p.windows, paths: p.paths },
    invariants: { mode: i.mode, recorded: i.recorded, ...(i.ran === undefined ? {} : { ran: i.ran }), paramsComparison: comparison, runAtPicks },
    counts: s.counts,
    seconds: seconds_,
  };
  // The digest covers every phase file (without times) and the tables' hashes: the same seed and mode give the same digest.
  const digest = sha256(canonical({ strategies: s, sweeps: w, sponsor: p, invariants: i, summary: { ...body, seconds: undefined } }));
  const summary: Summary = { ...stampResults({ ...body, digest }, stamp) } as unknown as Summary;

  // The tables.
  const lines = ["# Q13 scripted run: the verdict of each strategy", "", `Mode ${options.mode}, seed ${options.seed}, digest ${digest}. A strategy's verdict is the worst verdict over its gate rows (plan 1.3); expected class from criteria.json.`, ""];
  lines.push("| Strategy | Verdict | Expected class | Cells | Not passing | Curve cells | Curve not passing | Seconds | Disposition |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of strategies) lines.push(`| ${r.strategyId} | ${r.verdict} | ${r.expectedClass} | ${r.cells} | ${r.notPassing} | ${r.curveCells} | ${r.curveNotPassing} | ${r.seconds} | ${r.disposition} |`);
  const withCurveFails = strategies.filter((r) => r.curveNotPassing > 0);
  lines.push("", "## Curve cells that do not pass", "", "A curve cell is judged and counted and is never a gate row: it shows where a claim stops (a fixed depth beyond the safe depth, an entry fee outside the picked band, a cartel the registered slash does not cover). A strategy's verdict above does not include them.", "");
  if (withCurveFails.length === 0) lines.push("None.");
  for (const r of withCurveFails) {
    const listed = (r.curveFailingCells ?? []).slice(0, 5).map((cell) => `${cell.cellId} (${cell.verdict})`);
    lines.push(`- ${r.strategyId}: ${r.curveNotPassing} of ${r.curveCells} curve cells do not pass (${CURVE_MEANING[r.strategyId] ?? "outside its gate rows"})${listed.length === 0 ? "" : `; for example ${listed.join("; ")}`}`);
  }
  const unchecked = strategies.filter((r) => r.unchecked > 0);
  for (const r of unchecked) lines.push("", `Not checked: ${r.strategyId} has ${r.unchecked} not-passing cells its phase file does not list (made before the decided-cell check); the ${r.failingCells.length} listed are checked.`);
  lines.push("", `Gate G1 (scripted part): ${summary.g1.passes ? "passes" : "does not pass"}; failing strategies ${failing.length === 0 ? "none" : failing.join(", ")}; undecided ${undecided.length === 0 ? "none" : undecided.join(", ")}; missing ${missing.length === 0 ? "none" : missing.join(", ")}.`);
  lines.push("A FAIL kept by the user's decision is still a FAIL of the gate: the user decides what it means.", "", `Sampled cells: ${s.sampledCells.cells}. ${s.sampledCells.note}.`);
  lines.push("", "## Verdict counts per strategy", "", `| Strategy | ${VERDICTS.join(" | ")} |`, `|${" --- |".repeat(VERDICTS.length + 1)}`);
  for (const r of strategies) lines.push(`| ${r.strategyId} | ${VERDICTS.map((v) => r.counts[v]).join(" | ")} |`);
  lines.push("", "## Notes", "");
  for (const r of strategies) for (const note of r.notes) lines.push(`- ${r.strategyId}: ${note}`);
  lines.push("", "## Decisions applied", "", "| Parameter | Approved | Picked | Agrees | Note |", "| --- | --- | --- | --- | --- |");
  for (const d of decisions) lines.push(`| ${d.parameter} | ${d.approved} | ${d.picked} | ${d.agrees} | ${d.note} |`);
  const oq = w.measurements.oq29;
  lines.push("", `OQ-29 on the ${oq.basis}-stake basis: (e) confirmed ${oq.confirmsE}; disclosed edge cases ${oq.disclosedEdgeCases.join("; ") || "none"}; raw held-stake verdict ${oq.heldVerdict}, loss-basis verdict ${oq.lossBasisVerdict}.`);
  write("verdicts.md", lines.join("\n"));

  const csv = ["strategy,cell,metric,verdict,reason"];
  let truncated = 0;
  for (const r of strategies) {
    for (const cell of r.failingCells) csv.push([r.strategyId, cell.cellId, cell.metric ?? "", cell.verdict, cell.reason].map(csvCell).join(","));
    truncated += r.notPassing - r.failingCells.length;
  }
  if (truncated > 0) csv.push(`# ${truncated} more not-passing cells are counted in summary.json and not listed (at most ${MAX_FAILING_CELLS} per strategy)`);
  write("not-passing.csv", csv.join("\n"));

  const inv = ["# G3: the invariant run", ""];
  if (i.mode === "recorded") {
    const r = i.recorded;
    inv.push(
      `The 10^6 run was reused, not run here (\`--invariants 0\`). Recorded in docs/Q13_SIMULATION_PROGRESS.md at commit ${r.recordedAtCommit}: ${r.scenarios} scenarios, seed ${r.seed}, digest ${r.digest}, ${r.steps} steps in ${r.seconds} s, at ${r.params}.`,
    );
  } else {
    const r = i.ran!;
    const at = r.paramsSource === "picks" ? "the picks" : "Q13_PARAMS";
    inv.push(`Ran ${r.scenarios} scenarios here at ${at}, seed ${r.seed}, digest ${r.digest}, ${r.steps} steps; coverage floor ${r.floor}: ${r.belowFloor.length === 0 ? "every branch reached" : `below the floor: ${r.belowFloor.join(", ")}`}.`);
    inv.push("", `Integer-against-exact divergence classes: ${Object.entries(r.divergenceClasses).map(([name, n]) => `${name} = ${n}`).join("; ") || "none"}.`);
    if (r.divergedScenarios !== undefined) {
      inv.push(
        "",
        `After a divergence the exact engine stops following for the rest of that scenario, so the drift checks (integer against exact) are skipped for those scenarios: ${r.divergedScenarios} of ${r.scenarios} scenarios. The integer engine's own invariants are checked in all of them.`,
      );
      if (r.stepEdgesVerified !== undefined) inv.push("", `Step-rounding divergences (addEscrow:InvalidAllowance>ok) whose cause was verified by recomputing the exact and the floored schedule: ${r.stepEdgesVerified}. An occurrence that fails the check is reported under another class name and fails the run.`);
    }
    inv.push("", r.exitCode === 0 ? "The harness's own verdict: passes." : `**FAILED** (exit ${r.exitCode}): ${r.messages.join("; ")}`);
    inv.push("", `The recorded 10^6 run: ${i.recorded.digest} at commit ${i.recorded.recordedAtCommit}.${r.paramsSource === "picks" ? " This run was at the picks and the recorded one at Q13_PARAMS, so the digests are not compared." : r.matchesRecordedDigest === undefined ? " This run is not that run's size and seed, so the digests are not compared." : r.matchesRecordedDigest ? " This run has its size and seed, and the digest is the same." : " This run has its size and seed, and the digest is DIFFERENT."}`);
  }
  inv.push("", "The recorded run used Q13_PARAMS (the example generation's parameters), not the sweeps' picks. Field by field:", "", "| Field | Q13_PARAMS | Picked | Equal |", "| --- | --- | --- | --- |");
  for (const row of comparison) inv.push(`| ${row.field} | ${row.q13Params} | ${row.picked} | ${row.equal} |`);
  if (runAtPicks) inv.push("", "This run used the picked values: every field of the params it ran at equals the pick, so `runAtPicks` is true and the run covers the picks (the recorded run does not).");
  else if (i.ran !== undefined) inv.push("", `This run's params: ${Object.entries(i.ran.params ?? {}).map(([field, value]) => `${field} ${value}`).join(", ")}. They do not all equal the picks, so \`runAtPicks\` is false. A run at the picks: \`--invariants N --invariants-params picks\`.`);
  else inv.push("", "So the recorded run does not cover the picked values: `runAtPicks` is false. A run at the picks: `--invariants N --invariants-params picks`.");
  write("invariants.md", inv.join("\n"));
  return summary;
}

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------

export interface RunResult {
  readonly summary: Summary | undefined;
  /** The verdict of a `--invariants N` run (0 passes), when the invariants phase ran it; main exits with it. */
  readonly invariants?: { readonly code: number; readonly messages: readonly string[] };
}

/** What a caller may replace: where progress lines go (default nowhere) and the invariant runner (a test's stand-in for a long run). */
export interface RunHooks {
  readonly progress?: Progress;
  /** How often (in scenarios) an `--invariants N --resume` run writes its checkpoint (default 10,000). */
  readonly checkpointEvery?: number;
  readonly runInvariants?: typeof runInvariantScenarios;
}

export function runAll(options: RunAllOptions, hooks: RunHooks = {}): RunResult {
  const progress = hooks.progress ?? (() => undefined);
  const runInvariants = hooks.runInvariants ?? runInvariantScenarios;
  let invariants: RunResult["invariants"];
  const registration = loadRegistration();
  const stamp = registration.stamp;
  mkdirSync(options.out, { recursive: true });

  /** Writes a table with its header block; one above the size limit is split into numbered parts, never refused. */
  const write = (name: string, text: string): void => {
    const csv = name.endsWith(".csv");
    const head = header(stamp, options, csv ? "csv" : "md");
    const budget = MAX_TABLE_BYTES - Buffer.byteLength(head) - 1_000;
    const parts: string[][] = [[]];
    let size = 0;
    for (const line of text.split("\n")) {
      const bytes = Buffer.byteLength(line) + 1;
      if (size + bytes > budget && parts[parts.length - 1]!.length > 0) {
        parts.push([]);
        size = 0;
      }
      parts[parts.length - 1]!.push(line);
      size += bytes;
    }
    parts.forEach((lines, index) => {
      const file = index === 0 ? name : name.replace(/(\.[a-z]+)$/, `-${index + 1}$1`);
      writeFileSync(join(options.out, file), `${head}${lines.join("\n")}\n`);
    });
  };
  const writePhase = (phase: Exclude<Phase, "summary">, data: object): void => {
    writeAtomic(join(options.out, `phase-${phase}.json`), jsonText(stampResults(data, stamp)));
  };

  for (const phase of PHASES) {
    if (!options.phases.includes(phase)) continue;
    const begin = performance.now();
    progress(`phase ${phase}: started`);
    if (phase === "strategies") {
      const made = strategiesPhase(options, registration, progress);
      if (made !== undefined) writePhase(phase, made);
    }
    else if (phase === "sweeps") writePhase(phase, sweepsPhase(options, registration, write));
    else if (phase === "sponsor") writePhase(phase, sponsorPhase(options, registration, write));
    else if (phase === "invariants") {
      const made = invariantsPhase(options, progress, runInvariants, stamp, hooks.checkpointEvery ?? INVARIANT_PROGRESS_EVERY);
      writePhase(phase, made);
      if (made.ran !== undefined) invariants = { code: made.ran.exitCode, messages: made.ran.messages };
    }
    progress(`phase ${phase}: done in ${seconds(begin)} s`);
  }
  if (!options.phases.includes("summary")) return { summary: undefined, ...(invariants === undefined ? {} : { invariants }) };
  const summary = summaryPhase(options, registration, write);
  writeFileSync(join(options.out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  return { summary, ...(invariants === undefined ? {} : { invariants }) };
}

function main(): number {
  let options: RunAllOptions;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  let result: RunResult;
  try {
    result = runAll(options, { progress: (line) => console.error(line) });
  } catch (error) {
    // A harness failure (a violated invariant throws ScenarioFailure), a phase file that is stale or missing, a fee band that is not
    // the picks: one clear message and a non-zero exit, never a stack trace and a silent success.
    console.error(`run-all failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const { summary } = result;
  if (summary === undefined) console.log(`phases ${options.phases.join(", ")} written to ${options.out}`);
  else {
    console.log(readFileSync(join(options.out, "verdicts.md"), "utf8"));
    console.log(`digest ${summary.digest}; total ${summary.seconds.total} s; output in ${options.out}`);
  }
  if (result.invariants !== undefined && result.invariants.code !== 0) {
    for (const message of result.invariants.messages) console.error(`invariants: ${message}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
