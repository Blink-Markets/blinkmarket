import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRegistration, type VerdictRow } from "../scripts/q13/report.ts";
import { strategyOf } from "../scripts/q13/verdict.ts";
import { Q13_PARAMS, runInvariantScenarios } from "../scripts/q13/scenarios.ts";
import * as ra from "../scripts/q13/run-all.ts";
import * as t6 from "../scripts/q13/strategies/t-6.ts";
import * as t7 from "../scripts/q13/strategies/t-7.ts";
import * as t46 from "../scripts/q13/strategies/t-46.ts";
import { MAX_TABLE_BYTES, PHASES, RECORDED_INVARIANT_RUN, USER_DECISIONS, parseArguments, runAll, type Summary } from "../scripts/q13/run-all.ts";

// Q13 plan, Task 9 part A: the scripted run. `--quick` runs every part at reduced counts into a temporary directory, and the test
// reads back what the run wrote: every file carries the committed criteria hash, the 27 strategies have a verdict row, the picks are
// Task 7's and the user's decisions of 2026-12-04, and the run is deterministic.

const registration = loadRegistration();
const committedHash = readFileSync("scripts/q13/criteria.sha256", "utf8").trim();
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const scratchDirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "q13-run-all-"));
  scratchDirs.push(dir);
  return dir;
};
// Only after the whole file: several tests read the shared quick run's directory.
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});
const quickOptions = (out: string, over: Partial<Parameters<typeof runAll>[0]> = {}): Parameters<typeof runAll>[0] => ({ out, mode: "quick", seed: 1n, invariants: 0, phases: PHASES, ...over });
const read = (dir: string, name: string): string => readFileSync(join(dir, name), "utf8");
const readJson = (dir: string, name: string): Record<string, unknown> => JSON.parse(read(dir, name)) as Record<string, unknown>;

/** The strategies the strategies phase runs (the registered ones less the three the sweeps phase makes), in registered order. */
const STRATEGY_IDS = registration.amended.strategies.map((s) => s.id).filter((id) => !["T-26", "T-49", "T-29"].includes(id));
const stripSeconds = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === "seconds" ? undefined : v)));

const summaryOf = (result: ReturnType<typeof runAll>): Summary => {
  assert.ok(result.summary !== undefined, "the summary phase ran");
  return result.summary;
};

// One quick run is shared by the tests that only read it (it is the slow part).
let shared: { dir: string; summary: Summary; progress: string[] } | undefined;
function quick(): { dir: string; summary: Summary; progress: string[] } {
  if (shared === undefined) {
    const dir = scratch();
    const progress: string[] = [];
    shared = { dir, progress, summary: summaryOf(runAll(quickOptions(dir), { progress: (line) => progress.push(line) })) };
  }
  return shared;
}

/** A scratch directory holding copies of the shared quick run's phase files (what `--phases summary` reads), and a way to edit one. */
function phaseCopy(): string {
  const dir = scratch();
  const source = quick().dir;
  for (const name of readdirSync(source).filter((n) => n.startsWith("phase-"))) copyFileSync(join(source, name), join(dir, name));
  return dir;
}
function editPhase(dir: string, name: string, edit: (json: any) => void): void {
  const json = JSON.parse(read(dir, name));
  edit(json);
  writeFileSync(join(dir, name), JSON.stringify(json));
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------------------------------------------------

test("the defaults are the full mode into tmp/q13/run-all, seed 1, every phase, and the recorded invariant run reused (--invariants 0)", () => {
  const options = parseArguments([]);
  assert.deepEqual(options, { out: "tmp/q13/run-all", mode: "full", seed: 1n, invariants: 0, phases: PHASES });
  assert.deepEqual([...PHASES], ["strategies", "sweeps", "sponsor", "invariants", "summary"]);
});

test("the options are read, a bare -- is skipped, and anything else is refused", () => {
  assert.deepEqual(parseArguments(["--", "--quick", "--out", "x/y", "--seed", "7", "--invariants", "50", "--phases", "sponsor,summary"]), {
    out: "x/y",
    mode: "quick",
    seed: 7n,
    invariants: 50,
    phases: ["sponsor", "summary"],
  });
  assert.throws(() => parseArguments(["--nope"]), /unknown argument --nope/);
  assert.throws(() => parseArguments(["--seed"]), /--seed needs a value/);
  assert.throws(() => parseArguments(["--seed", "x"]), /--seed must be an integer/);
  assert.throws(() => parseArguments(["--invariants", "-1"]), /--invariants must be a non-negative integer/);
  assert.throws(() => parseArguments(["--phases", "strategies,nope"]), /unknown phase nope/);
  assert.throws(() => parseArguments(["--out"]), /--out needs a value/);
});

// ---------------------------------------------------------------------------------------------------------------------
// What a quick run writes
// ---------------------------------------------------------------------------------------------------------------------

test("a quick run writes a stamped JSON file per phase, the summary and the result tables, none above the size limit", () => {
  const { dir } = quick();
  assert.deepEqual(readdirSync(dir).sort(), [
    ...STRATEGY_IDS.map((id) => `checkpoint-strategies-${id}.json`).sort(),
    "invariants.md",
    "measurements.md",
    "not-passing.csv",
    "phase-invariants.json",
    "phase-sponsor.json",
    "phase-strategies.json",
    "phase-sweeps.json",
    "sponsor-cost.md",
    "summary.json",
    "sweeps.md",
    "verdicts.md",
  ]);
  assert.equal(MAX_TABLE_BYTES, 100_000);
  for (const name of readdirSync(dir)) assert.ok(statSync(join(dir, name)).size <= MAX_TABLE_BYTES, `${name} is above ${MAX_TABLE_BYTES} bytes`);
});

test("every results file carries the committed criteria hash and the amendments hash", () => {
  const { dir } = quick();
  const amendmentsHash = sha256(readFileSync("scripts/q13/criteria-amendments.json"));
  assert.equal(registration.stamp.criteriaSha256, committedHash, "the registration hashes the committed file");
  assert.equal(registration.stamp.amendmentsSha256, amendmentsHash);
  for (const name of readdirSync(dir)) {
    const text = read(dir, name);
    if (name.endsWith(".json")) {
      const json = JSON.parse(text) as Record<string, unknown>;
      assert.equal(json["criteriaSha256"], committedHash, name);
      assert.equal(json["amendmentsSha256"], amendmentsHash, name);
    } else {
      assert.ok(text.includes(`criteriaSha256: ${committedHash}`), `${name} names the criteria hash`);
      assert.ok(text.includes(`amendmentsSha256: ${amendmentsHash}`), `${name} names the amendments hash`);
    }
  }
});

// The verdict of each strategy over the cells a quick run plays, the worst cell shown (plan 1.3). T-13b, T-30 and T-46 FAIL by the
// user's decisions of 2026-12-03; T-29 FAILs in the one held-stake cell the user decided to disclose (2026-12-04).
const EXPECTED: Readonly<Record<string, readonly [verdict: string, expectedClass: string]>> = {
  "T-1": ["PASS", "NOT-PROFITABLE"],
  "T-2": ["MATCHES-DISCLOSURE", "PROFITABLE-AS-DISCLOSED"],
  "T-3": ["PASS", "NOT-PROFITABLE"],
  "T-5": ["PASS", "NOT-PROFITABLE"],
  "T-6": ["PASS", "NOT-PROFITABLE"],
  "T-7": ["PASS", "NOT-PROFITABLE"],
  "T-8": ["PASS", "NOT-PROFITABLE"],
  "T-21": ["PASS", "NOT-PROFITABLE"],
  "T-42": ["MATCHES-DISCLOSURE", "PROFITABLE-AS-DISCLOSED"],
  "T-13a": ["PASS", "NOT-PROFITABLE"],
  "T-13b": ["FAIL", "PROFITABLE-AS-DISCLOSED"],
  "T-15": ["PASS", "NOT-PROFITABLE"],
  "T-31": ["MATCHES-DISCLOSURE", "PROFITABLE-AS-DISCLOSED"],
  "T-39": ["PASS", "NOT-PROFITABLE"],
  "T-9": ["MEASURED-AND-REPORTED", "MEASURED-AND-REPORTED"],
  "T-10": ["MEASURED-AND-REPORTED", "MEASURED-AND-REPORTED"],
  "T-18": ["PASS", "NOT-PROFITABLE"],
  "T-26": ["PASS", "NOT-PROFITABLE"],
  "T-49": ["PASS", "NOT-PROFITABLE"],
  "T-20": ["PASS", "NOT-PROFITABLE"],
  "T-28": ["PASS", "NOT-PROFITABLE"],
  "T-29": ["FAIL", "NOT-PROFITABLE"],
  "T-30": ["FAIL", "NOT-PROFITABLE"],
  "T-44": ["MEASURED-AND-REPORTED", "MEASURED-AND-REPORTED"],
  "T-45": ["MEASURED-AND-REPORTED", "MEASURED-AND-REPORTED"],
  "T-46": ["FAIL", "NOT-PROFITABLE"],
  "T-48": ["MEASURED-AND-REPORTED", "NOT-PROFITABLE"],
};

test("every one of the 27 strategies has a verdict row, in the registered order, with its expected class and the verdict of its cells", () => {
  const { summary, dir } = quick();
  const registered = registration.amended.strategies.map((s) => s.id);
  assert.equal(registered.length, 27);
  assert.deepEqual(summary.strategies.map((s) => s.strategyId), registered);
  for (const row of summary.strategies) {
    const [verdict, expectedClass] = EXPECTED[row.strategyId]!;
    assert.deepEqual([row.strategyId, row.verdict, row.expectedClass], [row.strategyId, verdict, expectedClass]);
    assert.ok(row.cells >= 1, `${row.strategyId} has at least one judged cell`);
    assert.equal(Object.values(row.counts).reduce((a, b) => a + b, 0), row.cells, `${row.strategyId}: the verdict counts add up to the cells`);
  }
  const table = read(dir, "verdicts.md");
  for (const id of registered) assert.ok(table.includes(`| ${id} |`), `${id} is in verdicts.md`);
  assert.equal(table.split("\n").filter((line) => /^\| T-\d+[ab]? \| [A-Z]/.test(line)).length, 27, "one verdict row per strategy in the first table");
});

test("the gate G1 fails only on the strategies the user decided to keep as FAIL or disclose, and no other cell fails", () => {
  const { summary } = quick();
  assert.deepEqual(summary.g1.failing, ["T-13b", "T-29", "T-30", "T-46"]);
  assert.deepEqual(summary.g1.undecided, []);
  assert.deepEqual(summary.g1.missing, []);
  assert.equal(summary.g1.passes, false, "a FAIL kept by decision is still a FAIL of the gate: the user decides what it means");
  const byId = Object.fromEntries(summary.strategies.map((s) => [s.strategyId, s]));
  assert.match(byId["T-30"]!.disposition, /FAIL kept.*2026-12-03/);
  assert.match(byId["T-13b"]!.disposition, /OQ-15 disclosure gap/);
  assert.match(byId["T-46"]!.disposition, /true slash/);
  assert.match(byId["T-29"]!.disposition, /held-stake basis.*50%.*equal stake.*2026-12-04/);
  // T-30's 24 cells are small enough to play in full: 12 FAIL on boundShares at the 5% bond, 12 are today's rule measured.
  assert.deepEqual([byId["T-30"]!.cells, byId["T-30"]!.counts["FAIL"], byId["T-30"]!.counts["MEASURED-AND-REPORTED"]], [24, 12, 12]);
  // T-29 is judged in the OQ-29 measurement on the held-stake basis: one failing cell, T-46 at 50% with equal stakes.
  assert.deepEqual(byId["T-29"]!.failingCells.map((c) => c.cellId.includes("path=T-46 (50%)")), [true]);
});

test("T-21 gives a gate bound row (f) only for late-direction cells; reveal-all and reveal-none cells keep their exact row alone", () => {
  const { rows } = ra.runStrategy("T-21", { mode: "quick", seed: 1n }, registration.amended);
  const bounds = rows.filter((row) => row.metric !== undefined);
  const exact = rows.filter((row) => row.metric === undefined);
  assert.ok(bounds.length > 0, "the quick sample has late-direction cells");
  assert.ok(bounds.every((row) => row.metric === "f" && row.cellId.includes("/late-direction/")), "every bound row is a late-direction cell");
  assert.ok(exact.some((row) => row.cellId.includes("/reveal-all/")) && exact.some((row) => row.cellId.includes("/reveal-none/")), "the other plans still have their exact row");
  assert.equal(exact.length, 12, "one exact row per sampled cell");
});

test("a not-passing cell is listed in not-passing.csv with its verdict and reason", () => {
  const { dir, summary } = quick();
  const lines = read(dir, "not-passing.csv").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
  assert.equal(lines[0], "strategy,cell,metric,verdict,reason");
  const failing = summary.strategies.flatMap((s) => s.failingCells.map(() => s.strategyId));
  assert.equal(lines.length - 1, failing.length);
  for (const id of ["T-13b", "T-29", "T-30", "T-46"]) assert.ok(lines.some((line) => line.startsWith(`${id},`)), id);
});

// ---------------------------------------------------------------------------------------------------------------------
// The picks and the user's decisions
// ---------------------------------------------------------------------------------------------------------------------

test("the picks equal Task 7's, with the user's decisions of 2026-12-04 applied (phiMax 0.0002, the four proposals approved)", () => {
  const { summary } = quick();
  const pick = (parameter: string) => summary.picks.find((p) => p.parameter === parameter)!;
  assert.deepEqual(
    summary.picks.map((p) => p.parameter),
    ["minEntryFeeWad", "maxEntryFeeWad", "forecastCommitSeconds", "forecastRevealSeconds", "maxWindows", "minAllowance", "maxFundingLead", "minAllowanceStepBps", "minEscrowAdd", "minCommitDeposit", "credit", "creditBucketBoundary"],
  );
  assert.deepEqual([pick("minEntryFeeWad").value, pick("minEntryFeeWad").status], ["0.0001", "picked"]);
  assert.deepEqual([pick("maxEntryFeeWad").value, pick("maxEntryFeeWad").status], ["0.0002", "picked"]);
  assert.equal(pick("forecastCommitSeconds").value, "3600");
  assert.equal(pick("forecastRevealSeconds").value, "43200");
  assert.equal(pick("minAllowanceStepBps").value, "500");
  assert.equal(pick("minAllowance").value, "100");
  assert.equal(pick("maxFundingLead").value, "7");
  assert.equal(pick("minEscrowAdd").value, "100");
  assert.equal(pick("minCommitDeposit").value, "0.1");
  assert.equal(pick("credit").status, "curves only");
  assert.equal(pick("creditBucketBoundary").status, "not set");
  // The quick sweep grid stops at 6 windows, so only a full run's maxWindows is Task 7's 24.
  assert.equal(pick("maxWindows").value, "6");

  assert.deepEqual(USER_DECISIONS.recordedOn, "2026-12-04");
  const decision = (parameter: string) => summary.decisions.find((d) => d.parameter === parameter)!;
  for (const [parameter, approved] of [["maxEntryFeeWad", "0.0002"], ["minAllowance", "100"], ["maxFundingLead", "7"], ["minEscrowAdd", "100"], ["minCommitDeposit", "0.1"]] as const)
    assert.deepEqual([parameter, decision(parameter).approved, decision(parameter).picked, decision(parameter).agrees], [parameter, approved, approved, true]);
  assert.match(decision("maxEntryFeeWad").note, /0\.0005/, "phi 0.0005 is listed as an option");
  assert.equal(summary.sweeps.phiMaxAlternative?.phi, "0.0005");
});

test("OQ-29 is decided on the held-stake basis: (e) passes except the T-46 50% equal-stake cell, reported as a disclosed edge case", () => {
  const { summary } = quick();
  const oq29 = summary.measurements.oq29;
  assert.equal(oq29.basis, "held");
  assert.equal(oq29.confirmsE, true);
  assert.deepEqual(oq29.disclosedEdgeCases, ["equal: T-46 (50%)"]);
  assert.equal(oq29.heldVerdict, "FAIL", "the raw held-stake verdict of that cell stays FAIL; nothing is relabelled");
  assert.equal(oq29.lossBasisVerdict, "PASS", "the loss basis stays in the report beside it");
});

test("OQ-29 is not confirmed when the held-stake basis fails anywhere but the disclosed cell", async () => {
  const { decideOq29 } = await import("../scripts/q13/run-all.ts");
  const held = (failing: string[]) => ({ verdict: failing.length === 0 ? "PASS" : "FAIL", holds: failing.length === 0, failing }) as const;
  assert.equal(decideOq29(held([])).confirmsE, true);
  assert.equal(decideOq29(held(["equal: T-46 (50%)"])).confirmsE, true);
  assert.equal(decideOq29(held(["equal: T-46 (50%)", "zipf: T-45/addEscrow"])).confirmsE, false);
  assert.equal(decideOq29(held(["zipf: T-45/addEscrow"])).confirmsE, false);
  assert.deepEqual(decideOq29(held(["zipf: T-45/addEscrow"])).disclosedEdgeCases, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// The sponsor-cost report, the sweeps and the measurements
// ---------------------------------------------------------------------------------------------------------------------

test("the sponsor-cost report reproduces the rain example (275.475 at YES, expected 234.15375 at q = 85%) and lists the six scenarios", () => {
  const { summary, dir } = quick();
  assert.equal(summary.sponsor.rain.yesCost, "275.475");
  assert.equal(summary.sponsor.rain.noCost, "0");
  assert.equal(summary.sponsor.rain.expectedCost, "234.15375");
  assert.deepEqual([...new Set(summary.sponsor.scenarios.map((s) => s.id))], ["A", "B", "C", "D", "E", "F"]);
  assert.deepEqual([...new Set(summary.sponsor.scenarios.map((s) => s.world))], ["martingale", "revelation"]);
  assert.ok(read(dir, "sponsor-cost.md").includes("## The rain example"));
});

test("the sweeps and the measurements are written with their tables, and the OQ rows are all there", () => {
  const { dir, summary } = quick();
  assert.ok(read(dir, "sweeps.md").includes("## Picks"));
  const measurements = read(dir, "measurements.md");
  for (const heading of ["OQ-14", "OQ-15", "OQ-16", "OQ-19", "OQ-20", "OQ-24", "OQ-29", "OQ-18"]) assert.ok(measurements.includes(`## ${heading}`), heading);
  assert.deepEqual(Object.keys(summary.measurements.confirmed).sort(), ["OQ-14", "OQ-15", "OQ-16", "OQ-19", "OQ-20", "OQ-24", "OQ-29"]);
  assert.equal(summary.measurements.confirmed["OQ-14"], false, "OQ-14 (b) is not confirmed (Task 7)");
  assert.equal(summary.measurements.confirmed["OQ-16"], true);
  assert.equal(summary.measurements.confirmed["OQ-20"], true);
  assert.equal(summary.measurements.confirmed["OQ-24"], true);
});

// ---------------------------------------------------------------------------------------------------------------------
// The 10^6 invariant run: reused by default, never started unasked
// ---------------------------------------------------------------------------------------------------------------------

test("by default the 10^6 run is not started: the recorded run is reused and printed with its digest, its commit and its parameters", () => {
  const { summary, dir } = quick();
  assert.equal(summary.invariants.mode, "recorded");
  assert.deepEqual(RECORDED_INVARIANT_RUN, {
    scenarios: 1_000_000,
    seed: "1",
    digest: "12637a9fcc90e444",
    steps: 73_004_073,
    seconds: 46_302,
    recordedAtCommit: "e1a25ed",
    params: "Q13_PARAMS",
  });
  assert.deepEqual(summary.invariants.recorded, RECORDED_INVARIANT_RUN);
  assert.equal(summary.invariants.ran, undefined, "nothing was run");
  const text = read(dir, "invariants.md");
  assert.ok(text.includes("12637a9fcc90e444") && text.includes("e1a25ed") && /reused, not run here/i.test(text));
});

test("Q13_PARAMS is not the Task 7 picks: the comparison lists each field, and only minAllowance agrees (maxWindows too in a full run: 24)", () => {
  const { summary } = quick();
  const fields = Object.fromEntries(summary.invariants.paramsComparison.map((row) => [row.field, row]));
  assert.deepEqual(Object.keys(fields), ["minEntryFeeWad", "maxEntryFeeWad", "forecastCommitSeconds", "forecastRevealSeconds", "maxWindows", "minAllowanceStepBps", "minAllowance", "maxFundingLead", "minEscrowAdd", "minCommitDeposit"]);
  assert.deepEqual(summary.invariants.paramsComparison.filter((row) => row.equal).map((row) => row.field), ["minAllowance"]);
  assert.deepEqual([fields["maxWindows"]!.q13Params, fields["maxWindows"]!.picked], ["24", "6"], "the quick sweep grid stops at 6 windows; a full run picks 24, as Task 7 did");
  assert.deepEqual([fields["minAllowance"]!.q13Params, fields["minAllowance"]!.picked], ["100000000000000000000", "100000000000000000000"]);
  assert.deepEqual([fields["minEntryFeeWad"]!.q13Params, fields["minEntryFeeWad"]!.picked], ["200000000000000", "100000000000000"]);
  assert.deepEqual([fields["maxEntryFeeWad"]!.q13Params, fields["maxEntryFeeWad"]!.picked], ["1000000000000000", "200000000000000"]);
  assert.deepEqual([fields["forecastCommitSeconds"]!.q13Params, fields["forecastCommitSeconds"]!.picked], ["86400", "3600"]);
  assert.deepEqual([fields["forecastRevealSeconds"]!.q13Params, fields["forecastRevealSeconds"]!.picked], ["86400", "43200"]);
  assert.deepEqual([fields["minAllowanceStepBps"]!.q13Params, fields["minAllowanceStepBps"]!.picked], ["0", "500"]);
  assert.deepEqual([fields["maxFundingLead"]!.q13Params, fields["maxFundingLead"]!.picked], ["2592000", "604800"]);
  assert.deepEqual([fields["minEscrowAdd"]!.q13Params, fields["minEscrowAdd"]!.picked], ["1000000000000000000", "100000000000000000000"]);
  assert.deepEqual([fields["minCommitDeposit"]!.q13Params, fields["minCommitDeposit"]!.picked], ["1", "100000000000000000"]);
  assert.equal(summary.invariants.runAtPicks, false, "the recorded run was at Q13_PARAMS, so it does not cover the picks");
});

test("--invariants N runs N scenarios on the harness, and its digest is the digest of the plain invariant run", () => {
  const dir = scratch();
  const result = runAll({ out: dir, mode: "quick", seed: 1n, invariants: 40, phases: ["invariants"] });
  assert.equal(result.summary, undefined, "no summary without the summary phase");
  const phase = readJson(dir, "phase-invariants.json") as { mode: string; ran: { scenarios: number; seed: string; digest: string; belowFloor: string[]; floor: number; steps: number } };
  assert.equal(phase.mode, "run");
  const plain = runInvariantScenarios({ scenarios: 40, seed: 1n });
  assert.deepEqual([phase.ran.scenarios, phase.ran.seed, phase.ran.digest, phase.ran.steps], [40, "1", plain.digest, plain.steps]);
  assert.deepEqual(phase.ran.belowFloor, plain.belowFloor, "the run reports the coverage branches below the floor, as the plain run does");
  assert.equal(phase.ran.floor, plain.floor);
});

// G3 at the picks (user decision 2026-12-05): `--invariants N --invariants-params picks` runs the scenarios at the picks.
const FULL_PICKS: ra.PickOut[] = [
  ["minEntryFeeWad", "0.0001"],
  ["maxEntryFeeWad", "0.0002"],
  ["forecastCommitSeconds", "3600"],
  ["forecastRevealSeconds", "43200"],
  ["maxWindows", "24"],
  ["minAllowance", "100"],
  ["maxFundingLead", "7"],
  ["minAllowanceStepBps", "500"],
  ["minEscrowAdd", "100"],
  ["minCommitDeposit", "0.1"],
].map(([parameter, value]) => ({ parameter: parameter!, oq: "x", status: "picked", value, unit: "u", basis: "b" }));

test("--invariants-params picks is parsed, defaults to Q13_PARAMS (absent), and needs a run to apply to", () => {
  assert.deepEqual(parseArguments(["--invariants", "50", "--invariants-params", "picks"]).invariantsParams, "picks");
  assert.deepEqual(parseArguments(["--invariants", "50", "--invariants-params", "q13"]).invariantsParams, "q13");
  assert.equal("invariantsParams" in parseArguments(["--invariants", "50"]), false, "absent unless named");
  assert.throws(() => parseArguments(["--invariants", "50", "--invariants-params", "mainnet"]), /--invariants-params must be q13 or picks, got mainnet/);
  assert.throws(() => parseArguments(["--invariants-params"]), /--invariants-params needs a value/);
  assert.throws(() => parseArguments(["--invariants-params", "picks"]), /--invariants-params needs --invariants N with N above 0/);
  assert.throws(() => parseArguments(["--invariants", "0", "--invariants-params", "picks"]), /--invariants-params needs --invariants N with N above 0/);
});

test("picksParams is Q13_PARAMS overridden by the ten picks, in base units, and refuses a pick that is missing", () => {
  const params = ra.picksParams(FULL_PICKS);
  assert.deepEqual(params, {
    ...Q13_PARAMS,
    minEntryFeeWad: 10n ** 14n,
    maxEntryFeeWad: 2n * 10n ** 14n,
    forecastCommitSeconds: 3_600n,
    forecastRevealSeconds: 43_200n,
    maxWindows: 24n,
    minAllowanceStepBps: 500n,
    minAllowance: 100n * 10n ** 18n,
    maxFundingLead: 7n * 86_400n,
    minEscrowAdd: 100n * 10n ** 18n,
    minCommitDeposit: 10n ** 17n,
  });
  assert.deepEqual(ra.paramsComparison(FULL_PICKS, ra.paramsStrings(params)).filter((row) => !row.equal), [], "the params built from the picks compare equal to them field by field");
  for (const field of ["minEntryFeeWad", "maxEntryFeeWad", "forecastCommitSeconds", "forecastRevealSeconds", "maxWindows", "minAllowanceStepBps", "minAllowance", "maxFundingLead", "minEscrowAdd", "minCommitDeposit"]) {
    assert.throws(() => ra.picksParams(FULL_PICKS.filter((p) => p.parameter !== field)), new RegExp(`pick ${field} is missing`), field);
    assert.throws(() => ra.picksParams(FULL_PICKS.map((p) => (p.parameter === field ? { ...p, value: undefined } : p))), new RegExp(`pick ${field} is missing`), `${field} without a value`);
  }
  assert.equal(ra.picksParams(FULL_PICKS.map((p) => (p.parameter === "minCommitDeposit" ? { ...p, value: "0" } : p))).minCommitDeposit, 1n, "0 is one base unit, as the comparison reads it");
});

test("--invariants N --invariants-params picks runs the scenarios at the picks read from phase-sweeps.json, records them, and sets runAtPicks", () => {
  const dir = phaseCopy();
  const picks = (readJson(dir, "phase-sweeps.json") as unknown as { picks: ra.PickOut[] }).picks;
  const expected = ra.picksParams(picks);
  const given: unknown[] = [];
  const runner = (options: Parameters<typeof runInvariantScenarios>[0]) => {
    given.push(options.params);
    return smallReport({ scenarios: options.scenarios });
  };
  const result = runAll({ out: dir, mode: "quick", seed: 1n, invariants: 5, invariantsParams: "picks", phases: ["invariants", "summary"] }, { runInvariants: runner });
  assert.deepEqual(given, [expected], "the runner got the picks as its params");
  assert.equal(result.invariants?.code, 0);
  const phase = readJson(dir, "phase-invariants.json") as { ran: { paramsSource: string; params: Record<string, string>; matchesRecordedDigest?: boolean } };
  assert.equal(phase.ran.paramsSource, "picks");
  assert.deepEqual(phase.ran.params, ra.paramsStrings(expected));
  assert.equal(result.summary!.invariants.runAtPicks, true);
  const text = read(dir, "invariants.md");
  assert.match(text, /at the picks/i);
  assert.doesNotMatch(text, /does not cover the picked values/);
  assert.equal(result.summary!.invariants.paramsComparison.every((row) => row.q13Params.length > 0), true);
  // A run of the default params is not at the picks, and passes no params to the runner.
  const plain: unknown[] = [];
  const other = phaseCopy();
  const again = runAll({ out: other, mode: "quick", seed: 1n, invariants: 5, phases: ["invariants", "summary"] }, { runInvariants: (o) => (plain.push(o.params), smallReport({ scenarios: o.scenarios })) });
  assert.deepEqual(plain, [undefined]);
  assert.equal(again.summary!.invariants.runAtPicks, false);
  assert.equal((readJson(other, "phase-invariants.json") as { ran: { paramsSource: string } }).ran.paramsSource, "Q13_PARAMS");
});

test("a run at the picks does not compare its digest with the recorded Q13_PARAMS run, and refuses when phase-sweeps.json or a pick is missing", () => {
  const dir = scratch();
  assert.throws(() => runAll({ out: dir, mode: "quick", seed: 1n, invariants: 5, invariantsParams: "picks", phases: ["invariants"] }, { runInvariants: () => smallReport() }), /phase-sweeps\.json is missing/);
  const copy = phaseCopy();
  const result = runAll({ out: copy, mode: "quick", seed: 1n, invariants: 1_000_000, invariantsParams: "picks", phases: ["invariants"] }, { runInvariants: () => smallReport({ scenarios: 1_000_000, digest: "0000000000000000" }) });
  assert.equal(result.invariants?.code, 0, "another digest is expected at other params");
  assert.equal((readJson(copy, "phase-invariants.json") as { ran: { matchesRecordedDigest?: boolean } }).ran.matchesRecordedDigest, undefined);
  const stale = phaseCopy();
  editPhase(stale, "phase-sweeps.json", (json) => {
    json.picks = json.picks.filter((p: any) => p.parameter !== "minEscrowAdd");
  });
  assert.throws(() => runAll({ out: stale, mode: "quick", seed: 1n, invariants: 5, invariantsParams: "picks", phases: ["invariants"] }, { runInvariants: () => smallReport() }), /pick minEscrowAdd is missing/);
});

test("a real run at the picks (the quick sweeps' picks) finishes without a harness failure", () => {
  const dir = phaseCopy();
  const result = runAll({ out: dir, mode: "quick", seed: 1n, invariants: 12, invariantsParams: "picks", phases: ["invariants"] });
  const phase = readJson(dir, "phase-invariants.json") as { ran: { scenarios: number; steps: number; params: Record<string, string> } };
  assert.equal(phase.ran.scenarios, 12);
  assert.ok(phase.ran.steps > 300);
  assert.equal(phase.ran.params["forecastCommitSeconds"], "3600");
  assert.ok(result.invariants !== undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
// Determinism, times and the phase files
// ---------------------------------------------------------------------------------------------------------------------

// That the same seed gives the same digest is held by the run stopped after three strategies, below: it makes every phase a second time.
test("a run with another seed is stamped with it and has other random searches and other sampled paths, not only another seed in the files", () => {
  const first = quick();
  const dir = scratch();
  const summary = summaryOf(runAll(quickOptions(dir, { seed: 2n })));
  assert.equal(summary.seed, "2");
  assert.match(summary.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(summary.digest, first.summary.digest);
  for (const phase of ["sweeps", "sponsor", "strategies"]) assert.equal(readJson(dir, `phase-${phase}.json`)["seed"], "2", phase);

  // The digest, the hash of the inputs, the notes and the table headings have the seed in them, so a run that ignored it would still
  // differ there: only the results are compared, without the seed's own number.
  const unnamed = (text: string): string => text.replace(/seed:? \d+/g, "seed");
  const searched = (from: string, id: string): string => unnamed(JSON.stringify(stripSeconds(readJson(from, checkpointFile(id))["result"])));
  for (const id of ["T-1", "T-8", "T-39"]) assert.notEqual(searched(dir, id), searched(first.dir, id), `${id} searches from the seed`);
  assert.equal(searched(dir, "T-48"), searched(first.dir, "T-48"), "a strategy that searches nothing has the same result, so what differs above is the search");
  const sections = (from: string): string[] => unnamed(read(from, "sponsor-cost.md")).split("\n## ").slice(1);
  const second = sections(dir);
  const sampled = sections(first.dir).filter((text, i) => text !== second[i]).map((text) => text.split(",")[0]);
  assert.deepEqual(sampled, ["Six scenarios", "Cost against forecasters"], "what has samples: the martingale world and the cost table");
});

test("run times are recorded for every phase and every strategy, and they are not part of the digest", () => {
  const { summary } = quick();
  for (const phase of ["strategies", "sweeps", "sponsor", "invariants"] as const) assert.ok(Number.isFinite(summary.seconds[phase]) && summary.seconds[phase] >= 0, phase);
  assert.ok(Number.isFinite(summary.seconds.total) && summary.seconds.total > 0);
  assert.ok(summary.seconds.total >= summary.seconds.strategies, "the total covers the phases");
  for (const row of summary.strategies) assert.ok(Number.isFinite(row.seconds) && row.seconds >= 0, row.strategyId);
});

test("the summary phase refuses a phase file that carries another criteria hash, and one that is missing", () => {
  const dir = scratch();
  assert.throws(() => runAll(quickOptions(dir, { phases: ["summary"] })), /phase-strategies\.json/);
  const { dir: full } = quick();
  for (const name of readdirSync(full).filter((n) => n.startsWith("phase-"))) writeFileSync(join(dir, name), read(full, name));
  assert.equal(summaryOf(runAll(quickOptions(dir, { phases: ["summary"] }))).digest, quick().summary.digest, "the summary alone, from the phase files, is the same summary");
  const stale = JSON.parse(read(dir, "phase-sweeps.json")) as Record<string, unknown>;
  stale["criteriaSha256"] = "0".repeat(64);
  writeFileSync(join(dir, "phase-sweeps.json"), JSON.stringify(stale));
  assert.throws(() => runAll(quickOptions(dir, { phases: ["summary"] })), /criteriaSha256/);
  assert.ok(existsSync(join(dir, "phase-strategies.json")));
});

// ---------------------------------------------------------------------------------------------------------------------
// Fix round 1 (review of Task 9 part A)
// ---------------------------------------------------------------------------------------------------------------------

const byId = (summary: Summary, id: string) => summary.strategies.find((s) => s.strategyId === id)!;

// M1: curve cells are visible.
test("verdicts.md has a curve-not-passing column and a line per strategy whose curve cells do not pass (T-3: fixed depth beyond the safe depth)", () => {
  const { dir, summary } = quick();
  const table = read(dir, "verdicts.md");
  assert.ok(table.includes("| Curve cells | Curve not passing |"), "the column is there");
  const t3 = byId(summary, "T-3");
  assert.deepEqual([t3.curveCells, t3.curveNotPassing], [2, 2]);
  const row = table.split("\n").find((line) => line.startsWith("| T-3 |"))!;
  assert.match(row, /\| 8 \| 0 \| 2 \| 2 \|/, "gate cells 8, not passing 0, curve cells 2, curve not passing 2");
  const lines = table.split("\n").filter((line) => /^- T-\d+[ab]?: \d+ of \d+ curve cells do not pass/.test(line));
  assert.deepEqual(lines.map((line) => line.slice(0, line.indexOf(" ("))), ["- T-3: 2 of 2 curve cells do not pass"]);
  assert.ok(lines[0]!.includes("a fixed depth beyond the cell's own safe depth"));
  assert.ok(lines[0]!.includes("T-3/B1=1000/T=18/d=10/D=136/phi=0.0002/b=0.5/q=0.5 (FAIL)"), "the cell id and its verdict are named");
  // Every strategy with a curve failure has its line.
  for (const r of summary.strategies.filter((s) => s.curveNotPassing > 0)) assert.ok(lines.some((line) => line.startsWith(`- ${r.strategyId}:`)), r.strategyId);
});

// M6: gate and curve cell counts of the strategies that split their cells.
test("T-3, T-6 and T-7 split their cells into gate rows and curve cells: a quick run's counts and the cells listed", () => {
  const { summary } = quick();
  const counts = (id: string) => {
    const r = byId(summary, id);
    return [r.cells, r.notPassing, r.curveCells, r.curveNotPassing];
  };
  assert.deepEqual(counts("T-3"), [8, 0, 2, 2], "T-3 quick: 8 gate rows at the safe depth or by the makers' rule, 2 fixed depths beyond it");
  assert.deepEqual(counts("T-6"), [12, 0, 4, 0], "T-6 quick: 12 cells inside the fee band, 4 outside it");
  assert.deepEqual(counts("T-7"), [12, 0, 4, 0], "T-7 quick: 12 cells inside the fee band, 4 outside it");
  assert.deepEqual(byId(summary, "T-3").curveFailingCells?.map((c) => c.cellId), ["T-3/B1=1000/T=18/d=10/D=10/phi=0.0002/b=0.5/q=0.5", "T-3/B1=1000/T=18/d=10/D=136/phi=0.0002/b=0.5/q=0.5"]);
  // No gate row of T-6 or T-7 is outside the band: the cells the run played are in the failing or curve sets only by their fee.
  assert.equal(byId(summary, "T-6").counts["PASS"], 12);
  assert.equal(byId(summary, "T-7").counts["PASS"], 12);
});

test("the full grids of T-6 and T-7 split by the fee band: 160 gate rows and 400 curve cells (T-6), 660 and 1,650 (T-7)", () => {
  for (const [name, cells, expected] of [["T-6", [...t6.cells()], [160, 400]], ["T-7", [...t7.cells()], [660, 1650]]] as const) {
    const inside = cells.filter((cell) => ra.inBand(cell.entryFeeRate));
    assert.deepEqual([inside.length, cells.length - inside.length], expected, name);
    assert.deepEqual([...new Set(inside.map((cell) => cell.entryFeeRate))].sort(), ["0.0001", "0.0002"], `${name}: the gate rows are the fees 0.0001 and 0.0002`);
  }
});

test("T-46 at its full grid: 24 gate rows, no curve cell, the FAILs at the 50, 51 and 52% cartels under (e), each at the registered slash as the INVALID value", () => {
  const { result } = ra.runStrategy("T-46", { mode: "full", seed: 1n }, registration.amended);
  assert.deepEqual([result.cells, result.notPassing, result.curveCells, result.curveNotPassing, result.undecidedCells], [24, 3, 0, 0, 0]);
  assert.deepEqual(result.counts, { PASS: 9, "MARGINAL-EXACT": 0, "MATCHES-DISCLOSURE": 0, "MEASURED-AND-REPORTED": 12, BORDERLINE: 0, FAIL: 3 });
  assert.deepEqual(result.failingCells.map((c) => [c.cellId, c.verdict]), [
    ["T-46/jurors=100/stake=100000000/cartel=50%/maxPayout=1000/rules=oq29e/value=5000000/settling=atTimeout", "FAIL"],
    ["T-46/jurors=100/stake=100000000/cartel=51%/maxPayout=1000/rules=oq29e/value=5100000/settling=atTimeout", "FAIL"],
    ["T-46/jurors=100/stake=100000000/cartel=52%/maxPayout=1000/rules=oq29e/value=5200000/settling=atTimeout", "FAIL"],
  ]);
});

test("the counts of the full mode are the plan's: 300,000 random strategies, 100,000 searches in each T-8 mode, T-39 crowds up to 10^4", () => {
  assert.deepEqual(ra.COUNTS.full, { t1Search: 300_000, t8Search: 100_000, t39: { samples: 5_000, crowd: [3, 10, 100, 1_000, 10_000] } });
  assert.ok(ra.COUNTS.quick.t1Search < 300_000 && ra.COUNTS.quick.t8Search < 100_000 && ra.COUNTS.quick.t39.crowd.at(-1)! < 10_000, "a quick run is smaller");
});

test("the fee band is [0.0001, 0.0002] and its edges are inside it", () => {
  assert.deepEqual(ra.FEE_BAND, { min: "0.0001", max: "0.0002" });
  assert.deepEqual(["0.00005", "0.0001", "0.00015", "0.0002", "0.0005", "0.001"].map((fee) => ra.inBand(fee)), [false, true, true, true, false, false]);
});

// M2: a FAIL is decided only at the decided cells.
test("a FAIL is decided only at the cells the user decided: T-13b with a trade, T-30 on boundShares at 5%, T-46 at 50 to 52% at the registered slash, T-29 at the 50% equal-stake held cell", () => {
  const decided = ra.isDecidedCell;
  assert.equal(decided("T-13b", "T-13b/B1=1000/b0=0.3/phi=0.001/y=YES/trade=10000@w1"), true);
  assert.equal(decided("T-13b", "T-13b/B1=1000/b0=0.3/phi=0.001/y=NO/trade=maker-limit@w1"), true);
  assert.equal(decided("T-13b", "T-13b/B1=1000/b0=0.3/phi=0.001/y=YES/trade=0@w1"), false, "the cell without a trade matches the disclosure and must not fail");
  assert.equal(decided("T-13b", "T-13b/B1=1000/b0=0.3/phi=0.001/y=YES/no-trade"), false);
  assert.equal(decided("T-30", "T-30/maxPayout=100/bounty=10000/basis=boundShares/bondBps=500/dir=YES/b0=0.5/phi=0.0002"), true);
  assert.equal(decided("T-30", "T-30/maxPayout=100/bounty=10000/basis=maxPayout/bondBps=500/dir=YES/b0=0.5/phi=0.0002"), false);
  assert.equal(decided("T-30", "T-30/maxPayout=100/bounty=10000/basis=boundShares/bondBps=900/dir=YES/b0=0.5/phi=0.0002"), false);
  for (const [share, value] of [["50", "5000000"], ["51", "5100000"], ["52", "5200000"]]) assert.equal(decided("T-46", `T-46/jurors=100/stake=100000000/cartel=${share}%/maxPayout=1000/rules=oq29e/value=${value}/settling=atTimeout`), true, share);
  assert.equal(decided("T-46", "T-46/jurors=100/stake=100000000/cartel=53%/maxPayout=1000/rules=oq29e/value=5300000/settling=atTimeout"), false, "from 53% the registered rule holds");
  assert.equal(decided("T-46", "T-46/jurors=100/stake=100000000/cartel=50%/maxPayout=1000/rules=oq29e/value=1/settling=atTimeout"), false, "another INVALID value is not the registered claim");
  assert.equal(decided("T-46", "T-46/jurors=100/stake=100000000/cartel=50%/maxPayout=1000/rules=today/value=5000000/settling=atTimeout"), false);
  assert.equal(decided("T-29", "T-29/y=YES/rules=oq29e/trade=maker-limit/B1=1000/b0=0.30/maxPayout=1000/jurors=100/basis=held/shape=equal/path=T-46 (50%)"), true);
  assert.equal(decided("T-29", "T-29/y=YES/rules=oq29e/trade=maker-limit/B1=1000/b0=0.30/maxPayout=1000/jurors=100/basis=held/shape=zipf/path=T-46 (50%)"), false);
  assert.equal(decided("T-29", "T-29/y=YES/rules=oq29e/trade=maker-limit/B1=1000/b0=0.30/maxPayout=1000/jurors=100/basis=loss/shape=equal/path=T-46 (50%)"), false);
  assert.equal(decided("T-1", "T-1/anything"), false, "a strategy with no decision has no decided cell");
});

test("a strategy that fails at a cell the user did not decide is undecided, whatever its verdict, and the cell is named", () => {
  const dir = phaseCopy();
  const extra = { cellId: "T-46/jurors=100/stake=100000000/cartel=60%/maxPayout=1000/rules=oq29e/value=6000000/settling=atTimeout", verdict: "FAIL", reason: "synthetic" };
  editPhase(dir, "phase-strategies.json", (json) => {
    const t46 = json.strategies.find((s: any) => s.strategyId === "T-46");
    t46.failingCells.push(extra);
    t46.notPassing += 1;
    t46.undecidedCells = 1;
    t46.counts.FAIL += 1;
  });
  const summary = summaryOf(runAll(quickOptions(dir, { phases: ["summary"] })));
  assert.deepEqual(summary.g1.failing, ["T-13b", "T-29", "T-30", "T-46"]);
  assert.deepEqual(summary.g1.undecided, ["T-46"]);
  const t46 = byId(summary, "T-46");
  assert.equal(t46.undecidedNotPassing, 1);
  assert.match(t46.disposition, /^UNDECIDED: 1 of 2 not-passing cells are outside the decided cells.*cartel=60%/);
  assert.ok(!t46.disposition.includes("FAIL kept"), "the decision does not cover it");
  assert.match(read(dir, "verdicts.md"), /undecided T-46;/);
  // The other decided strategies stay decided.
  assert.match(byId(summary, "T-30").disposition, /FAIL kept/);
});

test("an older phase file (no undecidedCells) is checked on the failing cells it lists, and a hidden tail is reported as not checked", () => {
  const dir = phaseCopy();
  editPhase(dir, "phase-strategies.json", (json) => {
    const t30 = json.strategies.find((s: any) => s.strategyId === "T-30");
    delete t30.undecidedCells;
    t30.failingCells.push({ cellId: "T-30/maxPayout=100/bounty=10000/basis=maxPayout/bondBps=500/dir=YES/b0=0.5/phi=0.0002", verdict: "FAIL", reason: "synthetic" });
    t30.notPassing += 3;
    const t13b = json.strategies.find((s: any) => s.strategyId === "T-13b");
    delete t13b.undecidedCells;
    t13b.notPassing += 4;
  });
  const summary = summaryOf(runAll(quickOptions(dir, { phases: ["summary"] })));
  assert.deepEqual(summary.g1.undecided, ["T-30"], "T-30's listed maxPayout cell is outside the decided set");
  assert.equal(byId(summary, "T-30").undecidedNotPassing, 1);
  assert.equal(byId(summary, "T-30").unchecked, 2);
  assert.equal(byId(summary, "T-13b").unchecked, 4);
  assert.equal(byId(summary, "T-13b").undecidedNotPassing, 0);
  assert.match(byId(summary, "T-13b").disposition, /OQ-15 disclosure gap/, "T-13b's listed cells are all decided cells");
  assert.match(read(dir, "verdicts.md"), /Not checked: T-13b has 4 not-passing cells/);
});

test("a quick run's decided strategies have no cell outside the decided set", () => {
  const { summary } = quick();
  for (const id of ["T-13b", "T-29", "T-30", "T-46"]) assert.equal(byId(summary, id).undecidedNotPassing, 0, id);
  assert.equal(byId(summary, "T-13b").undecidedCells, 0);
  assert.ok(byId(summary, "T-13b").notPassing > 0 && byId(summary, "T-13b").notPassing === byId(summary, "T-13b").failingCells.length);
});

test("the collector counts a not-passing gate row outside the decided cells, always lists it, and caps the listed decided cells at 50", () => {
  const base = t46.cellOf({ ruleSet: "oq29e", cartelShare: "50" });
  const registered = t46.run(base, registration.amended).figures["tenPercentOfCartelWeight"]!;
  const failing = t46.run({ ...base, invalidValue: registered }, registration.amended).cell!;
  const feed = (strategyId: string, times: number) => {
    const collector = new ra.Collector(strategyId, registration.amended);
    for (let i = 0; i < times; i++) collector.exact(failing);
    return collector.result(0);
  };
  const decided = feed("T-46", 60);
  assert.deepEqual([decided.notPassing, decided.undecidedCells, decided.failingCells.length], [60, 0, 50], "the decided cells fill the usual cap of 50");
  const undecided = feed("T-1", 60);
  assert.deepEqual([undecided.notPassing, undecided.undecidedCells, undecided.failingCells.length], [60, 60, 60], "a cell no decision covers is always listed, beyond the cap of 50");
  assert.equal(undecided.verdict, "FAIL");
  const curve = new ra.Collector("T-46", registration.amended);
  curve.curve("cell-a", "FAIL", "x");
  curve.curve("cell-b", "PASS");
  const result = curve.result(0);
  assert.deepEqual([result.curveCells, result.curveNotPassing, result.cells, result.curveFailingCells?.map((c) => c.cellId)], [2, 1, 0, ["cell-a"]], "a curve cell is counted and listed when it does not pass, and is never a gate row");
});

// M3: --invariants N.
// A real report of five scenarios, made clean (five scenarios do not reach every coverage branch, which the floor of a long run demands).
const smallReport = (over: Partial<ReturnType<typeof runInvariantScenarios>> = {}) => ({ ...runInvariantScenarios({ scenarios: 5, seed: 1n }), belowFloor: [] as string[], ...over });

test("--invariants N reports progress, records the harness's own verdict, and at the recorded run's size and seed compares the digest", () => {
  const dir = scratch();
  const lines: string[] = [];
  const seen: { progressEvery?: number | undefined }[] = [];
  const runner = (options: Parameters<typeof runInvariantScenarios>[0]) => {
    seen.push({ progressEvery: options.progressEvery });
    options.onProgress?.(10_000);
    return smallReport({ scenarios: 1_000_000, digest: RECORDED_INVARIANT_RUN.digest });
  };
  const result = runAll({ out: dir, mode: "quick", seed: 1n, invariants: 1_000_000, phases: ["invariants"] }, { progress: (line) => lines.push(line), runInvariants: runner });
  assert.deepEqual(seen, [{ progressEvery: 10_000 }]);
  assert.ok(lines.some((line) => /^invariants: progress 10000 of 1000000 scenarios, [\d.]+ s elapsed, about \d+ s left$/.test(line)), lines.join("\n"));
  assert.deepEqual(result.invariants, { code: 0, messages: [] });
  const phase = readJson(dir, "phase-invariants.json") as { ran: { exitCode: number; messages: string[]; matchesRecordedDigest?: boolean } };
  assert.deepEqual([phase.ran.exitCode, phase.ran.messages, phase.ran.matchesRecordedDigest], [0, [], true]);
});

test("--invariants 10^6 with seed 1 whose digest is not the recorded 12637a9fcc90e444 exits 1 and names both digests; another size or seed is not compared", () => {
  const dir = scratch();
  const result = runAll({ out: dir, mode: "quick", seed: 1n, invariants: 1_000_000, phases: ["invariants"] }, { runInvariants: () => smallReport({ scenarios: 1_000_000, digest: "0000000000000000" }) });
  assert.equal(result.invariants?.code, 1);
  assert.match(result.invariants!.messages.join("\n"), /digest 0000000000000000 differs from the recorded 12637a9fcc90e444/);
  const phase = readJson(dir, "phase-invariants.json") as { ran: { exitCode: number; matchesRecordedDigest?: boolean } };
  assert.deepEqual([phase.ran.exitCode, phase.ran.matchesRecordedDigest], [1, false]);
  const other = runAll({ out: scratch(), mode: "quick", seed: 1n, invariants: 999_999, phases: ["invariants"] }, { runInvariants: () => smallReport({ scenarios: 999_999, digest: "0000000000000000" }) });
  assert.equal(other.invariants?.code, 0, "another size is not the recorded run");
  const otherSeed = runAll({ out: scratch(), mode: "quick", seed: 2n, invariants: 1_000_000, phases: ["invariants"] }, { runInvariants: () => smallReport({ scenarios: 1_000_000, seed: 2n, digest: "0000000000000000" }) });
  assert.equal(otherSeed.invariants?.code, 0, "another seed is not the recorded run");
  assert.equal(ra.recordedDigestMismatch({ scenarios: 1_000_000, seed: 1n, digest: RECORDED_INVARIANT_RUN.digest }), undefined);
  assert.equal(ra.recordedDigestMismatch({ scenarios: 1_000_000, seed: 2n, digest: "x" }), undefined);
});

test("--invariants N uses the harness's exitVerdict: a coverage branch below the floor or an unknown divergence class is exit 1, with its messages recorded", () => {
  const dir = scratch();
  const below = smallReport({ belowFloor: ["settle.invalid"] });
  const result = runAll({ out: dir, mode: "quick", seed: 1n, invariants: 5, phases: ["invariants"] }, { runInvariants: () => below });
  assert.equal(result.invariants?.code, 1);
  assert.match(result.invariants!.messages.join("\n"), /coverage branch below the floor of \d+: settle\.invalid/);
  const phase = readJson(dir, "phase-invariants.json") as { ran: { exitCode: number; messages: string[]; belowFloor: string[] } };
  assert.deepEqual([phase.ran.exitCode, phase.ran.belowFloor], [1, ["settle.invalid"]]);
  assert.match(phase.ran.messages[0]!, /below the floor/);
  const unknown = smallReport({ divergence: { ...smallReport().divergence, classes: { "no-such-class": 2 }, first: { "no-such-class": 7 } } });
  const again = runAll({ out: scratch(), mode: "quick", seed: 1n, invariants: 5, phases: ["invariants"] }, { runInvariants: () => unknown });
  assert.equal(again.invariants?.code, 1);
  assert.match(again.invariants!.messages.join("\n"), /divergence class not known: no-such-class \(2 times, first at scenario index 7\)/);
});

test("a run at the picks whose runner reports the step class addEscrow:InvalidAllowance>ok exits 0, and the same report at Q13_PARAMS exits 1", () => {
  const step = "addEscrow:InvalidAllowance>ok";
  const withStep = () => smallReport({ divergence: { ...smallReport().divergence, classes: { [step]: 3 }, first: { [step]: 4 } } });
  const picked = runAll({ out: phaseCopy(), mode: "quick", seed: 1n, invariants: 5, invariantsParams: "picks", phases: ["invariants"] }, { runInvariants: withStep });
  assert.deepEqual(picked.invariants, { code: 0, messages: [] });
  const flat = runAll({ out: phaseCopy(), mode: "quick", seed: 1n, invariants: 5, phases: ["invariants"] }, { runInvariants: withStep });
  assert.equal(flat.invariants?.code, 1);
  assert.match(flat.invariants!.messages.join("\n"), /addEscrow:InvalidAllowance>ok/);
});

test("invariants.md says that the exact engine stops after a divergence, prints how many scenarios skip their drift checks, and the verified step edges", () => {
  const step = "addEscrow:InvalidAllowance>ok";
  const dir = phaseCopy();
  const base = smallReport();
  runAll({ out: dir, mode: "quick", seed: 1n, invariants: 5, invariantsParams: "picks", phases: ["invariants", "summary"] }, { runInvariants: () => smallReport({ divergence: { ...base.divergence, scenarios: 3, classes: { [step]: 4 }, first: { [step]: 1 }, stepEdgesVerified: 4 } }) });
  const ran = (readJson(dir, "phase-invariants.json") as { ran: { divergedScenarios: number; stepEdgesVerified: number } }).ran;
  assert.deepEqual([ran.divergedScenarios, ran.stepEdgesVerified], [3, 4]);
  const text = read(dir, "invariants.md");
  assert.match(text, /exact engine stops following for the rest of that scenario/);
  assert.match(text, /drift checks .* are skipped for those scenarios: 3 of 5 scenarios/);
  assert.match(text, /whose cause was verified .*: 4\./);
});

test("a failed --invariants run shows in invariants.md, and a harness failure on the command line is a clear message and exit 1", () => {
  // Over the shared quick run's phase files: only the invariants phase and the summary write what is read here.
  const dir = phaseCopy();
  runAll({ out: dir, mode: "quick", seed: 1n, invariants: 5, phases: ["invariants", "summary"] }, { runInvariants: () => smallReport({ belowFloor: ["settle.invalid"] }) });
  assert.match(read(dir, "invariants.md"), /\*\*FAILED\*\* \(exit 1\): coverage branch below the floor/);
  // The command line: a missing phase file is an error message and exit 1, not a stack trace.
  const empty = scratch();
  const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/q13/run-all.ts", "--quick", "--phases", "summary", "--out", empty], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^run-all failed: phase-strategies\.json is missing/m);
  assert.ok(!run.stderr.includes("    at "), "no stack trace");
});

// M4: progress.
test("the strategies phase writes one progress line per strategy, with its id and seconds, and the phases write theirs", () => {
  const { progress } = quick();
  const lines = progress.filter((line) => line.startsWith("strategies: "));
  assert.equal(lines.length, 24, "27 strategies less T-26, T-49 and T-29, which the sweeps phase makes");
  assert.match(lines[0]!, /^strategies: T-1 done in [\d.]+ s \(1 of 24, [\d.]+ s elapsed\)$/);
  assert.match(lines[23]!, /^strategies: T-48 done in [\d.]+ s \(24 of 24, /);
  assert.deepEqual(lines.map((line) => line.split(" ")[1]).slice(0, 4), ["T-1", "T-2", "T-3", "T-5"]);
  for (const phase of PHASES.filter((p) => p !== "summary")) {
    assert.ok(progress.includes(`phase ${phase}: started`), phase);
    assert.ok(progress.some((line) => line.startsWith(`phase ${phase}: done in `)), phase);
  }
});


// ---------------------------------------------------------------------------------------------------------------------
// Checkpoints of the strategies phase (a long run that is stopped goes on from the strategies it finished)
// ---------------------------------------------------------------------------------------------------------------------

const checkpointFile = (id: string): string => `checkpoint-strategies-${id}.json`;
const isDone = (line: string): boolean => /^strategies: \S+ done in /.test(line);
const isReused = (line: string): boolean => /^strategies: \S+ reused from its checkpoint/.test(line);

test("--strategies is a comma list of strategy ids, in the order given, and nothing else", () => {
  assert.deepEqual(parseArguments(["--strategies", "T-48,T-1"]).strategies, ["T-48", "T-1"]);
  assert.equal(parseArguments([]).strategies, undefined);
  assert.throws(() => parseArguments(["--strategies"]), /--strategies needs a value/);
  assert.throws(() => parseArguments(["--strategies", "T-1,"]), /--strategies/);
  assert.throws(() => parseArguments(["--strategies", "T-1,T-1"]), /twice/);
});

test("--strategies refuses an id the strategies phase does not run, and one the sweeps phase makes", () => {
  const dir = scratch();
  assert.throws(() => runAll(quickOptions(dir, { phases: ["strategies"], strategies: ["T-99"] })), /unknown strategy T-99/);
  assert.throws(() => runAll(quickOptions(dir, { phases: ["strategies"], strategies: ["T-26"] })), /T-26 is made by the sweeps phase/);
  assert.deepEqual(readdirSync(dir), [], "nothing was written");
});

test("each strategy's checkpoint is written, stamped and complete, as the strategy finishes, and no temporary file is left", () => {
  const { dir } = quick();
  const amendmentsHash = sha256(readFileSync("scripts/q13/criteria-amendments.json"));
  for (const id of STRATEGY_IDS) {
    const checkpoint = readJson(dir, checkpointFile(id)) as { strategyId: string; scale: string; seed: string; inputsSha256: string; result: { strategyId: string; cells: number }; gate: { passes: boolean } };
    assert.equal(checkpoint.strategyId, id);
    assert.equal(checkpoint.scale, "quick");
    assert.equal(checkpoint.seed, "1");
    assert.equal(checkpoint["criteriaSha256" as keyof typeof checkpoint], committedHash);
    assert.equal(checkpoint["amendmentsSha256" as keyof typeof checkpoint], amendmentsHash);
    assert.match(checkpoint.inputsSha256, /^[0-9a-f]{64}$/);
    assert.equal(checkpoint.result.strategyId, id);
    assert.ok(checkpoint.result.cells > 0);
  }
  assert.deepEqual(readdirSync(dir).filter((name) => /tmp|\.part/.test(name)), []);
});

test("a run stopped after three strategies goes on from them: the three are reused, the other 21 run, and every phase made again gives the phase file and the summary digest of an uninterrupted run", () => {
  const dir = scratch();
  let finished = 0;
  assert.throws(
    () =>
      runAll(quickOptions(dir, { phases: ["strategies"] }), {
        progress: (line) => {
          if (isDone(line) && ++finished === 3) throw new Error("stopped");
        },
      }),
    /stopped/,
  );
  assert.deepEqual(readdirSync(dir).sort(), STRATEGY_IDS.slice(0, 3).map(checkpointFile).sort(), "the three finished strategies left a checkpoint, and no phase file was written");

  const progress: string[] = [];
  const summary = summaryOf(runAll(quickOptions(dir), { progress: (line) => progress.push(line) }));
  const lines = progress.filter((line) => line.startsWith("strategies: "));
  assert.deepEqual(lines.filter(isReused).map((line) => line.split(" ")[1]), STRATEGY_IDS.slice(0, 3), "the reused strategies are printed");
  assert.deepEqual(lines.filter(isDone).map((line) => line.split(" ")[1]), STRATEGY_IDS.slice(3), "the others ran");
  assert.ok(progress.some((line) => /^checkpoints: 3 of 24 strategies reused \(T-1, T-2, T-3\)/.test(line)), progress.join("\n"));

  const shared = quick();
  assert.deepEqual(stripSeconds(readJson(dir, "phase-strategies.json")), stripSeconds(readJson(shared.dir, "phase-strategies.json")), "the same phase file as an uninterrupted run, but for the wall-clock times");
  for (const id of STRATEGY_IDS.slice(0, 3)) assert.equal(readJson(dir, checkpointFile(id))["strategyId"], id);

  // Every phase was made a second time here (the first three strategies before the stop), so this is the determinism of the whole run.
  assert.equal(summary.digest, shared.summary.digest);
});

test("a strategy whose result was made in one process is reused with its own time, and a reused checkpoint is not rerun", () => {
  const dir = scratch();
  runAll(quickOptions(dir, { phases: ["strategies"], strategies: ["T-5"] }));
  const before = readJson(dir, checkpointFile("T-5")) as { result: { seconds: number } };
  const edited = { ...before, result: { ...before.result, seconds: 123.4 } };
  writeFileSync(join(dir, checkpointFile("T-5")), JSON.stringify(edited));
  const progress: string[] = [];
  runAll(quickOptions(dir, { phases: ["strategies"], strategies: ["T-5"] }), { progress: (line) => progress.push(line) });
  assert.ok(progress.some((line) => isReused(line) && line.includes("T-5") && line.includes("123.4 s")), progress.join("\n"));
  assert.ok(!progress.some(isDone), "nothing ran");
});

test("--strategies runs only those, writes their checkpoints, and writes the phase file only when all 24 exist: T-48 alone, then the last two", () => {
  const dir = scratch();
  const first: string[] = [];
  runAll(quickOptions(dir, { phases: ["strategies"], strategies: ["T-48"] }), { progress: (line) => first.push(line) });
  assert.deepEqual(readdirSync(dir), [checkpointFile("T-48")], "the phase file is not written while strategies are missing");
  assert.ok(first.some((line) => /^checkpoints: 1 of 24 strategies exist; phase-strategies\.json is written when all 24 do \(missing: T-1, /.test(line)), first.join("\n"));
  assert.deepEqual(first.filter(isDone).map((line) => line.split(" ")[1]), ["T-48"]);

  // The checkpoints of the shared run stand for the runs of the other 21: only the last two are made here, in the registered order whatever
  // order the list has.
  const rest = ["T-3", "T-5"];
  for (const id of STRATEGY_IDS.filter((id) => id !== "T-48" && !rest.includes(id))) copyFileSync(join(quick().dir, checkpointFile(id)), join(dir, checkpointFile(id)));
  const second: string[] = [];
  runAll(quickOptions(dir, { phases: ["strategies"], strategies: [...rest].reverse() }), { progress: (line) => second.push(line) });
  assert.deepEqual(second.filter(isDone).map((line) => line.split(" ")[1]), rest, "nothing that has a checkpoint was run again");
  assert.ok(existsSync(join(dir, "phase-strategies.json")), "the last strategies completed the set");
  assert.deepEqual(stripSeconds(readJson(dir, "phase-strategies.json")), stripSeconds(readJson(quick().dir, "phase-strategies.json")));
});

test("a stale or damaged checkpoint is refused and its strategy runs again; a good one is then reused", () => {
  const dir = scratch();
  const options = quickOptions(dir, { phases: ["strategies"], strategies: ["T-5"] });
  runAll(options);
  const path = join(dir, checkpointFile("T-5"));
  const good = read(dir, checkpointFile("T-5"));
  const stale: readonly [string, (json: any) => void, RegExp][] = [
    ["the criteria hash", (j) => (j.criteriaSha256 = "0".repeat(64)), /criteriaSha256/],
    ["the amendments hash", (j) => (j.amendmentsSha256 = "1".repeat(64)), /amendmentsSha256/],
    ["the mode", (j) => (j.scale = "full"), /mode full/],
    ["the seed", (j) => (j.seed = "2"), /seed 2/],
    ["the strategy", (j) => (j.strategyId = "T-3"), /for T-3/],
    ["the inputs of the strategy", (j) => (j.inputsSha256 = "2".repeat(64)), /inputs/],
  ];
  for (const [what, edit, message] of stale) {
    writeFileSync(path, good);
    editPhase(dir, checkpointFile("T-5"), edit);
    const progress: string[] = [];
    runAll(options, { progress: (line) => progress.push(line) });
    assert.ok(progress.some((line) => /^strategies: T-5 checkpoint refused/.test(line) && message.test(line)), `${what}: ${progress.join("\n")}`);
    assert.ok(progress.some(isDone) && !progress.some(isReused), `${what}: the strategy ran again`);
    assert.equal(read(dir, checkpointFile("T-5")).length > 0 && (readJson(dir, checkpointFile("T-5")) as { seed: string }).seed, "1", `${what}: the checkpoint was written again`);
  }
  for (const damaged of ["", "{", "[]", "null", JSON.stringify({ strategyId: "T-5" })]) {
    writeFileSync(path, damaged);
    const progress: string[] = [];
    runAll(options, { progress: (line) => progress.push(line) });
    assert.ok(progress.some((line) => /^strategies: T-5 checkpoint refused/.test(line)), `damaged ${JSON.stringify(damaged)}: ${progress.join("\n")}`);
    assert.ok(progress.some(isDone), "the strategy ran again");
  }
  const again: string[] = [];
  runAll(options, { progress: (line) => again.push(line) });
  assert.ok(again.some(isReused) && !again.some(isDone));
});

test("the inputs of a strategy are part of its checkpoint's stamp: another fee band, another count and another strategy's source change them", () => {
  const a = ra.strategyInputsSha256("T-6", { mode: "quick", seed: 1n });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(ra.strategyInputsSha256("T-6", { mode: "quick", seed: 1n }), a, "stable");
  assert.notEqual(ra.strategyInputsSha256("T-6", { mode: "full", seed: 1n }), a, "the mode");
  assert.notEqual(ra.strategyInputsSha256("T-6", { mode: "quick", seed: 2n }), a, "the seed");
  assert.notEqual(ra.strategyInputsSha256("T-7", { mode: "quick", seed: 1n }), a, "the strategy");
});

test("the inputs of a strategy include the modules it imports, directly or not: t-9 changes T-10 (and not an unrelated strategy), t-2 changes T-3, t-48 changes T-45", () => {
  const options = { mode: "quick", seed: 1n } as const;
  // A reader that gives one module other bytes, as an edit of that module would.
  const edited = (suffix: string) => (url: URL): Uint8Array => {
    const bytes = readFileSync(url);
    return url.pathname.endsWith(suffix) ? Buffer.concat([bytes, Buffer.from("\n// edited\n")]) : bytes;
  };
  const cases: readonly [module: string, changes: string, unchanged: string][] = [
    ["/strategies/t-9.ts", "T-10", "T-6"],
    ["/strategies/t-2.ts", "T-3", "T-6"],
    ["/strategies/t-48.ts", "T-45", "T-6"],
  ];
  for (const [module, changes, unchanged] of cases) {
    assert.notEqual(ra.strategyInputsSha256(changes, options, edited(module)), ra.strategyInputsSha256(changes, options), `${module} changes ${changes}`);
    assert.equal(ra.strategyInputsSha256(unchanged, options, edited(module)), ra.strategyInputsSha256(unchanged, options), `${module} does not change ${unchanged}`);
  }
  // A shared module changes every strategy; a model file does too.
  assert.notEqual(ra.strategyInputsSha256("T-6", options, edited("/strategies/g1-arena.ts")), ra.strategyInputsSha256("T-6", options));
  assert.notEqual(ra.strategyInputsSha256("T-6", options, edited("/mechanism-model/src/bounty.ts")), ra.strategyInputsSha256("T-6", options));
});

test("composeGates over the gates of the strategies is gateG1 over all their rows: a strategy with no row, a bound with no row and a failing row, in gateG1's order", () => {
  const criteria = registration.amended;
  const options = { mode: "quick", seed: 1n } as const;
  const rowsOf = new Map(["T-1", "T-13b", "T-48"].map((id) => [id, ra.runStrategy(id, options, criteria).rows]));
  const metric = strategyOf(criteria, "T-48").bounds?.find((bound) => bound.rule !== "report")?.metric;
  assert.ok(metric !== undefined, "T-48 has a non-report bound");
  const rows = new Map(rowsOf);
  rows.set("T-48", rowsOf.get("T-48")!.filter((row) => row.metric !== metric));
  const cases: readonly [string, readonly string[], Map<string, readonly VerdictRow[]>][] = [
    ["every row there", ["T-1", "T-13b", "T-48"], rowsOf],
    // T-2 has no row at all, T-48 lacks the rows of one bound, T-13b fails: the strategies with no row come before the bounds.
    ["a strategy and a bound missing, a row failing", ["T-1", "T-48", "T-2", "T-13b"], rows],
    ["T-1 alone", ["T-1"], rows],
  ];
  for (const [what, ids, byId] of cases) {
    const together = ra.gateOut(ids.flatMap((id) => byId.get(id) ?? []), ids, criteria, registration.stamp);
    const composed = ra.composeGates(ids.map((id) => ra.gateOut(byId.get(id) ?? [], [id], criteria, registration.stamp)));
    assert.deepEqual(composed, together, what);
  }
  const mixed = ra.composeGates(["T-1", "T-48", "T-2", "T-13b"].map((id) => ra.gateOut(rows.get(id) ?? [], [id], criteria, registration.stamp)));
  assert.deepEqual(mixed.missing, ["T-2", `T-48:${metric}`], "the strategy with no row first, then the bound");
  assert.equal(mixed.passes, false);
  assert.ok(mixed.failing.some((row) => row.strategyId === "T-13b"), "a failing row is kept");
  assert.equal(ra.composeGates([]).passes, true, "nothing missing and nothing failing passes");
});

test("a strategies run that ends with fewer than 24 valid checkpoints removes the phase file an earlier run left, says so, and the summary then refuses it", () => {
  const dir = scratch();
  const old = join(dir, "phase-strategies.json");
  copyFileSync(join(quick().dir, "phase-strategies.json"), old);
  const progress: string[] = [];
  runAll(quickOptions(dir, { phases: ["strategies"], strategies: ["T-48"] }), { progress: (line) => progress.push(line) });
  assert.ok(!existsSync(old), "the old phase file is gone");
  assert.ok(progress.some((line) => /^checkpoints: .*phase-strategies\.json removed/.test(line)), progress.join("\n"));
  for (const name of readdirSync(quick().dir).filter((n) => /^phase-(sweeps|sponsor|invariants)/.test(n))) copyFileSync(join(quick().dir, name), join(dir, name));
  assert.throws(() => runAll(quickOptions(dir, { phases: ["summary"] })), /phase-strategies\.json/);
  // With no old file there is nothing to remove, and nothing is said.
  const clean = scratch();
  const lines: string[] = [];
  runAll(quickOptions(clean, { phases: ["strategies"], strategies: ["T-48"] }), { progress: (line) => lines.push(line) });
  assert.ok(!lines.some((line) => line.includes("removed")), lines.join("\n"));
});


// ---------------------------------------------------------------------------------------------------------------------
// The invariants phase can go on from a checkpoint (--resume)
// ---------------------------------------------------------------------------------------------------------------------

const INVARIANTS_CHECKPOINT = "checkpoint-invariants.json";
/** A stand-in for the runner that stops (throws) when the given number of checkpoints has been written, as a killed process would. */
const stopAfterCheckpoints = (count: number): typeof runInvariantScenarios => (options) => {
  let written = 0;
  return runInvariantScenarios({
    ...options,
    onCheckpoint: (state) => {
      options.onCheckpoint?.(state);
      if (++written === count) throw new Error("stopped");
    },
  });
};
const ranOf = (dir: string): Record<string, unknown> => (readJson(dir, "phase-invariants.json") as { ran: Record<string, unknown> }).ran;

test("--resume is parsed, and needs --invariants N", () => {
  assert.equal(parseArguments(["--invariants", "5", "--resume"]).resume, true);
  assert.equal(parseArguments(["--invariants", "5"]).resume, undefined);
  assert.throws(() => parseArguments(["--resume"]), /--resume needs --invariants N with N above 0/);
});

test("without --resume no invariants checkpoint is written", () => {
  const dir = scratch();
  runAll(quickOptions(dir, { phases: ["invariants"], invariants: 12 }), { checkpointEvery: 4 });
  assert.ok(!existsSync(join(dir, INVARIANTS_CHECKPOINT)));
});

test("an --invariants run with --resume stopped after two checkpoints goes on from the second and ends with the same result as an uninterrupted run", () => {
  const whole = scratch();
  runAll(quickOptions(whole, { phases: ["invariants"], invariants: 24 }));
  const dir = scratch();
  const options = quickOptions(dir, { phases: ["invariants"], invariants: 24, resume: true });
  assert.throws(() => runAll(options, { checkpointEvery: 8, runInvariants: stopAfterCheckpoints(2) }), /stopped/);
  const checkpoint = readJson(dir, INVARIANTS_CHECKPOINT) as { scenarios: number; seed: string; paramsSource: string; state: { done: number }; criteriaSha256: string };
  assert.deepEqual([checkpoint.scenarios, checkpoint.seed, checkpoint.paramsSource, checkpoint.state.done, checkpoint.criteriaSha256], [24, "1", "Q13_PARAMS", 16, committedHash]);
  assert.ok(!existsSync(join(dir, "phase-invariants.json")), "no phase file until the run ends");

  const progress: string[] = [];
  runAll(options, { checkpointEvery: 8, progress: (line) => progress.push(line) });
  assert.ok(progress.some((line) => line === "invariants: resuming from the checkpoint at 16 of 24 scenarios"), progress.join("\n"));
  assert.deepEqual(ranOf(dir), ranOf(whole), "the report, the digest and the verdict of an uninterrupted run");
});

test("a run with --resume and no checkpoint starts from zero, and a rerun of a finished run goes on from its last checkpoint to the same result", () => {
  const dir = scratch();
  const options = quickOptions(dir, { phases: ["invariants"], invariants: 12, resume: true });
  const first: string[] = [];
  runAll(options, { checkpointEvery: 4, progress: (line) => first.push(line) });
  assert.ok(!first.some((line) => line.includes("resuming")), "nothing to resume");
  const done = ranOf(dir);
  const checkpoint = readJson(dir, INVARIANTS_CHECKPOINT) as { state: { done: number } };
  assert.equal(checkpoint.state.done, 8, "the last checkpoint is the last multiple of the interval below the end");
  runAll(options, { checkpointEvery: 4 });
  assert.deepEqual(ranOf(dir), done);
});

test("a checkpoint of another run is refused and the run starts from zero: another seed, size, params, code or stamp, and a damaged file", () => {
  const dir = scratch();
  const options = quickOptions(dir, { phases: ["invariants"], invariants: 12, resume: true });
  assert.throws(() => runAll(options, { checkpointEvery: 4, runInvariants: stopAfterCheckpoints(1) }), /stopped/);
  const good = read(dir, INVARIANTS_CHECKPOINT);
  const whole = scratch();
  runAll(quickOptions(whole, { phases: ["invariants"], invariants: 12 }));
  const stale: readonly [string, (json: any) => void, RegExp][] = [
    ["the seed", (j) => (j.seed = "2"), /seed 2/],
    ["the size", (j) => (j.scenarios = 13), /13 scenarios/],
    ["the params", (j) => (j.paramsSource = "picks"), /picks/],
    ["a param value", (j) => (j.params.maxWindows = "99"), /params/],
    ["the code", (j) => (j.inputsSha256 = "3".repeat(64)), /inputs/],
    ["the criteria hash", (j) => (j.criteriaSha256 = "4".repeat(64)), /criteriaSha256/],
    ["the mode", (j) => (j.scale = "full"), /mode full/],
    ["the state", (j) => (j.state.coverage = undefined), /malformed/],
  ];
  for (const [what, edit, message] of stale) {
    writeFileSync(join(dir, INVARIANTS_CHECKPOINT), good);
    editPhase(dir, INVARIANTS_CHECKPOINT, edit);
    const progress: string[] = [];
    runAll(options, { checkpointEvery: 4, progress: (line) => progress.push(line) });
    assert.ok(progress.some((line) => /^invariants: checkpoint refused/.test(line) && message.test(line)), `${what}: ${progress.join("\n")}`);
    assert.ok(!progress.some((line) => line.includes("resuming")), what);
    assert.deepEqual(ranOf(dir), ranOf(whole), `${what}: it ran from zero`);
  }
  for (const damaged of ["", "{", "[]", "null"]) {
    writeFileSync(join(dir, INVARIANTS_CHECKPOINT), damaged);
    const progress: string[] = [];
    runAll(options, { checkpointEvery: 4, progress: (line) => progress.push(line) });
    assert.ok(progress.some((line) => /^invariants: checkpoint refused/.test(line)), `damaged ${JSON.stringify(damaged)}`);
    assert.deepEqual(ranOf(dir), ranOf(whole));
  }
});

// M5: the fee band.
test("the summary refuses to go on when the sweeps' picked fee band is not the band T-6 and T-7 were split by, and verdicts.md says so", () => {
  const dir = phaseCopy();
  editPhase(dir, "phase-sweeps.json", (json) => {
    json.picks.find((p: any) => p.parameter === "maxEntryFeeWad").value = "0.0005";
  });
  assert.throws(() => runAll(quickOptions(dir, { phases: ["summary"] })), /fee band mismatch: .*\[0\.0001, 0\.0002\].*\[0\.0001, 0\.0005\]/);
  assert.match(read(dir, "verdicts.md"), /FEE BAND MISMATCH/);
  assert.ok(!existsSync(join(dir, "summary.json")), "no summary is made");
  const lower = phaseCopy();
  editPhase(lower, "phase-sweeps.json", (json) => {
    json.picks.find((p: any) => p.parameter === "minEntryFeeWad").value = "0.00005";
  });
  assert.throws(() => runAll(quickOptions(lower, { phases: ["summary"] })), /fee band mismatch/);
  const recorded = phaseCopy();
  editPhase(recorded, "phase-strategies.json", (json) => {
    json.feeBand.max = "0.0005";
  });
  assert.throws(() => runAll(quickOptions(recorded, { phases: ["summary"] })), /fee band mismatch/, "the band the strategies phase recorded is checked too");
  assert.equal(quick().summary.g1.feeBandAgreesWithPicks, true);
});

// M6: readPhase.
test("the summary refuses a phase file made in another mode, with another seed, or under another amendments hash", () => {
  const stale = phaseCopy();
  editPhase(stale, "phase-sponsor.json", (json) => {
    json.scale = "full";
  });
  assert.throws(() => runAll(quickOptions(stale, { phases: ["summary"] })), /phase-sponsor\.json was made in mode full with seed 1, not quick with seed 1/);
  const otherSeed = phaseCopy();
  editPhase(otherSeed, "phase-sweeps.json", (json) => {
    json.seed = "2";
  });
  assert.throws(() => runAll(quickOptions(otherSeed, { phases: ["summary"] })), /phase-sweeps\.json was made in mode quick with seed 2, not quick with seed 1/);
  const amendments = phaseCopy();
  editPhase(amendments, "phase-invariants.json", (json) => {
    json.amendmentsSha256 = "0".repeat(64);
  });
  assert.throws(() => runAll(quickOptions(amendments, { phases: ["summary"] })), /phase-invariants\.json: .*amendmentsSha256 0{64}, not the current/);
  const unstamped = phaseCopy();
  editPhase(unstamped, "phase-strategies.json", (json) => {
    delete json.criteriaSha256;
  });
  assert.throws(() => runAll(quickOptions(unstamped, { phases: ["summary"] })), /phase-strategies\.json: the results file carries no criteriaSha256/);
});
