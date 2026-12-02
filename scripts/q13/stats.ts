// Q13 harness: the statistics of plan section 1.4, written here and tested against tables and closed forms.
// Student's t (survival, quantile, one-sided critical value), batch means, and the per-look confidence level.
// Pure functions: no I/O, no clock, no source of chance.

const EPS = 1e-16;
const TINY = 1e-300;
const MAX_ITERATIONS = 10_000;

// Lanczos approximation (g = 7, n = 9) of ln Gamma(x) for x > 0.
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
  12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x);
  const y = x - 1;
  let sum = LANCZOS[0]!;
  const t = y + 7.5;
  for (let i = 1; i < 9; i++) sum += LANCZOS[i]! / (y + i);
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(sum);
}

// The continued fraction of the regularized incomplete beta function (modified Lentz's method).
function betaContinuedFraction(a: number, b: number, x: number): number {
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAX_ITERATIONS; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < EPS * 4) return h;
  }
  throw new RangeError("the incomplete beta continued fraction did not converge");
}

// The regularized incomplete beta function I_x(a, b) for 0 <= x <= 1.
function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(a * Math.log(x) + b * Math.log1p(-x) - (logGamma(a) + logGamma(b) - logGamma(a + b)));
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a;
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

function requireDegreesOfFreedom(df: number): void {
  if (!Number.isInteger(df) || df < 1) throw new RangeError(`degrees of freedom must be a positive integer, not ${df}`);
}

// P(T > t) for Student's t with df degrees of freedom. Deep tails keep their relative accuracy.
export function studentTSurvival(t: number, df: number): number {
  requireDegreesOfFreedom(df);
  if (Number.isNaN(t)) throw new RangeError("t must be a number");
  if (t === 0) return 0.5;
  if (!Number.isFinite(t)) return t > 0 ? 0 : 1;
  // The two-sided tail P(|T| > |t|) is I_x(df / 2, 1 / 2) with x = df / (df + t^2).
  const tail = 0.5 * regularizedIncompleteBeta(df / (df + t * t), df / 2, 0.5);
  return t > 0 ? tail : 1 - tail;
}

const criticalCache = new Map<string, number>();

// The t with P(T > t) = alpha, for 0 < alpha < 1 (negative when alpha > 1 / 2). Results are cached: a run asks for
// the same few (alpha, df) pairs many times.
export function studentTCritical(alpha: number, df: number): number {
  requireDegreesOfFreedom(df);
  const key = `${alpha}|${df}`;
  const cached = criticalCache.get(key);
  if (cached !== undefined) return cached;
  const value = solveCritical(alpha, df);
  criticalCache.set(key, value);
  return value;
}

function solveCritical(alpha: number, df: number): number {
  if (!(alpha > 0 && alpha < 1)) throw new RangeError(`alpha must lie strictly between 0 and 1, not ${alpha}`);
  if (alpha === 0.5) return 0;
  if (alpha > 0.5) return -solveCritical(1 - alpha, df);
  let low = 0;
  let high = 1;
  while (studentTSurvival(high, df) > alpha) {
    low = high;
    high *= 2;
    if (!Number.isFinite(high)) throw new RangeError(`no critical value for alpha ${alpha}`);
  }
  for (let i = 0; i < 300; i++) {
    const mid = (low + high) / 2;
    if (mid === low || mid === high) break;
    if (studentTSurvival(mid, df) > alpha) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

// The p-quantile of Student's t: the t with P(T <= t) = p, for 0 < p < 1.
export function studentTQuantile(p: number, df: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`p must lie strictly between 0 and 1, not ${p}`);
  return studentTCritical(1 - p, df);
}

// The level of one look at one cell: the family-wise level divided by (looks x cells), the Bonferroni split of plan 1.4.
export function perLookAlpha(familyWiseAlpha: number, cells: number, looksPerCell: number): number {
  if (!(familyWiseAlpha > 0 && familyWiseAlpha < 1)) throw new RangeError("the family-wise level must lie in (0, 1)");
  if (!Number.isInteger(cells) || cells < 1) throw new RangeError("the number of sampled cells must be a positive integer");
  if (!Number.isInteger(looksPerCell) || looksPerCell < 1) throw new RangeError("looks per cell must be a positive integer");
  return familyWiseAlpha / (looksPerCell * cells);
}

export interface BatchMeans {
  readonly batches: number;
  readonly batchSize: number;
  readonly means: readonly number[];
  readonly mean: number;
  // Sample variance of the batch means (divisor batches - 1).
  readonly variance: number;
  // sqrt(variance / batches): the standard error of the overall mean.
  readonly standardError: number;
}

// Batch means over consecutive equal blocks. The series must split into equal batches exactly.
export function batchMeans(series: readonly number[], batches: number): BatchMeans {
  if (!Number.isInteger(batches) || batches < 2) throw new RangeError("at least two batches are needed");
  if (series.length < batches || series.length % batches !== 0)
    throw new RangeError(`a series of ${series.length} values does not split into ${batches} equal batches`);
  const batchSize = series.length / batches;
  const means: number[] = [];
  for (let b = 0; b < batches; b++) {
    let sum = 0;
    for (let i = b * batchSize; i < (b + 1) * batchSize; i++) {
      const value = series[i]!;
      if (!Number.isFinite(value)) throw new RangeError(`the series holds a non-finite value at ${i}`);
      sum += value;
    }
    means.push(sum / batchSize);
  }
  const mean = means.reduce((a, b) => a + b, 0) / batches;
  const variance = means.reduce((a, m) => a + (m - mean) * (m - mean), 0) / (batches - 1);
  return { batches, batchSize, means, mean, variance, standardError: Math.sqrt(variance / batches) };
}

export interface OneSidedBounds {
  readonly mean: number;
  readonly standardError: number;
  readonly degreesOfFreedom: number;
  readonly critical: number;
  readonly lower: number;
  readonly upper: number;
}

// Both one-sided bounds of the mean at level alpha each: lower = mean - t x se, upper = mean + t x se, with t the
// one-sided critical value for batches - 1 degrees of freedom.
export function oneSidedBounds(series: readonly number[], alpha: number, batches: number): OneSidedBounds {
  const result = batchMeans(series, batches);
  const degreesOfFreedom = batches - 1;
  const critical = studentTCritical(alpha, degreesOfFreedom);
  return {
    mean: result.mean,
    standardError: result.standardError,
    degreesOfFreedom,
    critical,
    lower: result.mean - critical * result.standardError,
    upper: result.mean + critical * result.standardError,
  };
}

export function sampleStandardDeviation(values: readonly number[]): number {
  if (values.length < 2) throw new RangeError("a standard deviation needs at least two values");
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, v) => a + (v - mean) * (v - mean), 0) / (values.length - 1));
}

// The half-width t x sd / sqrt(seeds) an interval would have at the given number of seeds (plan 1.4, "Sampled threshold").
export function projectedHalfWidth(sd: number, seeds: number, alpha: number, degreesOfFreedom: number): number {
  if (!(sd >= 0) || !Number.isFinite(sd)) throw new RangeError("the standard deviation must be a non-negative number");
  if (!Number.isInteger(seeds) || seeds < 1) throw new RangeError("seeds must be a positive integer");
  return (studentTCritical(alpha, degreesOfFreedom) * sd) / Math.sqrt(seeds);
}
