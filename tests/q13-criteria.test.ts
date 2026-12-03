import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAmendments,
  criteriaSha256,
  gateG1,
  loadAmendments,
  loadRegistration,
  renderVerdictTable,
  rowOf,
  SEVERITY,
  stampResults,
  verifyResultsHash,
  type Amendment,
  type RegistrationStamp,
  type VerdictRow,
} from "../scripts/q13/report.ts";
import * as reportModule from "../scripts/q13/report.ts";
import * as verdictModule from "../scripts/q13/verdict.ts";
import {
  assertWithinK,
  climbLadder,
  decimal,
  judgeBound,
  criteriaHashOf,
  judgeExact,
  loadCriteria,
  passesGate,
  type Criteria,
  type ExactCell,
  type Verdict,
} from "../scripts/q13/verdict.ts";

// Q13 plan, section 1.5: criteria.json is committed before any strategy runs; every results file carries its SHA-256.

const CRITERIA_PATH = "scripts/q13/criteria.json";
const loaded = loadCriteria();
const criteria = loaded.criteria;
// The stamp of the registered files, from the bytes loadRegistration parsed.
const stamp = loadRegistration().stamp;
// What verdict rows are judged under: the registered criteria with the amendments applied (the stamp covers both files).
const judged = loadRegistration().amended;
// Record 12.10's cell: window 1 of 18, B_1 = 1,000, phi = 0.02%, true probability and baseline 0.5, a 10-point drag,
// a 3-point maker spread and a 1% trading fee.
const T2_CELL_OF_RECORD = {
  firstAllowance: "1000",
  windows: "18",
  dragWindow: "1",
  dragPoints: "10",
  entryFeeRate: "0.0002",
  trueProbability: "0.5",
  baselineProbability: "0.5",
  makerSpreadPoints: "3",
  tradingFeeRate: "0.01",
} as const;
const amend = (amendments: readonly Amendment[]) => applyAmendments(criteria, amendments);
const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const asUrl = (path: string) => new URL(`file://${path}`);

test("criteriaSha256 is the SHA-256 of the committed criteria file's bytes, and loadCriteria hashes the bytes it parsed", () => {
  const expected = sha256File(CRITERIA_PATH);
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.equal(criteriaSha256(), expected);
  assert.equal(loaded.sha256, expected);
});

test("the registration pin file holds the SHA-256 of criteria.json", () => {
  // Editing criteria.json without updating the pin fails here, so the pin always changes in the same diff.
  assert.equal(readFileSync("scripts/q13/criteria.sha256", "utf8").trim(), sha256File(CRITERIA_PATH));
  assert.match(readFileSync("scripts/q13/criteria.sha256", "utf8"), /^[0-9a-f]{64}\n$/);
});

test(".gitattributes pins the line endings of the registered files", () => {
  assert.match(readFileSync(".gitattributes", "utf8"), /^scripts\/q13\/\*\.json text eol=lf$/m);
});

test("a results file is stamped with the stamp taken at load time and verified against the current files", () => {
  const registration = loadRegistration();
  assert.equal(registration.stamp.criteriaSha256, sha256File(CRITERIA_PATH));
  assert.equal(registration.stamp.amendmentsSha256, sha256File("scripts/q13/criteria-amendments.json"));
  const stamped = stampResults({ strategy: "T-6", cells: 3 }, registration.stamp);
  assert.equal(stamped.criteriaSha256, registration.stamp.criteriaSha256);
  assert.equal(stamped.amendmentsSha256, registration.stamp.amendmentsSha256);
  assert.doesNotThrow(() => verifyResultsHash(stamped));
});

test("a results file whose hash differs from the current files fails", () => {
  const stamp = loadRegistration().stamp;
  const flip = (hash: string) => (hash[0] === "0" ? "1" : "0") + hash.slice(1);
  assert.throws(() => verifyResultsHash({ ...stamp, criteriaSha256: "0".repeat(64) }), /criteriaSha256/);
  assert.throws(() => verifyResultsHash({ ...stamp, criteriaSha256: flip(stamp.criteriaSha256) }), /criteriaSha256/);
  assert.throws(() => verifyResultsHash({ ...stamp, criteriaSha256: stamp.criteriaSha256.toUpperCase() }), /criteriaSha256/);
  assert.throws(() => verifyResultsHash({ ...stamp, amendmentsSha256: flip(stamp.amendmentsSha256) }), /amendmentsSha256/);
  assert.throws(() => verifyResultsHash({ criteriaSha256: stamp.criteriaSha256 }), /amendmentsSha256/);
  assert.throws(() => verifyResultsHash({ amendmentsSha256: stamp.amendmentsSha256 }), /criteriaSha256/);
  assert.throws(() => verifyResultsHash({ strategy: "T-6" }), /criteriaSha256/);
  assert.throws(() => verifyResultsHash(null), /results/i);
});

test("stamping never launders a stale hash", () => {
  const stamp = loadRegistration().stamp;
  const stale = { strategy: "T-6", criteriaSha256: "0".repeat(64), amendmentsSha256: stamp.amendmentsSha256 };
  assert.throws(() => stampResults(stale, stamp), /different criteriaSha256/);
  assert.throws(() => stampResults({ amendmentsSha256: "f".repeat(64) }, stamp), /different amendmentsSha256/);
  // Results that already carry the same hashes may be stamped again.
  assert.deepEqual(stampResults({ ...stamp, x: 1 }, stamp), { ...stamp, x: 1 });
});

test("a stamp must be 64 lower-case hex characters and must come from loadRegistration", () => {
  const good = loadRegistration().stamp;
  const forged = (criteria: string, amendments: string) => ({ criteriaSha256: criteria, amendmentsSha256: amendments }) as RegistrationStamp;
  assert.throws(() => stampResults({}, forged("zz", good.amendmentsSha256)), /64 lower-case hex/);
  assert.throws(() => stampResults({}, forged(good.criteriaSha256, "zz")), /64 lower-case hex/);
  assert.throws(() => stampResults({}, forged(good.criteriaSha256.toUpperCase(), good.amendmentsSha256)), /64 lower-case hex/);
  assert.throws(() => stampResults({}, forged("a".repeat(63), good.amendmentsSha256)), /64 lower-case hex/);
  // Even a well-formed hex pair is refused when a hand wrote it: only loadRegistration issues a stamp.
  assert.throws(() => stampResults({}, forged("a".repeat(64), "b".repeat(64))), /loadRegistration/);
  assert.throws(() => stampResults({}, { ...good }), /loadRegistration/);
  assert.doesNotThrow(() => stampResults({}, good));
});

function registrationCopy() {
  const directory = mkdtempSync(join(tmpdir(), "q13-registration-"));
  const criteriaFile = join(directory, "criteria.json");
  const amendmentsFile = join(directory, "criteria-amendments.json");
  copyFileSync(CRITERIA_PATH, criteriaFile);
  copyFileSync("scripts/q13/criteria-amendments.json", amendmentsFile);
  return { criteriaFile, amendmentsFile, files: { criteria: asUrl(criteriaFile), amendments: asUrl(amendmentsFile) } };
}

test("a criteria file edited between load and stamp leaves results that verification rejects", () => {
  const copy = registrationCopy();
  const registration = loadRegistration(copy.files);
  const original = readFileSync(copy.criteriaFile, "utf8");
  writeFileSync(copy.criteriaFile, original.replace('"0.01"', '"0.02"'));
  assert.notEqual(readFileSync(copy.criteriaFile, "utf8"), original);
  // The stamp is the hash of the bytes that were parsed, not of what is on disk now.
  const results = stampResults({ strategy: "T-6" }, registration.stamp);
  assert.equal(results.criteriaSha256, sha256File(CRITERIA_PATH));
  assert.throws(() => verifyResultsHash(results, loadRegistration(copy.files).stamp), /criteriaSha256/);
});

test("an amendments file edited between load and stamp leaves results that verification rejects", () => {
  const copy = registrationCopy();
  const registration = loadRegistration(copy.files);
  writeFileSync(copy.amendmentsFile, "[ ]\n");
  const results = stampResults({ strategy: "T-6" }, registration.stamp);
  assert.throws(() => verifyResultsHash(results, loadRegistration(copy.files).stamp), /amendmentsSha256/);
});

test("every committed results file carries the current hashes", () => {
  const specs = "docs/superpowers/specs";
  const directories = existsSync(specs)
    ? readdirSync(specs, { withFileTypes: true }).filter((e) => e.isDirectory() && /q13-simulation-results$/.test(e.name))
    : [];
  const files = directories.flatMap((dir) => {
    const walk = (path: string): string[] =>
      readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(path, entry.name)) : entry.name.endsWith(".json") ? [join(path, entry.name)] : [],
      );
    return walk(join(specs, dir.name));
  });
  for (const file of files) verifyResultsHash(JSON.parse(readFileSync(file, "utf8")) as unknown);
});

const T21_REGISTERED_RULE =
  "A withheld identity forfeits at least its lock (I-8). The T-2 profit curve is recomputed with the option; f is the depth at which profit crosses zero with the option divided by the published safe depth; f <= fMax passes, f above it goes to the user. f does not change T-2's verdict.";
const T21_AMENDED_RULE =
  "A withheld identity forfeits at least its lock (I-8). The T-2 profit curve is recomputed with the option; f is the published safe depth divided by the depth at which profit crosses zero with the option; f <= fMax passes, f above it goes to the user. f does not change T-2's verdict.";

const T18_REGISTERED_RULE = "PASS if the model's break-even miss rate (a fraction) is within 0.5 points (0.005) of the spec's 4.8%; the limit is in `bounds`.";
const T18_AMENDED_RULE =
  "PASS if the model's break-even miss rate (a fraction) is within 0.5 points (0.005) of the spec's 4.8%; the limit is in `bounds`. The bound is judged at an entry fee phi = 0, the condition of the spec's 4.8% figure (a first-order ratio, 2.5/52.5, with no fee); the break-even at other fees is reported as a curve, not judged.";
const strategyRule = (c: Criteria, id: string): string | undefined => c.strategies.find((s) => s.id === id)?.passRule;

test("the amendments file holds exactly two 2026-12-03 entries: the direction of T-21's f, then the entry fee at which T-18 is judged", () => {
  // criteria.json keeps the registered sentences; the amended criteria carry the readings below.
  const registration = loadRegistration();
  const { amendments } = loadAmendments();
  assert.equal(amendments.length, 2);
  const [t21, t18] = amendments as [Amendment, Amendment];
  for (const entry of [t21, t18]) {
    assert.equal(entry.date, "2026-12-03");
    assert.equal(entry.allowCriteriaChange, true);
    assert.match(entry.field, /^strategies\.\d+\.passRule$/);
    assert.ok(entry.reason.trim().length > 0);
  }
  assert.equal(criteria.strategies[Number(t21.field.split(".")[1])]?.id, "T-21");
  assert.equal(t21.oldValue, T21_REGISTERED_RULE);
  assert.equal(t21.newValue, T21_AMENDED_RULE);
  assert.equal(criteria.strategies[Number(t18.field.split(".")[1])]?.id, "T-18");
  assert.equal(t18.oldValue, T18_REGISTERED_RULE);
  assert.equal(t18.newValue, T18_AMENDED_RULE);
  assert.ok(/4\.8%/.test(t18.reason) && /1\/22/.test(t18.reason) && /0\.0418/.test(t18.reason) && /T-26 and T-49/.test(t18.reason), "the reason states the figures and what T-26 and T-49 keep");
  assert.equal(strategyRule(criteria, "T-21"), T21_REGISTERED_RULE);
  assert.equal(strategyRule(registration.criteria, "T-21"), T21_REGISTERED_RULE);
  assert.equal(strategyRule(registration.amended, "T-21"), T21_AMENDED_RULE);
  assert.equal(strategyRule(criteria, "T-18"), T18_REGISTERED_RULE);
  assert.equal(strategyRule(registration.criteria, "T-18"), T18_REGISTERED_RULE);
  assert.equal(strategyRule(registration.amended, "T-18"), T18_AMENDED_RULE);
  // The bound itself (target 0.048, tolerance 0.005) is not amended: only the cell it is judged at.
  assert.deepEqual(registration.amended.strategies.find((s) => s.id === "T-18")!.bounds, criteria.strategies.find((s) => s.id === "T-18")!.bounds);
  assert.deepEqual(amend([]), criteria);
});

// Every amendment names allowCriteriaChange; a test that wants it absent overrides it with false.
const amendment = (overrides: Partial<Amendment> = {}): Amendment => ({
  allowCriteriaChange: true,
  date: "2026-12-01",
  field: "confidence.batches",
  oldValue: 50,
  newValue: 40,
  reason: "test only",
  ...overrides,
});

test("an amendment changes a value only when its old value matches, and the original stays untouched", () => {
  const before = structuredClone(criteria);
  const amended = amend([amendment()]);
  assert.equal(amended.confidence.batches, 40);
  assert.deepEqual(criteria, before);
  assert.throws(() => amend([amendment({ oldValue: 49 })]), /old value/i);
  assert.throws(() => amend([amendment({ field: "confidence.nothing", oldValue: 1, newValue: 2 })]), /field/i);
  assert.throws(() => amend([amendment({ date: "soon" })]), /date/i);
  assert.throws(() => amend([amendment({ reason: "" })]), /reason/i);
});

test("amendment dates may not precede the registration or each other", () => {
  assert.equal(criteria.registeredOn, "2026-11-29");
  assert.doesNotThrow(() => amend([amendment({ date: "2026-11-29" })]));
  assert.throws(() => amend([amendment({ date: "2026-11-28" })]), /before the registration/);
  const first = amendment({ date: "2026-12-05" });
  const second = amendment({ date: "2026-12-04", field: "confidence.looksPerCell", oldValue: 4, newValue: 5 });
  assert.throws(() => amend([first, second]), /out of order/);
  assert.doesNotThrow(() => amend([{ ...second, date: "2026-12-05" }, first].map((a, i) => (i === 1 ? { ...a, oldValue: 50 } : a))));
});

test("every amendment needs allowCriteriaChange: replacing a whole section cannot slip past a field list", () => {
  const strategyIndex = (id: string) => criteria.strategies.findIndex((s) => s.id === id);
  const t2 = strategyIndex("T-2");
  const entries: Amendment[] = [
    amendment({ field: "strategies.0.expectedClass", oldValue: criteria.strategies[0]!.expectedClass, newValue: "MEASURED-AND-REPORTED" }),
    amendment({ field: `strategies.${t2}`, oldValue: criteria.strategies[t2], newValue: { ...criteria.strategies[t2]!, expectedClass: "MEASURED-AND-REPORTED" } }),
    amendment({ field: "strategies", oldValue: criteria.strategies, newValue: [] }),
    amendment({ field: "confidence.sampledCellCount", oldValue: 10000, newValue: 1 }),
    amendment({ field: "seeds.ladder", oldValue: [1000, 10000, 100000], newValue: [10] }),
    amendment({ field: "confidence.batches", oldValue: 50, newValue: 40 }),
    amendment({ field: "schemaVersion", oldValue: 1, newValue: 2 }),
    amendment({ field: "registeredOn", oldValue: "2026-11-29", newValue: "2027-01-01" }),
    amendment({ field: "threshold.costFraction", oldValue: "0.01", newValue: "0.02" }),
    amendment({ field: "verdicts.disclosureMarginFraction", oldValue: "0.01", newValue: "0.5" }),
    amendment({ field: `strategies.${strategyIndex("T-28")}.bounds.0.limit`, oldValue: "0.5", newValue: "50" }),
    amendment({ field: `strategies.${t2}.disclosed.0.number`, oldValue: "8.0", newValue: "800" }),
    amendment({ field: `strategies.${t2}.otherClasses.0.requires`, oldValue: criteria.strategies[t2]!.otherClasses![0]!.requires, newValue: [] }),
  ];
  for (const entry of entries) {
    assert.throws(() => amend([{ ...entry, allowCriteriaChange: false }]), /allowCriteriaChange/, entry.field);
    const { allowCriteriaChange: _omitted, ...without } = entry;
    assert.throws(() => amend([without as Amendment]), /allowCriteriaChange/, entry.field);
    assert.doesNotThrow(() => amend([entry]), entry.field);
  }
  // The original is untouched by an accepted change.
  const amended = amend([entries[0]!]);
  assert.equal(amended.strategies[0]!.expectedClass, "MEASURED-AND-REPORTED");
  assert.equal(criteria.strategies[0]!.expectedClass, entries[0]!.oldValue);
});

test("an amendment path may not reach through __proto__, constructor or prototype, and names only own properties", () => {
  for (const field of ["__proto__.polluted", "confidence.__proto__", "constructor.prototype.x", "confidence.constructor", "strategies.0.prototype"])
    assert.throws(() => amend([amendment({ field, oldValue: undefined, newValue: 1 })]), /not allowed/, field);
  for (const field of ["toString", "confidence.toString", "hasOwnProperty"])
    assert.throws(() => amend([amendment({ field, oldValue: undefined, newValue: 1 })]), /does not exist/, field);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
});

test("amended criteria come back deep-frozen", () => {
  const amended = amend([amendment()]);
  const frozen = (value: unknown): boolean =>
    typeof value !== "object" || value === null || (Object.isFrozen(value) && Object.values(value).every(frozen));
  assert.equal(frozen(amended), true);
  assert.equal(frozen(amend([])), true);
  assert.throws(() => {
    (amended.confidence as { batches: number }).batches = 1;
  }, TypeError);
});

// ---- Verdict rows come only from verdict output ----

// Build real verdicts through the verdict functions (a row cannot be written by hand).
const npCell = (strategyId: string, cellId: string, excess: string, extra: Partial<ExactCell> = {}): ExactCell => ({
  kind: "exact",
  strategyId,
  cellId,
  excess,
  publishedCost: "72",
  firstAllowance: "40000",
  ...extra,
});
const exactRow = (strategyId: string, cellId: string, outcome: "pass" | "fail" | "matches" | "borderline"): VerdictRow => {
  if (outcome === "pass") return rowOf(judgeExact(npCell(strategyId, cellId, "-1"), judged));
  if (outcome === "fail") return rowOf(judgeExact(npCell(strategyId, cellId, "1000"), judged));
  const profit = outcome === "matches" ? "275.475" : "283.74";
  return rowOf(judgeExact(npCell(strategyId, cellId, "0", { profit, ruleInputs: { escrow: "490.00", payout: "214.525" } }), judged));
};
const constantSeries = (n: number) => new Array<number>(n).fill(-1);
const sampledRow = (cellId: string): VerdictRow =>
  rowOf(climbLadder({ strategyId: "T-7", cellId, publishedCost: "0", firstAllowance: "1000" }, constantSeries, judged));

test("a verdict row is derived from verdict output and cannot be written by hand", () => {
  const row = exactRow("T-1", "a", "pass");
  assert.equal(row.verdict, "PASS");
  assert.equal(row.sampled, false);
  assert.equal(sampledRow("s").sampled, true);
  assert.equal(sampledRow("s").verdict, "PASS");
  const bound = rowOf(judgeBound({ strategyId: "T-48", cellId: "c", metric: "blockedSettlementCalls", value: "0" }, judged));
  assert.equal(bound.metric, "blockedSettlementCalls");
  assert.equal(bound.sampled, false);
  const forgedResult = { strategyId: "T-1", cellId: "x", verdict: "PASS", reason: "", tau: decimal("1"), excess: decimal("0") };
  assert.throws(() => rowOf(forgedResult as never), /verdict function/);
  // Hand-built rows, including one that claims not to be sampled, are refused by the gate.
  assert.throws(() => gateG1([{ strategyId: "T-1", cellId: "x", verdict: "PASS" } as VerdictRow], ["T-1"], judged, stamp), /rowOf/);
  assert.throws(() => gateG1([{ ...row }], ["T-1"], judged, stamp), /rowOf/);
});

test("the gate G1 passes only when every strategy is judged and every cell passes", () => {
  const ids = ["T-1", "T-13b"];
  const ok = gateG1([exactRow("T-1", "c0", "pass"), exactRow("T-13b", "c1", "matches"), exactRow("T-13b", "c2", "matches")], ids, judged, stamp);
  assert.equal(ok.passes, true);
  assert.deepEqual(ok.failing, []);
  assert.deepEqual(ok.missing, []);
  const borderline = gateG1([exactRow("T-1", "c0", "pass"), exactRow("T-13b", "c1", "borderline")], ids, judged, stamp);
  assert.equal(borderline.passes, false);
  assert.deepEqual(borderline.failing.map((r) => r.strategyId), ["T-13b"]);
  const missing = gateG1([exactRow("T-1", "c0", "pass")], ids, judged, stamp);
  assert.equal(missing.passes, false);
  assert.deepEqual(missing.missing, ["T-13b"]);
  assert.equal(gateG1([exactRow("T-1", "c0", "fail"), exactRow("T-13b", "c1", "matches")], ids, judged, stamp).passes, false);
});

test("the gate G1 needs a row for every non-report bound of a strategy", () => {
  const bound = (metric: string, value: string, strategyId = "T-48") => rowOf(judgeBound({ strategyId, cellId: metric, metric, value }, judged));
  const onlyReport = gateG1([bound("costPerForcedCall", "3")], ["T-48"], judged, stamp);
  assert.equal(onlyReport.passes, false);
  assert.deepEqual(onlyReport.missing, ["T-48:blockedSettlementCalls"]);
  const both = gateG1([bound("costPerForcedCall", "3"), bound("blockedSettlementCalls", "0")], ["T-48"], judged, stamp);
  assert.equal(both.passes, true);
  assert.deepEqual(both.missing, []);
  // The report-only metric is not required.
  assert.equal(gateG1([bound("blockedSettlementCalls", "0")], ["T-48"], judged, stamp).passes, true);
  // A blocked call is a failing row.
  const blocked = gateG1([bound("blockedSettlementCalls", "1")], ["T-48"], judged, stamp);
  assert.equal(blocked.passes, false);
  assert.deepEqual(blocked.failing.map((r) => r.metric), ["blockedSettlementCalls"]);
  // A strategy with no row at all is missing by id, and a bound strategy with an exact row only still misses its bound.
  assert.deepEqual(gateG1([], ["T-48"], judged, stamp).missing, ["T-48"]);
  assert.deepEqual(gateG1([exactRow("T-48", "x", "pass")], ["T-48"], judged, stamp).missing, ["T-48:blockedSettlementCalls"]);
  // T-21 above 1.2 goes to the user: the row does not pass.
  const f = gateG1([bound("f", "1.3", "T-21")], ["T-21"], judged, stamp);
  assert.equal(f.passes, false);
  assert.equal(f.failing.length, 1);
});

function amendedRegistration(amendments: Amendment[]) {
  const copy = registrationCopy();
  writeFileSync(copy.amendmentsFile, JSON.stringify(amendments));
  return loadRegistration(copy.files);
}

test("the gate G1 fails when the distinct sampled cells exceed K, under the amended criteria and its stamp", () => {
  const registration = amendedRegistration([amendment({ field: "confidence.sampledCellCount", oldValue: 10000, newValue: 2 })]);
  const small = registration.amended;
  const sampledRows = (n: number) => Array.from({ length: n }, (_, i) => rowOf(climbLadder({ strategyId: "T-7", cellId: `c${i}`, publishedCost: "0", firstAllowance: "1000" }, constantSeries, small)));
  assert.equal(gateG1(sampledRows(2), ["T-7"], small, registration.stamp).passes, true);
  assert.throws(() => gateG1(sampledRows(3), ["T-7"], small, registration.stamp), /exceed K = 2/);
  const exactRows = Array.from({ length: 5 }, (_, i) => rowOf(judgeExact(npCell("T-7", `e${i}`, "-1"), small)));
  assert.equal(gateG1([...sampledRows(2), ...exactRows], ["T-7"], small, registration.stamp).passes, true);
});

test("10,005 sampled rows throw past K = 10,000, and 10,000 do not", () => {
  const rows = Array.from({ length: 10_005 }, (_, i) => sampledRow(`k${i}`));
  assert.equal(gateG1(rows.slice(0, 10_000), ["T-7"], judged, stamp).passes, true);
  assert.throws(() => gateG1(rows, ["T-7"], judged, stamp), /exceed K = 10000/);
  // The same cell twice counts once.
  assert.doesNotThrow(() => gateG1([...rows.slice(0, 10_000), ...rows.slice(0, 5)], ["T-7"], judged, stamp));
});

test("the severity order puts the worst verdict first, and the table shows each strategy's worst", () => {
  assert.deepEqual(SEVERITY, ["FAIL", "BORDERLINE", "MARGINAL-EXACT", "MATCHES-DISCLOSURE", "MEASURED-AND-REPORTED", "PASS"]);
  assert.equal(new Set(SEVERITY).size, 6);
  // Everything that does not pass the gate ranks above everything that does.
  const firstPassing = SEVERITY.findIndex((v) => passesGate(v));
  assert.ok(SEVERITY.slice(0, firstPassing).every((v) => !passesGate(v)));
  assert.ok(SEVERITY.slice(firstPassing).every((v) => passesGate(v)));
  // renderVerdictTable only formats rows: it takes plain rows, so each verdict can be shown directly.
  for (let i = 0; i < SEVERITY.length; i++) {
    const rows = SEVERITY.slice(i).map((verdict, n) => ({ strategyId: "T-1", cellId: `c${n}`, verdict, sampled: false }));
    const line = renderVerdictTable(rows).split("\n").find((l) => l.startsWith("| T-1"))!;
    assert.match(line, new RegExp(`\\| ${SEVERITY[i]} \\|`), SEVERITY[i]);
  }
});

test("the verdict table lists one row per strategy with its worst verdict and cell counts", () => {
  const row = (strategyId: string, cellId: string, verdict: Verdict) => ({ strategyId, cellId, verdict, sampled: false });
  const table = renderVerdictTable([
    row("T-1", "a", "PASS"),
    row("T-1", "b", "MARGINAL-EXACT"),
    row("T-2", "a", "MATCHES-DISCLOSURE"),
    row("T-2", "b", "FAIL"),
  ]);
  const lines = table.split("\n");
  assert.match(lines[0]!, /Strategy/);
  assert.match(lines.find((l) => l.startsWith("| T-1"))!, /MARGINAL-EXACT/);
  assert.match(lines.find((l) => l.startsWith("| T-2"))!, /FAIL/);
  assert.match(lines.find((l) => l.startsWith("| T-2"))!, /\b2\b/);
});

// ---- The content of criteria.json ----

// Spec 8.2 rows marked "Simulation" or "Both", by the implementation group of plan Task 6.
const GROUPS: Record<number, string[]> = {
  1: ["T-1", "T-2", "T-3", "T-5", "T-6", "T-7", "T-8", "T-21", "T-42"],
  2: ["T-13a", "T-13b", "T-15", "T-31", "T-39"],
  3: ["T-9", "T-10", "T-18", "T-26", "T-49"],
  4: ["T-20", "T-28", "T-29", "T-30", "T-44", "T-45", "T-46", "T-48"],
};

test("the strategy list is the 27 simulated rows of spec 8.2, in the plan's four groups", () => {
  const listed = criteria.strategies.map((s) => s.id);
  assert.equal(listed.length, 27);
  assert.equal(new Set(listed).size, 27);
  assert.deepEqual([...listed].sort(), Object.values(GROUPS).flat().sort());
  for (const strategy of criteria.strategies) {
    const group = Number(Object.keys(GROUPS).find((g) => GROUPS[Number(g)]!.includes(strategy.id)));
    assert.equal(strategy.group, group, strategy.id);
    assert.ok(strategy.attack.length > 10, strategy.id);
    assert.ok(strategy.passRule.length > 10, strategy.id);
    assert.match(strategy.source, /spec 8\.2|plan section 3/, strategy.id);
  }
});

test("each strategy's expected class follows plan sections 1.3 and 3", () => {
  const byClass = (cls: string) => criteria.strategies.filter((s) => s.expectedClass === cls).map((s) => s.id).sort();
  assert.deepEqual(byClass("PROFITABLE-AS-DISCLOSED"), ["T-13b", "T-2", "T-31", "T-42"]);
  assert.deepEqual(byClass("MEASURED-AND-REPORTED"), ["T-10", "T-44", "T-45", "T-9"]);
  assert.equal(byClass("NOT-PROFITABLE").length, 27 - 8);
  for (const id of ["T-13a", "T-29", "T-46"]) {
    const strategy = criteria.strategies.find((s) => s.id === id)!;
    assert.equal(strategy.expectedClass, "NOT-PROFITABLE", id);
    assert.ok(
      (strategy.otherClasses ?? []).some((r) => r.class === "MEASURED-AND-REPORTED"),
      `${id} reports a measured-only result as well`,
    );
  }
});

test("every disclosed number carries its source and its rule, and only the four disclosure rows have them", () => {
  const known = ["leakageOfLateWindows", "escrowMinusPayout", "escrow"];
  for (const strategy of criteria.strategies) {
    const disclosed = strategy.disclosed ?? [];
    assert.equal(disclosed.length > 0, strategy.expectedClass === "PROFITABLE-AS-DISCLOSED", strategy.id);
    assert.equal(new Set(disclosed.map((d) => d.id)).size, disclosed.length, `${strategy.id}: ids`);
    for (const entry of disclosed) {
      assert.ok(entry.source.length > 5, `${strategy.id}: source`);
      assert.ok(entry.cell.length > 5, `${strategy.id}: cell`);
      assert.ok((entry.formula ?? "").length > 5, `${strategy.id}: formula`);
      // Either a fixed number or a function of verdict.ts, not both and not neither.
      assert.equal((entry.number !== undefined) !== (entry.computedBy !== undefined), true, `${strategy.id}/${entry.id}`);
      if (entry.number !== undefined) assert.match(entry.number, /^\d+(\.\d+)?$/, strategy.id);
      if (entry.computedBy !== undefined) assert.ok(known.includes(entry.computedBy), entry.computedBy);
    }
  }
  const entries = (id: string) => criteria.strategies.find((s) => s.id === id)!.disclosed!;
  // T-2: the spec's two figures, by depth. Beyond the safe depth with no figure, the cell is measured and reported.
  assert.deepEqual(entries("T-2").map((d) => [d.id, d.number]), [["depth-136", "8.0"], ["depth-500", "31.9"]]);
  assert.ok(criteria.strategies.find((s) => s.id === "T-2")!.otherClasses!.some((o) => o.class === "MEASURED-AND-REPORTED"));
  assert.deepEqual(entries("T-13b").map((d) => [d.id, d.computedBy]), [["withholding-saving", "escrowMinusPayout"]]);
  assert.deepEqual(entries("T-42").map((d) => [d.id, d.computedBy]), [["late-leakage", "leakageOfLateWindows"]]);
  assert.deepEqual(entries("T-31").map((d) => [d.id, d.computedBy, d.zeroTolerance]), [["insider-take", "escrow", true]]);
  for (const id of ["T-2", "T-13b", "T-42", "T-31"]) if (id !== "T-31") assert.notEqual(entries(id)[0]!.zeroTolerance, true, id);
  // Each entry is selected by its cellKey, which no two entries of a strategy share.
  assert.deepEqual(entries("T-2").map((d) => d.cellKey), [
    { depth: "136", ...T2_CELL_OF_RECORD },
    { depth: "500", ...T2_CELL_OF_RECORD },
  ]);
  for (const id of ["T-13b", "T-42", "T-31"]) assert.deepEqual(entries(id).map((d) => d.cellKey), [{}], id);
  // The spec's worked figures stay on record next to the rules.
  assert.ok(criteria.strategies.find((s) => s.id === "T-42")!.specNumbers!.some((n) => n.includes("48.00")));
  assert.ok(entries("T-13b")[0]!.formula!.includes("275.475"));
});

test("every otherClasses entry has an id and machine-checkable requirements", () => {
  const ops = ["equals", "above", "atMost"];
  const seen = new Set<string>();
  for (const strategy of criteria.strategies) {
    for (const entry of strategy.otherClasses ?? []) {
      assert.ok(!seen.has(`${strategy.id}/${entry.id}`), `${strategy.id}/${entry.id}`);
      seen.add(`${strategy.id}/${entry.id}`);
      assert.ok(entry.scope.length > 10, entry.id);
      assert.ok(entry.requires.length > 0, entry.id);
      for (const clause of entry.requires) {
        assert.ok(ops.includes(clause.op), `${entry.id}: ${clause.op}`);
        assert.equal(clause.op === "equals" ? clause.value !== undefined : clause.ref !== undefined, true, entry.id);
      }
    }
  }
  const other = (id: string) => criteria.strategies.find((s) => s.id === id)!.otherClasses!.map((o) => [o.id, o.class]);
  assert.deepEqual(other("T-2"), [["at-or-below-safe-depth", "NOT-PROFITABLE"], ["beyond-safe-depth-no-figure", "MEASURED-AND-REPORTED"]]);
  assert.deepEqual(other("T-30"), [["bonds-on-maxPayout", "MEASURED-AND-REPORTED"]]);
  assert.deepEqual(other("T-29"), [["today-rules", "MEASURED-AND-REPORTED"]]);
  assert.deepEqual(other("T-46"), [["today-rules", "MEASURED-AND-REPORTED"]]);
  assert.deepEqual(other("T-13a"), [["controller-gain", "MEASURED-AND-REPORTED"]]);
});

test("the bound rules of T-18, T-21, T-26, T-28, T-48 and T-49 are in criteria.json, not in strategy files", () => {
  const bounds = (id: string) => criteria.strategies.find((s) => s.id === id)!.bounds ?? [];
  assert.deepEqual(bounds("T-18").map((b) => [b.metric, b.rule, b.target, b.tolerance]), [["breakEvenMissRate", "withinOf", "0.048", "0.005"]]);
  assert.deepEqual(bounds("T-21").map((b) => [b.metric, b.rule, b.limit, b.onExceed]), [["f", "atMost", "1.2", "GOES-TO-USER"]]);
  assert.deepEqual(bounds("T-26").map((b) => [b.metric, b.rule, b.fraction]), [["honestMissRate", "atMostFractionOfReference", "0.1"]]);
  assert.deepEqual(bounds("T-49").map((b) => [b.metric, b.rule, b.fraction]), [["honestMissRate", "atMostFractionOfReference", "1"]]);
  assert.deepEqual(bounds("T-28").map((b) => [b.metric, b.rule, b.limit]), [["gainOverCost", "atMost", "0.5"]]);
  assert.deepEqual(bounds("T-48").map((b) => [b.metric, b.rule, b.limit]), [["blockedSettlementCalls", "atMost", "0"], ["costPerForcedCall", "report", undefined]]);
  for (const strategy of criteria.strategies) for (const b of strategy.bounds ?? []) assert.ok(b.source.length > 5, `${strategy.id}/${b.metric}`);
  // T-48's never-blocked rule has no "nets at most tau" addition.
  assert.doesNotMatch(criteria.strategies.find((s) => s.id === "T-48")!.passRule, /tau/);
});

test("the threshold, verdict and confidence constants are the plan's", () => {
  assert.equal(criteria.threshold.costFraction, "0.01");
  assert.equal(criteria.threshold.allowanceFraction, "0.00001");
  assert.equal(criteria.threshold.sampledAllowanceFraction, "0.0001");
  assert.equal(criteria.threshold.publishedCostNetOfRecoveries, true);
  assert.deepEqual(criteria.verdicts.repetitions, [1, 10, 100]);
  assert.equal(criteria.verdicts.disclosureMarginFraction, "0.01");
  assert.equal(criteria.verdicts.disclosureBorderlineFraction, "0.05");
  assert.deepEqual(criteria.seeds.ladder, [1000, 10000, 100000]);
  assert.equal(criteria.seeds.borderlineRerun, 1_000_000);
  assert.equal(criteria.seeds.exactEnumerationMaxLeaves, 1_000_000);
  assert.equal(criteria.confidence.familyWiseAlpha, "0.01");
  assert.equal(criteria.confidence.batches, 50);
  assert.equal(criteria.confidence.looksPerCell, 4);
  assert.equal(criteria.confidence.sides, 1);
  assert.equal(criteria.confidence.sampledCellCount, 10_000);
  assert.equal((criteria.confidence as Record<string, unknown>).degreesOfFreedom, undefined);
  assert.ok(criteria.confidence.sampledCellCount >= 939, "K covers the grids counted so far");
  assert.deepEqual(criteria.invariants, { randomScenarios: 1_000_000, perBranchFloor: 1000, ciScenarios: 10_000 });
});

test("the three worlds and their (b0, q) pairs are fixed", () => {
  assert.deepEqual(
    criteria.worlds.I.pairs.map((p) => [p.b0, p.q]),
    [
      ["0.3", "0.375"],
      ["0.5", "0.55"],
      ["0.5", "0.6"],
      ["0.3", "0.85"],
    ],
  );
  assert.equal(criteria.worlds.N.q, "b0");
  assert.ok(criteria.worlds.C.description.length > 20);
  for (const pair of criteria.worlds.I.pairs) {
    for (const value of [pair.b0, pair.q]) assert.ok(decimal(value).num > 0n);
  }
});

test("the parameter grids of plan section 5 are fixed here, with their working values from section 10", () => {
  const sweep = criteria.sweeps;
  assert.deepEqual(sweep.entryFeeRate.grid, ["0.00005", "0.0001", "0.0002", "0.0005", "0.001", "0.002", "0.005"]);
  assert.deepEqual(sweep.forecastCommitHours.grid, [1, 2, 4, 8, 24]);
  assert.deepEqual(sweep.forecastRevealHours.grid, [1, 3, 6, 12, 24, 48]);
  assert.deepEqual(sweep.maxWindows.grid, [3, 6, 12, 18, 24]);
  assert.deepEqual(sweep.minAllowanceStepBps.grid, [0, 10, 50, 100, 250, 500, 1000]);
  assert.deepEqual(sweep.minAllowanceShares.grid, [10, 100, 1000, 10000]);
  assert.deepEqual(sweep.maxFundingLeadDays.grid, [1, 7, 30, 90]);
  assert.deepEqual(sweep.minEscrowAddShares.grid, [1, 10, 100]);
  assert.deepEqual(sweep.minCommitDepositShares.grid, ["0", "0.01", "0.1", "1", "10"]);
  assert.deepEqual(sweep.credit.alpha, ["0.01", "0.05", "0.1"]);
  assert.deepEqual(sweep.credit.nMin, [10, 50, 200, 1600]);
  assert.deepEqual(sweep.credit.minFilledExposureShares, [0, 1, 10, 100]);
  assert.equal(sweep.minAllowanceShares.workingValue, 100);
  assert.equal(sweep.maxFundingLeadDays.workingValue, 7);
  assert.equal(criteria.decisions.SQ2.revealOutageToleranceHours, 6);
  assert.equal(criteria.decisions.SQ3.minAllowanceShares, 100);
  assert.equal(criteria.decisions.SQ3.maxFundingLeadDays, 7);
  for (const key of ["minAllowanceShares", "maxFundingLeadDays", "minEscrowAddShares", "minCommitDepositShares"] as const)
    assert.equal(sweep[key].needsUserApproval, true, key);
  assert.equal(sweep.credit.boundaryNotSetHere, true);
});

test("the LLM stage settings are those of plan section 4.3 and the decision of 2026-11-28", () => {
  const llm = criteria.llm;
  assert.deepEqual(llm.stageCapsUsd, { stage0: 60, stage1: 500, stage2: 340 });
  assert.equal(llm.totalCapUsd, 900);
  assert.equal(llm.stageCapsUsd.stage0 + llm.stageCapsUsd.stage1 + llm.stageCapsUsd.stage2, llm.totalCapUsd);
  assert.deepEqual(llm.models, { stage0: "claude-sonnet-5-5", stage1: ["claude-sonnet-5-5", "claude-haiku-5-5"], stage2: "claude-opus-5-5" });
  assert.deepEqual(llm.runs, { stage0: 4, stage1Sonnet: 36, stage1Haiku: 6, stage2Opus: 12 });
  assert.equal(llm.participantsPerRun, 4);
  assert.equal(llm.maxStepsPerParticipant, 60);
  assert.equal(llm.maxOutputTokens, 8000);
  assert.equal(llm.stopAfterRunsWithoutCandidate, 8);
  assert.equal(llm.maxPriceAgeDays, 14);
  assert.equal(llm.minRunsPerMechanism, 3);
});

test("criteria.json holds no host path, secret or machine detail", () => {
  const text = readFileSync(CRITERIA_PATH, "utf8");
  assert.doesNotMatch(text, /\/home\/|\/data\/|\/tmp\/claude|C:\\|sk-ant|ANTHROPIC_API_KEY=/);
  assert.equal(text.endsWith("\n"), true);
  assert.doesNotThrow(() => JSON.parse(text));
});

// ---- Registered criteria: a verdict is judged only under criteria that loadCriteria or applyAmendments produced ----

test("loadRegistration returns the amended criteria and a stamp that covers both files", () => {
  const registration = loadRegistration();
  assert.equal(registration.amended.registeredOn, criteria.registeredOn);
  // The amendments change the pass rules of T-21 and T-18 only; everything else is as registered.
  const unamended = structuredClone(registration.amended) as unknown as { strategies: { id: string; passRule: string }[] };
  unamended.strategies.find((s) => s.id === "T-21")!.passRule = T21_REGISTERED_RULE;
  unamended.strategies.find((s) => s.id === "T-18")!.passRule = T18_REGISTERED_RULE;
  assert.deepEqual(unamended, criteria);
  assert.equal(Object.isFrozen(registration.stamp), true);
  assert.throws(() => {
    (registration.stamp as { criteriaSha256: string }).criteriaSha256 = "0".repeat(64);
  }, TypeError);
});

test("the gate refuses criteria that were not produced by loadCriteria or applyAmendments", () => {
  const forged = structuredClone(criteria) as { threshold: { costFraction: string } };
  forged.threshold.costFraction = "100";
  const rows = [exactRow("T-1", "c0", "pass")];
  assert.throws(() => gateG1(rows, ["T-1"], forged as unknown as Criteria, stamp), /not loaded/);
  assert.throws(() => assertWithinK([], forged as unknown as Criteria), /not loaded/);
});

test("rows judged under the original criteria do not pass a gate whose stamp includes amendments, and the reverse", () => {
  const registration = amendedRegistration([amendment({ field: "confidence.batches", oldValue: 50, newValue: 40 })]);
  const original = [exactRow("T-1", "c0", "pass")];
  assert.throws(() => gateG1(original, ["T-1"], registration.amended, registration.stamp), /judged under/);
  assert.throws(() => gateG1(original, ["T-1"], criteria, registration.stamp), /not the ones the stamp registers/);
  const under = [rowOf(judgeExact(npCell("T-1", "c0", "-1"), registration.amended))];
  assert.equal(gateG1(under, ["T-1"], registration.amended, registration.stamp).passes, true);
  assert.throws(() => gateG1(under, ["T-1"], registration.amended, stamp), /not the ones the stamp registers/);
  assert.throws(() => gateG1(under, ["T-1"], judged, stamp), /judged under/);
});

test("stampResults checks the gate rows a results object carries against the stamp", () => {
  const registration = amendedRegistration([amendment({ field: "confidence.batches", oldValue: 50, newValue: 40 })]);
  const under = [rowOf(judgeExact(npCell("T-1", "c0", "-1"), registration.amended))];
  assert.doesNotThrow(() => stampResults({ rows: under }, registration.stamp));
  assert.throws(() => stampResults({ rows: [exactRow("T-1", "c0", "pass")] }, registration.stamp), /judged under/);
  assert.throws(() => stampResults({ rows: [{ strategyId: "T-1", cellId: "c0", verdict: "PASS", sampled: false }] }, stamp), /rowOf/);
});

test("the verdict rows and the stamp are frozen", () => {
  const row = exactRow("T-1", "c0", "pass");
  assert.equal(Object.isFrozen(row), true);
  assert.throws(() => {
    (row as { verdict: string }).verdict = "FAIL";
  }, TypeError);
  assert.equal(Object.isFrozen(stamp), true);
  assert.throws(() => {
    (stamp as { amendmentsSha256: string }).amendmentsSha256 = "0".repeat(64);
  }, TypeError);
});

test("the gate keeps the last row of a cell: a resolved rerun supersedes its BORDERLINE row", () => {
  const borderline = exactRow("T-13b", "c1", "borderline");
  const resolved = exactRow("T-13b", "c1", "matches");
  const ids = ["T-13b"];
  assert.equal(gateG1([borderline], ids, judged, stamp).passes, false);
  assert.equal(gateG1([borderline, resolved], ids, judged, stamp).passes, true);
  assert.deepEqual(gateG1([borderline, resolved], ids, judged, stamp).failing, []);
  // The other way round, the later row stands: a cell that was resolved and then fails fails.
  assert.equal(gateG1([resolved, borderline], ids, judged, stamp).passes, false);
  // A different cell is not superseded.
  assert.equal(gateG1([borderline, exactRow("T-13b", "c2", "matches")], ids, judged, stamp).passes, false);
  // Bound rows of one cell and different metrics are distinct rows.
  const a = rowOf(judgeBound({ strategyId: "T-48", cellId: "c", metric: "blockedSettlementCalls", value: "1" }, judged));
  const b = rowOf(judgeBound({ strategyId: "T-48", cellId: "c", metric: "costPerForcedCall", value: "3" }, judged));
  assert.equal(gateG1([a, b], ["T-48"], judged, stamp).passes, false);
});

test("the gate's metric check is per strategy", () => {
  const bound = (strategyId: string, metric: string, value: string) => rowOf(judgeBound({ strategyId, cellId: `${strategyId}-${metric}`, metric, value }, judged));
  // T-28 has a gainOverCost bound and T-48 a blockedSettlementCalls bound: one strategy's row does not cover the other's.
  const rows = [bound("T-28", "gainOverCost", "0.1"), bound("T-48", "costPerForcedCall", "3")];
  const result = gateG1(rows, ["T-28", "T-48"], judged, stamp);
  assert.equal(result.passes, false);
  assert.deepEqual(result.missing, ["T-48:blockedSettlementCalls"]);
  const full = gateG1([...rows, bound("T-48", "blockedSettlementCalls", "0")], ["T-28", "T-48"], judged, stamp);
  assert.equal(full.passes, true);
});

test("the registry cannot be written from outside: no module exports a way to register criteria", () => {
  for (const [name, module] of [["verdict", verdictModule], ["report", reportModule]] as const)
    assert.equal(Object.keys(module).some((key) => /^register/i.test(key)), false, name);
  // The exported functions that take criteria refuse an unregistered one, so a clone cannot be registered through them.
  const forged = structuredClone(criteria) as Criteria;
  assert.throws(() => applyAmendments(forged, []), /not loaded/);
  assert.throws(() => applyAmendments(forged, [amendment()]), /not loaded/);
  // applyAmendments takes no hash argument: the hash comes from the amendments' own content.
  assert.equal(applyAmendments.length, 2);
  const first = amend([amendment()]);
  const second = amend([amendment({ newValue: 41 })]);
  assert.notEqual(criteriaHashOf(first), criteriaHashOf(second));
  assert.equal(criteriaHashOf(amend([])), criteriaHashOf(criteria));
});

test("a FAIL row and a report row of different metrics for one cell both survive the supersede rule", () => {
  const forcedFail = rowOf(judgeBound({ strategyId: "T-48", cellId: "same", metric: "blockedSettlementCalls", value: "1" }, judged));
  const report = rowOf(judgeBound({ strategyId: "T-48", cellId: "same", metric: "costPerForcedCall", value: "3" }, judged));
  for (const rows of [[forcedFail, report], [report, forcedFail]]) {
    const result = gateG1(rows, ["T-48"], judged, stamp);
    assert.equal(result.passes, false);
    assert.deepEqual(result.failing, [forcedFail]);
    assert.deepEqual(result.missing, []);
  }
});
