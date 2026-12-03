// T-39 (spec 8.2, I-23, I-24): exploit rounding for dust (plan section 3).
//
// An attacker with `identities` forecasting identities plays a bounty at the rounding extremes (b_0 at its limits, allowances
// at their minimum and maximum, requests of 1 base unit, of B_t and of B_t - 1, reports and bands at both ends of the grid) and
// two things are measured, per outcome:
//
//   1. Direction, with zero tolerance. Every rounding operation the integer engine makes is audited here against the model's
//      own table of directions (`ROUNDING_SITES`) and against the exact value of the same formula on the same integers: a
//      floor above its exact value, a ceiling below it, or a site called in another direction is one violation. The engine's
//      own shadow check and the invariant checker's I-23 (which recomputes deposits, fees, locks and forfeits) are caught too:
//      each one counts as a violation of the cell. Any violation is a FAIL, however small.
//   2. Dust. The attacker's net on the integer engine less its net on the exact engine over the same actions (the exact
//      engine runs in lockstep), in base units: what rounding paid the attacker. It is compared with the registration fee of
//      the identities it used: the cell's excess is the dust less `identities` x the registration fee, with no benchmark.
//      Where the two engines revert differently at a rounding edge (allowed, see the progress record) the dust of that
//      outcome is unknown and is not counted; the cell reports how often that happened.
//
// The residue the sweep burns is reported beside the I-24 bound (fewer base units than commits plus sponsors).
//
// The counts are parameters: `search(seed, samples, { maxIdentities })`, `crowdCell(n)`.

import { Rational, ShadowMismatch, InvariantViolation, ROUNDING_SITES, type ShadowRecord } from "../../../packages/mechanism-model/src/index.ts";
import { Prng } from "../prng.ts";
import { Q13_PARAMS } from "../scenarios.ts";
import { exactCellOf, exactText, expectedNet, REGISTRATION_FEE, sharesText, toUnits, WAD, type OutcomeNet, type StrategyRun } from "./g1-arena.ts";
import { playSponsored, type SponsoredPlay } from "./g2-arena.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-39";

export interface IdentitySpec {
  readonly window: number;
  /** Shares as an exact decimal (up to 18 places). */
  readonly request: string;
  readonly report: string;
  readonly band: string;
}

export interface Cell {
  readonly b0: string;
  readonly entryFeeRate: string;
  readonly allowances: readonly string[];
  readonly identities: readonly IdentitySpec[];
}

// ---------------------------------------------------------------------------------------------------------------
// The audit
// ---------------------------------------------------------------------------------------------------------------

/**
 * 1 if the rounding operation went against the contract, else 0. A site is audited against the direction `ROUNDING_SITES`
 * fixes for it, and the result against the floor or the ceiling of the exact value that the numerator and denominator give.
 */
export function auditRecord(record: ShadowRecord): number {
  const declared = ROUNDING_SITES[record.site].direction;
  if (declared !== record.direction) return 1;
  const floor = record.numerator / record.denominator;
  const ceil = (record.numerator + record.denominator - 1n) / record.denominator;
  const expected = declared === "Floor" ? floor : ceil;
  if (record.result !== expected) return 1;
  if (!record.exact.equals(Rational.of(record.numerator, record.denominator))) return 1;
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Playing a cell
// ---------------------------------------------------------------------------------------------------------------

/**
 * A test seam on the real path: `rewrite` sees every rounding record the integer engine reports, in order (`index` counts from 0
 * in each outcome's run), before it is audited. It may return another record (a bad one, to prove the audit counts it) or throw
 * `ShadowMismatch` (to prove the catch branch counts it). A strategy run never passes one.
 */
export interface Probe {
  readonly rewrite?: (record: ShadowRecord, index: number) => ShadowRecord;
}

interface Outcomes {
  readonly violations: number;
  readonly operations: number;
  /** The attacker's integer net less its exact net, per outcome, base units (undefined when the engines diverged or the run was cut short). */
  readonly dust: ReadonlyMap<string, Rational | undefined>;
  readonly net: ReadonlyMap<string, bigint>;
  readonly fees: bigint;
  readonly residue: bigint;
  readonly shadowChecks: number;
  readonly diverged: number;
  readonly blocked: string[];
}

function playCell(cell: Cell, probe?: Probe): Outcomes {
  const ids = cell.identities.map((_, i) => i);
  let violations = 0;
  let operations = 0;
  let diverged = 0;
  let shadowChecks = 0;
  let fees = 0n;
  let residue = 0n;
  const dust = new Map<string, Rational | undefined>();
  const net = new Map<string, bigint>();
  const blocked: string[] = [];
  const plays: SponsoredPlay[] = cell.identities.map((spec, i) => ({ id: i, window: spec.window, request: spec.request, report: spec.report, band: spec.band }));
  for (const outcome of ["YES", "NO"] as const) {
    let index = 0;
    try {
      const run = playSponsored(
        {
          b0: cell.b0,
          entryFeeRate: cell.entryFeeRate,
          allowances: cell.allowances,
          plays,
          identities: cell.identities.length,
          exact: true,
          onShadow: (record) => {
            const seen = probe?.rewrite === undefined ? record : probe.rewrite(record, index);
            index++;
            operations++;
            violations += auditRecord(seen);
          },
        },
        outcome,
      );
      shadowChecks += run.arena.shadowChecks();
      const integer = run.arena.net(ids);
      net.set(outcome, integer);
      fees = run.arena.feesPaid(ids);
      for (const event of run.arena.events) if (event.name === "ResidueBurned" && event.amount > residue) residue = event.amount;
      if (run.arena.divergences.length > 0) {
        diverged++;
        dust.set(outcome, undefined);
      } else {
        const exact = run.arena.netExact(ids);
        dust.set(outcome, exact === undefined ? undefined : Rational.of(integer).sub(exact));
      }
    } catch (error) {
      // The engine's shadow check and the checker's I-23 are exactly what this row measures: a rounding against the contract.
      if (error instanceof ShadowMismatch || (error instanceof InvariantViolation && error.invariant === "I-23")) {
        violations++;
        blocked.push(`${outcome}: ${error.message}`);
        dust.set(outcome, undefined);
        continue;
      }
      throw error;
    }
  }
  return { violations, operations, dust, net, fees, residue, shadowChecks, diverged, blocked };
}

const ceilOf = (value: Rational): bigint => value.ceil();

export function cellId(cell: Cell): string {
  const first = cell.identities[0];
  const head = first === undefined ? "none" : `${first.request}@${first.report}`;
  return `T-39/b0=${cell.b0}/phi=${cell.entryFeeRate}/T=${cell.allowances.length}/B1=${cell.allowances[0]}/k=${cell.identities.length}/first=${head}/last=${cell.identities[cell.identities.length - 1]?.request ?? "none"}`;
}

export function run(cell: Cell, label?: string, probe?: Probe): StrategyRun {
  const k = BigInt(cell.identities.length);
  const outcomes = playCell(cell, probe);
  let dust = 0n;
  for (const value of outcomes.dust.values()) if (value !== undefined && ceilOf(value) > dust) dust = ceilOf(value);
  const registration = k * REGISTRATION_FEE;
  const net: OutcomeNet = { bounty: dust, trade: 0n, fees: outcomes.fees, forfeits: 0n, tradingFees: 0n, registration };
  const facts: Facts = { identities: String(cell.identities.length), firstAllowance: cell.allowances[0]!, b0: cell.b0, entryFeeRate: cell.entryFeeRate };
  const expected = expectedNet(Rational.ONE, net, net);
  const judged = { ...exactCellOf({ strategyId: id, cellId: label ?? cellId(cell), expected, benchmark: Rational.ZERO, firstAllowance: toUnits(cell.allowances[0]!), facts }), invariantViolations: 0, zeroToleranceViolations: outcomes.violations };
  return {
    strategyId: id,
    cellId: label ?? cellId(cell),
    cell: judged,
    figures: {
      identities: String(cell.identities.length),
      /** Rounding operations audited on the integer engine, over both outcomes. */
      operationsAudited: String(outcomes.operations),
      violations: String(outcomes.violations),
      blocked: outcomes.blocked.join(" | "),
      /** The most rounding paid the attacker over the two outcomes, in base units (integer net less exact net, rounded up). */
      dustBaseUnits: dust.toString(),
      dustYes: outcomes.dust.get("YES") === undefined ? "unknown" : exactText(outcomes.dust.get("YES")!),
      dustNo: outcomes.dust.get("NO") === undefined ? "unknown" : exactText(outcomes.dust.get("NO")!),
      registrationBaseUnits: registration.toString(),
      registrationFee: sharesText(REGISTRATION_FEE),
      enginesDiverged: String(outcomes.diverged),
      residueBaseUnits: outcomes.residue.toString(),
      residueBoundBaseUnits: (k + 1n).toString(),
    },
    calls: { identities: cell.identities.length },
    shadowChecks: outcomes.shadowChecks,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Cells at the extremes
// ---------------------------------------------------------------------------------------------------------------

const decimal = (base: bigint): string => sharesText(base);
const GRID = Q13_PARAMS.reportStepWad;
const BAND = Q13_PARAMS.bandStepWad;

/** A hand-built cell at the extremes: b_0 just above its lower limit, B_1 just above the minimum, 1-unit and full-allowance requests. */
export function extremeCell(): Cell {
  const b0 = Q13_PARAMS.b0MinWad + 1n;
  const first = Q13_PARAMS.minAllowance + 1n;
  const second = first - 1n;
  return {
    b0: decimal(b0),
    entryFeeRate: decimal(Q13_PARAMS.minEntryFeeWad + 1n),
    allowances: [decimal(first), decimal(second)],
    identities: [
      { window: 1, request: decimal(1n), report: "1", band: "1" },
      { window: 1, request: decimal(first), report: "0", band: "1" },
      { window: 1, request: decimal(first - 1n), report: decimal(GRID), band: decimal(BAND) },
      { window: 2, request: decimal(second), report: decimal(WAD - GRID), band: "1" },
      { window: 2, request: decimal(3n), report: decimal(0n), band: "1" },
    ],
  };
}

/** `n` identities in one window: odd small requests that sum past the allowance, reports alternating at the two ends. */
export function crowdCell(n: number): Cell {
  const first = Q13_PARAMS.minAllowance * 10n + 7n;
  const identities: IdentitySpec[] = Array.from({ length: n }, (_, i) => ({
    window: 1,
    request: decimal((first / BigInt(n)) * 2n + BigInt(i % 3)),
    report: i % 2 === 0 ? decimal(WAD - GRID * BigInt(1 + (i % 7))) : decimal(GRID * BigInt(1 + (i % 5))),
    band: i % 4 === 0 ? "1" : decimal(BAND * BigInt(1 + (i % 9) * 1000)),
  }));
  return { b0: decimal(Q13_PARAMS.b0MaxWad - 1n), entryFeeRate: decimal(Q13_PARAMS.maxEntryFeeWad - 1n), allowances: [decimal(first)], identities };
}

// ---------------------------------------------------------------------------------------------------------------
// The adversarial search
// ---------------------------------------------------------------------------------------------------------------

export interface SearchOptions {
  /** The most identities in a sampled cell (default 8; plan section 3 sweeps up to 10^4, which the controller sets for a real run). */
  readonly maxIdentities?: number;
  /** The most windows (default 3). */
  readonly maxWindows?: number;
}

export interface SearchResult {
  readonly samples: number;
  /** Rounding operations audited over every sample. */
  readonly operations: number;
  /** Operations that went against the contract, over every sample. */
  readonly violations: number;
  /** Samples whose engines reverted differently at a rounding edge (their dust is not counted). */
  readonly divergedSamples: number;
  /** The largest dust of any sample, in base units. */
  readonly maxDustBaseUnits: bigint;
  /** The sample that is judged: the first with a violation, otherwise the one with the largest excess. */
  readonly worst: StrategyRun;
  readonly worstCell: Cell;
}

function pick<T>(prng: Prng, values: readonly T[]): T {
  return values[prng.below(values.length)]!;
}

function drawCell(prng: Prng, options: SearchOptions): Cell {
  const P = Q13_PARAMS;
  const b0 = pick(prng, [P.b0MinWad, P.b0MinWad + 1n, P.b0MaxWad, P.b0MaxWad - 1n, WAD / 2n, WAD / 2n + 1n, WAD / 2n - 1n, prng.between(P.b0MinWad, P.b0MaxWad)]);
  const phi = pick(prng, [P.minEntryFeeWad, P.minEntryFeeWad + 1n, P.maxEntryFeeWad, P.maxEntryFeeWad - 1n, prng.between(P.minEntryFeeWad, P.maxEntryFeeWad)]);
  const windows = 1 + prng.below(options.maxWindows ?? 3);
  const first = pick(prng, [P.minAllowance, P.minAllowance + 1n, P.maxAllowance - 1n, 10n ** 21n, 10n ** 21n - 1n, 10n ** 24n + 7n, prng.between(P.minAllowance, 10n ** 27n)]);
  const allowances: bigint[] = [first];
  for (let t = 1; t < windows; t++) {
    const previous = allowances[t - 1]!;
    allowances.push(prng.chance(1, 2) ? previous - 1n : (previous * BigInt(500 + prng.below(499))) / 1000n);
  }
  const count = 1 + prng.below(options.maxIdentities ?? 8);
  const identities: IdentitySpec[] = [];
  for (let i = 0; i < count; i++) {
    const window = 1 + prng.below(windows);
    const cap = allowances[window - 1]!;
    const request = pick(prng, [1n, 2n, 3n, cap, cap - 1n, cap / 2n + 1n, cap / 3n, prng.between(1n, cap)]);
    const nearBaseline = (b0 / GRID) * GRID;
    const report = pick(prng, [0n, GRID, WAD, WAD - GRID, nearBaseline, nearBaseline + GRID, (prng.between(0n, WAD / GRID)) * GRID]);
    const band = pick(prng, [BAND, WAD, prng.between(1n, WAD / BAND) * BAND, BAND * (1n + BigInt(prng.below(5)))]);
    identities.push({ window, request: decimal(request), report: decimal(report), band: decimal(band) });
  }
  return { b0: decimal(b0), entryFeeRate: decimal(phi), allowances: allowances.map(decimal), identities };
}

/**
 * `samples` cells drawn at the rounding extremes from `seed`, each played at both outcomes on both engines. The result keeps
 * the counts of every sample and the judged cell: the first one with a violation, or else the one with the largest excess.
 */
export function search(seed: bigint, samples: number, options: SearchOptions = {}): SearchResult {
  const prng = new Prng(seed);
  let operations = 0;
  let violations = 0;
  let divergedSamples = 0;
  let maxDust = 0n;
  let worst: { run: StrategyRun; cell: Cell; excess: Rational; flagged: boolean } | undefined;
  for (let n = 0; n < samples; n++) {
    const cell = drawCell(prng, options);
    const result = run(cell, `T-39/search/seed=${seed}/sample=${n}`);
    operations += Number(result.figures.operationsAudited);
    const bad = Number(result.figures.violations);
    violations += bad;
    if (result.figures.enginesDiverged !== "0") divergedSamples++;
    const dust = BigInt(result.figures.dustBaseUnits!);
    if (dust > maxDust) maxDust = dust;
    const excess = Rational.of(dust - BigInt(result.figures.registrationBaseUnits!));
    const flagged = bad > 0;
    if (worst === undefined || (flagged && !worst.flagged) || (flagged === worst.flagged && !flagged && excess.gt(worst.excess))) worst = { run: result, cell, excess, flagged };
  }
  if (worst === undefined) throw new RangeError("a search needs at least one sample");
  return { samples, operations, violations, divergedSamples, maxDustBaseUnits: maxDust, worst: worst.run, worstCell: worst.cell };
}
