import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ExactAlgebra, Formulas, Rational, WAD, countedEntries, creditStanding, scoreOf, studentTLowerTail, type CreditEntry, type CreditParams } from "../packages/mechanism-model/src/index.ts";
import { A, B, plain, units } from "./mechanism-model-fixtures.ts";

// Q13 plan, section 2.7 and Task 4: the credit read model of spec 4.9. The score of an entry is s = L(b_t, y) - L(p, y);
// at most one entry per question counts (OQ-9 (a): the first revealed); a forecaster qualifies once it has n_min scored
// entries and a one-sided test at significance alpha does not find its mean score significantly below 0.

const RECONFIRMED = JSON.parse(readFileSync(new URL("../packages/mechanism-model/vectors/reconfirmed-examples.json", import.meta.url), "utf8"));

const wad = (decimal: string): bigint => units(decimal);

// ------------------------------------------------------------------------------------------------ the score of one entry

test("spec 4.9: A's entry, a move from 30% to 40%, scores 0.13 if it rains and -0.07 if not", () => {
  assert.equal(scoreOf(wad("0.30"), wad("0.40"), "YES").toString(), "13/100");
  assert.equal(scoreOf(wad("0.30"), wad("0.40"), "NO").toString(), "-7/100");
  // The same numbers from the definition: (0.30 - 1)^2 - (0.40 - 1)^2 and 0.30^2 - 0.40^2.
  assert.equal(Rational.of(49n, 100n).sub(Rational.of(36n, 100n)).toString(), "13/100");
  assert.equal(Rational.of(9n, 100n).sub(Rational.of(16n, 100n)).toString(), "-7/100");
});

test("round 3 and 5 vector (Q9): a report of 55% against a 50% baseline scores +0.0475 if YES and -0.0525 if NO", () => {
  const line = (RECONFIRMED.printed as string[]).find((text) => text.includes("relative score"));
  assert.equal(line, "  relative score: +0.0475 if YES, -0.0525 if NO");
  assert.equal(plain(scoreOf(wad("0.50"), wad("0.55"), "YES"), 4), "0.0475");
  assert.equal(plain(scoreOf(wad("0.50"), wad("0.55"), "NO"), 4), "-0.0525");
});

test("a score is the difference of the two Brier losses, for every baseline, report and outcome on a grid, and it is built from the engine's gain and loss numerators", () => {
  const exact = new Formulas(new ExactAlgebra());
  const loss = (p: bigint, y: 0n | 1n) => Rational.of((p - y * WAD) * (p - y * WAD), WAD * WAD);
  for (let b = 0n; b <= 100n; b += 7n) {
    for (let p = 0n; p <= 100n; p += 9n) {
      const bw = b * 10n ** 16n;
      const pw = p * 10n ** 16n;
      for (const outcome of ["YES", "NO"] as const) {
        const y = outcome === "YES" ? 1n : 0n;
        assert.equal(scoreOf(bw, pw, outcome).toString(), loss(bw, y).sub(loss(pw, y)).toString(), `b=${b} p=${p} ${outcome}`);
      }
      const { gainNum, lossNum } = exact.numerators(Rational.of(pw), Rational.of(bw));
      const yes = scoreOf(bw, pw, "YES");
      const no = scoreOf(bw, pw, "NO");
      // The two outcomes' scores are the gain and the minus loss of spec 1.4, in the order the move's direction gives.
      const [gainSide, lossSide] = pw >= bw ? [yes, no] : [no, yes];
      assert.equal(gainSide.toString(), gainNum.div(Rational.of(WAD * WAD)).toString());
      assert.equal(lossSide.toString(), lossNum.div(Rational.of(WAD * WAD)).neg().toString());
    }
  }
});

test("a report equal to the baseline scores exactly 0, whatever the outcome", () => {
  assert.equal(scoreOf(wad("0.37"), wad("0.37"), "YES").toString(), "0");
  assert.equal(scoreOf(wad("0.37"), wad("0.37"), "NO").toString(), "0");
});

// ------------------------------------------------------------------------------------------------ at most one entry per question (OQ-9 (a))

function entry(question: bigint, revealedAt: bigint, overrides: Partial<CreditEntry> = {}): CreditEntry {
  return { question, forecaster: A, bucket: "short", revealedAt, baselineWad: wad("0.30"), reportWad: wad("0.40"), outcome: "YES", filled: units("10"), ...overrides };
}

const PARAMS: CreditParams = { alpha: 0.05, nMin: 10, minFilled: units("1") };

test("OQ-9 (a): of a forecaster's entries on one question only the first revealed counts, whatever the window order", () => {
  const later = entry(1n, 200n, { reportWad: wad("0.90") });
  const first = entry(1n, 100n);
  const counted = countedEntries([later, first], PARAMS);
  assert.deepEqual(counted, [first]);
});

test("entries of different forecasters or different questions are separate, and the order of the input does not matter", () => {
  const entries = [entry(2n, 50n), entry(1n, 20n), entry(1n, 10n, { forecaster: B }), entry(1n, 30n)];
  const counted = countedEntries(entries, PARAMS);
  assert.equal(counted.length, 3);
  assert.deepEqual(counted.map((e) => [e.forecaster, e.question]), [[A, 1n], [A, 2n], [B, 1n]]);
});

test("an entry on an INVALID question earns nothing (credit comes only from settled outcomes), and an entry below the minimum filled exposure is dust and is not an entry", () => {
  const counted = countedEntries([entry(1n, 1n, { outcome: "INVALID" }), entry(2n, 1n, { filled: units("1") - 1n }), entry(3n, 1n, { filled: units("1") }), entry(4n, 1n, { filled: 0n })], PARAMS);
  assert.deepEqual(counted.map((e) => e.question), [3n]);
});

test("a dust entry does not block a later entry that meets the minimum (a spec-silent choice: dust is dropped before the first is picked)", () => {
  const dust = entry(1n, 1n, { filled: 0n });
  const real = entry(1n, 2n);
  assert.deepEqual(countedEntries([dust, real], PARAMS), [real]);
});

// ------------------------------------------------------------------------------------------------ the test at significance alpha

test("Student's t lower tail at known values: df 1 at -1 is 0.25, df 2 at -1 is 0.2113, df 9 at -1.8331 is 0.05, df 49 at -1.6766 is 0.05", () => {
  assert.ok(Math.abs(studentTLowerTail(-1, 1) - 0.25) < 1e-9);
  assert.ok(Math.abs(studentTLowerTail(-1, 2) - 0.5 * (1 - 1 / Math.sqrt(3))) < 1e-9);
  assert.ok(Math.abs(studentTLowerTail(-1.833113, 9) - 0.05) < 1e-6);
  assert.ok(Math.abs(studentTLowerTail(-1.676551, 49) - 0.05) < 1e-6);
  assert.ok(Math.abs(studentTLowerTail(-1.644854, 1_000_000) - 0.05) < 1e-5);
  assert.equal(studentTLowerTail(0, 7), 0.5);
  assert.ok(Math.abs(studentTLowerTail(2, 7) + studentTLowerTail(-2, 7) - 1) < 1e-12, "symmetric");
  assert.equal(studentTLowerTail(Number.NEGATIVE_INFINITY, 5), 0);
  assert.equal(studentTLowerTail(Number.POSITIVE_INFINITY, 5), 1);
});

function entries(count: number, make: (i: number) => Partial<CreditEntry>): CreditEntry[] {
  return Array.from({ length: count }, (_, i) => entry(BigInt(i + 1), BigInt(i + 1), make(i)));
}

test("a new identity does not qualify: fewer than n_min scored entries never qualify, however good", () => {
  const standing = creditStanding(entries(9, () => ({ reportWad: wad("0.50"), baselineWad: wad("0.30"), outcome: "YES" })), PARAMS);
  assert.equal(standing.n, 9);
  assert.equal(standing.qualified, false);
  const enough = creditStanding(entries(10, () => ({ reportWad: wad("0.50"), baselineWad: wad("0.30"), outcome: "YES" })), PARAMS);
  assert.equal(enough.qualified, true);
});

test("T-9: an identity that copies the baseline scores 0 on every question, has no variance, and qualifies at n_min (its cost is the fees, not the skill)", () => {
  const copier = entries(10, (i) => ({ baselineWad: wad("0.40"), reportWad: wad("0.40"), outcome: i % 2 === 0 ? "YES" : "NO" }));
  const standing = creditStanding(copier, PARAMS);
  assert.equal(standing.mean, 0);
  assert.equal(standing.qualified, true);
  assert.equal(standing.pLower, 0.5, "mean 0 with no variance is not below 0");
});

test("a forecaster that is always worse than the baseline is excluded once it has n_min entries, even with no variance", () => {
  const bad = creditStanding(entries(10, () => ({ baselineWad: wad("0.50"), reportWad: wad("0.70"), outcome: "NO" })), PARAMS);
  assert.equal(bad.qualified, false);
  assert.equal(bad.pLower, 0);
  assert.ok(bad.mean < 0);
});

test("the test is one-sided at alpha: a mean slightly below 0 with high variance is not significant and still qualifies; a clearly negative one is excluded", () => {
  // Scores alternate +0.13 and -0.07 style: build from outcomes. A move 0.30 -> 0.40 scores 0.13 at YES and -0.07 at NO.
  const mixed = (yesCount: number, total: number) => entries(total, (i) => ({ outcome: i < yesCount ? "YES" : "NO" }));
  // 20 entries, 7 YES and 13 NO: mean = (7 x 0.13 - 13 x 0.07) / 20 = 0.0 exactly.
  assert.equal(creditStanding(mixed(7, 20), PARAMS).mean, 0);
  const slightly = creditStanding(mixed(6, 20), PARAMS); // mean = (6 x 0.13 - 14 x 0.07) / 20 = -0.01
  assert.ok(Math.abs(slightly.mean + 0.01) < 1e-12);
  assert.equal(slightly.qualified, true, "mean -0.01 against a standard deviation of 0.1: t about -0.45");
  const clearly = creditStanding(mixed(2, 40), PARAMS); // mean = (2 x 0.13 - 38 x 0.07) / 40 = -0.0600
  assert.equal(clearly.qualified, false);
  assert.ok(clearly.t! < -3);
});

test("the record's example: a true 5-point edge, scoring +0.0475 at YES and -0.0525 at NO, qualifies; with only 25 YES in 100 the same forecaster is excluded", () => {
  const edge = (yes: number, total: number) => entries(total, (i) => ({ baselineWad: wad("0.50"), reportWad: wad("0.55"), outcome: i < yes ? "YES" : "NO" }));
  // 55 YES in 100: mean = (55 x 0.0475 - 45 x 0.0525) / 100 = +0.0025.
  const good = creditStanding(edge(55, 100), { ...PARAMS, nMin: 50 });
  assert.ok(Math.abs(good.mean - 0.0025) < 1e-12);
  assert.equal(good.qualified, true);
  const unlucky = creditStanding(edge(25, 100), { ...PARAMS, nMin: 50 });
  assert.equal(unlucky.qualified, false, "luck alone can exclude a forecaster with a real edge when the sample is short and the draw is bad");
});

test("the standard deviation is the sample one (n - 1): scores 0.13, 0.13, -0.07, -0.07 have a mean of 0.03, a standard deviation of 0.1155 and t = 0.52", () => {
  const standing = creditStanding(entries(4, (i) => ({ outcome: i < 2 ? "YES" : "NO" })), { ...PARAMS, nMin: 2 });
  assert.ok(Math.abs(standing.mean - 0.03) < 1e-12);
  assert.ok(Math.abs(standing.sd - Math.sqrt(0.04 / 3)) < 1e-12);
  assert.ok(Math.abs(standing.t! - 0.03 / (Math.sqrt(0.04 / 3) / 2)) < 1e-9);
});

test("creditStanding counts each question once: duplicate entries on a question do not raise n", () => {
  const duplicated = [...entries(10, () => ({})), ...entries(10, () => ({ reportWad: wad("0.90"), revealedAt: 10_000n }))];
  assert.equal(creditStanding(duplicated, PARAMS).n, 10);
});

test("creditStanding takes the entries of one forecaster in one bucket and refuses a mixture", () => {
  assert.throws(() => creditStanding([entry(1n, 1n), entry(2n, 2n, { forecaster: B })], PARAMS), RangeError);
  assert.throws(() => creditStanding([entry(1n, 1n), entry(2n, 2n, { bucket: "long" })], PARAMS), RangeError);
  assert.equal(creditStanding([], PARAMS).qualified, false);
});

test("the parameters are checked: alpha in (0, 1), n_min at least 2 (a test needs a variance)", () => {
  assert.throws(() => creditStanding([], { ...PARAMS, alpha: 0 }), RangeError);
  assert.throws(() => creditStanding([], { ...PARAMS, alpha: 1 }), RangeError);
  assert.throws(() => creditStanding([], { ...PARAMS, nMin: 1 }), RangeError);
});

test("two entries revealed at the same second: the one earlier in the input counts, whichever way round they come", () => {
  const one = entry(1n, 100n, { reportWad: wad("0.40") });
  const two = entry(1n, 100n, { reportWad: wad("0.90") });
  assert.deepEqual(countedEntries([one, two], PARAMS), [one]);
  assert.deepEqual(countedEntries([two, one], PARAMS), [two]);
});
