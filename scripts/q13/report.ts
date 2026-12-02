// Q13 harness: the pre-registration helpers and the report writers of plan sections 1.3 and 1.5.
// criteria.json is hashed byte for byte; every results file carries that hash; an amendment is a dated entry in
// criteria-amendments.json, never an edit of criteria.json. Pure functions over their arguments, plus one file read.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  applyAmendments,
  assertWithinK,
  criteriaHashOf,
  isIssued,
  issuedUnder,
  loadCriteria,
  passesGate,
  strategyOf,
  type Amendment,
  type BoundVerdict,
  type CellVerdict,
  type Criteria,
  type LadderOutcome,
  type Verdict,
} from "./verdict.ts";

const CRITERIA_URL = new URL("./criteria.json", import.meta.url);
const AMENDMENTS_URL = new URL("./criteria-amendments.json", import.meta.url);

// ---- The hash ----

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export interface RegistrationFiles {
  readonly criteria?: URL;
  readonly amendments?: URL;
}

// What a results file records: the SHA-256 of criteria.json and of criteria-amendments.json, each of the exact bytes.
// A stamp is issued only by loadRegistration, from the bytes it parsed; stampResults refuses any other.
export interface RegistrationStamp {
  readonly criteriaSha256: string;
  readonly amendmentsSha256: string;
}

// A stamp issued by loadRegistration, with the hash of the amended criteria it was issued with: the hash that every
// verdict of the run must have been judged under.
const issuedStamps = new WeakMap<object, string>();
const HEX64 = /^[0-9a-f]{64}$/;

// The SHA-256 of criteria.json's bytes as they are now, in lowercase hexadecimal.
export function criteriaSha256(files: RegistrationFiles = {}): string {
  return sha256Of(readFileSync(files.criteria ?? CRITERIA_URL));
}

// The hashes of the files as they are now, for verification only. A run takes its stamp from the bytes it parsed
// (loadRegistration), so that an edit made after loading cannot be stamped onto results produced under the earlier criteria.
function readStamp(files: RegistrationFiles = {}): RegistrationStamp {
  return {
    criteriaSha256: criteriaSha256(files),
    amendmentsSha256: sha256Of(readFileSync(files.amendments ?? AMENDMENTS_URL)),
  };
}

// Results are stamped with the stamp taken at load time. Results that already carry a different hash are refused:
// stamping must never replace a stale hash with a fresh one.
export function stampResults<T extends object>(results: T, stamp: RegistrationStamp): T & RegistrationStamp {
  for (const key of ["criteriaSha256", "amendmentsSha256"] as const)
    if (typeof stamp[key] !== "string" || !HEX64.test(stamp[key])) throw new Error(`the stamp's ${key} is not 64 lower-case hex characters`);
  if (!issuedStamps.has(stamp)) throw new Error("the stamp was not issued by loadRegistration");
  const rows = (results as { rows?: unknown }).rows;
  if (Array.isArray(rows)) for (const row of rows) requireRowUnder(row, stamp);
  const carried = results as Partial<RegistrationStamp>;
  for (const key of ["criteriaSha256", "amendmentsSha256"] as const)
    if (carried[key] !== undefined && carried[key] !== stamp[key])
      throw new Error(`the results already carry a different ${key} (${String(carried[key])}); refusing to restamp them as ${stamp[key]}`);
  return { ...results, criteriaSha256: stamp.criteriaSha256, amendmentsSha256: stamp.amendmentsSha256 };
}

// A results file whose criteria hash or amendments hash differs from the current files is refused.
export function verifyResultsHash(results: unknown, expected: RegistrationStamp = readStamp()): void {
  if (typeof results !== "object" || results === null) throw new TypeError("a results file must be a JSON object");
  for (const key of ["criteriaSha256", "amendmentsSha256"] as const) {
    const recorded = (results as Partial<Record<typeof key, unknown>>)[key];
    if (typeof recorded !== "string") throw new Error(`the results file carries no ${key}`);
    if (recorded !== expected[key]) throw new Error(`the results were produced under ${key} ${recorded}, not the current ${expected[key]}`);
  }
}

// ---- Amendments (plan 1.5) ----

// The amendment type and applyAmendments live in verdict.ts, next to the registry of criteria that only they may extend.
export { applyAmendments, type Amendment };

export interface LoadedAmendments {
  readonly amendments: Amendment[];
  // SHA-256 of the exact bytes that were parsed.
  readonly sha256: string;
}

export function loadAmendments(url: URL = AMENDMENTS_URL): LoadedAmendments {
  const bytes = readFileSync(url);
  const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new TypeError("criteria-amendments.json must hold a list");
  return { amendments: parsed as Amendment[], sha256: sha256Of(bytes) };
}

// Criteria, amendments and the stamp, all from the bytes parsed now.
// `amended` is the criteria with the amendments applied: what a run judges under (the criteria themselves when there are none).
export function loadRegistration(files: RegistrationFiles = {}): {
  readonly criteria: Criteria;
  readonly amendments: Amendment[];
  readonly amended: Criteria;
  readonly stamp: RegistrationStamp;
} {
  const loaded = loadCriteria(files.criteria);
  const amendments = loadAmendments(files.amendments);
  const amended = applyAmendments(loaded.criteria, amendments.amendments);
  const stamp: RegistrationStamp = Object.freeze({ criteriaSha256: loaded.sha256, amendmentsSha256: amendments.sha256 });
  issuedStamps.set(stamp, criteriaHashOf(amended));
  return { criteria: loaded.criteria, amendments: amendments.amendments, amended, stamp };
}

// ---- The gate and the verdict table ----

export interface VerdictRow {
  readonly strategyId: string;
  readonly cellId: string;
  readonly verdict: Verdict;
  // Set for a row from judgeBound: the bound's metric.
  readonly metric?: string;
  // True for a cell judged by sampling (derived from the verdict output, never supplied); the distinct sampled cells
  // must stay within K (plan 1.4).
  readonly sampled: boolean;
}

// Rows made by rowOf, each with the hash of the criteria its verdict was judged under.
const issuedRows = new WeakMap<object, string>();

// The gate row of a verdict that judgeExact, judgeBound, climbLadder or resolveBorderline produced. Anything else is
// refused, so neither a verdict nor the sampled flag can be written by hand.
export function rowOf(result: CellVerdict | BoundVerdict | LadderOutcome): VerdictRow {
  if (typeof result !== "object" || result === null || !isIssued(result)) throw new TypeError("a row can only be made from the output of a verdict function");
  const row: VerdictRow = Object.freeze({
    strategyId: result.strategyId,
    cellId: result.cellId,
    verdict: result.verdict,
    ...(result.kind === "bound" ? { metric: result.metric } : {}),
    sampled: result.kind === "sampled",
  });
  issuedRows.set(row, issuedUnder(result)!);
  return row;
}

export interface GateResult {
  readonly passes: boolean;
  // Rows whose verdict does not pass the gate (FAIL and BORDERLINE).
  readonly failing: readonly VerdictRow[];
  // What has no verdict: a strategy with no row at all ("T-48"), and a non-report bound with no row
  // ("T-48:blockedSettlementCalls"). Something that was not judged cannot pass.
  readonly missing: readonly string[];
}

// A row must be a rowOf row, judged under the criteria that the stamp registers.
function requireRowUnder(row: unknown, stamp: RegistrationStamp): void {
  const hash = typeof row === "object" && row !== null ? issuedRows.get(row) : undefined;
  if (hash === undefined) throw new TypeError("a gate row must come from rowOf");
  if (hash !== issuedStamps.get(stamp)) throw new Error("a row was judged under different criteria than the stamp registers");
}

// G1 (plan 1.1): every scripted strategy ends PASS, MARGINAL-EXACT, MATCHES-DISCLOSURE or MEASURED-AND-REPORTED in every
// cell, and every non-report bound of a strategy has a row. Rows must come from rowOf, and the rows and the criteria
// must be the ones the stamp registers (the amended criteria of loadRegistration). A later row of the same cell (and
// metric) supersedes an earlier one, so a rerun that resolves a BORDERLINE cell replaces its row. Throws if the
// distinct sampled cells exceed K.
export function gateG1(rows: readonly VerdictRow[], strategyIds: readonly string[], criteria: Criteria, stamp: RegistrationStamp): GateResult {
  const criteriaHash = criteriaHashOf(criteria);
  if (!issuedStamps.has(stamp)) throw new Error("the stamp was not issued by loadRegistration");
  if (criteriaHash !== issuedStamps.get(stamp)) throw new Error("the criteria are not the ones the stamp registers");
  for (const row of rows) requireRowUnder(row, stamp);
  const last = new Map<string, VerdictRow>();
  for (const row of rows) last.set(JSON.stringify([row.strategyId, row.cellId, row.metric ?? null]), row);
  const current = [...last.values()];
  assertWithinK(current.filter((row) => row.sampled).map((row) => `${row.strategyId}/${row.cellId}`), criteria);
  const failing = current.filter((row) => !passesGate(row.verdict));
  const present = new Set(current.map((row) => row.strategyId));
  const missing: string[] = strategyIds.filter((id) => !present.has(id));
  for (const id of strategyIds) {
    if (!present.has(id)) continue;
    for (const bound of strategyOf(criteria, id).bounds ?? [])
      if (bound.rule !== "report" && !current.some((row) => row.strategyId === id && row.metric === bound.metric)) missing.push(`${id}:${bound.metric}`);
  }
  return { passes: failing.length === 0 && missing.length === 0, failing, missing };
}

// The order of severity, worst first: what a strategy's row shows when its cells differ.
export const SEVERITY: readonly Verdict[] = ["FAIL", "BORDERLINE", "MARGINAL-EXACT", "MATCHES-DISCLOSURE", "MEASURED-AND-REPORTED", "PASS"];

// A Markdown table: one row per strategy with its worst verdict, the number of cells and the number that did not pass.
export function renderVerdictTable(rows: readonly VerdictRow[]): string {
  const byStrategy = new Map<string, VerdictRow[]>();
  for (const row of rows) byStrategy.set(row.strategyId, [...(byStrategy.get(row.strategyId) ?? []), row]);
  const lines = ["| Strategy | Worst verdict | Cells | Cells not passing |", "| --- | --- | --- | --- |"];
  for (const [id, cells] of byStrategy) {
    const worst = SEVERITY.find((verdict) => cells.some((c) => c.verdict === verdict)) ?? "PASS";
    lines.push(`| ${id} | ${worst} | ${cells.length} | ${cells.filter((c) => !passesGate(c.verdict)).length} |`);
  }
  return lines.join("\n");
}
