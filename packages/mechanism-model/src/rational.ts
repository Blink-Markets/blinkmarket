import { DivisionByZero } from "./arith.ts";

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/**
 * An exact rational number on BigInt: the value of a formula with no rounding (the "exact value" of the plan, section 0).
 * Always normalized: the denominator is positive, numerator and denominator share no factor, and zero is 0/1.
 * Values are immutable.
 */
export class Rational {
  static readonly ZERO = new Rational(0n, 1n);
  static readonly ONE = new Rational(1n, 1n);

  readonly numerator: bigint;
  readonly denominator: bigint;

  private constructor(numerator: bigint, denominator: bigint) {
    this.numerator = numerator;
    this.denominator = denominator;
    Object.freeze(this);
  }

  /** The normalized value numerator / denominator. A zero denominator throws `DivisionByZero`. */
  static of(numerator: bigint, denominator: bigint = 1n): Rational {
    if (denominator === 0n) throw new DivisionByZero("Rational with a zero denominator");
    if (numerator === 0n) return Rational.ZERO;
    if (denominator === 1n) return new Rational(numerator, 1n);
    const divisor = gcd(numerator, denominator);
    const sign = denominator < 0n ? -1n : 1n;
    return new Rational((sign * numerator) / divisor, (sign * denominator) / divisor);
  }

  // The operands are normalized already, so each operation divides out only the factors that its result can have. A gcd
  // of the full-size cross products gives the same value, and took two thirds of a run with the exact engine.

  /**
   * a/b + c/d with g = gcd(b, d): over the denominator b*d/g, the sum can share only a factor of g with it (Knuth, The
   * Art of Computer Programming, volume 2, section 4.5.1).
   */
  add(other: Rational): Rational {
    const b = this.denominator;
    const d = other.denominator;
    if (b === 1n && d === 1n) return Rational.normalized(this.numerator + other.numerator, 1n);
    const g = b === d ? b : gcd(b, d);
    if (g === 1n) return Rational.normalized(this.numerator * d + other.numerator * b, b * d);
    const sum = this.numerator * (d / g) + other.numerator * (b / g);
    const shared = gcd(sum, g);
    return Rational.normalized(sum / shared, (b / g) * (d / shared));
  }

  sub(other: Rational): Rational {
    return this.add(other.neg());
  }

  /** a/b * c/d: only a with d and c with b can share a factor. */
  mul(other: Rational): Rational {
    return Rational.product(this.numerator, this.denominator, other.numerator, other.denominator);
  }

  /** Division by a zero value throws `DivisionByZero`. */
  div(other: Rational): Rational {
    const c = other.numerator;
    if (c === 0n) throw new DivisionByZero("Rational with a zero denominator");
    return c < 0n
      ? Rational.product(this.numerator, this.denominator, -other.denominator, -c)
      : Rational.product(this.numerator, this.denominator, other.denominator, c);
  }

  neg(): Rational {
    return Rational.normalized(-this.numerator, this.denominator);
  }

  /** a/b * c/d for normalized a/b and c/d with positive denominators. */
  private static product(a: bigint, b: bigint, c: bigint, d: bigint): Rational {
    const left = d === 1n ? 1n : gcd(a, d);
    const right = b === 1n ? 1n : gcd(c, b);
    return Rational.normalized((a / left) * (c / right), (b / right) * (d / left));
  }

  /** A value that is in lowest terms already, with a positive denominator. */
  private static normalized(numerator: bigint, denominator: bigint): Rational {
    return numerator === 0n ? Rational.ZERO : new Rational(numerator, denominator);
  }

  /** -1, 0 or 1 as this value is less than, equal to or greater than `other`. */
  compare(other: Rational): -1 | 0 | 1 {
    const left = this.numerator * other.denominator;
    const right = other.numerator * this.denominator;
    return left < right ? -1 : left > right ? 1 : 0;
  }

  equals(other: Rational): boolean {
    return this.compare(other) === 0;
  }
  lt(other: Rational): boolean {
    return this.compare(other) < 0;
  }
  lte(other: Rational): boolean {
    return this.compare(other) <= 0;
  }
  gt(other: Rational): boolean {
    return this.compare(other) > 0;
  }
  gte(other: Rational): boolean {
    return this.compare(other) >= 0;
  }

  /** The greatest integer not above this value (toward minus infinity). */
  floor(): bigint {
    const quotient = this.numerator / this.denominator;
    return this.numerator % this.denominator < 0n ? quotient - 1n : quotient;
  }

  /** The least integer not below this value (toward plus infinity). */
  ceil(): bigint {
    const quotient = this.numerator / this.denominator;
    return this.numerator % this.denominator > 0n ? quotient + 1n : quotient;
  }

  toString(): string {
    return this.denominator === 1n ? `${this.numerator}` : `${this.numerator}/${this.denominator}`;
  }
}
