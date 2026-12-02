// The credit read model of spec 4.9 (Q9, Q10, Q20). STYLISED: credit is computed off-chain from the events the contracts
// emit (`ForecastRevealed`, `WindowClosed`, `UnfilledReleased` and the final outcome); this file is the model of that read.
// It copies:
//   the score    s = L(b_t, y) - L(p, y) with L(p, y) = (p - y)^2, per unit of exposure, where b_t is the baseline of the
//                window the entry entered and p its effective report. Computed exactly, from the engine's gain and loss
//                numerators (`Formulas.numerators`, spec 1.4), not written a second time.
//   one entry    at most one entry per question and forecaster counts; OQ-9 (a) decides the first revealed.
//   qualifying   a forecaster qualifies in a bucket when it has at least `n_min` scored entries and a one-sided test at
//                significance alpha does not find its mean score significantly below 0 (Student's t, n - 1 degrees of
//                freedom). A new identity does not qualify. The score is a number in [-1, 1]; the test is on floating point.
// Spec-silent choices, recorded here: (1) an entry below the minimum filled exposure is dust and is not an entry, so it is
// dropped before the first revealed entry is picked; (2) an entry on an INVALID question earns nothing (credit comes only
// from settled outcomes); (3) when every score is equal the test has no variance, and the mean decides: below 0 is
// excluded, 0 or above is not; (4) the long and short bucket boundary is open (OQ-10), so an entry carries its bucket as a label.

import { WAD } from "./arith.ts";
import { ExactAlgebra } from "./exact.ts";
import { Formulas } from "./bounty.ts";
import type { Outcome } from "./events.ts";
import { Rational } from "./rational.ts";

export interface CreditEntry {
  readonly question: bigint;
  readonly forecaster: string;
  /** The horizon bucket of the question, a label (OQ-10 leaves the boundary open). */
  readonly bucket: string;
  /** When the entry was revealed; the earliest counts (OQ-9 (a)). */
  readonly revealedAt: bigint;
  /** b_t: the baseline of the window the entry entered, WAD. */
  readonly baselineWad: bigint;
  /** p: the effective (clamped) report, WAD. */
  readonly reportWad: bigint;
  readonly outcome: Outcome;
  /** The filled exposure e, share base units. */
  readonly filled: bigint;
}

export interface CreditParams {
  /** The significance level alpha of the test, in (0, 1). */
  readonly alpha: number;
  /** `n_min`, at least 2. */
  readonly nMin: number;
  /** The minimum filled exposure of an entry, base units. */
  readonly minFilled: bigint;
}

export interface CreditStanding {
  /** Scored entries, one per question. */
  readonly n: number;
  readonly mean: number;
  readonly sd: number;
  /** The t statistic; `undefined` with fewer than 2 entries or no variance. */
  readonly t: number | undefined;
  /** P(T <= t): the chance of a mean this low or lower if the true mean were 0; `undefined` with fewer than 2 entries. */
  readonly pLower: number | undefined;
  readonly qualified: boolean;
}

const exact = new Formulas(new ExactAlgebra());
const WAD2 = Rational.of(WAD * WAD);

/**
 * s = L(b, y) - L(p, y) for y in {YES, NO}, exact (spec 4.9). A move toward the outcome gains `gainNum / W^2` and a move
 * away loses `lossNum / W^2` (spec 1.4); a report equal to the baseline scores 0. Worked: 30% to 40% scores 0.13 on YES
 * and -0.07 on NO.
 */
export function scoreOf(baselineWad: bigint, reportWad: bigint, outcome: "YES" | "NO"): Rational {
  if (baselineWad < 0n || baselineWad > WAD || reportWad < 0n || reportWad > WAD) throw new RangeError("a baseline and a report are within [0, W]");
  if (reportWad === baselineWad) return Rational.ZERO;
  const { gainNum, lossNum } = exact.numerators(Rational.of(reportWad), Rational.of(baselineWad));
  const towardYes = reportWad > baselineWad;
  const paysGain = outcome === "YES" ? towardYes : !towardYes;
  return paysGain ? gainNum.div(WAD2) : lossNum.div(WAD2).neg();
}

/**
 * The entries that count: no INVALID question, no dust below `minFilled`, and one per (forecaster, question), the first
 * revealed (OQ-9 (a); an earlier entry in the input wins a tie). The result is ordered by forecaster, then question.
 */
export function countedEntries(entries: readonly CreditEntry[], params: Pick<CreditParams, "minFilled">): CreditEntry[] {
  const first = new Map<string, CreditEntry>();
  for (const entry of entries) {
    if (entry.outcome === "INVALID" || entry.filled < params.minFilled) continue;
    const key = `${entry.forecaster}|${entry.question}`;
    const held = first.get(key);
    if (!held || entry.revealedAt < held.revealedAt) first.set(key, entry);
  }
  return [...first.values()].sort((a, b) => (a.forecaster < b.forecaster ? -1 : a.forecaster > b.forecaster ? 1 : a.question < b.question ? -1 : a.question > b.question ? 1 : 0));
}

function toNumber(value: Rational): number {
  const scale = 10n ** 30n;
  return Number(value.mul(Rational.of(scale)).floor()) / Number(scale);
}

/**
 * Whether a forecaster qualifies in one bucket: at least `nMin` counted entries, and the one-sided test at `alpha` does
 * not find its mean score significantly below 0. `entries` hold one forecaster's entries of one bucket; a mixture is a `RangeError`.
 */
export function creditStanding(entries: readonly CreditEntry[], params: CreditParams): CreditStanding {
  if (!(params.alpha > 0 && params.alpha < 1)) throw new RangeError("alpha must be within (0, 1)");
  if (!Number.isInteger(params.nMin) || params.nMin < 2) throw new RangeError("nMin must be an integer of at least 2");
  const first = entries[0];
  for (const entry of entries) {
    if (entry.forecaster !== first!.forecaster) throw new RangeError("the entries of one forecaster only");
    if (entry.bucket !== first!.bucket) throw new RangeError("the entries of one bucket only");
  }
  const counted = countedEntries(entries, params);
  const n = counted.length;
  if (n === 0) return { n, mean: 0, sd: 0, t: undefined, pLower: undefined, qualified: false };
  const scores = counted.map((entry) => scoreOf(entry.baselineWad, entry.reportWad, entry.outcome as "YES" | "NO"));
  const mean = scores.reduce((sum, s) => sum.add(s), Rational.ZERO).div(Rational.of(BigInt(n)));
  if (n < 2) return { n, mean: toNumber(mean), sd: 0, t: undefined, pLower: undefined, qualified: false };
  const variance = scores.reduce((sum, s) => sum.add(s.sub(mean).mul(s.sub(mean))), Rational.ZERO).div(Rational.of(BigInt(n - 1)));
  const meanValue = toNumber(mean);
  const sd = Math.sqrt(toNumber(variance));
  let t: number | undefined;
  let pLower: number;
  if (variance.equals(Rational.ZERO)) {
    pLower = mean.lt(Rational.ZERO) ? 0 : mean.equals(Rational.ZERO) ? 0.5 : 1;
  } else {
    t = meanValue / (sd / Math.sqrt(n));
    pLower = studentTLowerTail(t, n - 1);
  }
  return { n, mean: meanValue, sd, t, pLower, qualified: n >= params.nMin && !(pLower < params.alpha) };
}

// ---------------------------------------------------------------------------------------------------------------
// Student's t
// ---------------------------------------------------------------------------------------------------------------

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x);
  const z = x - 1;
  let a = LANCZOS[0]!;
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i]! / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

/** The continued fraction of the incomplete beta function (modified Lentz). */
function betaContinuedFraction(x: number, a: number, b: number): number {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 20_000; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-15) break;
  }
  return h;
}

/** The regularized incomplete beta function I_x(a, b). */
function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(x, a, b)) / a;
  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b;
}

/** P(T <= t) for Student's t with `df` degrees of freedom (the lower tail: small for a clearly negative t). */
export function studentTLowerTail(t: number, df: number): number {
  if (Number.isNaN(t) || !(df > 0)) throw new RangeError("t must be a number and df positive");
  if (t === Number.NEGATIVE_INFINITY) return 0;
  if (t === Number.POSITIVE_INFINITY) return 1;
  if (t === 0) return 0.5;
  const tail = 0.5 * regularizedBeta(df / (df + t * t), df / 2, 0.5);
  return t < 0 ? tail : 1 - tail;
}
