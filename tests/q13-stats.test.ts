import { test } from "node:test";
import assert from "node:assert/strict";
import {
  batchMeans,
  oneSidedBounds,
  perLookAlpha,
  projectedHalfWidth,
  sampleStandardDeviation,
  studentTCritical,
  studentTQuantile,
  studentTSurvival,
} from "../scripts/q13/stats.ts";

// Q13 plan, section 1.4: the excess mean is estimated by batch means (50 batches), and the critical value is
// Student's t with 49 degrees of freedom "from a tested function".

const near = (actual: number, expected: number, tolerance: number, label: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} is not within ${tolerance} of ${expected}`);

test("Student's t quantile matches the printed table values", () => {
  // [degrees of freedom, cumulative probability, table value to 4 decimals]
  const table: Array<[number, number, number]> = [
    [1, 0.95, 6.3138],
    [1, 0.975, 12.7062],
    [1, 0.995, 63.6567],
    [2, 0.95, 2.92],
    [2, 0.975, 4.3027],
    [5, 0.95, 2.015],
    [5, 0.975, 2.5706],
    [10, 0.95, 1.8125],
    [10, 0.975, 2.2281],
    [10, 0.995, 3.1693],
    [20, 0.975, 2.086],
    [30, 0.95, 1.6973],
    [30, 0.975, 2.0423],
    [49, 0.95, 1.6766],
    [49, 0.975, 2.0096],
    [49, 0.99, 2.4049],
    [49, 0.995, 2.68],
    [1000, 0.975, 1.9623],
  ];
  for (const [df, p, expected] of table) near(studentTQuantile(p, df), expected, 5e-5, `df ${df}, p ${p}`);
});

test("Student's t matches the closed forms for one and two degrees of freedom, deep in the tail", () => {
  // df = 1 is the Cauchy law: the p-quantile is tan(pi (p - 1/2)), and the upper tail beyond t is atan(1/t) / pi.
  // df = 2: the upper tail beyond t is (1 - t / sqrt(2 + t^2)) / 2.
  for (const alpha of [0.05, 1e-3, 2.5e-6, 1e-9]) {
    const cauchy = 1 / Math.tan(Math.PI * alpha);
    near(studentTCritical(alpha, 1) / cauchy, 1, 1e-9, `df 1 critical value at ${alpha}`);
    near(studentTSurvival(cauchy, 1) / alpha, 1, 1e-9, `df 1 survival at ${alpha}`);
    const two = (1 - 2 * alpha) / Math.sqrt(2 * alpha * (1 - alpha));
    near(studentTCritical(alpha, 2) / two, 1, 1e-9, `df 2 critical value at ${alpha}`);
    near(studentTSurvival(two, 2) / alpha, 1, 1e-9, `df 2 survival at ${alpha}`);
  }
});

test("the per-look level at K = 10,000 gives a critical value of about 5.79 with 49 degrees of freedom", () => {
  // The registered K is 10,000: alpha = 0.01 / (4 x 10,000) = 2.5e-7 (plan 1.4). The critical value is 5.7855.
  const alpha = perLookAlpha(0.01, 10_000, 4);
  near(alpha, 2.5e-7, 1e-19, "alpha");
  near(studentTCritical(alpha, 49), 5.7855, 5e-4, "critical value at K = 10,000");
  // For comparison, K = 1,000 (alpha = 2.5e-6) gives 5.1268; a larger K only widens the interval.
  near(studentTCritical(perLookAlpha(0.01, 1000, 4), 49), 5.1268, 5e-4, "critical value at K = 1,000");
  assert.ok(studentTCritical(alpha, 49) > studentTCritical(perLookAlpha(0.01, 1000, 4), 49));
});

test("the survival function, the quantile and the critical value agree and are symmetric", () => {
  near(studentTSurvival(0, 49), 0.5, 1e-15, "median");
  near(studentTQuantile(0.5, 49), 0, 1e-12, "median quantile");
  for (const df of [3, 49]) {
    for (const t of [0.3, 1.1, 2.7, 6]) {
      near(studentTSurvival(t, df) + studentTSurvival(-t, df), 1, 1e-12, `symmetry df ${df} t ${t}`);
      near(studentTQuantile(1 - studentTSurvival(t, df), df), t, 1e-6, `round trip df ${df} t ${t}`);
    }
    near(studentTCritical(0.025, df), studentTQuantile(0.975, df), 1e-9, `critical against quantile df ${df}`);
  }
  assert.ok(studentTCritical(0.4, 49) > 0 && studentTCritical(0.6, 49) < 0);
});

test("the t functions reject arguments outside their domain", () => {
  assert.throws(() => studentTCritical(0, 49), RangeError);
  assert.throws(() => studentTCritical(1, 49), RangeError);
  assert.throws(() => studentTCritical(0.01, 0), RangeError);
  assert.throws(() => studentTCritical(0.01, 2.5), RangeError);
  assert.throws(() => studentTQuantile(1, 49), RangeError);
  assert.throws(() => studentTSurvival(Number.NaN, 49), RangeError);
});

test("batch means on a known series", () => {
  const series = Array.from({ length: 100 }, (_, i) => i + 1);
  const result = batchMeans(series, 50);
  assert.equal(result.batches, 50);
  assert.equal(result.batchSize, 2);
  assert.deepEqual(result.means.slice(0, 3), [1.5, 3.5, 5.5]);
  assert.equal(result.means[49], 99.5);
  assert.equal(result.mean, 50.5);
  // The batch means are 1.5, 3.5, ..., 99.5: variance 4 * (50 * 51 / 12) = 850, so the standard error is sqrt(850 / 50).
  near(result.variance, 850, 1e-9, "variance of the batch means");
  near(result.standardError, Math.sqrt(17), 1e-12, "standard error");
});

test("batch means of a constant series have no spread, and one batch size is used for every batch", () => {
  const flat = batchMeans(new Array<number>(1000).fill(-2), 50);
  assert.equal(flat.mean, -2);
  assert.equal(flat.standardError, 0);
  assert.equal(flat.batchSize, 20);
});

test("batch means refuse a series that does not split into equal batches", () => {
  assert.throws(() => batchMeans(new Array<number>(101).fill(1), 50), RangeError);
  assert.throws(() => batchMeans(new Array<number>(40).fill(1), 50), RangeError);
  assert.throws(() => batchMeans([1, 2, 3, 4], 1), RangeError);
  assert.throws(() => batchMeans([1, Number.NaN, 3, 4], 2), RangeError);
});

test("one-sided bounds are the mean plus or minus the critical value times the standard error", () => {
  const series = Array.from({ length: 100 }, (_, i) => i + 1);
  const bounds = oneSidedBounds(series, 0.025, 50);
  assert.equal(bounds.degreesOfFreedom, 49);
  near(bounds.critical, 2.0096, 5e-5, "critical value");
  near(bounds.upper, 50.5 + bounds.critical * Math.sqrt(17), 1e-9, "upper");
  near(bounds.lower, 50.5 - bounds.critical * Math.sqrt(17), 1e-9, "lower");
  assert.equal(bounds.mean, 50.5);
});

test("the per-look level divides the family level by looks times cells", () => {
  near(perLookAlpha(0.01, 1000, 4), 2.5e-6, 1e-18, "K = 1000");
  near(perLookAlpha(0.01, 1, 4), 0.0025, 1e-18, "K = 1");
  assert.throws(() => perLookAlpha(0.01, 0, 4), RangeError);
  assert.throws(() => perLookAlpha(0.01, 10, 0), RangeError);
  assert.throws(() => perLookAlpha(1.5, 10, 4), RangeError);
});

test("the sample standard deviation and the projected half-width follow the plan's worked figures", () => {
  near(sampleStandardDeviation([1, 2, 3, 4, 5]), Math.sqrt(2.5), 1e-12, "standard deviation of 1 to 5");
  assert.throws(() => sampleStandardDeviation([1]), RangeError);
  // Plan 1.4: at 10^5 seeds the standard error is sd / 316; at K = 10,000 (t = 5.79) the half-width is below
  // 10^-5 * B1 only if sd is below about 5.5 * 10^-4 * B1 (5.47 * 10^-4 exactly), and below 10^-4 * B1 only if sd is
  // below about 5.5 * 10^-3 * B1.
  const alpha = perLookAlpha(0.01, 10_000, 4);
  const b1 = 40_000;
  const narrow = projectedHalfWidth(5.4e-4 * b1, 100_000, alpha, 49);
  const wide = projectedHalfWidth(5.6e-4 * b1, 100_000, alpha, 49);
  assert.ok(narrow < 1e-5 * b1, `narrow: ${narrow}`);
  assert.ok(wide > 1e-5 * b1, `wide: ${wide}`);
  assert.ok(projectedHalfWidth(5.4e-3 * b1, 100_000, alpha, 49) < 1e-4 * b1);
  assert.ok(projectedHalfWidth(5.6e-3 * b1, 100_000, alpha, 49) > 1e-4 * b1);
});
