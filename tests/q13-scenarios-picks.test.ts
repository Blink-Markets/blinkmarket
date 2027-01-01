import { test } from "node:test";
import assert from "node:assert/strict";
import { Rational, type BountyParams } from "../packages/mechanism-model/src/index.ts";
import {
  KNOWN_DIVERGENCE_CLASSES,
  KNOWN_STEP_DIVERGENCE_CLASSES,
  PairWorld,
  divergenceClass,
  escrowRequirement,
  isStepRoundingEdge,
  scaledSchedules,
  Q13_ACCOUNTS,
  Q13_PARAMS,
  unknownDivergenceClasses,
  runInvariantScenarios,
  type RunReport,
} from "../scripts/q13/scenarios.ts";
import { exitVerdict } from "../scripts/q13/run-invariants.ts";
import { DAY, PICKS, WAD, reportWith } from "./helpers/q13-scenarios.ts";

// The scenario generator at the picks of Task 7 (Task 9, G3). tests/q13-scenarios.test.ts runs it at Q13_PARAMS; this is a file of its
// own because each of the two makes a run of 1,500 scenarios, and a file is what the runner starts in parallel.

interface Seen {
  readonly opens: { now: bigint; starts: readonly bigint[]; allowances: readonly bigint[]; phi: bigint; ok: boolean; detail: string | undefined; revert: string | undefined }[];
  readonly commits: { offset: bigint; ok: boolean; revert: string | undefined }[];
  readonly reveals: { offset: bigint; ok: boolean }[];
  readonly escrows: { amount: bigint; ok: boolean; revert: string | undefined }[];
}

/** Runs scenarios and records every action with its result, through the integer model's observation seam (it changes nothing). */
function watch(params: BountyParams | undefined, scenarios: number, seed = 1n): { seen: Seen; report: RunReport } {
  const seen: Seen = { opens: [], commits: [], reveals: [], escrows: [] };
  const starts = new Map<string, readonly bigint[]>();
  const span = (params ?? Q13_PARAMS).forecastCommitSeconds;
  const report = runInvariantScenarios({
    scenarios,
    seed,
    ...(params === undefined ? {} : { params }),
    mutate: (observation, index) => {
      const a = observation.action;
      const r = observation.result;
      const key = `${index}:${a.marketId}`;
      const revert = r.ok ? undefined : r.revert;
      if (a.type === "openBounty") {
        seen.opens.push({ now: a.now, starts: a.args.commitStarts, allowances: a.args.allowances, phi: a.args.entryFeeWad, ok: r.ok, detail: r.ok ? undefined : r.detail?.replace(/^[A-Za-z]+: /, ""), revert });
        if (r.ok) starts.set(key, a.args.commitStarts);
      } else if (a.type === "commit") seen.commits.push({ offset: a.now - starts.get(key)![Number(a.window) - 1]!, ok: r.ok, revert });
      else if (a.type === "reveal") seen.reveals.push({ offset: a.now - starts.get(key)![Number(a.window) - 1]! - span, ok: r.ok });
      else if (a.type === "addEscrow") seen.escrows.push({ amount: a.amount, ok: r.ok, revert });
      return observation;
    },
  });
  return { seen, report };
}

test("at the picks every draw follows the params: funding lead, phases, escrow add, allowance step and fee band, with the edges reached", () => {
  const { seen, report } = watch(PICKS, 150);
  const okOpens = seen.opens.filter((o) => o.ok);
  assert.ok(okOpens.length > 100);
  const leads = okOpens.map((o) => o.starts[0]! - o.now);
  assert.ok(leads.every((l) => l >= 1n && l <= 7n * DAY), "no accepted open starts later than the 7-day funding lead");
  assert.ok(leads.includes(7n * DAY), "a funding lead of exactly the limit is accepted");
  assert.ok(okOpens.every((o) => o.phi >= 10n ** 14n && o.phi <= 2n * 10n ** 14n), "the fee is inside the picked band");
  for (const o of okOpens) {
    for (let i = 0; i + 1 < o.allowances.length; i++) assert.ok(o.allowances[i + 1]! * 10_000n <= o.allowances[i]! * 9_500n, "each allowance is at most 95% of the one before");
    for (let i = 0; i + 1 < o.starts.length; i++) assert.ok(o.starts[i + 1]! - o.starts[i]! >= 46_800n, "windows are at least commit + reveal apart");
  }
  assert.ok(okOpens.some((o) => o.allowances.some((a, i) => i > 0 && a === (o.allowances[i - 1]! * 9_500n) / 10_000n)), "a step of exactly the limit is drawn");
  assert.ok(okOpens.some((o) => o.starts.some((s, i) => i > 0 && s - o.starts[i - 1]! === 46_800n)), "windows exactly commit + reveal apart are drawn");
  const okCommits = seen.commits.filter((c) => c.ok);
  assert.ok(okCommits.length > 500);
  assert.ok(okCommits.every((c) => c.offset >= 0n && c.offset < 3_600n), "every accepted commit is inside the 1-hour commit phase");
  assert.ok(okCommits.some((c) => c.offset === 3_599n), "a commit in the last second is accepted");
  const okReveals = seen.reveals.filter((c) => c.ok);
  assert.ok(okReveals.length > 300);
  assert.ok(okReveals.every((c) => c.offset >= 0n && c.offset < 43_200n), "every accepted reveal is inside the 12-hour reveal phase");
  assert.ok(okReveals.some((c) => c.offset === 0n) && okReveals.some((c) => c.offset === 43_199n), "the first and the last second of the reveal phase are used");
  const okEscrows = seen.escrows.filter((e) => e.ok);
  assert.ok(okEscrows.length > 20 && okEscrows.every((e) => e.amount >= 100n * WAD), "an accepted add is at least 100 shares");
  assert.ok(seen.escrows.some((e) => e.amount === 100n * WAD - 1n && e.revert === "InvalidAmount"), "one unit under the minimum is refused");
  // Revert edges of the picked values.
  const details = new Set(seen.opens.filter((o) => !o.ok && o.revert === "InvalidSchedule").map((o) => o.detail));
  for (const detail of ["funding lead", "windows overlap", "window count"]) assert.ok(details.has(detail), `an open refused for ${detail}`);
  assert.ok(seen.opens.some((o) => !o.ok && o.revert === "InvalidSchedule" && o.detail === "funding lead" && o.starts[0]! - o.now === 7n * DAY + 1n), "the lead probe is one second over the limit");
  assert.ok(seen.opens.some((o) => !o.ok && o.revert === "InvalidAllowance" && o.detail === "schedule" && o.allowances.length > 1 && o.allowances[1]! * 10_000n > o.allowances[0]! * 9_500n && o.allowances[1]! < o.allowances[0]!), "a schedule that steps down by less than 5% is refused");
  assert.ok(seen.opens.some((o) => !o.ok && o.revert === "InvalidAllowance" && o.detail === "below minAllowance" && o.allowances.length > 1), "a long schedule whose first allowance is under the floor is refused");
  assert.ok(seen.opens.some((o) => !o.ok && o.revert === "InvalidEntryFee" && o.phi === 10n ** 14n - 1n), "a fee one unit under the band is refused");
  assert.ok(seen.opens.some((o) => !o.ok && o.revert === "InvalidEntryFee" && o.phi === 2n * 10n ** 14n + 1n), "a fee one unit over the band is refused");
  assert.ok(seen.commits.some((c) => !c.ok && c.revert === "WindowNotOpen" && c.offset === 3_600n), "a commit at the first second after the phase is refused");
  assert.deepEqual(unknownDivergenceClasses(report.divergence.classes, PICKS), []);
  assert.ok(report.steps > 5_000);
});

// A schedule on the 5% step boundary, scaled by addEscrow: floor(B (X + a) / X) leaves the next allowance one unit over 95% of the
// scaled one, so only the integer engine refuses (a rounding edge of the nonzero step; it cannot occur at a step of 0).
test("addEscrow:InvalidAllowance>ok is a rounding edge of a nonzero allowance step: known at the picks, unknown at Q13_PARAMS", () => {
  const a0 = 10n ** 22n;
  const a1 = (a0 * 9_500n) / 10_000n;
  const b0 = WAD / 2n;
  const escrow = escrowRequirement(b0, a0, 2n) * 2n;
  const pair = new PairWorld({ params: PICKS });
  pair.addMarket(1n, 100n * DAY);
  pair.step({ type: "openBounty", marketId: 1n, sender: Q13_ACCOUNTS.sponsors[0]!, now: 1_000n, args: { b0Wad: b0, entryFeeWad: 10n ** 14n, commitStarts: [1_000n + DAY, 1_000n + 3n * DAY], allowances: [a0, a1], escrow, attributionURI: "x" } }, { kind: "ok" });
  const add = pair.step({ type: "addEscrow", marketId: 1n, sender: Q13_ACCOUNTS.sponsors[1]!, now: 1_001n, amount: 100n * WAD + 1_601n }, { kind: "either", names: ["InvalidAllowance"] });
  assert.deepEqual([add.integer, add.exact], ["InvalidAllowance", "ok"]);
  assert.deepEqual(pair.divergences.map((d) => `${d.action}:${d.integer}>${d.exact}`), ["addEscrow:InvalidAllowance>ok"]);
  assert.deepEqual(pair.divergences.map(divergenceClass), ["addEscrow:InvalidAllowance>ok"], "the cause is verified, so the class keeps its plain name");
  assert.equal(pair.divergences[0]!.rounding, "verified");
  const classes = { "addEscrow:InvalidAllowance>ok": 1 };
  assert.deepEqual(KNOWN_STEP_DIVERGENCE_CLASSES, ["addEscrow:InvalidAllowance>ok"]);
  assert.deepEqual(unknownDivergenceClasses(classes, PICKS), []);
  assert.deepEqual(unknownDivergenceClasses(classes), ["addEscrow:InvalidAllowance>ok"], "at Q13_PARAMS (step 0) it is still a failure");
  assert.deepEqual(unknownDivergenceClasses({ ...classes, "no-such-class": 1 }, PICKS), ["no-such-class"]);
  assert.equal(KNOWN_DIVERGENCE_CLASSES.length, 4, "the list of the CI run and the recorded run is unchanged");
  const flat = { ...PICKS, minAllowanceStepBps: 0n };
  assert.deepEqual(unknownDivergenceClasses(classes, flat), ["addEscrow:InvalidAllowance>ok"]);
});

// The class is not accepted by name alone: each occurrence is checked. The exact scaled schedule must pass the step rule, and the
// floored one must fail it by exactly one unit over the floored limit floor(B_t (1 - step / 10,000)).
test("the rounding cause of an addEscrow InvalidAllowance divergence is verified per occurrence from the recomputed schedules", () => {
  const a0 = 10n ** 22n;
  const a1 = (a0 * 9_500n) / 10_000n;
  const escrow = escrowRequirement(WAD / 2n, a0, 2n) * 2n;
  const edge = scaledSchedules([a0, a1], escrow, 100n * WAD + 1_601n);
  assert.deepEqual(edge.exact.map((x) => x.toString()), [Rational.of(a0 * (escrow + 100n * WAD + 1_601n), escrow).toString(), Rational.of(a1 * (escrow + 100n * WAD + 1_601n), escrow).toString()]);
  assert.deepEqual(edge.floored, edge.exact.map((x) => x.floor()));
  assert.equal(edge.floored[1]!, (edge.floored[0]! * 9_500n) / 10_000n + 1n, "one unit over the floored limit");
  assert.equal(isStepRoundingEdge(edge, 500n), true);
  // A schedule with room to spare: the floored one passes too, so nothing was refused for rounding.
  assert.equal(isStepRoundingEdge(scaledSchedules([a0, a0 / 2n], escrow, 100n * WAD), 500n), false);
  // A schedule that already breaks the step: the exact one fails the rule as well, so the rounding is not the cause.
  assert.equal(isStepRoundingEdge(scaledSchedules([a0, (a0 * 9_900n) / 10_000n], escrow, 100n * WAD), 500n), false);
  // By hand: the floored limit of 1,000 at a 5% step is 950.
  const by = (floored: bigint): boolean => isStepRoundingEdge({ exact: [Rational.of(1_000n), Rational.of(950n)], floored: [1_000n, floored] }, 500n);
  assert.deepEqual([by(950n), by(951n), by(952n), by(953n)], [false, true, false, false], "only exactly one unit over the floored limit counts");
  assert.equal(isStepRoundingEdge({ exact: [Rational.of(1_000n), Rational.of(951n)], floored: [1_000n, 951n] }, 500n), false, "an exact schedule over the limit is refused by both");
  assert.equal(isStepRoundingEdge({ exact: [Rational.of(1_000n), Rational.of(950n)], floored: [1_000n, 1_000n] }, 500n), false, "a floored schedule that does not decrease is another cause");
});

test("an occurrence whose cause is not verified is counted under another class name, which is unknown at the picks and fails the run", () => {
  class Unchecked extends PairWorld {
    protected override roundingVerified(): boolean {
      return false;
    }
  }
  const a0 = 10n ** 22n;
  const a1 = (a0 * 9_500n) / 10_000n;
  const escrow = escrowRequirement(WAD / 2n, a0, 2n) * 2n;
  const pair = new Unchecked({ params: PICKS });
  pair.addMarket(1n, 100n * DAY);
  pair.step({ type: "openBounty", marketId: 1n, sender: Q13_ACCOUNTS.sponsors[0]!, now: 1_000n, args: { b0Wad: WAD / 2n, entryFeeWad: 10n ** 14n, commitStarts: [1_000n + DAY, 1_000n + 3n * DAY], allowances: [a0, a1], escrow, attributionURI: "x" } }, { kind: "ok" });
  pair.step({ type: "addEscrow", marketId: 1n, sender: Q13_ACCOUNTS.sponsors[1]!, now: 1_001n, amount: 100n * WAD + 1_601n }, { kind: "either", names: ["InvalidAllowance"] });
  const [only] = pair.divergences;
  assert.equal(only!.rounding, "unverified");
  const name = divergenceClass(only!);
  assert.notEqual(name, "addEscrow:InvalidAllowance>ok");
  assert.match(name, /^addEscrow:InvalidAllowance>ok /);
  assert.deepEqual(unknownDivergenceClasses({ [name]: 1 }, PICKS), [name]);
  assert.equal(exitVerdict(reportWith({ [name]: 1 }, { [name]: 3 }), PICKS).code, 1);
  // At a flat step no cause is checked: the plain class is unknown there anyway.
  const flat = new PairWorld({ params: { ...PICKS, minAllowanceStepBps: 0n } });
  assert.equal(flat.divergences.length, 0);
});

test("a run at the picks counts the verified step edges, every addEscrow InvalidAllowance divergence is one of them, and the run passes", () => {
  const report = runInvariantScenarios({ scenarios: 1_500, seed: 1n, params: PICKS });
  const plain = report.divergence.classes["addEscrow:InvalidAllowance>ok"] ?? 0;
  assert.ok(plain > 0, "the edge is reached at the picks in this run");
  assert.equal(report.divergence.stepEdgesVerified, plain, "each counted occurrence is a verified one");
  assert.deepEqual(unknownDivergenceClasses(report.divergence.classes, PICKS), []);
  assert.equal(runInvariantScenarios({ scenarios: 20, seed: 1n }).divergence.stepEdgesVerified, 0);
});

test("at Q13_PARAMS the edge probes of the picks are not drawn: the only refused schedule is the empty one", () => {
  const { seen } = watch(undefined, 60);
  const details = new Set(seen.opens.filter((o) => !o.ok && o.revert === "InvalidSchedule").map((o) => o.detail));
  assert.deepEqual([...details], ["no windows"]);
});

test("a maxWindows below the generator's longest schedule caps the windows drawn", () => {
  const { seen } = watch({ ...PICKS, maxWindows: 6n }, 40);
  assert.ok(seen.opens.filter((o) => o.ok).every((o) => o.starts.length <= 6));
});
